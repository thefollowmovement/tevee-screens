// T169 — reprises de T120.
// (1) Mot de passe qui COMMENCE par `#` dans un .env.local sans guillemets : il
//     reste `postgres://gerant:` → refusée avec le message des caractères
//     spéciaux, partout (un seul endroit : checkDatabaseUrl). Les adresses
//     correctes de T120 restent acceptées telles quelles.
// (2) Limites écrites (docs/decisions.md, commentaire de
//     postgresCredentialsMisread) : vérifiées contre le pilote.
// (3) checkMigrationsFolder : le message suit le dossier réellement utilisé
//     (MIGRATIONS_FOLDER_FROM_ENV, calculé au chargement), pas la variable relue.
// T219 : faux refus de la règle T169 et adresse coupée au `#` encore acceptée,
//     figés comme limites ; adresses correctes de T120 lues dans
//     src/test-utils/adresses-postgres-t120.ts.
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import postgres from "postgres";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { checkAdminDatabase } from "@/server/auth/bootstrap";
import { ADRESSES_CORRECTES_T120 } from "@/test-utils/adresses-postgres-t120";
import { requirePostgresUrl } from "./backup/common";
import { createDatabase, resolveDatabaseTarget } from "./client";
import { checkDatabaseUrl, checkPersistentDatabaseUrl, DatabaseConfigError } from "./database-url";
import { migrateDatabase } from "./migrate-database";
import { describeDatabaseError } from "./migration-state";

vi.mock("@/server/db/migration-state", async (original) => ({
  ...(await original<typeof import("@/server/db/migration-state")>()),
  readPostgresMigrationState: async () => ({ status: "current" }),
}));

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  vi.resetModules();
});

const MESSAGE = /DATABASE_URL est mal lue.*caractère spécial.*Utilisez seulement des lettres et des chiffres/;
/** Morceaux d'adresse qui ne doivent jamais apparaître dans un message. */
const SECRETS = /Mdp|gerant|db\.example/;
/** Adresse déjà refusée par T120 : le nouveau refus doit donner le même texte. */
const DEJA_REFUSEE = "postgres://gerant:Mdp?42@db.example.com:5432/base";

function erreurDe(fn: () => unknown): Error {
  try {
    fn();
  } catch (error) {
    return error as Error;
  }
  throw new Error("aucune erreur levée");
}

/** Ce qui reste d'un mot de passe commençant par `#`, ligne coupée par .env.local. */
const COUPEES = ["postgres://gerant:", "postgresql://gerant:", "postgres://tevee_app:", "postgres://db.example.com:5432,gerant:"];

describe("mot de passe qui commence par # (ligne coupée) : refusée", () => {
  it.each(COUPEES)("%s : refusée, même message que T120, sans l'adresse", (url) => {
    const attendu = erreurDe(() => checkDatabaseUrl(DEJA_REFUSEE, "production")).message;
    for (const nodeEnv of ["production", "development", "test", undefined]) {
      for (const valeur of [url, `  ${url}  `, `\t${url}\r\n`]) {
        const erreur = erreurDe(() => checkDatabaseUrl(valeur, nodeEnv));
        expect(erreur).toBeInstanceOf(DatabaseConfigError);
        expect(erreur.message).toBe(attendu);
        expect(erreur.message).toMatch(MESSAGE);
        expect(erreur.message).not.toMatch(SECRETS);
      }
    }
  });

  it("le pilote cherche bien un serveur « gerant » (pas l'hôte voulu)", () => {
    for (const url of ["postgres://gerant:", "postgresql://gerant:"]) {
      expect(postgres(url, { max: 1 }).options.host).toEqual(["gerant"]);
    }
  });

  it("vraie lecture de .env.local par Node : il reste postgres://gerant:, refusée ; avec guillemets : acceptée", () => {
    const dossier = mkdtempSync(path.join(os.tmpdir(), "tevee-t169-env-"));
    try {
      const fichier = path.join(dossier, ".env.local");
      writeFileSync(
        fichier,
        "DATABASE_URL=postgres://gerant:#Mdp42@db.example.com:5432/base\n" +
          'AVEC_GUILLEMETS="postgres://gerant:#Mdp42@db.example.com:5432/base"\n',
      );
      const lu = JSON.parse(
        execFileSync(
          process.execPath,
          [`--env-file=${fichier}`, "-e", "console.log(JSON.stringify([process.env.DATABASE_URL, process.env.AVEC_GUILLEMETS]))"],
          { encoding: "utf8", env: { PATH: process.env.PATH, NODE_ENV: "development" } },
        ),
      ) as [string, string];
      expect(lu[0]).toBe("postgres://gerant:");
      expect(() => checkDatabaseUrl(lu[0], "production")).toThrow(MESSAGE);
      expect(checkDatabaseUrl(lu[1], "production")).toBe("postgres://gerant:#Mdp42@db.example.com:5432/base");
    } finally {
      rmSync(dossier, { recursive: true, force: true });
    }
  });
});

describe("tous les points d'entrée refusent postgres://gerant: (même règle, checkDatabaseUrl)", () => {
  const URL_COUPEE = "postgres://gerant:";

  it("worker et scripts (resolveDatabaseTarget, createDatabase)", () => {
    expect(() => resolveDatabaseTarget(URL_COUPEE, "production")).toThrow(MESSAGE);
    expect(() => resolveDatabaseTarget(URL_COUPEE, "development")).toThrow(MESSAGE);
    vi.stubEnv("NODE_ENV", "production");
    expect(() => createDatabase(URL_COUPEE)).toThrow(MESSAGE);
  });

  it("db:migrate (migrateDatabase, checkPersistentDatabaseUrl)", async () => {
    await expect(migrateDatabase(URL_COUPEE)).rejects.toThrow(MESSAGE);
    expect(() => checkPersistentDatabaseUrl(URL_COUPEE, "development")).toThrow(MESSAGE);
    const erreur = await migrateDatabase(URL_COUPEE).catch((e: unknown) => e);
    expect(describeDatabaseError(erreur)).toMatch(MESSAGE);
    expect(describeDatabaseError(erreur)).not.toMatch(SECRETS);
  });

  it("create-admin (checkAdminDatabase), sans connexion", async () => {
    await expect(checkAdminDatabase(URL_COUPEE, { forcePostgres: true })).rejects.toThrow(MESSAGE);
  });

  it("backup et restore (requirePostgresUrl)", () => {
    expect(() => requirePostgresUrl(URL_COUPEE, "sauvegarde")).toThrow(MESSAGE);
    expect(() => requirePostgresUrl("postgresql://gerant:", "restauration")).toThrow(MESSAGE);
  });

  it("démarrage de l'app (instrumentation) : arrêt avec le message, sans l'adresse", async () => {
    vi.stubEnv("NEXT_RUNTIME", "nodejs");
    vi.stubEnv("NEXT_PHASE", "phase-production-server");
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("BETTER_AUTH_SECRET", "s".repeat(32));
    vi.stubEnv("BETTER_AUTH_URL", "https://ecrans.example.com");
    vi.stubEnv("TRUSTED_PROXY_HOPS", "1");
    vi.stubEnv("XIBO_CLIENT_SECRET", "");
    vi.stubEnv("DATABASE_URL", URL_COUPEE);
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const exit = vi.fn();
    const { register } = await import("@/instrumentation");
    await register(exit);
    expect(exit).toHaveBeenCalledWith(1);
    const errors = error.mock.calls.map((c) => String(c[0])).join("\n");
    expect(errors).toMatch(/le serveur ne démarre pas\u00a0: DATABASE_URL est mal lue/);
    expect(errors).not.toMatch(SECRETS);
  });
});

describe("adresses correctes déjà testées par T120 : toujours acceptées telles quelles", () => {
  // ACCEPTEES (database-url.t120.test.ts) et CORRECTES (database-url.t120.qa.test.ts) :
  // liste partagée depuis T219 (src/test-utils/adresses-postgres-t120.ts), plus de copie à la main.
  const CORRECTES_T120 = ADRESSES_CORRECTES_T120;

  it.each(CORRECTES_T120)("%s", (url) => {
    for (const nodeEnv of ["production", "development", "test", undefined]) {
      expect(checkDatabaseUrl(url, nodeEnv)).toBe(url);
      expect(checkDatabaseUrl(`  ${url}\n`, nodeEnv)).toBe(url);
    }
  });

  it("avec un /, un ? ou un @ après ://, même finie par « : » : la nouvelle règle ne s'applique pas", () => {
    for (const url of [
      "postgres://gerant:Mdp42@db.example.com:",
      "postgres://gerant@db.example.com:",
      "postgres://db.example.com/base:",
      "postgres://db.example.com?application_name=a:",
    ]) {
      expect(checkDatabaseUrl(url, "production")).toBe(url);
    }
  });
});

describe("limites écrites (decisions.md, T169) : acceptées, mais mal lues par le pilote", () => {
  const hote = (url: string) => postgres(url, { max: 1 }).options.host;
  const ENCORE_ACCEPTEES: [string, string, string[]][] = [
    ["/ dans l'utilisateur, sans mot de passe", "postgres://ger/ant@db.example.com/base", ["ger"]],
    ["? dans l'utilisateur, sans mot de passe", "postgres://ger?ant@db.example.com/base", ["ger"]],
    ["/ dans l'utilisateur avant un #, ligne coupée", "postgres://ger/ant:ab", ["ger"]],
    ["? dans l'utilisateur avant un #, ligne coupée", "postgres://ger?ant:ab", ["ger"]],
    ["/ au début du mot de passe avant un #", "postgres://gerant:/ab", ["gerant"]],
    ["? au début du mot de passe avant un #", "postgres://gerant:?ab", ["gerant"]],
    ["/ après des chiffres avant un #", "postgres://gerant:12/ab", ["gerant"]],
    [": dans le mot de passe avant un #", "postgres://gerant:a:b", ["gerant:a:b"]],
  ];

  it.each(ENCORE_ACCEPTEES)("%s : acceptée, le pilote cherche un autre serveur", (_, url, lu) => {
    expect(checkDatabaseUrl(url, "production")).toBe(url);
    expect(hote(url)).toEqual(lu);
  });

  it.each(["postgres://gerant:ab/cd", "postgres://gerant:ab?cd"])("%s (lettre avant / ou ?) : refusée, comme avant", (url) => {
    expect(() => checkDatabaseUrl(url, "production")).toThrow(MESSAGE);
  });

  it("refusée à tort, forme sans usage : postgres://localhost:", () => {
    expect(() => checkDatabaseUrl("postgres://localhost:", "production")).toThrow(MESSAGE);
  });
});

describe("T219 : limites précisées (decisions.md, commentaire de postgresCredentialsMisread)", () => {
  const lu = (url: string) => {
    const { host, user, pass, database } = postgres(url, { max: 1 }).options;
    return { host, user, pass, database };
  };

  // Règle T169 : une adresse réduite à un ou plusieurs hôtes, sans `/`, `?` ni
  // `@`, qui se termine par `:` est refusée (message des caractères spéciaux),
  // même quand le pilote la lit bien (hôte voulu, port par défaut).
  const FAUX_REFUS: [string, string[]][] = [
    ["postgres://127.0.0.1:", ["127.0.0.1"]],
    ["postgres://[::1]:", ["::1"]],
    ["postgres://h1:5432,h2:", ["h1", "h2"]],
    ["postgres://:", ["localhost"]],
    ["postgres://%2Fvar%2Frun%2Fpostgresql:", ["/var/run/postgresql"]],
  ];

  it.each(FAUX_REFUS)("refusée à tort (limite) : %s, que le pilote lit bien", (url, hotes) => {
    expect(lu(url).host).toEqual(hotes);
    const attendu = erreurDe(() => checkDatabaseUrl(DEJA_REFUSEE, "production")).message;
    const erreur = erreurDe(() => checkDatabaseUrl(url, "production"));
    expect(erreur).toBeInstanceOf(DatabaseConfigError);
    expect(erreur.message).toBe(attendu);
  });

  it("@ avant un # dans le mot de passe, ligne coupée au # : postgres://gerant:a@b acceptée, le pilote cherche le serveur « b »", () => {
    const complete = "postgres://gerant:a@b#c@h/base";
    // Entière (guillemets dans .env.local) : lue comme voulu, acceptée.
    expect(lu(complete)).toEqual({ host: ["h"], user: "gerant", pass: "a@b#c", database: "base" });
    expect(checkDatabaseUrl(complete, "production")).toBe(complete);
    // Coupée au # par une vraie lecture de .env.local par Node.
    const dossier = mkdtempSync(path.join(os.tmpdir(), "tevee-t219-env-"));
    try {
      const fichier = path.join(dossier, ".env.local");
      writeFileSync(fichier, `DATABASE_URL=${complete}\n`);
      const coupee = execFileSync(process.execPath, [`--env-file=${fichier}`, "-e", "process.stdout.write(process.env.DATABASE_URL)"], {
        encoding: "utf8",
        env: { PATH: process.env.PATH, NODE_ENV: "development" },
      });
      expect(coupee).toBe("postgres://gerant:a@b");
      // Limite : acceptée (un @ reste avant le premier / ou ?), mais mal lue.
      expect(checkDatabaseUrl(coupee, "production")).toBe(coupee);
      expect(lu(coupee)).toMatchObject({ host: ["b"], user: "gerant", pass: "a" });
    } finally {
      rmSync(dossier, { recursive: true, force: true });
    }
  });

  // `#` au DÉBUT de l'utilisateur (`postgres://#gerant:…` coupé en
  // `postgres://`, accepté, le pilote se rabat sur localhost) : déjà figé par
  // installation-reprises.t169.qa.test.ts (« non vue (hors T169) »).
});

describe("checkMigrationsFolder : le message suit le dossier réellement utilisé", () => {
  const AVEC_MIGRATIONS_DIR = /Dossier des migrations introuvable.*MIGRATIONS_DIR.*à laisser vide en général.*Rien n'a été modifié/;
  const SANS_MIGRATIONS_DIR = /Dossier des migrations introuvable.*Réinstallez.*MIGRATIONS_DIR \(à laisser vide en général\)/;
  let dossier: string;
  beforeEach(() => {
    dossier = mkdtempSync(path.join(os.tmpdir(), "tevee-t169-migr-"));
  });
  afterEach(() => {
    rmSync(dossier, { recursive: true, force: true });
  });

  async function charger(migrationsDir: string) {
    vi.stubEnv("MIGRATIONS_DIR", migrationsDir);
    vi.resetModules();
    const client = await import("./client");
    const migrate = await import("./migrate-database");
    return { client, migrate };
  }

  it("chargé AVEC MIGRATIONS_DIR (dossier absent), variable vidée ensuite : toujours le message MIGRATIONS_DIR", async () => {
    const absent = path.join(dossier, "absent");
    const { client, migrate } = await charger(absent);
    expect(client.MIGRATIONS_FOLDER).toBe(absent);
    expect(client.MIGRATIONS_FOLDER_FROM_ENV).toBe(true);
    vi.stubEnv("MIGRATIONS_DIR", "");
    // Module rechargé (resetModules) : classe comparée par son nom.
    const erreur = erreurDe(() => migrate.checkMigrationsFolder());
    expect(erreur.name).toBe("DatabaseConfigError");
    expect(erreur.message).toMatch(AVEC_MIGRATIONS_DIR);
    expect(erreur.message).not.toMatch(/Réinstallez/);
    expect(erreur.message).not.toContain(dossier);
  });

  it("chargé SANS MIGRATIONS_DIR, variable posée ensuite : dossier de l'application, message « réinstallez »", async () => {
    const { client, migrate } = await charger("  ");
    expect(client.MIGRATIONS_FOLDER_FROM_ENV).toBe(false);
    const dossierApp = client.MIGRATIONS_FOLDER;
    vi.stubEnv("MIGRATIONS_DIR", path.join(dossier, "absent"));
    // Le dossier utilisé est resté celui de l'application : rien à dire.
    expect(() => migrate.checkMigrationsFolder()).not.toThrow();
    expect(client.MIGRATIONS_FOLDER).toBe(dossierApp);
    // Même valeur par défaut pour « custom » : le message ne parle pas d'un MIGRATIONS_DIR réglé.
    const erreur = erreurDe(() => migrate.checkMigrationsFolder(path.join(dossier, "drizzle")));
    expect(erreur.message).toMatch(SANS_MIGRATIONS_DIR);
    expect(erreur.message).not.toMatch(/Videz MIGRATIONS_DIR/);
  });

  it("paramètre custom explicite : inchangé (true → MIGRATIONS_DIR, false → réinstaller)", async () => {
    const { migrate } = await charger("");
    expect(() => migrate.checkMigrationsFolder(path.join(dossier, "absent"), true)).toThrow(AVEC_MIGRATIONS_DIR);
    expect(() => migrate.checkMigrationsFolder(path.join(dossier, "absent"), false)).toThrow(SANS_MIGRATIONS_DIR);
  });
});
