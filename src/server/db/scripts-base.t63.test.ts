// T63 : les vraies commandes `db:migrate` et `create-admin`, lancées comme dans
// package.json, depuis un dossier qui contient un `.env.local`.
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { sql } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { MIGRATION_QUI_NE_SE_REJOUE_PAS } from "@/test-utils/migrations";
import { createDatabase } from "./client";
import { migrateDatabase } from "./migrate-database";
import { EXPECTED_MIGRATIONS } from "./migration-state";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const TIMEOUT = 180_000;
const SECRETS = /Mdp-Factice|gerant_base|hote\.example|127\.0\.0\.1/;
const scripts = (JSON.parse(readFileSync(path.join(ROOT, "package.json"), "utf8")) as { scripts: Record<string, string> }).scripts;

let dossier: string;
beforeEach(() => {
  dossier = mkdtempSync(path.join(os.tmpdir(), "tevee-t63-scripts-"));
});
afterEach(() => {
  rmSync(dossier, { recursive: true, force: true });
});

/** Lance le script npm tel qu'écrit dans package.json, avec le `.env.local` du dossier de test. */
function lancer(nom: "db:migrate" | "create-admin", databaseUrl: string | null, args: string[] = [], input = "") {
  if (databaseUrl !== null) writeFileSync(path.join(dossier, ".env.local"), `DATABASE_URL=${databaseUrl}\n`);
  const [programme, ...options] = scripts[nom]!.split(" ");
  expect(programme).toBe("tsx");
  const env: NodeJS.ProcessEnv = { ...process.env, NODE_ENV: "development" };
  delete env.DATABASE_URL;
  const r = spawnSync(
    path.join(ROOT, "node_modules/.bin/tsx"),
    ["--tsconfig", path.join(ROOT, "tsconfig.json"), ...options.map((o) => (o.startsWith("scripts/") ? path.join(ROOT, o) : o)), ...args],
    { cwd: dossier, env, input, encoding: "utf8", timeout: TIMEOUT },
  );
  return { code: r.status, out: `${r.stdout}\n${r.stderr}` };
}

describe("npm run db:migrate", () => {
  it("lit .env.local ; base vide → appliquées, relancé → déjà à jour", () => {
    const url = `pglite:${path.join(dossier, "base")}`;
    const premier = lancer("db:migrate", url);
    expect(premier.out).toContain(`Base mise à jour\u00a0: ${EXPECTED_MIGRATIONS.length} migrations appliquées.`);
    expect(premier.code).toBe(0);
    const second = lancer("db:migrate", url);
    expect(second.out).toContain("La base est déjà à jour.");
    expect(second.code).toBe(0);
  }, TIMEOUT);

  it("sans adresse, ou en mémoire : refus, code 1", () => {
    const absente = lancer("db:migrate", null);
    expect(absente.code).toBe(1);
    expect(absente.out).toMatch(/DATABASE_URL manquant/);
    const memoire = lancer("db:migrate", "pglite:memory");
    expect(memoire.code).toBe(1);
    expect(memoire.out).toMatch(/base en mémoire/);
  }, TIMEOUT);

  it("une migration échoue : code 1, la commande dit que rien n'a été enregistré", async () => {
    const url = `pglite:${path.join(dossier, "base")}`;
    await migrateDatabase(url);
    // 0025 et les suivantes sont en place mais plus enregistrées : rejouer 0025 échoue (colonne déjà là).
    const handle = createDatabase(url);
    await handle.db.execute(sql.raw(`delete from drizzle.__drizzle_migrations where created_at >= ${MIGRATION_QUI_NE_SE_REJOUE_PAS.date}`));
    await handle.close();
    const { code, out } = lancer("db:migrate", url);
    expect(code).toBe(1);
    // « Existe déjà » : 42P07 (table ou index), 42701 (colonne) ou 42710 (autre objet, ex. type), selon ce qu'ajoute la migration rejouée.
    expect(out).toMatch(/Échec\u00a0: erreur inattendue de la base de données \(code (42P07|42701|42710)\)/);
    expect(out).toContain("Rien n'a été enregistré");
  }, TIMEOUT);

  it("base injoignable : message clair sans l'adresse, code 1", () => {
    const { code, out } = lancer("db:migrate", "postgres://gerant_base:Mdp-Factice@127.0.0.1:1/b");
    expect(code).toBe(1);
    expect(out).toMatch(/ne répond pas/);
    expect(out).not.toMatch(SECRETS);
  }, TIMEOUT);
});

describe("npm run create-admin", () => {
  it.each([
    ["en mémoire", "pglite:memory", [], /base en mémoire/],
    ["absente", null, [], /DATABASE_URL manquant/],
    ["PostgreSQL injoignable", "postgres://gerant_base:Mdp-Factice@127.0.0.1:1/b", ["--force-postgres"], /ne répond pas/],
  ] as const)("base %s : refusée avant toute question, sans l'adresse", (_nom, url, args, attendu) => {
    const { code, out } = lancer("create-admin", url, [...args], "a@tevee.example.com\nmot-de-passe-solide-2026\nmot-de-passe-solide-2026\n");
    expect(code).toBe(1);
    expect(out).toMatch(attendu);
    expect(out).not.toMatch(/E-mail de l'admin|Mot de passe \(/);
    expect(out).not.toMatch(SECRETS);
  }, TIMEOUT);

  it("base sur disque donnée par .env.local : admin créé", () => {
    const { code, out } = lancer("create-admin", `pglite:${path.join(dossier, "base")}`, ["--email", "a@tevee.example.com", "--password", "mot-de-passe-solide-2026"]);
    expect(out).toContain("Compte admin créé pour a@tevee.example.com.");
    expect(code).toBe(0);
  }, TIMEOUT);
});
