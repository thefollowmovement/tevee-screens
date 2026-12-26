// T14zf — QA (tour 1) : cas limites de la vérification de DATABASE_URL.
// - casse et espaces des préfixes, combinaisons (`file://idb://`, `idb://memory://`…),
//   comparées à la règle EXTRAITE de la PGlite installée (propriété sur un
//   corpus généré) ;
// - mot de passe et caractères spéciaux jamais recopiés dans le message, ni
//   dans le journal du démarrage ;
// - NODE_ENV en casse mixte / avec espaces / proches (« prod », vide, absent) ;
// - `checkPersistentDatabaseUrl` (scripts) ;
// - démarrage réel (`createDatabase`, `migrateDatabase`, `ensurePgliteParentDir`,
//   instrumentation de Next) avec une forme refusée : erreur claire, aucun dossier créé.
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { assertAuthConfig, authConfigWarnings, resolveBaseURL, resolveSecret } from "@/server/auth/config";
import { isProductionEnv } from "@/server/node-env";
import { createDatabase, resolveDatabaseTarget } from "./client";
import { checkDatabaseUrl, checkPersistentDatabaseUrl, DatabaseConfigError, pgliteDataDir } from "./database-url";
import { migrateDatabase } from "./migrate-database";
import { ensurePgliteParentDir } from "./pglite-dir";

// Au démarrage, l'app lit aussi l'état des migrations PostgreSQL : ici aucune
// base n'écoute, réponse « à jour » (même méthode que startup.t14c.test.ts).
vi.mock("@/server/db/migration-state", async (original) => ({
  ...(await original<typeof import("@/server/db/migration-state")>()),
  readPostgresMigrationState: async () => ({ status: "current" }),
}));

const SECRET = "Zq9SecretT14zfQA";
const UTILISATEUR = "UtilisateurQaT14zf";
const NOM = "NomDeBaseQaT14zf";

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

function erreurDe(fn: () => unknown): Error {
  try {
    fn();
  } catch (error) {
    return error as Error;
  }
  throw new Error("aucune erreur levée");
}

// --- Règle réelle de la PGlite installée (même extraction que database-url.t14zf.test.ts) ---
const DIST = path.resolve(process.cwd(), "node_modules", "@electric-sql", "pglite", "dist");
const MARQUEUR = 'if(e?.startsWith("file://"))';
const FIN = "return{dataDir:e,fsType:t}}";
const parseDataDir: (dataDir: string | undefined) => { dataDir: string | undefined; fsType: string } = (() => {
  for (const nom of readdirSync(DIST)) {
    if (!nom.startsWith("chunk-") || !nom.endsWith(".js")) continue;
    const code = readFileSync(path.join(DIST, nom), "utf8");
    const i = code.indexOf(MARQUEUR);
    if (i < 0) continue;
    const fonction = code.slice(code.lastIndexOf("function ", i), code.indexOf(FIN, i) + FIN.length);
    return new Function("e", fonction.slice(fonction.indexOf("{") + 1, -1)) as never;
  }
  throw new Error("règle de choix du système de fichiers introuvable dans la PGlite installée");
})();

type Ouverture = "memoire" | "disque" | "navigateur" | "erreur";
function ouvertureSousNode(dataDir: string | null): Ouverture {
  let r;
  try {
    r = parseDataDir(dataDir ?? undefined);
  } catch {
    return "erreur";
  }
  if (!r.dataDir || r.fsType === "memoryfs") return "memoire";
  return r.fsType === "nodefs" ? "disque" : "navigateur";
}

// --- Corpus généré : casse, espaces, combinaisons de préfixes ---
const DEBUTS = [
  "", "idb://", "IDB://", "Idb://", "idb:/", "idb:", "opfs-ahp://", "OPFS-AHP://", "opfs-ahp:/",
  "memfs2opfs://", "MemFS2OPFS://", "file://", "FILE://", "File://", "file:/", "file:", "memory://",
  "Memory://", "MEMORY://", "memory", "MEMORY", "Memory", "memory:/",
];
const SUITES = [
  "", " ", "\t", "\u00a0", "   ", "x", " x", "./x", "/x", "idb://", "idb://x", "memory://", "memory://x",
  "file://", "file://x", "opfs-ahp://x", `${UTILISATEUR}:${SECRET}@localhost:5432/${NOM}`,
];
const ENTOURAGES: [string, string][] = [["", ""], [" ", " "], ["\n", "\n"], ["\t", ""]];
const ENTRE = ["", " ", "\u00a0"];

const CORPUS = (() => {
  const valeurs = new Set<string>();
  for (const debut of DEBUTS)
    for (const suite of SUITES)
      for (const [avant, apres] of ENTOURAGES)
        for (const entre of ENTRE) valeurs.add(`${avant}pglite:${entre}${debut}${suite}${apres}`);
  return [...valeurs];
})();

/** Ce que PGlite ouvrirait pour la valeur, d'après NOTRE découpage (reste nettoyé). */
function reste(valeur: string): string {
  return valeur.trim().slice("pglite:".length).trim();
}

describe("T14zf QA — propriété : notre règle = celle de la PGlite installée, sur un corpus généré", () => {
  it(`corpus de ${CORPUS.length} valeurs : accepté ⇔ PGlite s'ouvre sous Node ; refus = DatabaseConfigError`, () => {
    expect(CORPUS.length).toBeGreaterThan(1000);
    for (const valeur of CORPUS) {
      // `memory` seul : notre alias d'une base en mémoire (PGlite y verrait un dossier).
      const attendu = reste(valeur) === "memory" ? "memoire" : ouvertureSousNode(reste(valeur));
      for (const mode of ["development", "production"]) {
        const enProd = mode === "production";
        const refusAttendu = attendu === "navigateur" || attendu === "erreur" || (enProd && attendu === "memoire");
        let cible;
        try {
          cible = resolveDatabaseTarget(valeur, mode);
        } catch (error) {
          expect(error, `${JSON.stringify(valeur)} ${mode}`).toBeInstanceOf(DatabaseConfigError);
          expect(refusAttendu, `${JSON.stringify(valeur)} ${mode} refusée à tort (PGlite : ${attendu})`).toBe(true);
          const message = (error as Error).message;
          expect(message, JSON.stringify(valeur)).not.toContain(SECRET);
          expect(message, JSON.stringify(valeur)).not.toContain(UTILISATEUR);
          expect(message, JSON.stringify(valeur)).not.toContain(NOM);
          continue;
        }
        expect(refusAttendu, `${JSON.stringify(valeur)} ${mode} acceptée à tort (PGlite : ${attendu})`).toBe(false);
        expect(cible.kind).toBe("pglite");
        const dataDir = cible.kind === "pglite" ? cible.dataDir : null;
        // Ce qui est réellement transmis à PGlite s'ouvre comme prévu.
        expect(ouvertureSousNode(dataDir), JSON.stringify(valeur)).toBe(attendu);
        // Une seule règle : pgliteDataDir et checkDatabaseUrl disent la même chose.
        expect(pgliteDataDir(checkDatabaseUrl(valeur, mode))).toBe(dataDir);
        // Scripts : refus si et seulement si la base serait en mémoire.
        if (attendu === "memoire") {
          expect(() => checkPersistentDatabaseUrl(valeur, mode), JSON.stringify(valeur)).toThrow(/base en mémoire/);
        } else {
          expect(checkPersistentDatabaseUrl(valeur, mode)).toBe(valeur.trim());
        }
      }
    }
  });

  it("cas demandés, un par un (lecture humaine)", () => {
    const cas: [string, "navigateur" | "fichier" | "memoire" | "disque"][] = [
      ["pglite: idb://x", "navigateur"],
      ["pglite:\u00a0idb://x", "navigateur"],
      ["pglite:IDB://x", "disque"], // PGlite est sensible à la casse : dossier « IDB: »
      ["pglite:idb://   ", "memoire"],
      ["pglite:idb://\u00a0\t", "memoire"],
      ["pglite:idb:// x", "navigateur"],
      ["pglite:file:// ", "fichier"],
      ["pglite:file://\u00a0", "fichier"],
      ["pglite:FILE://", "disque"],
      ["pglite:file://idb://x", "disque"], // PGlite retire file:// puis ouvre le dossier « idb:/x »
      ["pglite:idb://memory://", "navigateur"],
      ["pglite:idb://memory://x", "navigateur"],
      ["pglite:memory://idb://x", "memoire"],
      ["pglite:opfs-ahp://file://", "navigateur"],
      ["pglite:memfs2opfs://\u200b", "navigateur"], // espace de largeur nulle : pas retiré par trim, nom non vide
    ];
    for (const [valeur, attendu] of cas) {
      const message = (() => {
        try {
          return { ok: resolveDatabaseTarget(valeur, "development") };
        } catch (error) {
          return { ko: error as Error };
        }
      })();
      if (attendu === "navigateur") expect(message.ko?.message, valeur).toMatch(/stockage de navigateur/);
      else if (attendu === "fichier") expect(message.ko?.message, valeur).toMatch(/il manque le dossier/);
      else if (attendu === "memoire") expect(message.ok, valeur).toEqual({ kind: "pglite", dataDir: null });
      else expect(message.ok?.kind === "pglite" && message.ok.dataDir !== null, valeur).toBe(true);
    }
  });
});

describe("T14zf QA — l'adresse n'est jamais recopiée dans le message", () => {
  const SPECIAUX = [
    `${UTILISATEUR}:${SECRET}@localhost:5432/${NOM}`,
    `${UTILISATEUR}:P%40ss%3A${SECRET}%2F@localhost/${NOM}?sslmode=require&x=1#frag`,
    `${SECRET}é€\u00a0"'<script>${NOM}`,
    `${SECRET}\n${NOM}`,
    `\u202e${SECRET}`,
  ];
  const FORMES = ["idb://", "opfs-ahp://", "memfs2opfs://", " idb://", "\u00a0opfs-ahp://"];

  it.each(FORMES)("stockage de navigateur %j + nom piégé : message fixe, sans aucun morceau de l'adresse", (forme) => {
    const messages = new Set<string>();
    for (const nom of SPECIAUX) {
      for (const mode of ["production", "PRODUCTION", "development", undefined]) {
        const valeur = `pglite:${forme}${nom}`;
        for (const fn of [checkDatabaseUrl, checkPersistentDatabaseUrl, resolveDatabaseTarget]) {
          const erreur = erreurDe(() => fn(valeur, mode));
          expect(erreur).toBeInstanceOf(DatabaseConfigError);
          expect(erreur.message).not.toContain(SECRET);
          expect(erreur.message).not.toContain(UTILISATEUR);
          expect(erreur.message).not.toContain(NOM);
          expect(erreur.message).not.toContain("%40");
          expect(erreur.message).not.toContain("<script>");
          expect(erreur.message).not.toContain("\u202e");
          messages.add(erreur.message);
        }
      }
    }
    // Le message ne dépend pas de l'adresse reçue.
    expect(messages.size).toBe(1);
  });

  it("le message dit quoi faire, en français simple, sans jargon de PGlite", () => {
    const navigateur = erreurDe(() => checkDatabaseUrl(`pglite:idb://${SECRET}`, "development")).message;
    const fichier = erreurDe(() => checkDatabaseUrl("pglite:file://", "development")).message;
    for (const m of [navigateur, fichier]) {
      expect(m).toMatch(/^DATABASE_URL/);
      expect(m).toContain("pglite:./.pglite/dev");
      expect(m).toContain("postgres://utilisateur:motdepasse@hote:5432/base");
      expect(m).not.toMatch(/dataDir|fsType|nodefs|idbfs|Invalid/);
    }
  });
});

describe("T14zf QA — NODE_ENV : casse, espaces, valeurs proches", () => {
  const PROD = ["PRODUCTION", " production\n", "Production", "\u00a0production\u00a0", "\r\nproduction\r\n"];
  const PAS_PROD = ["prod", "", undefined, "development", "test", "production-like", "produc tion", "pr0duction"];

  it("isProductionEnv", () => {
    for (const v of PROD) expect(isProductionEnv(v), JSON.stringify(v)).toBe(true);
    for (const v of PAS_PROD) expect(isProductionEnv(v), JSON.stringify(v)).toBe(false);
  });

  it.each(PROD)("%j : base absente / en mémoire refusées, dossier et PostgreSQL acceptés", (mode) => {
    expect(() => checkDatabaseUrl(undefined, mode)).toThrow(/DATABASE_URL manquant/);
    expect(() => checkDatabaseUrl("   ", mode)).toThrow(/DATABASE_URL manquant/);
    for (const v of ["pglite:", "pglite:memory", " pglite:memory:// ", "pglite:idb://", "pglite:memfs2opfs:// "]) {
      expect(() => checkDatabaseUrl(v, mode), v).toThrow(/base en mémoire refusée en production/);
    }
    expect(checkDatabaseUrl("postgresql://u@localhost/b", mode)).toBe("postgresql://u@localhost/b");
    expect(checkDatabaseUrl("pglite:file://./.pglite/e2e", mode)).toBe("pglite:file://./.pglite/e2e");
  });

  it.each(PAS_PROD)("%j : comportement hors production inchangé", (mode) => {
    expect(checkDatabaseUrl(undefined, mode)).toBe("");
    expect(checkDatabaseUrl("pglite:", mode)).toBe("pglite:");
    expect(checkDatabaseUrl("pglite:idb://", mode)).toBe("pglite:idb://");
    expect(resolveDatabaseTarget("pglite:memory", mode)).toEqual({ kind: "pglite", dataDir: null });
    // Mais les formes cassées restent refusées hors production aussi.
    expect(() => checkDatabaseUrl("pglite:idb://x", mode)).toThrow(DatabaseConfigError);
    expect(() => checkDatabaseUrl("pglite:file://", mode)).toThrow(DatabaseConfigError);
  });

  it("checkPersistentDatabaseUrl : refuse absente / mémoire / cassée dans TOUS les modes", () => {
    for (const mode of [...PROD, ...PAS_PROD]) {
      expect(() => checkPersistentDatabaseUrl(undefined, mode)).toThrow(DatabaseConfigError);
      expect(() => checkPersistentDatabaseUrl("pglite:opfs-ahp://", mode)).toThrow(/mémoire/);
      expect(() => checkPersistentDatabaseUrl("pglite:opfs-ahp://n", mode)).toThrow(/stockage de navigateur/);
      expect(() => checkPersistentDatabaseUrl("pglite:file:// ", mode)).toThrow(/il manque le dossier/);
      expect(checkPersistentDatabaseUrl("pglite:./.pglite/dev", mode)).toBe("pglite:./.pglite/dev");
    }
  });

  it.each(PROD)("%j : connexion — clé de signature, https et assertAuthConfig", (mode) => {
    expect(() => resolveSecret("change-moi", mode)).toThrow(/BETTER_AUTH_SECRET/);
    expect(() => resolveSecret("x".repeat(31), mode)).toThrow(/BETTER_AUTH_SECRET/);
    expect(resolveSecret("x".repeat(32), mode)).toBe("x".repeat(32));
    expect(() => resolveBaseURL("", mode, false)).toThrow(/BETTER_AUTH_URL manquant/);
    expect(() => resolveBaseURL("http://localhost:3000", mode, false)).toThrow(/https/);
    // Exception locale (tests de bout en bout) conservée.
    expect(resolveBaseURL("http://localhost:3000", mode, true)).toBe("http://localhost:3000");
    expect(() => resolveBaseURL("http://ecrans.example.com", mode, true)).toThrow(/https/);
    expect(() =>
      assertAuthConfig({ NODE_ENV: mode, BETTER_AUTH_SECRET: "", BETTER_AUTH_URL: "https://ecrans.example.com" }),
    ).toThrow(/BETTER_AUTH_SECRET/);
  });

  it.each(PAS_PROD)("%j : connexion — valeurs de dev par défaut inchangées", (mode) => {
    expect(() => resolveSecret("", mode)).not.toThrow();
    expect(resolveBaseURL("", mode, false)).toBe("http://localhost:3000");
    expect(resolveBaseURL("http://ecrans.example.com", mode, false)).toBe("http://ecrans.example.com");
  });

  it("avertissement TRUSTED_PROXY_HOPS : comparaison exacte gardée (choix du ticket)", () => {
    expect(authConfigWarnings({ NODE_ENV: "production" })).toHaveLength(1);
    expect(authConfigWarnings({ NODE_ENV: "Production" })).toHaveLength(0);
  });

  it("cookies Secure et options de connexion : comparaison exacte gardée (choix du ticket)", () => {
    const racine = path.resolve(process.cwd(), "src");
    const betterAuth = readFileSync(path.join(racine, "server", "auth", "better-auth.ts"), "utf8");
    const actions = readFileSync(path.join(racine, "app", "connexion", "actions.ts"), "utf8");
    expect(betterAuth).toContain('useSecureCookies: process.env.NODE_ENV === "production"');
    expect(actions).toContain('secure: process.env.NODE_ENV === "production"');
    expect(betterAuth).not.toContain("isProductionEnv");
    expect(actions).not.toContain("isProductionEnv");
  });
});

describe("T14zf QA — démarrage réel avec une forme refusée : erreur claire, aucun dossier créé", () => {
  let dossier: string;
  let ancienDossier: string;

  beforeEach(() => {
    dossier = mkdtempSync(path.join(os.tmpdir(), "tevee-t14zf-qa-"));
    ancienDossier = process.cwd();
    // Les formes relatives seraient créées dans le dossier courant : on le
    // place dans un dossier vide pour voir tout ce qui y apparaîtrait.
    process.chdir(dossier);
  });

  afterEach(() => {
    process.chdir(ancienDossier);
    rmSync(dossier, { recursive: true, force: true });
  });

  const REFUSEES = () => [
    `pglite:idb://${dossier}/base`,
    `pglite:opfs-ahp://${dossier}/base`,
    `pglite:memfs2opfs://${dossier}/base`,
    "pglite:idb://./base",
    "pglite: opfs-ahp://base",
    "pglite:memfs2opfs://sous/dossier/base",
    "pglite:file://",
    "pglite:file://   ",
  ];

  it("createDatabase et resolveDatabaseTarget : DatabaseConfigError, rien sur le disque", () => {
    for (const valeur of REFUSEES()) {
      expect(() => createDatabase(valeur), valeur).toThrow(DatabaseConfigError);
      expect(() => resolveDatabaseTarget(valeur), valeur).toThrow(DatabaseConfigError);
    }
    expect(readdirSync(dossier)).toEqual([]);
  });

  it("scripts (db:migrate, préparation du dossier) : refus avant toute écriture", async () => {
    for (const valeur of REFUSEES()) {
      expect(() => ensurePgliteParentDir(valeur), valeur).toThrow(DatabaseConfigError);
      await expect(migrateDatabase(valeur), valeur).rejects.toBeInstanceOf(DatabaseConfigError);
    }
    expect(readdirSync(dossier)).toEqual([]);
  });

  it("témoin : une forme acceptée crée bien son dossier parent (le test sait voir un dossier)", () => {
    ensurePgliteParentDir("pglite:./neuf/base");
    expect(existsSync(path.join(dossier, "neuf"))).toBe(true);
  });

  // Corrigé au tour 2 (T14zf) : `ensurePgliteParentDir` retire `file://` comme PGlite.
  // DÉFAUT (antérieur au ticket, hors des fichiers du ticket, corrigé depuis) :
  // pour `pglite:file://<dossier>`, forme que le ticket garde « qui marche
  // sous Node », `ensurePgliteParentDir` (db:migrate, db:seed, create-admin)
  // prenait le dataDir transmis à PGlite (« file://./neuf/base ») pour un
  // chemin : il créait un dossier parasite « file:/neuf » dans le dossier
  // courant, et pas « neuf », que PGlite (qui retire file://) attend.
  it("DÉFAUT corrigé : `pglite:file://./neuf/base` — le dossier parent préparé est le bon, aucun dossier « file: »", () => {
    ensurePgliteParentDir("pglite:file://./neuf/base");
    expect(readdirSync(dossier)).toEqual(["neuf"]);
  });

  // Corrigé au tour 2 (T14zf).
  // DÉFAUT (suite, corrigé depuis) : conséquence visible, `npm run db:migrate`
  // sur une installation neuve avec `pglite:file://./neuf/base` échouait
  // (ENOENT, message obscur) alors que `pglite:./neuf/base` marchait.
  it(
    "DÉFAUT corrigé : db:migrate avec `pglite:file://./neuf/base` (dossier parent absent) marche comme `pglite:./neuf/base`",
    async () => {
      await expect(migrateDatabase("pglite:file://./neuf/base")).resolves.toMatchObject({ status: "applied" });
    },
    120_000,
  );
});

describe("T14zf QA — démarrage du serveur Next (instrumentation)", () => {
  async function demarrer(nodeEnv: string | undefined, env: Record<string, string>) {
    vi.stubEnv("NEXT_RUNTIME", "nodejs");
    vi.stubEnv("NEXT_PHASE", "phase-production-server");
    vi.stubEnv("NODE_ENV", nodeEnv);
    vi.stubEnv("BETTER_AUTH_SECRET", "s".repeat(32));
    vi.stubEnv("BETTER_AUTH_URL", "https://ecrans.example.com");
    vi.stubEnv("TRUSTED_PROXY_HOPS", "1");
    vi.stubEnv("DATABASE_URL", "");
    vi.stubEnv("XIBO_CLIENT_SECRET", "");
    for (const [k, v] of Object.entries(env)) vi.stubEnv(k, v);
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const exit = vi.fn();
    const { register } = await import("@/instrumentation");
    await register(exit);
    const journal = [...error.mock.calls, ...warn.mock.calls].map((c) => String(c[0])).join("\n");
    return { exit, errors: error.mock.calls.map((c) => String(c[0])).join("\n"), journal };
  }

  it.each(["production", "PRODUCTION", "development", "test"])(
    "NODE_ENV %j + stockage de navigateur avec un nom piégé : arrêt, message clair, rien de l'adresse",
    async (mode) => {
      const { exit, errors, journal } = await demarrer(mode, {
        DATABASE_URL: `pglite:idb://${UTILISATEUR}:${SECRET}@localhost/${NOM}`,
      });
      expect(exit).toHaveBeenCalledWith(1);
      expect(errors).toMatch(/le serveur ne démarre pas\u00a0: DATABASE_URL désigne un stockage de navigateur/);
      for (const morceau of [SECRET, UTILISATEUR, NOM]) expect(journal).not.toContain(morceau);
    },
  );

  it.each(["production", " Production\n", "development"])("NODE_ENV %j + `pglite:file://` : arrêt, il manque le dossier", async (mode) => {
    const { exit, errors } = await demarrer(mode, { DATABASE_URL: " pglite:file:// " });
    expect(exit).toHaveBeenCalledWith(1);
    expect(errors).toMatch(/le serveur ne démarre pas\u00a0: DATABASE_URL\u00a0: il manque le dossier après pglite:file:\/\//);
  });

  it.each(["PRODUCTION", " production\n"])("NODE_ENV %j : sans DATABASE_URL → arrêt ; avec base en mémoire → arrêt", async (mode) => {
    const sans = await demarrer(mode, {});
    expect(sans.exit).toHaveBeenCalledWith(1);
    expect(sans.errors).toMatch(/DATABASE_URL manquant/);
    vi.restoreAllMocks();
    const memoire = await demarrer(mode, { DATABASE_URL: "pglite:opfs-ahp://" });
    expect(memoire.exit).toHaveBeenCalledWith(1);
    expect(memoire.errors).toMatch(/base en mémoire refusée en production/);
  });

  it.each(["PRODUCTION", " production\n"])("NODE_ENV %j : BETTER_AUTH_URL en http → arrêt", async (mode) => {
    const { exit, errors } = await demarrer(mode, {
      DATABASE_URL: "postgres://tevee@localhost:5432/tevee",
      BETTER_AUTH_URL: "http://ecrans.example.com",
    });
    expect(exit).toHaveBeenCalledWith(1);
    expect(errors).toMatch(/BETTER_AUTH_URL doit commencer par https:\/\//);
  });

  it.each(["prod", "", undefined])("NODE_ENV %j (pas « production ») : démarre avec une base en mémoire, comme avant", async (mode) => {
    const { exit } = await demarrer(mode, { DATABASE_URL: "pglite:memory" });
    expect(exit).not.toHaveBeenCalled();
  });

  it("production avec `pglite:file://<dossier>` et `pglite:IDB://x` (dossiers sur disque) : démarre", async () => {
    expect((await demarrer("production", { DATABASE_URL: "pglite:file://./.pglite/e2e" })).exit).not.toHaveBeenCalled();
    vi.restoreAllMocks();
    expect((await demarrer("production", { DATABASE_URL: "pglite:IDB://x" })).exit).not.toHaveBeenCalled();
  });
});
