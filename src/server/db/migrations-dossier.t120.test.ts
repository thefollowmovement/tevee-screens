// T120 — `npm run db:migrate` vérifie le dossier des migrations (et son
// journal meta/_journal.json) AVANT d'ouvrir la base : message clair qui nomme
// MIGRATIONS_DIR, sans chemin ni adresse, code 1, rien d'écrit.
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MIGRATIONS_FOLDER } from "./client";
import { DatabaseConfigError } from "./database-url";
import { checkMigrationsFolder } from "./migrate-database";
import { EXPECTED_MIGRATIONS } from "./migration-state";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const TIMEOUT = 180_000;
const AVEC_MIGRATIONS_DIR = /Dossier des migrations introuvable.*MIGRATIONS_DIR.*à laisser vide en général.*Rien n'a été modifié/;
const SANS_MIGRATIONS_DIR = /Dossier des migrations introuvable.*Réinstallez.*MIGRATIONS_DIR \(à laisser vide en général\)/;

let dossier: string;
beforeEach(() => {
  dossier = mkdtempSync(path.join(os.tmpdir(), "tevee-t120-migr-"));
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.resetModules();
  rmSync(dossier, { recursive: true, force: true });
});

function erreurDe(fn: () => unknown): Error {
  try {
    fn();
  } catch (error) {
    return error as Error;
  }
  throw new Error("aucune erreur levée");
}

/** Le message ne cite ni le chemin du dossier, ni celui du dossier de test. */
function sansChemin(message: string) {
  expect(message).not.toContain(dossier);
  expect(message).not.toContain(os.tmpdir());
  expect(message).not.toContain("tevee-t120");
}

describe("checkMigrationsFolder", () => {
  it("dossier normal (celui de l'application) : rien à dire", () => {
    expect(() => checkMigrationsFolder(MIGRATIONS_FOLDER, false)).not.toThrow();
    expect(() => checkMigrationsFolder(MIGRATIONS_FOLDER, true)).not.toThrow();
  });

  it("dossier normal recopié ailleurs (MIGRATIONS_DIR) : rien à dire", () => {
    mkdirSync(path.join(dossier, "migrations", "meta"), { recursive: true });
    writeFileSync(path.join(dossier, "migrations", "meta", "_journal.json"), JSON.stringify({ entries: [] }));
    expect(() => checkMigrationsFolder(path.join(dossier, "migrations"), true)).not.toThrow();
  });

  it.each([
    ["dossier absent", () => path.join(dossier, "absent")],
    ["dossier vide (sans journal)", () => dossier],
    ["dossier meta sans journal", () => (mkdirSync(path.join(dossier, "meta")), dossier)],
    ["journal qui est un dossier", () => (mkdirSync(path.join(dossier, "meta", "_journal.json"), { recursive: true }), dossier)],
    ["un fichier au lieu d'un dossier", () => (writeFileSync(path.join(dossier, "fichier"), "x"), path.join(dossier, "fichier"))],
  ])("%s, réglé par MIGRATIONS_DIR : message qui nomme MIGRATIONS_DIR, sans chemin", (_, preparer) => {
    const erreur = erreurDe(() => checkMigrationsFolder(preparer(), true));
    expect(erreur).toBeInstanceOf(DatabaseConfigError);
    expect(erreur.message).toMatch(AVEC_MIGRATIONS_DIR);
    sansChemin(erreur.message);
  });

  it("dossier de l'application absent (MIGRATIONS_DIR vide) : réinstaller le code", () => {
    const erreur = erreurDe(() => checkMigrationsFolder(path.join(dossier, "drizzle"), false));
    expect(erreur).toBeInstanceOf(DatabaseConfigError);
    expect(erreur.message).toMatch(SANS_MIGRATIONS_DIR);
    sansChemin(erreur.message);
  });

  it("par défaut : le dossier et la variable lus comme MIGRATIONS_FOLDER", async () => {
    vi.stubEnv("MIGRATIONS_DIR", path.join(dossier, "absent"));
    vi.resetModules();
    const frais = await import("./migrate-database");
    expect(() => frais.checkMigrationsFolder()).toThrow(AVEC_MIGRATIONS_DIR);
    vi.stubEnv("MIGRATIONS_DIR", "   ");
    vi.resetModules();
    const parDefaut = await import("./migrate-database");
    expect(() => parDefaut.checkMigrationsFolder()).not.toThrow();
  });
});

describe("migrateDatabase : vérifié avant d'ouvrir la base", () => {
  async function avecDossier(migrations: string) {
    vi.stubEnv("MIGRATIONS_DIR", migrations);
    vi.resetModules();
    return (await import("./migrate-database")).migrateDatabase;
  }

  it.each([
    ["absent", () => path.join(dossier, "absent")],
    ["sans journal", () => (mkdirSync(path.join(dossier, "vide")), path.join(dossier, "vide"))],
  ])("PGlite, dossier %s : refus clair, la base n'est même pas créée", async (_, preparer) => {
    const migrate = await avecDossier(preparer());
    const base = path.join(dossier, "sous", "base");
    const p = migrate(`pglite:${base}`);
    // Module rechargé (resetModules) : classe comparée par son nom.
    await expect(p).rejects.toMatchObject({ name: "DatabaseConfigError" });
    await expect(p).rejects.toThrow(AVEC_MIGRATIONS_DIR);
    expect(existsSync(base)).toBe(false);
    expect(existsSync(path.join(dossier, "sous"))).toBe(false);
  });

  it("PostgreSQL, dossier absent : refus avant toute connexion (pas « ne répond pas »)", async () => {
    const migrate = await avecDossier(path.join(dossier, "absent"));
    // Port 1 : personne n'écoute ; une tentative de connexion donnerait ECONNREFUSED.
    const p = migrate("postgres://gerant_base:Mdp-Factice@127.0.0.1:1/b");
    // Module rechargé (resetModules) : classe comparée par son nom.
    await expect(p).rejects.toMatchObject({ name: "DatabaseConfigError" });
    await expect(p).rejects.toThrow(AVEC_MIGRATIONS_DIR);
  });

  it("adresse refusée avant le dossier : les messages de DATABASE_URL restent prioritaires", async () => {
    const migrate = await avecDossier(path.join(dossier, "absent"));
    await expect(migrate("pglite:memory")).rejects.toThrow(/base en mémoire/);
    await expect(migrate("postgres://gerant:Mdp?42@db.example.com/base")).rejects.toThrow(/DATABASE_URL est mal lue/);
  });
});

describe("npm run db:migrate (vraie commande, .env.local)", () => {
  const SECRETS = /Mdp|gerant|db\.example|127\.0\.0\.1|tevee-t120/;
  const scripts = (JSON.parse(readFileSync(path.join(ROOT, "package.json"), "utf8")) as { scripts: Record<string, string> }).scripts;

  function lancer(envLocal: string) {
    writeFileSync(path.join(dossier, ".env.local"), envLocal);
    const [programme, ...options] = scripts["db:migrate"]!.split(" ");
    expect(programme).toBe("tsx");
    const env: NodeJS.ProcessEnv = { ...process.env, NODE_ENV: "development" };
    delete env.DATABASE_URL;
    delete env.MIGRATIONS_DIR;
    const r = spawnSync(
      path.join(ROOT, "node_modules/.bin/tsx"),
      ["--tsconfig", path.join(ROOT, "tsconfig.json"), ...options.map((o) => (o.startsWith("scripts/") ? path.join(ROOT, o) : o))],
      { cwd: dossier, env, encoding: "utf8", timeout: TIMEOUT },
    );
    return { code: r.status, out: `${r.stdout}\n${r.stderr}` };
  }

  it("MIGRATIONS_DIR vers un dossier absent : code 1, message clair, base non créée ; vidé : migrations appliquées", () => {
    const base = path.join(dossier, "base");
    const absent = lancer(`DATABASE_URL=pglite:${base}\nMIGRATIONS_DIR=${path.join(dossier, "absent")}\n`);
    expect(absent.code).toBe(1);
    expect(absent.out).toMatch(/Échec\u00a0: Dossier des migrations introuvable.*MIGRATIONS_DIR/);
    expect(absent.out).not.toMatch(/erreur inattendue|Rien n'a été enregistré/);
    expect(absent.out).not.toMatch(SECRETS);
    expect(existsSync(base)).toBe(false);

    const normal = lancer(`DATABASE_URL=pglite:${base}\nMIGRATIONS_DIR=\n`);
    expect(normal.out).toContain(`Base mise à jour\u00a0: ${EXPECTED_MIGRATIONS.length} migrations appliquées.`);
    expect(normal.code).toBe(0);
  }, TIMEOUT);

  it("mot de passe avec # sans guillemets : code 1, piste des caractères spéciaux, sans l'adresse", () => {
    const { code, out } = lancer("DATABASE_URL=postgres://gerant:Mdp#42@db.example.com:5432/base\n");
    expect(code).toBe(1);
    expect(out).toMatch(/Échec\u00a0: DATABASE_URL est mal lue.*Utilisez seulement des lettres et des chiffres/);
    expect(out).not.toMatch(SECRETS);
  }, TIMEOUT);
});
