// T14c — vérification de DATABASE_URL : obligatoire en production, seuls
// postgres://, postgresql:// et pglite: acceptés, mot de passe jamais affiché.
import { afterEach, describe, expect, it, vi } from "vitest";
import { createDatabase, resolveDatabaseTarget } from "./client";
import { checkDatabaseUrl, DatabaseConfigError } from "./database-url";

const MOT_DE_PASSE = "MotDePasse-Factice-42";

afterEach(() => {
  vi.unstubAllEnvs();
});

function erreurDe(fn: () => unknown): Error {
  try {
    fn();
  } catch (error) {
    return error as Error;
  }
  throw new Error("aucune erreur levée");
}

describe("checkDatabaseUrl", () => {
  it.each([undefined, "", "   ", "\n\t"])("production, valeur absente ou vide (%j) : refus clair", (valeur) => {
    const erreur = erreurDe(() => checkDatabaseUrl(valeur, "production"));
    expect(erreur).toBeInstanceOf(DatabaseConfigError);
    expect(erreur.message).toMatch(/DATABASE_URL manquant/);
    expect(erreur.message).toMatch(/perdues au redémarrage/);
  });

  it.each(["development", "test", undefined])(
    "hors production (%j), valeur absente ou vide : acceptée (PGlite en mémoire, comportement inchangé)",
    (nodeEnv) => {
      expect(checkDatabaseUrl(undefined, nodeEnv)).toBe("");
      expect(checkDatabaseUrl("", nodeEnv)).toBe("");
      expect(resolveDatabaseTarget(undefined, nodeEnv)).toEqual({ kind: "pglite", dataDir: null });
      expect(resolveDatabaseTarget("  ", nodeEnv)).toEqual({ kind: "pglite", dataDir: null });
    },
  );

  it.each(["production", "development", "test"])("%s : postgres://, postgresql:// et pglite: acceptés", (nodeEnv) => {
    expect(checkDatabaseUrl(`postgres://tevee:${MOT_DE_PASSE}@localhost:5432/tevee`, nodeEnv)).toBe(
      `postgres://tevee:${MOT_DE_PASSE}@localhost:5432/tevee`,
    );
    expect(checkDatabaseUrl(" postgresql://tevee@db.local/tevee ", nodeEnv)).toBe("postgresql://tevee@db.local/tevee");
    expect(checkDatabaseUrl("pglite:memory", nodeEnv)).toBe("pglite:memory");
    expect(checkDatabaseUrl("pglite:./.pglite/dev", nodeEnv)).toBe("pglite:./.pglite/dev");
    expect(resolveDatabaseTarget("pglite:./.pglite/e2e", nodeEnv)).toEqual({ kind: "pglite", dataDir: "./.pglite/e2e" });
    expect(resolveDatabaseTarget("postgresql://u@localhost/tevee", nodeEnv)).toEqual({
      kind: "postgres",
      url: "postgresql://u@localhost/tevee",
    });
  });

  it.each([
    [`mysql://tevee:${MOT_DE_PASSE}@localhost:3306/tevee`, "mysql"],
    [`http://tevee:${MOT_DE_PASSE}@localhost:5432/tevee`, "http"],
    [`HTTPS://tevee:${MOT_DE_PASSE}@localhost/tevee`, "https"],
    [`tevee:${MOT_DE_PASSE}@localhost:5432/tevee`, null],
    [`texte quelconque ${MOT_DE_PASSE}`, null],
    [MOT_DE_PASSE, null],
    ["pglite", null],
    ["PGLITE:memory", null],
    ["POSTGRES://u@localhost/tevee", "postgres"],
    ["postgres:/u@localhost/tevee", null],
    ["sqlite:./base.db", null],
  ])("valeur non acceptée %j : refus (dans tous les modes), sans recopier le mot de passe", (valeur, type) => {
    for (const nodeEnv of ["production", "development", "test"]) {
      const erreur = erreurDe(() => checkDatabaseUrl(valeur, nodeEnv));
      expect(erreur).toBeInstanceOf(DatabaseConfigError);
      expect(erreur.message).toMatch(/postgres:\/\/, postgresql:\/\/ ou pglite:/);
      expect(erreur.message).not.toContain(MOT_DE_PASSE);
      expect(erreur.message).not.toContain("tevee:");
      expect(erreur.message).not.toContain("localhost");
      if (type) expect(erreur.message).toContain(`« ${type} »`);
      expect(() => resolveDatabaseTarget(valeur, nodeEnv)).toThrow(DatabaseConfigError);
    }
  });

  it("lit NODE_ENV par défaut (production simulée)", () => {
    vi.stubEnv("NODE_ENV", "production");
    expect(() => checkDatabaseUrl(undefined)).toThrow(DatabaseConfigError);
    expect(() => resolveDatabaseTarget("")).toThrow(DatabaseConfigError);
    expect(checkDatabaseUrl("pglite:./.pglite/e2e")).toBe("pglite:./.pglite/e2e");
  });
});

describe("createDatabase (worker, scripts) passe par la même vérification", () => {
  it("adresse refusée : erreur claire avant toute connexion, sans le mot de passe", () => {
    const erreur = erreurDe(() => createDatabase(`mysql://tevee:${MOT_DE_PASSE}@localhost/tevee`));
    expect(erreur).toBeInstanceOf(DatabaseConfigError);
    expect(erreur.message).not.toContain(MOT_DE_PASSE);
  });

  it("production sans DATABASE_URL : refus (aucune base en mémoire créée)", () => {
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("DATABASE_URL", "");
    expect(() => createDatabase()).toThrow(/DATABASE_URL manquant/);
  });
});
