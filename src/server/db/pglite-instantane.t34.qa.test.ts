// T34 QA : cas limites de l'instantané PGlite des tests (bases en mémoire
// ouvertes depuis l'archive migrée du lancement Vitest).
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { gzipSync } from "node:zlib";
import os from "node:os";
import path from "node:path";
import { sql } from "drizzle-orm";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createDatabase, PGLITE_TEST_SNAPSHOT_ENV, type DatabaseHandle } from "./client";
import { DatabaseConfigError } from "./database-url";
import { appMeta } from "./schema";

async function rows<T>(handle: DatabaseHandle, query: ReturnType<typeof sql>): Promise<T[]> {
  return ((await handle.db.execute(query)) as unknown as { rows: T[] }).rows;
}

async function hasTable(handle: DatabaseHandle, name: string): Promise<boolean> {
  const [r] = await rows<{ t: string | null }>(handle, sql`select to_regclass(${`public.${name}`})::text as t`);
  return r?.t != null;
}

/** Schémas « utilisateur » : tout sauf les schémas système de PostgreSQL. */
const USER_NS = sql.raw(
  `(select oid from pg_namespace where nspname not like 'pg\\_%' escape '\\' and nspname <> 'information_schema')`,
);

/**
 * Tout ce qui distingue une base migrée d'une autre : schémas, tables,
 * colonnes, index, contraintes, déclencheurs, fonctions, séquences, types,
 * vues, extensions, politiques, commentaires, droits, réglages de la base,
 * contenu de `drizzle.__drizzle_migrations` et nombre de lignes par table.
 */
async function schemaSignature(h: DatabaseHandle): Promise<Record<string, unknown>> {
  const q = <T>(query: ReturnType<typeof sql>) => rows<T>(h, query);
  const tables = await q<{ s: string; t: string }>(
    sql`select table_schema as s, table_name as t from information_schema.tables
        where table_schema not in ('pg_catalog', 'information_schema') and table_type = 'BASE TABLE'
        order by 1, 2`,
  );
  const counts: Record<string, number> = {};
  for (const { s, t } of tables) {
    const [c] = await q<{ n: number }>(sql.raw(`select count(*)::int as n from "${s}"."${t}"`));
    counts[`${s}.${t}`] = c!.n;
  }
  return {
    schemas: await q(
      sql`select nspname, pg_get_userbyid(nspowner) as owner, nspacl::text as acl from pg_namespace
          where oid in ${USER_NS} order by 1`,
    ),
    tables,
    relations: await q(
      sql`select n.nspname, c.relname, c.relkind, c.relpersistence, c.relrowsecurity, c.relacl::text as acl,
                 pg_get_userbyid(c.relowner) as owner
          from pg_class c join pg_namespace n on n.oid = c.relnamespace
          where c.relnamespace in ${USER_NS} order by 1, 2`,
    ),
    columns: await q(
      sql`select table_schema, table_name, column_name, ordinal_position, data_type, udt_name,
                 is_nullable, column_default, character_maximum_length, numeric_precision,
                 is_identity, identity_generation, is_generated, generation_expression, collation_name
          from information_schema.columns
          where table_schema not in ('pg_catalog', 'information_schema')
          order by 1, 2, 4`,
    ),
    indexes: await q(
      sql`select schemaname, tablename, indexname, indexdef from pg_indexes
          where schemaname not in ('pg_catalog', 'information_schema') order by 1, 2, 3`,
    ),
    constraints: await q(
      sql`select conrelid::regclass::text as rel, conname, contype, condeferrable, condeferred, convalidated,
                 pg_get_constraintdef(oid) as def
          from pg_constraint where connamespace in ${USER_NS} order by 1, 2`,
    ),
    triggers: await q(
      sql`select tgrelid::regclass::text as rel, tgname, tgenabled, pg_get_triggerdef(oid) as def
          from pg_trigger where not tgisinternal order by 1, 2`,
    ),
    functions: await q(
      sql`select p.proname, pg_get_function_identity_arguments(p.oid) as args, pg_get_functiondef(p.oid) as def
          from pg_proc p where p.pronamespace in ${USER_NS} order by 1, 2`,
    ),
    sequences: await q(
      sql`select schemaname, sequencename, data_type::text, start_value::text, min_value::text,
                 max_value::text, increment_by::text, cycle, cache_size::text, last_value::text
          from pg_sequences order by 1, 2`,
    ),
    types: await q(
      sql`select t.typname, t.typtype, coalesce(string_agg(e.enumlabel, ',' order by e.enumsortorder), '') as labels
          from pg_type t left join pg_enum e on e.enumtypid = t.oid
          where t.typnamespace in ${USER_NS} group by 1, 2 order by 1, 2`,
    ),
    views: await q(
      sql`select schemaname, viewname, definition from pg_views
          where schemaname not in ('pg_catalog', 'information_schema') order by 1, 2`,
    ),
    extensions: await q(sql`select extname, extversion from pg_extension order by 1`),
    policies: await q(sql`select schemaname, tablename, policyname, qual, with_check from pg_policies order by 1, 2, 3`),
    comments: await q(
      sql`select d.classoid::regclass::text as cls, d.objsubid, d.description
          from pg_description d join pg_class c on c.oid = d.objoid
          where c.relnamespace in ${USER_NS} order by 1, 2, 3`,
    ),
    database: await q(
      sql`select datname, pg_encoding_to_char(encoding) as enc, datcollate, datctype, datallowconn, datacl::text as acl
          from pg_database order by 1`,
    ),
    dbSettings: await q(sql`select setdatabase, setrole, setconfig::text from pg_db_role_setting order by 1, 2`),
    settings: await q(
      sql`select name, setting from pg_settings
          where name in ('TimeZone', 'DateStyle', 'IntervalStyle', 'server_encoding', 'client_encoding',
                         'standard_conforming_strings', 'search_path', 'lc_messages', 'lc_monetary',
                         'lc_numeric', 'lc_time', 'default_transaction_isolation')
          order by 1`,
    ),
    migrations: await q(sql`select id, hash, created_at::text from drizzle.__drizzle_migrations order by id`),
    counts,
  };
}

/** Signature sans la position courante des séquences (comparée à part). */
function sansPosition(sig: Record<string, unknown>): Record<string, unknown> {
  const sequences = (sig.sequences as Record<string, unknown>[]).map((seq) =>
    Object.fromEntries(Object.entries(seq).filter(([cle]) => cle !== "last_value")),
  );
  return { ...sig, sequences };
}

const handles: DatabaseHandle[] = [];
const dossiers: string[] = [];
function open(...args: Parameters<typeof createDatabase>): DatabaseHandle {
  const h = createDatabase(...args);
  handles.push(h);
  return h;
}
function tmp(prefix: string): string {
  const d = mkdtempSync(path.join(os.tmpdir(), prefix));
  dossiers.push(d);
  return d;
}

afterEach(async () => {
  await Promise.all(handles.splice(0).map((h) => h.close().catch(() => undefined)));
  for (const d of dossiers.splice(0)) rmSync(d, { recursive: true, force: true });
  vi.unstubAllEnvs();
});

describe("T34 QA — instantané identique à une base vierge migrée", () => {
  it("même schéma complet (tables, colonnes, index, contraintes, déclencheurs, fonctions, séquences, types…) et mêmes migrations enregistrées", async () => {
    const vierge = open("pglite:memory", { vierge: true });
    await vierge.migrate();
    const instantane = open("pglite:memory");
    // Signature lue AVANT migrate() : c'est bien l'archive qui porte tout cela.
    const avant = await schemaSignature(instantane);
    await instantane.migrate();
    const apres = await schemaSignature(instantane);
    const reference = await schemaSignature(vierge);

    // Garde-fous : la signature n'est pas vide (sinon la comparaison ne prouverait rien).
    expect((reference.tables as unknown[]).length).toBeGreaterThan(15);
    expect((reference.triggers as unknown[]).length).toBeGreaterThan(0);
    expect((reference.functions as unknown[]).length).toBeGreaterThan(0);
    expect((reference.types as unknown[]).length).toBeGreaterThan(5);
    expect((reference.sequences as unknown[]).length).toBeGreaterThan(0);
    expect((reference.migrations as unknown[]).length).toBeGreaterThan(10);

    // Les hachages et dates des migrations enregistrées sont identiques (pas seulement leur nombre).
    // Seule la position courante des séquences (`last_value`) est comparée à part :
    // voir le test `it.fails` ci-dessous.
    expect(sansPosition(avant)).toEqual(sansPosition(reference));
    expect(sansPosition(apres)).toEqual(sansPosition(reference));
  }, 60_000);

  // DÉFAUT PROUVÉ (T34, tour 1) : l'archive est écrite par `dumpDataDir` sans
  // CHECKPOINT préalable. Au chargement, PostgreSQL rejoue le journal (WAL), où une
  // séquence est enregistrée 32 valeurs en avance : la séquence des migrations
  // drizzle est à 33 au lieu de 18 dans chaque base de l'instantané (prochain id
  // 34 au lieu de 19). Sans effet aujourd'hui (aucune séquence dans `public`, le
  // migrateur drizzle se fie à `created_at`), mais une migration future qui
  // insère des lignes dans une table à séquence donnerait aux tests des numéros
  // différents de ceux d'une vraie base. Correctif vérifié : exécuter
  // `CHECKPOINT` sur la base juste avant `dumpDataDir` dans
  // src/test-utils/pglite-instantane.global-setup.ts. Une fois corrigé, ce test
  // passe : remplacer `it.fails` par `it`.
  it.fails("séquences de l'instantané au même point qu'une base vierge migrée (prochain numéro identique)", async () => {
    const vierge = open("pglite:memory", { vierge: true });
    await vierge.migrate();
    const instantane = open("pglite:memory");
    await instantane.migrate();
    const etat = (h: DatabaseHandle) =>
      rows(h, sql`select schemaname, sequencename, last_value::text from pg_sequences order by 1, 2`);
    expect(await etat(instantane)).toEqual(await etat(vierge));
  }, 60_000);

  it("le déclencheur de la migration 0012 fonctionne dans une base de l'instantané", async () => {
    const h = open("pglite:memory");
    await h.migrate();
    await h.db.execute(sql`insert into clients (id, name) values ('c1', 'Le Comptoir')`);
    await h.db.execute(sql`insert into restaurants (id, client_id, name) values ('r1', 'c1', 'Bastille')`);
    await h.db.execute(sql`insert into screens (id, name, xibo_display_id, client_id) values ('s1', 'Caisse', 1, 'c1')`);
    const [s] = await rows<{ restaurant_id: string | null }>(h, sql`select restaurant_id from screens where id = 's1'`);
    expect(s!.restaurant_id).toBe("r1");
  });
});

describe("T34 QA — séquences : chaque base repart de l'état de l'archive", () => {
  it("nextval avancé dans une base : sans effet sur une base ouverte ensuite, ni sur une base déjà ouverte", async () => {
    const temoin = open("pglite:memory");
    await temoin.migrate();
    const seqs = await rows<{ s: string }>(
      temoin,
      sql`select quote_ident(schemaname) || '.' || quote_ident(sequencename) as s from pg_sequences order by 1`,
    );
    expect(seqs.length).toBeGreaterThan(0);
    const state = async (h: DatabaseHandle) =>
      rows(h, sql`select schemaname, sequencename, last_value::text from pg_sequences order by 1, 2`);
    const attendu = await state(temoin);

    const a = open("pglite:memory");
    const dejaOuverte = open("pglite:memory");
    await Promise.all([a.migrate(), dejaOuverte.migrate()]);
    for (const { s } of seqs) {
      for (let i = 0; i < 40; i++) await a.db.execute(sql`select nextval(${s}::regclass)`);
    }
    expect(await state(a)).not.toEqual(attendu);
    expect(await state(dejaOuverte)).toEqual(attendu);
    await a.close();

    const b = open("pglite:memory");
    await b.migrate();
    expect(await state(b)).toEqual(attendu);
    // Le prochain numéro distribué est le même dans chaque base de l'instantané.
    for (const { s } of seqs) {
      const [x] = await rows<{ v: string }>(b, sql`select nextval(${s}::regclass)::text as v`);
      const [y] = await rows<{ v: string }>(temoin, sql`select nextval(${s}::regclass)::text as v`);
      expect(x!.v, s).toBe(y!.v);
    }
  }, 60_000);
});

describe("T34 QA — indépendance des bases du même processus", () => {
  it("écritures, suppressions et changements de schéma d'une base fermée : jamais vus par la suivante", async () => {
    const a = createDatabase("pglite:memory");
    await a.migrate();
    await a.db.insert(appMeta).values({ key: "avant-fermeture", value: "1" });
    await a.db.execute(sql`drop table restaurants cascade`);
    await a.db.execute(sql`create table qa_t34_fuite (id int)`);
    await a.db.execute(sql`delete from drizzle.__drizzle_migrations`);
    await a.close();

    const b = open("pglite:memory");
    await b.migrate();
    expect(await b.db.select().from(appMeta)).toEqual([]);
    expect(await hasTable(b, "restaurants")).toBe(true);
    expect(await hasTable(b, "qa_t34_fuite")).toBe(false);
    const [m] = await rows<{ n: number }>(b, sql`select count(*)::int as n from drizzle.__drizzle_migrations`);
    expect(m!.n).toBeGreaterThan(10);
  }, 60_000);

  it("fermer une base n'affecte pas une autre encore ouverte (archive partagée en mémoire)", async () => {
    const a = open("pglite:memory");
    const b = open("pglite:memory");
    await Promise.all([a.migrate(), b.migrate()]);
    await b.db.insert(appMeta).values({ key: "b", value: "1" });
    await a.close();
    await b.db.insert(appMeta).values({ key: "b2", value: "2" });
    expect((await b.db.select().from(appMeta)).map((r) => r.key).sort()).toEqual(["b", "b2"]);
  }, 60_000);

  it("plusieurs bases ouvertes en parallèle : chacune ne voit que ses propres lignes", async () => {
    const bases = Array.from({ length: 4 }, () => open("pglite:memory"));
    await Promise.all(bases.map((h) => h.migrate()));
    await Promise.all(bases.map((h, i) => h.db.insert(appMeta).values({ key: `base-${i}`, value: String(i) })));
    for (const [i, h] of bases.entries()) {
      expect((await h.db.select().from(appMeta)).map((r) => r.key)).toEqual([`base-${i}`]);
    }
  }, 60_000);

  it("réglages de session et de base posés dans une base : absents des autres", async () => {
    const a = open("pglite:memory");
    const b = open("pglite:memory");
    await a.db.execute(sql`set time zone 'America/New_York'`);
    await a.db.execute(sql`alter database postgres set datestyle = 'SQL, DMY'`);
    const [tb] = await rows<{ tz: string }>(b, sql`select current_setting('TimeZone') as tz`);
    expect(tb!.tz).toBe("UTC");
    const c = open("pglite:memory");
    const [d] = await rows<{ n: number }>(c, sql`select count(*)::int as n from pg_db_role_setting`);
    expect(d!.n).toBe(0);
  }, 60_000);
});

describe("T34 QA — formes d'adresse en mémoire", () => {
  it.each([
    ["pglite:memory", "pglite:memory"],
    ["pglite: (vide)", "pglite:"],
    ["pglite:memory://<nom>", "pglite:memory://qa-t34"],
    ["avec espaces", "  pglite:memory  "],
    ["pglite:idb:// sans nom (en mémoire sous Node)", "pglite:idb://"],
    ["chaîne vide", ""],
  ])("%s : ouverte depuis l'archive (déjà migrée avant migrate())", async (_nom, url) => {
    const h = open(url);
    expect(h.target).toEqual({ kind: "pglite", dataDir: null });
    expect(await hasTable(h, "clients")).toBe(true);
    await h.migrate();
  });

  it("DATABASE_URL absente : base en mémoire de l'archive", async () => {
    vi.stubEnv("DATABASE_URL", undefined);
    const h = open();
    expect(h.target).toEqual({ kind: "pglite", dataDir: null });
    expect(await hasTable(h, "clients")).toBe(true);
  });

  it("deux bases du même nom memory://<nom> restent indépendantes (comme avant T34)", async () => {
    const a = open("pglite:memory://meme-nom");
    const b = open("pglite:memory://meme-nom");
    await Promise.all([a.migrate(), b.migrate()]);
    await a.db.insert(appMeta).values({ key: "a", value: "1" });
    expect(await b.db.select().from(appMeta)).toEqual([]);
  });

  it.each(["pglite:memory", "pglite:memory://qa-t34", "pglite:"])("%s avec vierge: true : aucune table avant migrate()", async (url) => {
    const h = open(url, { vierge: true });
    expect(await hasTable(h, "clients")).toBe(false);
  });
});

describe("T34 QA — jamais d'archive hors PGlite en mémoire", () => {
  it("variable posée vers une archive ABSENTE : `pglite:<dossier>` n'essaie jamais de la lire (base sur disque vierge)", async () => {
    const dir = tmp("tevee-t34qa-disque-");
    vi.stubEnv(PGLITE_TEST_SNAPSHOT_ENV, path.join(dir, "absente.tar"));
    const data = path.join(dir, "base");
    const h = open(`pglite:${data}`);
    expect(h.target).toEqual({ kind: "pglite", dataDir: data });
    expect(await hasTable(h, "clients")).toBe(false);
    await h.migrate();
    expect(await hasTable(h, "clients")).toBe(true);
  }, 60_000);

  it("variable posée vers une archive ABSENTE : PostgreSQL n'essaie jamais de la lire", async () => {
    const dir = tmp("tevee-t34qa-pg-");
    vi.stubEnv(PGLITE_TEST_SNAPSHOT_ENV, path.join(dir, "absente.tar"));
    const h = open("postgres://qa:qa@127.0.0.1:1/tevee");
    expect(h.target.kind).toBe("postgres");
  });

  it("variable posée vers une archive ABSENTE : `vierge: true` ne la lit jamais", async () => {
    const dir = tmp("tevee-t34qa-vierge-");
    vi.stubEnv(PGLITE_TEST_SNAPSHOT_ENV, path.join(dir, "absente.tar"));
    const h = open("pglite:memory", { vierge: true });
    expect(await hasTable(h, "clients")).toBe(false);
  });

  it("dossier sur disque déjà rempli : rouvert tel quel (ses données), jamais remplacé par l'archive", async () => {
    const dir = tmp("tevee-t34qa-reouv-");
    const url = `pglite:${dir}`;
    const first = createDatabase(url);
    await first.migrate();
    await first.db.insert(appMeta).values({ key: "sur-disque", value: "1" });
    await first.close();
    const second = open(url);
    await second.migrate();
    expect((await second.db.select().from(appMeta)).map((r) => r.key)).toEqual(["sur-disque"]);
  }, 60_000);
});

describe("T34 QA — production et archive défectueuse", () => {
  it("NODE_ENV=production avec la variable posée : PGlite en mémoire toujours refusée (DatabaseConfigError), avant toute lecture d'archive", () => {
    const dir = tmp("tevee-t34qa-prod-");
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv(PGLITE_TEST_SNAPSHOT_ENV, path.join(dir, "absente.tar"));
    for (const url of ["pglite:memory", "pglite:memory://qa", "pglite:", undefined]) {
      expect(() => createDatabase(url)).toThrow(DatabaseConfigError);
    }
  });

  it("NODE_ENV=production avec la variable posée : `pglite:<dossier>` inchangé (base vierge sur disque)", async () => {
    const dir = tmp("tevee-t34qa-prod-disque-");
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv(PGLITE_TEST_SNAPSHOT_ENV, path.join(dir, "absente.tar"));
    const h = open(`pglite:${path.join(dir, "base")}`);
    expect(await hasTable(h, "clients")).toBe(false);
  }, 60_000);

  it("archive illisible par PGlite (octets quelconques) : migrate() échoue avec un message clair, sans repli sur une base vierge", async () => {
    const dir = tmp("tevee-t34qa-corrompue-");
    const file = path.join(dir, "corrompue.tar");
    // Compressé (gzip valide) mais contenu quelconque : PGlite le décompresse puis
    // échoue à le lire. (Des octets non compressés font en plus sortir de PGlite une
    // erreur de flux non rattrapée, « incorrect header check » : voir le rapport QA.)
    writeFileSync(file, gzipSync(Buffer.from("ceci n'est pas une archive PGlite".repeat(100))));
    vi.stubEnv(PGLITE_TEST_SNAPSHOT_ENV, file);
    const h = open("pglite:memory");
    await expect(h.migrate()).rejects.toThrow(/Chargement de l'instantané PGlite des tests impossible/);
  }, 60_000);

  it("archive absente : le message cite la variable ou le chemin pour aider à comprendre", () => {
    const dir = tmp("tevee-t34qa-msg-");
    const file = path.join(dir, "absente.tar");
    vi.stubEnv(PGLITE_TEST_SNAPSHOT_ENV, file);
    expect(() => createDatabase("pglite:memory")).toThrow(file);
  });
});
