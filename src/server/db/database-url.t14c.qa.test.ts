// T14c — QA tour 1 : cas limites de DATABASE_URL (espaces, majuscules,
// préfixes incomplets, mots de passe à caractères spéciaux ou encodés) et
// refus précoce par les scripts (seed, création d'admin), même avec
// --force-postgres. Le mot de passe n'apparaît jamais dans un message.
import { afterEach, describe, expect, it, vi } from "vitest";
import { createAdmin } from "@/server/auth/bootstrap";
import { createDatabase, resolveDatabaseTarget } from "./client";
import { checkDatabaseUrl, DatabaseConfigError } from "./database-url";
import { seed } from "./seed";

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

const MODES = ["production", "development", "test", undefined] as const;

function erreurDe(fn: () => unknown): Error {
  try {
    fn();
  } catch (error) {
    return error as Error;
  }
  throw new Error("aucune erreur levée");
}

/** Morceaux sensibles qui ne doivent jamais apparaître dans un message. */
function sansSecret(message: string, ...morceaux: string[]) {
  for (const m of morceaux) expect(message).not.toContain(m);
}

describe("QA T14c — DATABASE_URL : espaces et caractères invisibles", () => {
  it.each(MODES)("mode %j : espaces, tabulations et retours à la ligne autour sont retirés", (mode) => {
    expect(checkDatabaseUrl("  postgres://u:p@h:5432/b  ", mode)).toBe("postgres://u:p@h:5432/b");
    expect(checkDatabaseUrl("\tpostgresql://u@h/b\n", mode)).toBe("postgresql://u@h/b");
    // Tour 2 : PGlite en mémoire refusée en production (le nettoyage est vérifié quand même).
    if (mode === "production") {
      expect(() => resolveDatabaseTarget("\r\n pglite:memory \t", mode)).toThrow(DatabaseConfigError);
    } else {
      expect(resolveDatabaseTarget("\r\n pglite:memory \t", mode)).toEqual({ kind: "pglite", dataDir: null });
    }
    expect(resolveDatabaseTarget("\r\n pglite:./.pglite/qa \t", mode)).toEqual({ kind: "pglite", dataDir: "./.pglite/qa" });
    expect(resolveDatabaseTarget("  postgres://u@h/b  ", mode)).toEqual({ kind: "postgres", url: "postgres://u@h/b" });
  });

  it("un espace DANS le préfixe n'est pas « nettoyé » : refus", () => {
    for (const v of ["postgres ://u:Secret-1@h/b", "postgres: //u:Secret-1@h/b", "pg lite:memory"]) {
      const e = erreurDe(() => checkDatabaseUrl(v, "production"));
      expect(e).toBeInstanceOf(DatabaseConfigError);
      sansSecret(e.message, "Secret-1");
    }
  });

  it("caractère invisible (espace de largeur nulle) devant l'adresse : refus, pas de PostgreSQL tenté", () => {
    const e = erreurDe(() => resolveDatabaseTarget("​postgres://u:Secret-2@h/b", "development"));
    expect(e).toBeInstanceOf(DatabaseConfigError);
    sansSecret(e.message, "Secret-2", "@h");
  });
});

describe("QA T14c — DATABASE_URL : majuscules et préfixes incomplets", () => {
  it.each([
    "POSTGRES://u:Maj-Secret@h/b",
    "Postgres://u:Maj-Secret@h/b",
    "POSTGRESQL://u:Maj-Secret@h/b",
    "PGLITE:memory",
    "Pglite:./.pglite/dev",
  ])("%j : refusé dans tous les modes (préfixe exact, en minuscules)", (valeur) => {
    for (const mode of MODES) {
      const e = erreurDe(() => checkDatabaseUrl(valeur, mode));
      expect(e).toBeInstanceOf(DatabaseConfigError);
      expect(e.message).toMatch(/doit commencer par postgres:\/\/, postgresql:\/\/ ou pglite:/);
      sansSecret(e.message, "Maj-Secret", "u:", "@h");
    }
  });

  it.each([
    "postgres:",
    "postgres:u:Sans-Slash@h/b",
    "postgres:/u:Sans-Slash@h/b",
    "postgresql:/u:Sans-Slash@h/b",
    "postgres//u:Sans-Slash@h/b",
    "postgres",
    "pglite",
    "pg://u:Sans-Slash@h/b",
    "postgres+ssl://u:Sans-Slash@h/b",
  ])("%j : refusé sans recopier l'adresse", (valeur) => {
    const e = erreurDe(() => checkDatabaseUrl(valeur, "development"));
    expect(e).toBeInstanceOf(DatabaseConfigError);
    sansSecret(e.message, "Sans-Slash", "@h");
  });

  it("`pglite:` vide : PGlite en mémoire hors production (comme `pglite:memory`)", () => {
    for (const mode of ["development", "test", undefined]) {
      expect(resolveDatabaseTarget("pglite:", mode)).toEqual({ kind: "pglite", dataDir: null });
      expect(resolveDatabaseTarget("pglite:   ", mode)).toEqual({ kind: "pglite", dataDir: null });
    }
  });

  // Tour 2 (relecture) : durcissement voulu — une PGlite EN MÉMOIRE est
  // refusée en production (données perdues au redémarrage) ; sur disque, acceptée.
  it("production + `pglite:` / `pglite:memory` : refusé (base en mémoire), `pglite:<dossier>` accepté", () => {
    for (const v of ["pglite:", "pglite:memory", "pglite:memory://"]) {
      const e = erreurDe(() => resolveDatabaseTarget(v, "production"));
      expect(e).toBeInstanceOf(DatabaseConfigError);
      expect(e.message).toMatch(/base en mémoire refusée en production/);
    }
    expect(resolveDatabaseTarget("pglite:./.pglite/e2e", "production")).toEqual({ kind: "pglite", dataDir: "./.pglite/e2e" });
  });

  it("production : NODE_ENV absent ne vaut pas production (dev inchangé)", () => {
    vi.stubEnv("NODE_ENV", "");
    expect(checkDatabaseUrl(undefined)).toBe("");
  });
});

describe("QA T14c — DATABASE_URL : mot de passe avec caractères spéciaux ou encodés", () => {
  const MOTS_DE_PASSE = [
    "p%40ss%3Aw0rd%2F", // encodé : @ : /
    "p@ss:w0rd/#?",
    "mot de passe avec espaces",
    "àéîõü-ß-€-密码",
    "a$b`c\\d'e\"f",
    "(.*)+[^]{}|",
  ];

  it.each(MOTS_DE_PASSE)("schéma refusé (mysql) : le mot de passe %j n'apparaît jamais", (mdp) => {
    const valeur = `mysql://tevee:${mdp}@base.interne:3306/tevee`;
    for (const mode of MODES) {
      const e = erreurDe(() => checkDatabaseUrl(valeur, mode));
      expect(e).toBeInstanceOf(DatabaseConfigError);
      // Ni la forme reçue, ni la forme décodée (p@ss:w0rd/), ni l'hôte.
      sansSecret(e.message, mdp, "p@ss", "w0rd", "base.interne", "tevee:");
      expect(e.message).toContain("« mysql »");
    }
  });

  it.each(MOTS_DE_PASSE)("adresse sans schéma : le mot de passe %j n'apparaît jamais", (mdp) => {
    const e = erreurDe(() => checkDatabaseUrl(`tevee:${mdp}@base.interne/tevee`, "production"));
    expect(e).toBeInstanceOf(DatabaseConfigError);
    sansSecret(e.message, mdp, "base.interne");
  });

  it("adresse PostgreSQL valide avec mot de passe encodé : acceptée telle quelle (pas de décodage)", () => {
    const url = "postgres://tevee:p%40ss%3Aw0rd@localhost:5432/tevee";
    expect(checkDatabaseUrl(url, "production")).toBe(url);
    expect(resolveDatabaseTarget(url, "production")).toEqual({ kind: "postgres", url });
  });

  it("schéma démesuré : aucun morceau de l'adresse n'est recopié", () => {
    const e = erreurDe(() => checkDatabaseUrl("motdepassetreslongquiressembleaunschema://h", "production"));
    expect(e).toBeInstanceOf(DatabaseConfigError);
    sansSecret(e.message, "motdepasse");
  });

  it("aucune trace dans console (log, warn, error, info) lors d'un refus", () => {
    const spies = (["log", "warn", "error", "info", "debug"] as const).map((m) =>
      vi.spyOn(console, m).mockImplementation(() => undefined),
    );
    const mdp = "Fuite%40Interdite";
    expect(() => createDatabase(`mysql://u:${mdp}@h/b`)).toThrow(DatabaseConfigError);
    for (const spy of spies) {
      for (const call of spy.mock.calls) expect(call.map(String).join(" ")).not.toContain("Fuite");
    }
  });
});

describe("QA T14c — scripts : refus précoce, même avec --force-postgres", () => {
  const MDP = "Script-Secret-%40-9";

  it("seed avec --force-postgres et une adresse mysql : refus DatabaseConfigError immédiat (avant : tentée comme PostgreSQL)", async () => {
    const start = Date.now();
    const p = seed(`mysql://u:${MDP}@127.0.0.1:1/b`, { forcePostgres: true });
    await expect(p).rejects.toBeInstanceOf(DatabaseConfigError);
    await expect(p).rejects.not.toThrow(/Script-Secret/);
    expect(Date.now() - start).toBeLessThan(2000);
  });

  it("seed en production sans DATABASE_URL : refus (pas de démonstration dans une base en mémoire perdue)", async () => {
    vi.stubEnv("NODE_ENV", "production");
    await expect(seed(undefined)).rejects.toThrow(/DATABASE_URL manquant/);
    await expect(seed("   ")).rejects.toThrow(/DATABASE_URL manquant/);
  });

  it("create-admin avec --force-postgres et une adresse http : refus avant toute connexion, sans le mot de passe", async () => {
    const start = Date.now();
    const p = createAdmin(
      `http://u:${MDP}@127.0.0.1:1/b`,
      { email: "admin@tevee.example.com", password: "mot-de-passe-solide-2026" },
      { forcePostgres: true },
    );
    await expect(p).rejects.toBeInstanceOf(DatabaseConfigError);
    await expect(p).rejects.not.toThrow(/Script-Secret/);
    expect(Date.now() - start).toBeLessThan(2000);
  });

  it("create-admin en production sans DATABASE_URL : refus (pas d'admin créé dans une base en mémoire)", async () => {
    vi.stubEnv("NODE_ENV", "production");
    await expect(
      createAdmin(undefined, { email: "admin@tevee.example.com", password: "mot-de-passe-solide-2026" }),
    ).rejects.toThrow(/DATABASE_URL manquant/);
  });

  it("create-admin : l'adresse est vérifiée AVANT les champs saisis (erreur de base prioritaire)", async () => {
    await expect(createAdmin("POSTGRES://u@h/b", { email: "", password: "" })).rejects.toBeInstanceOf(
      DatabaseConfigError,
    );
  });
});
