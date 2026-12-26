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
      expect(erreur.message).toMatch(/commencer par postgres:\/\/, postgresql:\/\/ ou pglite: \(en minuscules/);
      expect(erreur.message).not.toContain(MOT_DE_PASSE);
      expect(erreur.message).not.toContain("tevee:");
      expect(erreur.message).not.toContain("localhost");
      if (type) expect(erreur.message).toContain(`« ${type} »`);
      expect(() => resolveDatabaseTarget(valeur, nodeEnv)).toThrow(DatabaseConfigError);
    }
  });

  it.each(["development", "test"])("%s : PGlite en mémoire acceptée (pglite:, pglite:memory, pglite:memory://)", (nodeEnv) => {
    for (const v of ["pglite:", "pglite:memory", " pglite:memory:// ", "pglite:   "]) {
      expect(checkDatabaseUrl(v, nodeEnv)).toBe(v.trim());
      expect(resolveDatabaseTarget(v, nodeEnv)).toEqual({ kind: "pglite", dataDir: null });
    }
  });

  it.each(["pglite:", "pglite:memory", "pglite:memory://", "  pglite:   ", "\tpglite: memory \n"])(
    "production, PGlite en mémoire %j : refus clair (données perdues au redémarrage)",
    (valeur) => {
      const erreur = erreurDe(() => checkDatabaseUrl(valeur, "production"));
      expect(erreur).toBeInstanceOf(DatabaseConfigError);
      expect(erreur.message).toMatch(/base en mémoire refusée en production/);
      expect(erreur.message).toMatch(/perdues au redémarrage/);
      expect(() => resolveDatabaseTarget(valeur, "production")).toThrow(DatabaseConfigError);
    },
  );

  it("`pglite:memory://<nom>` = base en mémoire (règle de PGlite) : refusée en production, en mémoire ailleurs", () => {
    for (const v of ["pglite:memory://qa", "pglite: memory://prod ", "pglite:memory://./.pglite/prod"]) {
      expect(() => checkDatabaseUrl(v, "production")).toThrow(/base en mémoire refusée en production/);
      expect(resolveDatabaseTarget(v, "development")).toEqual({ kind: "pglite", dataDir: null });
    }
  });

  it("stockage de navigateur sans nom (`idb://`, `opfs-ahp://`, `memfs2opfs://`) = base en mémoire pour PGlite : refusé en production", () => {
    for (const v of ["pglite:idb://", "pglite:opfs-ahp://", "pglite:memfs2opfs://", " pglite: idb:// ", "pglite:idb://   "]) {
      expect(() => checkDatabaseUrl(v, "production")).toThrow(/base en mémoire refusée en production/);
      expect(resolveDatabaseTarget(v, "development")).toEqual({ kind: "pglite", dataDir: null });
    }
    // Avec un nom : stockage de navigateur, refusé. En majuscules : dossier transmis tel quel.
    // T14zf : attente changée (limite corrigée), décision du Chef.
    expect(() => resolveDatabaseTarget("pglite:idb://tevee", "production")).toThrow(/stockage de navigateur/);
    expect(resolveDatabaseTarget("pglite:IDB://", "production")).toEqual({ kind: "pglite", dataDir: "IDB://" });
  });

  it("production, PGlite sur disque : acceptée (tests de bout en bout)", () => {
    expect(resolveDatabaseTarget("pglite:./.pglite/e2e", "production")).toEqual({ kind: "pglite", dataDir: "./.pglite/e2e" });
    expect(resolveDatabaseTarget("pglite:./memory", "production")).toEqual({ kind: "pglite", dataDir: "./memory" });
  });

  it("lit NODE_ENV par défaut (production simulée)", () => {
    vi.stubEnv("NODE_ENV", "production");
    expect(() => checkDatabaseUrl(undefined)).toThrow(DatabaseConfigError);
    expect(() => resolveDatabaseTarget("")).toThrow(DatabaseConfigError);
    expect(() => resolveDatabaseTarget("pglite:memory")).toThrow(/base en mémoire refusée/);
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
