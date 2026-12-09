// T34 : bases PGlite en mémoire des tests créées depuis l'archive migrée du
// lancement (src/test-utils/pglite-instantane.global-setup.ts).
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { sql } from "drizzle-orm";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createDatabase,
  MIGRATIONS_FOLDER,
  PGLITE_TEST_SNAPSHOT_ENV,
  type DatabaseHandle,
} from "./client";
import { appMeta } from "./schema";

type Journal = { entries: { idx: number; version: string; when: number; tag: string; breakpoints: boolean }[] };

const journal = (folder: string): Journal =>
  JSON.parse(readFileSync(path.join(folder, "meta", "_journal.json"), "utf8")) as Journal;

async function rows<T>(handle: DatabaseHandle, query: ReturnType<typeof sql>): Promise<T[]> {
  return ((await handle.db.execute(query)) as unknown as { rows: T[] }).rows;
}

async function hasTable(handle: DatabaseHandle, name: string): Promise<boolean> {
  const [r] = await rows<{ t: string | null }>(handle, sql`select to_regclass(${`public.${name}`})::text as t`);
  return r?.t != null;
}

async function appliedMigrations(handle: DatabaseHandle): Promise<number> {
  const [r] = await rows<{ n: number }>(handle, sql`select count(*)::int as n from drizzle.__drizzle_migrations`);
  return r!.n;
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
  await Promise.all(handles.splice(0).map((h) => h.close()));
  for (const d of dossiers.splice(0)) rmSync(d, { recursive: true, force: true });
  vi.unstubAllEnvs();
  vi.resetModules();
});

describe("instantané PGlite des tests (T34)", () => {
  it("le lancement Vitest fournit l'archive migrée (même nom de variable que createDatabase)", () => {
    const file = process.env[PGLITE_TEST_SNAPSHOT_ENV];
    expect(file).toBeTruthy();
    expect(existsSync(file!)).toBe(true);
    expect(statSync(file!).size).toBeGreaterThan(0);
  });

  it("base en mémoire : déjà migrée à l'ouverture, migrate() n'applique rien de plus", async () => {
    const h = open("pglite:memory");
    // Avant tout migrate() : les tables viennent de l'archive.
    expect(await hasTable(h, "clients")).toBe(true);
    const total = journal(MIGRATIONS_FOLDER).entries.length;
    expect(await appliedMigrations(h)).toBe(total);
    await h.migrate();
    await h.migrate();
    expect(await appliedMigrations(h)).toBe(total);
    expect(await h.db.select().from(appMeta)).toEqual([]);
  });

  it("option vierge : aucune table avant migrate(), toutes les migrations appliquées ensuite", async () => {
    const h = open("pglite:memory", { vierge: true });
    expect(await hasTable(h, "clients")).toBe(false);
    expect(await rows(h, sql`select 1 from information_schema.schemata where schema_name = 'drizzle'`)).toEqual([]);
    await h.migrate();
    expect(await hasTable(h, "clients")).toBe(true);
    expect(await appliedMigrations(h)).toBe(journal(MIGRATIONS_FOLDER).entries.length);
  });

  it("bases indépendantes : une écriture dans l'une n'est jamais vue dans une autre", async () => {
    const a = open("pglite:memory");
    const b = open("pglite:memory");
    await Promise.all([a.migrate(), b.migrate()]);
    await a.db.insert(appMeta).values({ key: "seulement-a", value: "1" });
    await b.db.insert(appMeta).values({ key: "seulement-b", value: "2" });
    expect((await a.db.select().from(appMeta)).map((r) => r.key)).toEqual(["seulement-a"]);
    expect((await b.db.select().from(appMeta)).map((r) => r.key)).toEqual(["seulement-b"]);
    // Une base ouverte après ces écritures repart de l'archive intacte.
    const c = open("pglite:memory");
    await c.migrate();
    expect(await c.db.select().from(appMeta)).toEqual([]);
  });

  it("sans la variable de test (dev, worker, build, production) : base en mémoire vierge comme avant", async () => {
    vi.stubEnv(PGLITE_TEST_SNAPSHOT_ENV, "");
    const h = open("pglite:memory");
    expect(await hasTable(h, "clients")).toBe(false);
    await h.migrate();
    expect(await appliedMigrations(h)).toBe(journal(MIGRATIONS_FOLDER).entries.length);
  });

  it("jamais pour une base PGlite sur disque, même avec la variable de test", async () => {
    expect(process.env[PGLITE_TEST_SNAPSHOT_ENV]).toBeTruthy();
    const dir = tmp("tevee-t34-disque-");
    const h = open(`pglite:${dir}`);
    expect(h.target).toEqual({ kind: "pglite", dataDir: dir });
    expect(await hasTable(h, "clients")).toBe(false);
  }, 60_000);

  it("archive absente ou vide : erreur claire, pas de repli silencieux sur une base vierge", () => {
    const dir = tmp("tevee-t34-archive-");
    vi.stubEnv(PGLITE_TEST_SNAPSHOT_ENV, path.join(dir, "absente.tar"));
    expect(() => createDatabase("pglite:memory")).toThrow(/Instantané PGlite des tests illisible/);
    const vide = path.join(dir, "vide.tar");
    writeFileSync(vide, "");
    vi.stubEnv(PGLITE_TEST_SNAPSHOT_ENV, vide);
    expect(() => createDatabase("pglite:memory")).toThrow(/Instantané PGlite des tests vide/);
  });

  it("migration ajoutée après l'instantané (mode surveillance) : migrate() l'applique", async () => {
    const dir = tmp("tevee-t34-migrations-");
    cpSync(MIGRATIONS_FOLDER, dir, { recursive: true });
    const j = journal(dir);
    const last = j.entries.at(-1)!;
    const tag = `${String(last.idx + 1).padStart(4, "0")}_t34_ajoutee_apres_instantane`;
    j.entries.push({ ...last, idx: last.idx + 1, when: last.when + 1000, tag });
    writeFileSync(path.join(dir, "meta", "_journal.json"), JSON.stringify(j));
    writeFileSync(path.join(dir, `${tag}.sql`), `CREATE TABLE "t34_ajout" ("id" text PRIMARY KEY NOT NULL);\n`);

    vi.stubEnv("MIGRATIONS_DIR", dir);
    vi.resetModules();
    const fresh = await import("./client");
    expect(fresh.MIGRATIONS_FOLDER).toBe(dir);
    const h = fresh.createDatabase("pglite:memory");
    handles.push(h);
    // Ouverte depuis l'archive (déjà migrée), sans la nouvelle migration…
    expect(await hasTable(h, "clients")).toBe(true);
    expect(await hasTable(h, "t34_ajout")).toBe(false);
    // …que migrate() applique quand même.
    await h.migrate();
    expect(await hasTable(h, "t34_ajout")).toBe(true);
    expect(await appliedMigrations(h)).toBe(j.entries.length);
  });
});
