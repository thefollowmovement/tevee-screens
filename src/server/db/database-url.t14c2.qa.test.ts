// T14c2 — QA tour 1 : propriété « aucune valeur acceptée par `checkDatabaseUrl`
// en production n'ouvre une base PGlite en mémoire », vérifiée avec la règle
// EXTRAITE du code de la PGlite installée (pas une recopie à la main) :
// la fonction qui découpe le `dataDir` et choisit le système de fichiers est lue
// dans `node_modules/@electric-sql/pglite/dist/chunk-*.js`, puis exécutée telle
// quelle sur plusieurs dizaines de milliers de variantes (espaces, casse,
// espaces Unicode, `idb://.`, `memory://`, `file://`…).
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { resolveDatabaseTarget } from "./client";
import { checkDatabaseUrl, DatabaseConfigError } from "./database-url";

const DIST = path.resolve(process.cwd(), "node_modules", "@electric-sql", "pglite", "dist");
const MARQUEUR = 'if(e?.startsWith("file://"))';
const FIN = "return{dataDir:e,fsType:t}}";

/** Code source réel de PGlite contenant le choix du système de fichiers. */
function sourcePglite(): string {
  for (const nom of readdirSync(DIST)) {
    if (!nom.startsWith("chunk-") || !nom.endsWith(".js")) continue;
    const code = readFileSync(path.join(DIST, nom), "utf8");
    if (code.includes(MARQUEUR)) return code;
  }
  throw new Error("règle de choix du système de fichiers introuvable dans la PGlite installée");
}

const SOURCE = sourcePglite();

/** Fonction réelle de PGlite : dataDir brut → { dataDir, fsType }. */
const parseDataDir: (dataDir: string | undefined) => { dataDir: string | undefined; fsType: string } = (() => {
  const i = SOURCE.indexOf(MARQUEUR);
  const debut = SOURCE.lastIndexOf("function ", i);
  const fin = SOURCE.indexOf(FIN, i) + FIN.length;
  const fonction = SOURCE.slice(debut, fin);
  const corps = fonction.slice(fonction.indexOf("{"));
  return new Function("e", corps.slice(1, -1)) as never;
})();

/**
 * Système de fichiers réellement ouvert par PGlite : la fonction de création
 * n'ouvre un stockage nommé que si le nom restant est NON vide
 * (`e&&t==="nodefs"`, `e&&t==="idbfs"`…), sinon la mémoire. On vérifie plus bas
 * que cette structure est bien celle du code installé.
 */
function ouvreEnMemoire(dataDir: string | null): boolean | "erreur" {
  let resultat;
  try {
    resultat = parseDataDir(dataDir ?? undefined);
  } catch {
    return "erreur"; // ex. `file://` seul : « Invalid dataDir », pas de base en mémoire silencieuse
  }
  return !resultat.dataDir || resultat.fsType === "memoryfs";
}

function accepteeEnProduction(valeur: string): boolean {
  try {
    checkDatabaseUrl(valeur, "production");
    return true;
  } catch (error) {
    if (error instanceof DatabaseConfigError) return false;
    throw error;
  }
}

const ESPACES_EXTERIEURS = ["", " ", "\t", "\n", "\r\n", "\u00a0", "\ufeff", "\u3000"];
const PREFIXES = ["pglite:", "PGLITE:", "Pglite:", "pglite :", "pglite::"];
const ESPACES_INTERIEURS = ["", " ", "\t", "\u00a0", "\u2028", "\u200b"];
const CORPS = [
  "",
  "memory",
  "MEMORY",
  "Memory",
  "memory:",
  "memory:/",
  "memory://",
  "memory:///",
  "memory://x",
  "memory:// x",
  "MEMORY://",
  "Memory://x",
  ":memory:",
  "memory\u200b://",
  "idb://",
  "idb:// ",
  "idb://.",
  "idb://./x",
  "idb:///",
  "idb://memory://",
  "idb://\u200b",
  "idb:",
  "idb:/",
  "IDB://",
  "Idb://",
  "idb//",
  "opfs-ahp://",
  "opfs-ahp://.",
  "opfs-ahp:// \t",
  "OPFS-AHP://",
  "opfs-ahp:/",
  "memfs2opfs://",
  "memfs2opfs://.",
  "memfs2opfs://x",
  "MEMFS2OPFS://",
  "memfs2opfs://memory://",
  "file://",
  "file://.",
  "file:///",
  "file://memory://",
  "file://idb://",
  "FILE://",
  "./memory://",
  "./memory",
  ".",
  "./",
  "/",
  "./.pglite/e2e",
  "/var/lib/tevee/pglite",
];
const ESPACES_FINAUX = ["", " ", "\t", "\n", "\u00a0", "\u3000"];

function* variantes(): Generator<string> {
  for (const ext of ESPACES_EXTERIEURS)
    for (const prefixe of PREFIXES)
      for (const int of ESPACES_INTERIEURS)
        for (const corps of CORPS)
          for (const fin of ESPACES_FINAUX) yield `${ext}${prefixe}${int}${corps}${fin}${ext}`;
  yield* [
    "",
    " ",
    "postgres://u:secret@hote:5432/base",
    "postgresql://u:secret@hote/base",
    "POSTGRES://u:secret@hote/base",
    "mysql://u:secret@hote/base",
    "memory://",
    "idb://",
    "file://./x",
    "pglite",
    "pg:",
  ];
}

describe("QA T14c2 — la règle extraite est bien celle de la PGlite installée", () => {
  it("version installée et structure du choix du système de fichiers", () => {
    const pkg = JSON.parse(readFileSync(path.join(DIST, "..", "package.json"), "utf8")) as { version: string };
    expect(pkg.version).toBe("0.5.17");
    // Un stockage nommé n'est ouvert que si le nom restant n'est pas vide ; sinon, mémoire.
    for (const fs of ["nodefs", "idbfs", "opfs-ahp", "memfs2opfs"]) {
      expect(SOURCE).toMatch(new RegExp(`if\\(e&&t==="${fs}"\\)|else if\\(e&&t==="${fs}"\\)`));
    }
    // Le constructeur transmet la chaîne telle quelle comme dataDir.
    expect(SOURCE).toContain('typeof r=="string"?_={dataDir:r,..._}');
    // Contrôles du modèle sur des cas connus.
    expect(ouvreEnMemoire(null)).toBe(true);
    expect(ouvreEnMemoire("memory://x")).toBe(true);
    expect(ouvreEnMemoire("idb://")).toBe(true);
    expect(ouvreEnMemoire("opfs-ahp://")).toBe(true);
    expect(ouvreEnMemoire("memfs2opfs://")).toBe(true);
    expect(ouvreEnMemoire("idb://x")).toBe(false);
    expect(ouvreEnMemoire("file://")).toBe("erreur");
    expect(ouvreEnMemoire("./memory")).toBe(false);
  });
});

describe("QA T14c2 — propriété sur une liste large de valeurs", () => {
  it("aucune valeur acceptée en production n'ouvre une base PGlite en mémoire (règle réelle)", () => {
    const fautes: string[] = [];
    let acceptees = 0;
    let total = 0;
    for (const valeur of variantes()) {
      total += 1;
      if (!accepteeEnProduction(valeur)) {
        expect(() => resolveDatabaseTarget(valeur, "production")).toThrow(DatabaseConfigError);
        continue;
      }
      acceptees += 1;
      const cible = resolveDatabaseTarget(valeur, "production");
      if (cible.kind !== "pglite") continue;
      if (cible.dataDir === null || ouvreEnMemoire(cible.dataDir) === true) fautes.push(JSON.stringify(valeur));
    }
    expect(fautes).toEqual([]);
    expect(total).toBeGreaterThan(50_000);
    expect(acceptees).toBeGreaterThan(1_000);
  });

  it("hors production, « en mémoire » chez nous ⇔ en mémoire chez PGlite (sauf l'alias `memory`)", () => {
    const ecarts: string[] = [];
    for (const valeur of variantes()) {
      let cible;
      try {
        cible = resolveDatabaseTarget(valeur, "development");
      } catch {
        continue;
      }
      if (cible.kind !== "pglite") continue;
      const nous = cible.dataDir === null;
      const reste = valeur.trim().slice("pglite:".length).trim();
      const pglite = reste === "memory" ? true : ouvreEnMemoire(reste === "" ? null : reste) === true;
      if (nous !== pglite) ecarts.push(JSON.stringify(valeur));
    }
    expect(ecarts).toEqual([]);
  });

  it("le message de refus ne recopie jamais le mot de passe", () => {
    for (const valeur of ["mysql://u:S3cretXYZ@h/b", " pglite:idb:// ", "pglite:memory://S3cretXYZ"]) {
      try {
        checkDatabaseUrl(valeur, "production");
      } catch (error) {
        expect(String((error as Error).message)).not.toContain("S3cretXYZ");
      }
    }
  });
});

describe("QA T14c2 — stockage de navigateur avec un nom : refusé clairement", () => {
  // T14zf : attente changée (limite corrigée), décision du Chef. Avant, ces
  // formes étaient acceptées puis PGlite échouait sous Node (« indexedDB ») ;
  // elles sont maintenant refusées avant d'ouvrir la base. Aucune autre forme
  // de cette liste ne reste acceptée : plus rien à confirmer avec la vraie PGlite.
  it.each(["pglite:idb://.", "pglite:idb:// x", "pglite:idb://memory://"])(
    "%j : refusée en production avec un message clair",
    (valeur) => {
      expect(() => checkDatabaseUrl(valeur, "production")).toThrow(/stockage de navigateur/);
      expect(() => resolveDatabaseTarget(valeur, "production")).toThrow(DatabaseConfigError);
    },
  );
});
