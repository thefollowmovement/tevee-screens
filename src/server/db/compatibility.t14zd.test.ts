// T14zd : règles de compatibilité de la base avec la recherche de la
// médiathèque (valeurs injectées), lecture contre un vrai PGlite, et contre un
// vrai PostgreSQL quand il est installé (sinon sauté).
import { PGlite } from "@electric-sql/pglite";
import postgres from "postgres";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { demarrerPostgres, POSTGRES_BIN, type PostgresReel } from "@/test-utils/postgres-reel";
import {
  checkDatabaseCompatibility,
  DATABASE_SETTINGS_QUERY,
  databaseProblemMessage,
  databaseProblems,
  type DatabaseProblem,
  type DatabaseSettings,
} from "./compatibility";
import { compatibilityLogLines, EXPECTED_MIGRATIONS, readPostgresMigrationState } from "./migration-state";

const OK: DatabaseSettings = { version: "160004", encoding: "UTF8", ctype: "fr_FR.UTF-8" };
const kinds = (settings: Partial<DatabaseSettings>) => databaseProblems({ ...OK, ...settings }).map((p) => p.kind);

describe("règles (valeurs injectées)", () => {
  it.each([
    ["120000", [{ kind: "version", version: "12" }]],
    ["129999", [{ kind: "version", version: "12" }]],
    ["90624", [{ kind: "version", version: "9.6" }]],
    ["130000", []],
    ["160004", []],
    [" 170002 ", []],
    [130000, []],
    [120000, [{ kind: "version", version: "12" }]],
  ])("version %j → %j", (version, expected) => {
    expect(databaseProblems({ ...OK, version })).toEqual(expected);
  });

  it.each([
    ["UTF8", []],
    ["utf8", []],
    ["SQL_ASCII", [{ kind: "encoding", encoding: "SQL_ASCII" }]],
    ["LATIN1", [{ kind: "encoding", encoding: "LATIN1" }]],
    ["UTF-8", [{ kind: "encoding", encoding: "UTF-8" }]],
  ])("encodage %j → %j", (encoding, expected) => {
    expect(databaseProblems({ ...OK, encoding })).toEqual(expected);
  });

  it.each([
    ["C", [{ kind: "uppercase", setting: "C" }]],
    ["POSIX", [{ kind: "uppercase", setting: "POSIX" }]],
    ["c", [{ kind: "uppercase", setting: "c" }]],
    ["posix", [{ kind: "uppercase", setting: "posix" }]],
    [" C ", [{ kind: "uppercase", setting: "C" }]],
    ["fr_FR.UTF-8", []],
    ["C.UTF-8", []],
    ["C.utf8", []],
    ["en_US.utf8", []],
  ])("LC_CTYPE %j → %j", (ctype, expected) => {
    expect(databaseProblems({ ...OK, ctype })).toEqual(expected);
  });

  // Choix prudent : une valeur illisible est signalée « à vérifier » (on ne
  // peut pas dire que la recherche marchera), avec `null` à la place de la valeur.
  it.each([null, undefined, "", "   ", "abc", "13.0", "-130000", "0", 12.5, Number.NaN, {}])(
    "version illisible %j → problème « version » à vérifier",
    (version) => {
      expect(databaseProblems({ ...OK, version })).toEqual([{ kind: "version", version: null }]);
    },
  );

  it.each([null, undefined, "", "  ", 8, "UTF8\nLATIN1", "x".repeat(65)])("encodage illisible %j → problème à vérifier", (encoding) => {
    expect(databaseProblems({ ...OK, encoding })).toEqual([{ kind: "encoding", encoding: null }]);
  });

  it.each([null, undefined, "", " ", 0, "fr_FR.UTF-8\u0000", "<b>C</b>"])("LC_CTYPE illisible %j → problème à vérifier", (ctype) => {
    expect(databaseProblems({ ...OK, ctype })).toEqual([{ kind: "uppercase", setting: null }]);
  });

  // Tour 2 : fournisseur de langue (datlocprovider, PostgreSQL 15+).
  it.each([
    ["i", "C", undefined, []],
    ["I", "POSIX", undefined, []],
    ["i", null, undefined, []],
    ["c", "C", undefined, [{ kind: "uppercase", setting: "C" }]],
    ["c", "fr_FR.UTF-8", undefined, []],
    [null, "C", undefined, [{ kind: "uppercase", setting: "C" }]],
    [undefined, "POSIX", undefined, [{ kind: "uppercase", setting: "POSIX" }]],
    ["x", "C", undefined, [{ kind: "uppercase", setting: "C" }]],
    ["i\u0000", "C", undefined, [{ kind: "uppercase", setting: "C" }]],
    ["b", "C", "C", [{ kind: "uppercase", setting: "C", provider: "builtin" }]], // T14zg : champ provider ajouté, décision du Chef
    ["b", "fr_FR.UTF-8", "c", [{ kind: "uppercase", setting: "c", provider: "builtin" }]], // T14zg : champ provider ajouté, décision du Chef
    ["b", "C", "C.UTF-8", []],
    ["b", "C", "PG_UNICODE_FAST", []],
    ["b", "C", null, [{ kind: "uppercase", setting: null, provider: "builtin" }]], // T14zg : champ provider ajouté, décision du Chef
    ["b", "C", "<C>", [{ kind: "uppercase", setting: null, provider: "builtin" }]], // T14zg : champ provider ajouté, décision du Chef
  ])("fournisseur %j, LC_CTYPE %j, locale %j → %j", (provider, ctype, locale, expected) => {
    expect(databaseProblems({ ...OK, ctype, provider, locale })).toEqual(expected);
  });

  it("tout faux : les trois problèmes, dans l'ordre version, encodage, majuscules", () => {
    expect(databaseProblems({ version: "120000", encoding: "LATIN1", ctype: "POSIX" })).toEqual([
      { kind: "version", version: "12" },
      { kind: "encoding", encoding: "LATIN1" },
      { kind: "uppercase", setting: "POSIX" },
    ]);
    expect(kinds({})).toEqual([]);
  });
});

describe("messages du journal", () => {
  it.each<[DatabaseProblem, RegExp]>([
    [{ kind: "version", version: "12" }, /^PostgreSQL 12\u00a0: la recherche de la médiathèque ne marchera pas, passez à PostgreSQL 13 ou plus\.$/],
    [{ kind: "version", version: null }, /^version de PostgreSQL illisible\u00a0: vérifiez .*13 ou plus/],
    [{ kind: "encoding", encoding: "LATIN1" }, /^base en LATIN1 et non en UTF8\u00a0: la recherche de la médiathèque ne marchera pas\. Créez une base en UTF8/],
    [{ kind: "encoding", encoding: null }, /^encodage de la base illisible\u00a0: vérifiez .*UTF8/],
    [{ kind: "uppercase", setting: "C" }, /^base avec LC_CTYPE « C »\u00a0: .*majuscules accentuées \(« CRÈME » ne trouve pas « Crème »\)\. Créez une base avec « createdb --template=template0 --encoding=UTF8 --lc-ctype=C\.UTF-8 <nom_de_la_nouvelle_base> » \(remplacez <nom_de_la_nouvelle_base> par le nom de la base à créer\u00a0; fr_FR\.UTF-8 convient aussi à la place de C\.UTF-8/], // T96a : commande complète ; T97a : nom de base à remplacer
    [{ kind: "uppercase", setting: null }, /^réglage LC_CTYPE de la base illisible\u00a0: vérifiez qu'il ne vaut ni C ni POSIX/],
  ])("%j : dit quoi faire", (problem, expected) => {
    expect(databaseProblemMessage(problem)).toMatch(expected);
  });

  it("une ligne par problème ; rien si tout va bien ou rien lu ; panne : une ligne sans le message d'origine", () => {
    expect(compatibilityLogLines(undefined)).toEqual([]);
    expect(compatibilityLogLines({ ok: true, problems: [] })).toEqual([]);
    const problems = databaseProblems({ version: "120000", encoding: "SQL_ASCII", ctype: "C" });
    expect(compatibilityLogLines({ ok: true, problems })).toHaveLength(3);
    const error = Object.assign(new Error("connexion à gerant:Mdp-Factice@hote.example.com refusée"), { code: "ECONNREFUSED" });
    const lines = compatibilityLogLines({ ok: false, error });
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(/^impossible de vérifier que la base convient à la recherche de la médiathèque\u00a0: la base de données ne répond pas \(code ECONNREFUSED\)/);
    expect(lines[0]).not.toMatch(/Mdp-Factice|hote\.example|gerant/);
  });
});

describe("lecture (requête injectée)", () => {
  it("une seule requête, qui lit les trois réglages", async () => {
    const asked: string[] = [];
    const check = await checkDatabaseCompatibility(async (text) => {
      asked.push(text);
      return [{ version: "120000", encoding: "UTF8", ctype: "C" }];
    });
    expect(asked).toEqual([DATABASE_SETTINGS_QUERY]);
    expect(asked[0]).toMatch(/server_version_num.*server_encoding.*datctype/);
    expect(check).toEqual({ ok: true, problems: [{ kind: "version", version: "12" }, { kind: "uppercase", setting: "C" }] });
  });

  it("aucune ligne rendue : tout est illisible, donc signalé à vérifier", async () => {
    expect(await checkDatabaseCompatibility(async () => [])).toEqual({
      ok: true,
      problems: [
        { kind: "version", version: null },
        { kind: "encoding", encoding: null },
        { kind: "uppercase", setting: null },
      ],
    });
  });

  it("panne de lecture : ne lève pas, rend l'erreur", async () => {
    const error = Object.assign(new Error("panne"), { code: "57P01" });
    expect(await checkDatabaseCompatibility(async () => Promise.reject(error))).toEqual({ ok: false, error });
  });
});

describe("vrai PGlite", () => {
  it("aucun problème", async () => {
    const db = new PGlite();
    try {
      const check = await checkDatabaseCompatibility(async (text) => (await db.query<Record<string, unknown>>(text)).rows);
      expect(check).toEqual({ ok: true, problems: [] });
    } finally {
      await db.close();
    }
  });
});

describe.skipIf(!POSTGRES_BIN)("vrai PostgreSQL (grappe créée en LC_ALL=C)", () => {
  let pg: PostgresReel;
  beforeAll(async () => {
    pg = await demarrerPostgres("MotDePasseFactice14zd");
    await pg.creerBase("base_c");
    await pg.admin(`create database base_c_utf8 owner ${pg.utilisateur} template template0 encoding 'UTF8' lc_ctype 'C.UTF-8' lc_collate 'C'`);
    await pg.admin(`create database base_ascii owner ${pg.utilisateur} template template0 encoding 'SQL_ASCII' lc_ctype 'C' lc_collate 'C'`);
    // Bases à jour (T63) : sur une base en retard, les réglages ne sont pas lus (tour 2).
    for (const base of ["base_c", "base_c_utf8", "base_ascii"]) {
      await lire(base, "create schema drizzle");
      await lire(base, "create table drizzle.__drizzle_migrations (id serial primary key, hash text not null, created_at bigint)");
      await lire(base, `insert into drizzle.__drizzle_migrations (hash, created_at) values ('x', ${Math.max(...EXPECTED_MIGRATIONS)})`);
    }
  }, 60_000);
  afterAll(() => pg?.arreter());

  async function lire(base: string, text: string) {
    const client = postgres(pg.url(base), { max: 1, onnotice: () => {} });
    try {
      return [...(await client.unsafe(text))] as Record<string, unknown>[];
    } finally {
      await client.end({ timeout: 1 });
    }
  }

  it("le paramètre lc_ctype n'existe plus (PostgreSQL 16 et plus) : d'où la lecture dans pg_database", async () => {
    const [{ v }] = (await lire("base_c", "select current_setting('server_version_num')::int as v")) as [{ v: number }];
    if (v >= 160_000) await expect(lire("base_c", "select current_setting('lc_ctype')")).rejects.toThrow();
  });

  it("base en C : « majuscules accentuées » signalé, et c'est vrai (lower ne touche pas « È »)", async () => {
    expect(await lire("base_c", "select lower('CRÈME') as l")).toEqual([{ l: "crÈme" }]);
    const state = await readPostgresMigrationState(pg.url("base_c"));
    expect(state.compatibility).toEqual({ ok: true, problems: [{ kind: "uppercase", setting: "C" }] });
  });

  it("base en C.UTF-8 : rien à signaler, et lower passe bien « È » en « è »", async () => {
    expect(await lire("base_c_utf8", "select lower('CRÈME') as l")).toEqual([{ l: "crème" }]);
    expect((await readPostgresMigrationState(pg.url("base_c_utf8"))).compatibility).toEqual({ ok: true, problems: [] });
  });

  it("fournisseur et locale lus sans erreur quelle que soit la version (colonnes absentes avant 15 et 17)", async () => {
    const [row] = await lire("base_c", DATABASE_SETTINGS_QUERY);
    const [{ v }] = (await lire("base_c", "select current_setting('server_version_num')::int as v")) as [{ v: number }];
    expect(row?.provider).toBe(v >= 150_000 ? "c" : null);
    if (v < 170_000) expect(row?.locale).toBeNull();
  });

  it("base en SQL_ASCII : encodage signalé, et normalize y tombe bien en erreur", async () => {
    await expect(lire("base_ascii", "select normalize('a', NFC)")).rejects.toThrow();
    expect((await readPostgresMigrationState(pg.url("base_ascii"))).compatibility).toEqual({
      ok: true,
      problems: [
        { kind: "encoding", encoding: "SQL_ASCII" },
        { kind: "uppercase", setting: "C" },
      ],
    });
  });
});
