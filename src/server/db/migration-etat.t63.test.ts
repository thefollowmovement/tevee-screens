// T63 : mise à jour de la base (`npm run db:migrate`) et état des migrations,
// comparé comme Drizzle. PGlite sur disque ou en mémoire ; les cas sur un vrai
// PostgreSQL ne tournent qu'avec TEST_POSTGRES_URL (une base vide et jetable).
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { sql } from "drizzle-orm";
import { readMigrationFiles } from "drizzle-orm/migrator";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WORKER_LOCK_KEY } from "@/worker/lock";
import { createDatabase, MIGRATIONS_FOLDER, type DatabaseHandle } from "./client";
import { DatabaseConfigError } from "./database-url";
import { migrateDatabase, MIGRATION_LOCK_KEY } from "./migrate-database";
import {
  compareMigrations,
  describeDatabaseError,
  EXPECTED_MIGRATIONS,
  isDatabaseUnreachable,
  lateDatabaseMessage,
  readMigrationState,
  readPostgresMigrationState,
  type QueryRows,
} from "./migration-state";

const TOTAL = EXPECTED_MIGRATIONS.length;
const DERNIERE = EXPECTED_MIGRATIONS[TOTAL - 1]!;

const dossiers: string[] = [];
const bases: DatabaseHandle[] = [];
afterEach(async () => {
  for (const b of bases.splice(0)) await b.close();
  for (const d of dossiers.splice(0)) rmSync(d, { recursive: true, force: true });
  vi.unstubAllEnvs();
});

function requeteur(handle: DatabaseHandle): QueryRows {
  return async (text) => ((await handle.db.execute(sql.raw(text))) as unknown as { rows: Record<string, unknown>[] }).rows;
}

describe("migrations attendues", () => {
  it("le journal importé dans le code est celui que Drizzle lit sur le disque", () => {
    expect(EXPECTED_MIGRATIONS).toEqual(readMigrationFiles({ migrationsFolder: MIGRATIONS_FOLDER }).map((m) => m.folderMillis));
    expect(TOTAL).toBeGreaterThanOrEqual(20);
  });

  it("les dates du journal sont strictement croissantes (sinon Drizzle sauterait une migration)", () => {
    expect([...EXPECTED_MIGRATIONS]).toEqual([...new Set(EXPECTED_MIGRATIONS)].sort((a, b) => a - b));
  });

  it("le module chargé au démarrage de l'app n'importe pas server-only et ne lit pas le disque", () => {
    const source = readFileSync(path.join(__dirname, "migration-state.ts"), "utf8");
    expect(source).not.toMatch(/import "server-only"|node:fs/);
  });
});

describe("comparaison", () => {
  it.each([
    ["base vide", null, { status: "late", missing: 3 }],
    ["en retard de 2", 100, { status: "late", missing: 2 }],
    ["entre deux migrations connues", 250, { status: "late", missing: 1 }],
    ["à jour", 300, { status: "current" }],
    ["plus récente", 301, { status: "newer" }],
  ])("%s", (_nom, derniere, attendu) => {
    expect(compareMigrations(derniere, [100, 200, 300])).toEqual(attendu);
  });

  it("sur une vraie base : table absente, vide, en retard, à jour, plus récente — sans rien y écrire", async () => {
    const handle = createDatabase("pglite:memory", { vierge: true });
    bases.push(handle);
    const query = requeteur(handle);
    expect(await readMigrationState(query)).toEqual({ status: "late", missing: TOTAL });
    expect(await query("select 1 from pg_namespace where nspname = 'drizzle'")).toHaveLength(0);
    await handle.migrate();
    expect(await readMigrationState(query)).toEqual({ status: "current" });
    await query(`delete from drizzle.__drizzle_migrations where created_at = ${DERNIERE}`);
    expect(await readMigrationState(query)).toEqual({ status: "late", missing: 1 });
    await query(`insert into drizzle.__drizzle_migrations (hash, created_at) values ('x', ${DERNIERE + 1})`);
    expect(await readMigrationState(query)).toEqual({ status: "newer" });
    await query("delete from drizzle.__drizzle_migrations");
    expect(await readMigrationState(query)).toEqual({ status: "late", missing: TOTAL });
  }, 60_000);
});

describe("migrateDatabase", () => {
  it("PGlite sur disque : base vide → toutes appliquées ; relancé → déjà à jour", async () => {
    const dossier = mkdtempSync(path.join(os.tmpdir(), "tevee-t63-"));
    dossiers.push(dossier);
    const url = `pglite:${path.join(dossier, "sous", "base")}`;
    expect(await migrateDatabase(url)).toEqual({ status: "applied", count: TOTAL });
    expect(await migrateDatabase(url)).toEqual({ status: "current" });
  }, 60_000);

  it.each([undefined, "", "  ", "pglite:", "pglite:memory", "pglite:memory://x"])("base en mémoire ou absente (%j) : refusée", async (url) => {
    const p = migrateDatabase(url);
    await expect(p).rejects.toBeInstanceOf(DatabaseConfigError);
    await expect(p).rejects.toThrow(/DATABASE_URL (manquant|désigne une base en mémoire).*\.env\.local/);
  });

  it("dossier des migrations plus ancien que le code : erreur claire, jamais un faux « à jour »", async () => {
    const dossier = mkdtempSync(path.join(os.tmpdir(), "tevee-t63-"));
    dossiers.push(dossier);
    const vide = path.join(dossier, "migrations");
    const { mkdirSync, writeFileSync } = await import("node:fs");
    mkdirSync(path.join(vide, "meta"), { recursive: true });
    writeFileSync(path.join(vide, "meta", "_journal.json"), JSON.stringify({ entries: [] }));
    vi.stubEnv("MIGRATIONS_DIR", vide);
    vi.resetModules();
    const { migrateDatabase: avecAncienDossier } = await import("./migrate-database");
    await expect(avecAncienDossier(`pglite:${path.join(dossier, "base")}`)).rejects.toThrow(/MIGRATIONS_DIR/);
  }, 60_000);

  it("verrou différent de celui du worker", () => {
    expect(MIGRATION_LOCK_KEY).not.toBe(WORKER_LOCK_KEY);
  });
});

describe("messages d'erreur : jamais l'adresse, l'utilisateur ni le mot de passe", () => {
  const SECRETS = /Mdp-Factice|gerant_base|hote\.example/;
  const erreur = (code: string | undefined, cause?: unknown) =>
    Object.assign(new Error("password Mdp-Factice for user gerant_base at hote.example.com", { cause }), code ? { code } : {});

  it.each([
    ["ECONNREFUSED", /ne répond pas/],
    ["57P03", /ne répond pas/],
    ["ENOTFOUND", /introuvable.*caractères spéciaux/],
    ["ENOENT", /un fichier nécessaire est introuvable/],
    ["28P01", /mot de passe/],
    ["3D000", /n'existe pas/],
    ["42501", /droits insuffisants/],
    ["ERR_INVALID_URL", /mal écrite/],
    ["XX000", /erreur inattendue.*XX000/],
    [undefined, /erreur inattendue/],
  ])("code %s", (code, attendu) => {
    expect(describeDatabaseError(erreur(code))).toMatch(attendu);
    expect(describeDatabaseError(erreur(code))).not.toMatch(SECRETS);
  });

  it("code lu dans la cause (erreur enveloppée par Drizzle) ; valeur inconnue sans plantage", () => {
    expect(describeDatabaseError(erreur(undefined, erreur("3D000")))).toMatch(/n'existe pas/);
    expect(isDatabaseUnreachable(erreur(undefined, erreur("ECONNREFUSED")))).toBe(true);
    expect(isDatabaseUnreachable(erreur("28P01"))).toBe(false);
    for (const valeur of [null, undefined, "Mdp-Factice", erreur("Mdp-Factice hote")]) {
      expect(describeDatabaseError(valeur)).not.toMatch(SECRETS);
    }
  });

  it("ENOENT : socket de PostgreSQL absente = injoignable ; fichier absent = non", () => {
    expect(isDatabaseUnreachable(Object.assign(erreur("ENOENT"), { syscall: "connect" }))).toBe(true);
    expect(isDatabaseUnreachable(Object.assign(erreur("ENOENT"), { syscall: "open" }))).toBe(false);
    expect(isDatabaseUnreachable(erreur("ENOTFOUND"))).toBe(true);
  });

  it("base injoignable : erreur reconnue comme telle", async () => {
    const e = await readPostgresMigrationState("postgres://gerant_base:Mdp-Factice@127.0.0.1:1/b", 3000).catch((x: unknown) => x);
    expect(isDatabaseUnreachable(e)).toBe(true);
  });

  it("le message de retard dit quoi faire, au singulier et au pluriel", () => {
    expect(lateDatabaseMessage(1)).toMatch(/1 mise à jour n'a pas été.*npm run db:migrate/);
    expect(lateDatabaseMessage(3)).toMatch(/3 mises à jour n'ont pas été/);
  });
});

// Vrai PostgreSQL (facultatif) : TEST_POSTGRES_URL=postgres://… (base vide, son utilisateur propriétaire).
const url = process.env.TEST_POSTGRES_URL;
describe.skipIf(!url)("vrai PostgreSQL (TEST_POSTGRES_URL)", () => {
  it("deux lancements en même temps : un seul applique, l'autre attend puis trouve la base à jour", async () => {
    expect((await readPostgresMigrationState(url!)).status).toBe("late");
    const resultats = await Promise.all([migrateDatabase(url), migrateDatabase(url)]);
    expect(resultats.map((r) => r.status).sort()).toEqual(["applied", "current"]);
    expect(await migrateDatabase(url)).toEqual({ status: "current" });
    expect(await readPostgresMigrationState(url!)).toEqual({ status: "current" });
  }, 60_000);
});
