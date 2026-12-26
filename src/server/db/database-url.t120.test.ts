// T120 — DATABASE_URL dont l'utilisateur ou le mot de passe contient un
// caractère spécial (# ? /) : refusée avec la piste « lettres et chiffres »
// quand elle est TOUJOURS mal lue ; les adresses correctes restent acceptées
// exactement comme avant. Jamais l'adresse ni le mot de passe dans le message.
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import postgres from "postgres";
import { afterEach, describe, expect, it, vi } from "vitest";
import { checkAdminDatabase } from "@/server/auth/bootstrap";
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
});

const MESSAGE = /DATABASE_URL est mal lue.*caractère spécial.*Utilisez seulement des lettres et des chiffres/;
/** Morceaux d'adresse qui ne doivent jamais apparaître dans un message. */
const SECRETS = /Mdp|gerant|ger\/|ger\?|db\.example|ab[#?/]/;

function erreurDe(fn: () => unknown): Error {
  try {
    fn();
  } catch (error) {
    return error as Error;
  }
  throw new Error("aucune erreur levée");
}

/** Adresses toujours mal lues par le pilote : refusées. */
const REFUSEES: [string, string][] = [
  ["? dans le mot de passe", "postgres://gerant:Mdp?42@db.example.com:5432/base"],
  ["/ dans le mot de passe", "postgres://gerant:Mdp/42@db.example.com:5432/base"],
  ["? dans le mot de passe, postgresql://", "postgresql://gerant:Mdp?42@db.example.com/base"],
  ["/ dans le mot de passe, sans base", "postgres://gerant:Mdp/42@db.example.com"],
  ["mot de passe qui commence par des chiffres puis ?", "postgres://gerant:1234?Mdp@db.example.com:5432/base"],
  ["mot de passe qui commence par des chiffres puis /", "postgres://gerant:1234/Mdp@db.example.com:5432/base"],
  ["? dans l'utilisateur", "postgres://ger?ant:Mdp42@db.example.com:5432/base"],
  ["/ dans l'utilisateur", "postgres://ger/ant:Mdp42@db.example.com:5432/base"],
  ["# dans le mot de passe, coupé par .env.local", "postgres://gerant:Mdp"],
  ["# dans le mot de passe, coupé, plusieurs hôtes", "postgres://db.example.com:5432,gerant:Mdp"],
  ["# et / dans le mot de passe", "postgres://gerant:Mdp#4/2@db.example.com:5432/base"],
  ["/ dans le mot de passe, hôte IPv6", "postgres://gerant:Mdp/42@[::1]:5432/base"],
  ["? dans le mot de passe, socket encodée", "postgres://gerant:Mdp?42@%2Fvar%2Frun%2Fpostgresql/base"],
  ["/ dans le mot de passe et paramètres après l'hôte", "postgres://gerant:Mdp/42@db.example.com/base?sslmode=require"],
];

/** Adresses correctes (lues comme voulu par le pilote) : acceptées telles quelles. */
const ACCEPTEES: [string, string][] = [
  ["simple", "postgres://gerant:Mdp42@db.example.com:5432/base"],
  ["postgresql://", "postgresql://gerant:Mdp42@db.example.com:5432/base"],
  ["# lu correctement par le pilote (guillemets dans .env.local)", "postgres://gerant:Mdp#42@db.example.com:5432/base"],
  ["# dans l'utilisateur, lu correctement", "postgres://ger#ant:Mdp42@db.example.com:5432/base"],
  ["#… après l'hôte", "postgres://gerant:Mdp42@db.example.com:5432/base#note"],
  ["?… après l'hôte", "postgres://gerant:Mdp42@db.example.com:5432/base?sslmode=require"],
  ["@ dans un paramètre", "postgres://gerant:Mdp42@db.example.com:5432/base?options=a@b"],
  ["@ dans un paramètre, sans utilisateur", "postgres://db.example.com:5432/base?options=a@b"],
  ["@ dans un paramètre, sans base", "postgres://db.example.com?application_name=a@b"],
  ["%23 encodé", "postgres://gerant:Mdp%2342@db.example.com:5432/base"],
  ["%3F et %2F encodés", "postgres://gerant:Mdp%3F4%2F2@db.example.com:5432/base"],
  ["@ dans le mot de passe (le dernier @ sépare)", "postgres://gerant:Mdp@42@db.example.com:5432/base"],
  ["plusieurs hôtes", "postgres://gerant:Mdp42@h1.example.com:5432,h2.example.com:5433/base"],
  ["plusieurs hôtes sans utilisateur", "postgres://h1.example.com:5432,h2.example.com/base"],
  ["sans mot de passe", "postgres://gerant@db.example.com/base"],
  ["sans utilisateur", "postgres://db.example.com:5432/base"],
  ["hôte seul", "postgres://localhost"],
  ["hôte et port seuls", "postgres://localhost:5432"],
  ["port vide", "postgres://localhost:/base"],
  ["IPv6 entre crochets", "postgres://gerant:Mdp42@[::1]:5432/base"],
  ["IPv6 sans crochets", "postgres://::1/base"],
  ["socket dans les paramètres", "postgres:///base?host=/var/run/postgresql"],
  ["socket encodée", "postgres://gerant@%2Fvar%2Frun%2Fpostgresql/base"],
  ["mot de passe vide", "postgres://gerant:@db.example.com/base"],
  ["deux-points dans le mot de passe", "postgres://gerant:Mdp:42@db.example.com/base"],
  ["= dans le mot de passe", "postgres://gerant:Mdp42=@db.example.com/base"],
];

describe("checkDatabaseUrl : caractères spéciaux dans les identifiants", () => {
  it.each(REFUSEES)("%s : refusée, message clair sans l'adresse", (_, url) => {
    for (const nodeEnv of ["production", "development", "test", undefined]) {
      const erreur = erreurDe(() => checkDatabaseUrl(url, nodeEnv));
      expect(erreur).toBeInstanceOf(DatabaseConfigError);
      expect(erreur.message).toMatch(MESSAGE);
      expect(erreur.message).not.toMatch(SECRETS);
      expect(erreur.message).not.toContain(url);
    }
  });

  it.each(ACCEPTEES)("%s : acceptée, valeur inchangée", (_, url) => {
    for (const nodeEnv of ["production", "development", undefined]) {
      expect(checkDatabaseUrl(url, nodeEnv)).toBe(url);
      expect(checkDatabaseUrl(`  ${url}\n`, nodeEnv)).toBe(url);
    }
  });

  it("refus avec espaces autour : même refus", () => {
    expect(() => checkDatabaseUrl("  postgres://gerant:Mdp?42@db.example.com/base  ", "production")).toThrow(MESSAGE);
  });

  it("les adresses PGlite ne sont pas concernées", () => {
    expect(checkDatabaseUrl("pglite:./a:b/c@d", "development")).toBe("pglite:./a:b/c@d");
  });
});

describe("le pilote lit vraiment les adresses comme le suppose la règle (postgres.js)", () => {
  const lu = (url: string) => {
    const { host, port, user, pass, database } = postgres(url, { max: 1 }).options;
    return { host, port, user, pass, database };
  };

  it("# dans le mot de passe : lu correctement, donc accepté", () => {
    expect(lu("postgres://gerant:Mdp#42@db.example.com:5432/base")).toMatchObject({
      host: ["db.example.com"],
      port: [5432],
      user: "gerant",
      pass: "Mdp#42",
      database: "base",
    });
  });

  it.each(REFUSEES.filter(([nom]) => !nom.includes("coupé")))("%s : mal lu (hôte ou utilisateur faux)", (_, url) => {
    const r = lu(url);
    const juste = r.host.join(",").includes("example.com") || r.host.join(",").includes("::1") || r.host.join(",").includes("/var/run");
    expect(juste && r.user === "gerant").toBe(false);
  });

  it("ce qui reste après .env.local coupé au # : le pilote cherche un serveur « gerant:Mdp »", () => {
    expect(lu("postgres://gerant:Mdp").host).toEqual(["gerant:Mdp"]);
  });

  it.each(ACCEPTEES.filter(([nom]) => !nom.includes("socket") && !nom.includes("IPv6 sans")))("%s : lu avec l'hôte voulu", (_, url) => {
    const hote = lu(url).host.join(",");
    expect(hote).toMatch(/example\.com|localhost|::1/);
  });
});

describe("tous les points d'entrée passent par la même règle", () => {
  const URL_PIEGEE = "postgres://gerant:Mdp?42@db.example.com:5432/base";

  it("worker et scripts (resolveDatabaseTarget, createDatabase)", () => {
    expect(() => resolveDatabaseTarget(URL_PIEGEE, "production")).toThrow(MESSAGE);
    vi.stubEnv("NODE_ENV", "production");
    expect(() => createDatabase(URL_PIEGEE)).toThrow(MESSAGE);
  });

  it("db:migrate (migrateDatabase)", async () => {
    await expect(migrateDatabase(URL_PIEGEE)).rejects.toThrow(MESSAGE);
    expect(() => checkPersistentDatabaseUrl(URL_PIEGEE, "development")).toThrow(MESSAGE);
  });

  it("create-admin (checkAdminDatabase), sans connexion", async () => {
    await expect(checkAdminDatabase(URL_PIEGEE, { forcePostgres: true })).rejects.toThrow(MESSAGE);
  });

  it("describeDatabaseError (worker, backup, scripts) : redonne notre message, jamais l'adresse", async () => {
    const erreur = await migrateDatabase(URL_PIEGEE).catch((e: unknown) => e);
    expect(describeDatabaseError(erreur)).toMatch(MESSAGE);
    expect(describeDatabaseError(erreur)).not.toMatch(SECRETS);
  });

  it("backup et restore (requirePostgresUrl)", () => {
    expect(() => requirePostgresUrl(URL_PIEGEE, "sauvegarde")).toThrow(MESSAGE);
    expect(() => requirePostgresUrl(URL_PIEGEE, "restauration")).toThrow(MESSAGE);
  });

  it("démarrage de l'app (instrumentation) : arrêt avec le message, sans l'adresse", async () => {
    vi.stubEnv("NEXT_RUNTIME", "nodejs");
    vi.stubEnv("NEXT_PHASE", "phase-production-server");
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("BETTER_AUTH_SECRET", "s".repeat(32));
    vi.stubEnv("BETTER_AUTH_URL", "https://ecrans.example.com");
    vi.stubEnv("TRUSTED_PROXY_HOPS", "1");
    vi.stubEnv("XIBO_CLIENT_SECRET", "");
    vi.stubEnv("DATABASE_URL", URL_PIEGEE);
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

describe(".env.local coupe la ligne au # (lecture de Node, comme dans package.json)", () => {
  let dossier: string | undefined;
  afterEach(() => {
    if (dossier) rmSync(dossier, { recursive: true, force: true });
    dossier = undefined;
  });

  it("mot de passe avec # sans guillemets : la valeur lue est refusée ; avec guillemets : acceptée", () => {
    dossier = mkdtempSync(path.join(os.tmpdir(), "tevee-t120-env-"));
    const fichier = path.join(dossier, ".env.local");
    writeFileSync(
      fichier,
      'DATABASE_URL=postgres://gerant:Mdp#42@db.example.com:5432/base\nAVEC_GUILLEMETS="postgres://gerant:Mdp#42@db.example.com:5432/base"\n',
    );
    const lu = JSON.parse(
      execFileSync(
        process.execPath,
        [`--env-file=${fichier}`, "-e", "console.log(JSON.stringify([process.env.DATABASE_URL, process.env.AVEC_GUILLEMETS]))"],
        { encoding: "utf8", env: { PATH: process.env.PATH, NODE_ENV: "development" } },
      ),
    ) as [string, string];
    expect(lu[0]).toBe("postgres://gerant:Mdp");
    expect(() => checkDatabaseUrl(lu[0], "production")).toThrow(MESSAGE);
    expect(checkDatabaseUrl(lu[1], "production")).toBe("postgres://gerant:Mdp#42@db.example.com:5432/base");
  });
});
