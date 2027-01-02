// T14zf — adresse de base refusée clairement :
// - stockages de NAVIGATEUR de PGlite avec un nom (`pglite:idb://<nom>`,
//   `pglite:opfs-ahp://<nom>`, `pglite:memfs2opfs://<nom>`) et `pglite:file://`
//   sans dossier : refusés dans tous les modes, message clair, adresse jamais
//   recopiée ;
// - formes qui marchent sous Node : inchangées ;
// - NODE_ENV « Production », « production » avec espaces : refus de production.
// La règle est comparée à celle EXTRAITE de la PGlite installée (même méthode
// que `database-url.t14c2.qa.test.ts`).
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { sql } from "drizzle-orm";
import { afterEach, describe, expect, it, vi } from "vitest";
import { resolveBaseURL, resolveSecret } from "@/server/auth/config";
import { isProductionEnv } from "@/server/node-env";
import { createDatabase, resolveDatabaseTarget } from "./client";
import { checkDatabaseUrl, checkPersistentDatabaseUrl, DatabaseConfigError, pgliteDataDir } from "./database-url";

const MOT_DE_PASSE = "MotDePasse-Factice-T14zf";
const MODES = ["production", "development", "test", undefined, "Production", " production "];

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

const DIST = path.resolve(process.cwd(), "node_modules", "@electric-sql", "pglite", "dist");
const MARQUEUR = 'if(e?.startsWith("file://"))';
const FIN = "return{dataDir:e,fsType:t}}";

/** Fonction réelle de PGlite : dataDir brut → { dataDir, fsType } (lève pour `file://` seul). */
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

/** Ce que PGlite ouvrirait sous Node pour ce dataDir (null = rien transmis). */
function ouvertureSousNode(dataDir: string | null): "memoire" | "disque" | "navigateur" | "erreur" {
  let r;
  try {
    r = parseDataDir(dataDir ?? undefined);
  } catch {
    return "erreur";
  }
  if (!r.dataDir || r.fsType === "memoryfs") return "memoire";
  return r.fsType === "nodefs" ? "disque" : "navigateur";
}

const NAVIGATEUR_AVEC_NOM = [
  "pglite:idb://tevee",
  "pglite:opfs-ahp://tevee",
  "pglite:memfs2opfs://tevee",
  " pglite: idb://base ",
  "pglite:idb://.",
  "pglite:idb:// x",
  "pglite:idb://memory://",
  "pglite:opfs-ahp://./.pglite/prod",
  "pglite:memfs2opfs:///var/lib/tevee",
  `pglite:idb://tevee:${MOT_DE_PASSE}@localhost`,
  `pglite:opfs-ahp://${MOT_DE_PASSE}`,
  `pglite:memfs2opfs://${MOT_DE_PASSE}`,
];

const FILE_SANS_DOSSIER = ["pglite:file://", " pglite:file://   ", "pglite: file://", "\tpglite:file://\n"];

describe("T14zf — stockage de navigateur avec un nom : refusé partout, message clair", () => {
  it.each(NAVIGATEUR_AVEC_NOM)("%j : refusée dans tous les modes, sans recopier l'adresse", (valeur) => {
    for (const mode of MODES) {
      const erreur = erreurDe(() => checkDatabaseUrl(valeur, mode));
      expect(erreur).toBeInstanceOf(DatabaseConfigError);
      expect(erreur.message).toMatch(/stockage de navigateur/);
      expect(erreur.message).toMatch(/ne marche que dans un navigateur/);
      expect(erreur.message).toContain("pglite:./.pglite/dev");
      expect(erreur.message).toContain("postgres://");
      expect(erreur.message).not.toContain(MOT_DE_PASSE);
      expect(erreur.message).not.toContain("tevee");
      expect(erreur.message).not.toContain(valeur.trim());
      expect(() => resolveDatabaseTarget(valeur, mode)).toThrow(DatabaseConfigError);
      expect(() => checkPersistentDatabaseUrl(valeur, mode)).toThrow(/stockage de navigateur/);
    }
  });

  it("la règle de PGlite le confirme : ces formes ouvriraient un stockage de navigateur (absent sous Node)", () => {
    for (const valeur of NAVIGATEUR_AVEC_NOM) {
      expect(ouvertureSousNode(valeur.trim().slice("pglite:".length).trim()), valeur).toBe("navigateur");
    }
  });

  it("createDatabase (worker, scripts) : refus avant d'ouvrir la base, sans le mot de passe", () => {
    const erreur = erreurDe(() => createDatabase(`pglite:idb://${MOT_DE_PASSE}`));
    expect(erreur).toBeInstanceOf(DatabaseConfigError);
    expect(erreur.message).not.toContain(MOT_DE_PASSE);
  });
});

describe("T14zf — `pglite:file://` sans dossier : refusé partout, message clair", () => {
  it.each(FILE_SANS_DOSSIER)("%j : « il manque le dossier », dans tous les modes", (valeur) => {
    for (const mode of MODES) {
      const erreur = erreurDe(() => checkDatabaseUrl(valeur, mode));
      expect(erreur).toBeInstanceOf(DatabaseConfigError);
      expect(erreur.message).toMatch(/il manque le dossier/);
      expect(erreur.message).toContain("pglite:./.pglite/dev");
      expect(() => resolveDatabaseTarget(valeur, mode)).toThrow(DatabaseConfigError);
      expect(() => checkPersistentDatabaseUrl(valeur, mode)).toThrow(/il manque le dossier/);
    }
  });

  it("la règle de PGlite le confirme : `file://` seul échoue", () => {
    expect(ouvertureSousNode("file://")).toBe("erreur");
  });
});

describe("T14zf — formes qui marchent sous Node : inchangées", () => {
  it.each(["development", "test", undefined])("%j : bases en mémoire acceptées, comme avant", (mode) => {
    for (const v of ["pglite:", "pglite:memory", "pglite:memory://x", "pglite:idb://", "pglite:opfs-ahp://", "pglite:memfs2opfs://", " pglite: idb:// "]) {
      expect(checkDatabaseUrl(v, mode)).toBe(v.trim());
      expect(resolveDatabaseTarget(v, mode)).toEqual({ kind: "pglite", dataDir: null });
      expect(pgliteDataDir(v.trim())).toBeNull();
    }
  });

  it.each(MODES)("%j : dossiers sur disque acceptés, dossier transmis tel quel à PGlite", (mode) => {
    const cas: [string, string][] = [
      ["pglite:./.pglite/dev", "./.pglite/dev"],
      ["pglite:/var/lib/tevee/pglite", "/var/lib/tevee/pglite"],
      ["pglite:file://./.pglite/prod", "file://./.pglite/prod"],
      ["pglite:file:///var/lib/tevee/pglite", "file:///var/lib/tevee/pglite"],
      // PGlite est sensible à la casse : `IDB://` est un dossier sur disque.
      ["pglite:IDB://tevee", "IDB://tevee"],
      ["pglite:./memory", "./memory"],
    ];
    for (const [valeur, dossier] of cas) {
      expect(checkDatabaseUrl(valeur, mode)).toBe(valeur);
      expect(resolveDatabaseTarget(valeur, mode)).toEqual({ kind: "pglite", dataDir: dossier });
      expect(checkPersistentDatabaseUrl(valeur, mode)).toBe(valeur);
      expect(ouvertureSousNode(dossier), valeur).toBe("disque");
    }
  });

  it("propriété : toute valeur `pglite:` acceptée hors production s'ouvre sous Node (mémoire ou disque, jamais navigateur ni erreur)", () => {
    const corps = ["", "memory", "memory://x", "idb://", "idb://x", "opfs-ahp://", "opfs-ahp://x", "memfs2opfs://", "memfs2opfs://x", "file://", "file://x", "file://idb://x", "IDB://x", "./x", "x"];
    for (const c of corps) {
      for (const valeur of [`pglite:${c}`, ` pglite: ${c} `]) {
        let cible;
        try {
          cible = resolveDatabaseTarget(valeur, "development");
        } catch (error) {
          expect(error).toBeInstanceOf(DatabaseConfigError);
          const reste = valeur.trim().slice("pglite:".length).trim();
          expect(["navigateur", "erreur"], valeur).toContain(ouvertureSousNode(reste));
          continue;
        }
        expect(cible.kind).toBe("pglite");
        const dataDir = cible.kind === "pglite" ? cible.dataDir : null;
        expect(["memoire", "disque"], valeur).toContain(ouvertureSousNode(dataDir));
      }
    }
  });

  it("`pglite:file://<dossier>` : PGlite garde bien les données sur disque", async () => {
    const dossier = mkdtempSync(path.join(os.tmpdir(), "tevee-t14zf-"));
    try {
      const url = `pglite:file://${path.join(dossier, "base")}`;
      const premier = createDatabase(url);
      await premier.db.execute(sql`create table preuve_t14zf (x int)`);
      await premier.close();
      const second = createDatabase(url);
      const r = await second.db.execute(sql`select count(*)::int as n from pg_tables where tablename = 'preuve_t14zf'`);
      await second.close();
      expect((r as unknown as { rows: { n: number }[] }).rows[0]?.n).toBe(1);
    } finally {
      rmSync(dossier, { recursive: true, force: true });
    }
  }, 120_000);
});

describe("T14zf — NODE_ENV sans tenir compte de la casse ni des espaces (refus de production)", () => {
  const PRODUCTION = ["production", "Production", "PRODUCTION", " production ", "production\n", "\tProDuction "];

  it("isProductionEnv", () => {
    for (const v of PRODUCTION) expect(isProductionEnv(v), JSON.stringify(v)).toBe(true);
    for (const v of [undefined, "", "development", "test", "prod", "productions", "pro duction"]) {
      expect(isProductionEnv(v), JSON.stringify(v)).toBe(false);
    }
  });

  it.each(PRODUCTION)("%j : DATABASE_URL absente ou base en mémoire refusée", (mode) => {
    expect(() => checkDatabaseUrl(undefined, mode)).toThrow(/DATABASE_URL manquant/);
    for (const v of ["pglite:", "pglite:memory", "pglite:memory://x", "pglite:idb://"]) {
      expect(() => checkDatabaseUrl(v, mode)).toThrow(/base en mémoire refusée en production/);
      expect(() => resolveDatabaseTarget(v, mode)).toThrow(DatabaseConfigError);
    }
    expect(checkDatabaseUrl("pglite:./.pglite/e2e", mode)).toBe("pglite:./.pglite/e2e");
    expect(checkDatabaseUrl("postgres://u@localhost/b", mode)).toBe("postgres://u@localhost/b");
  });

  it("lit NODE_ENV par défaut, même en casse mixte", () => {
    vi.stubEnv("NODE_ENV", " Production ");
    expect(() => checkDatabaseUrl(undefined)).toThrow(DatabaseConfigError);
    expect(() => resolveDatabaseTarget("pglite:memory")).toThrow(/base en mémoire refusée/);
  });

  it.each(["development", "test", undefined, "prod"])("%j : hors production, comportement inchangé", (mode) => {
    expect(checkDatabaseUrl(undefined, mode)).toBe("");
    expect(checkDatabaseUrl("pglite:memory", mode)).toBe("pglite:memory");
  });

  it.each(PRODUCTION)("%j : refus de production de la connexion (clé de signature, adresse sans https)", (mode) => {
    expect(() => resolveSecret("", mode)).toThrow(/BETTER_AUTH_SECRET/);
    expect(() => resolveBaseURL(undefined, mode, false)).toThrow(/BETTER_AUTH_URL/);
    expect(() => resolveBaseURL("http://ecrans.example.com", mode, false)).toThrow(/https/);
    expect(resolveBaseURL("https://ecrans.example.com", mode, false)).toBe("https://ecrans.example.com");
  });

  it("hors production : clé de dev et adresse locale par défaut, inchangées", () => {
    for (const mode of ["development", "test", undefined]) {
      expect(() => resolveSecret("", mode)).not.toThrow();
      expect(resolveBaseURL(undefined, mode, false)).toBe("http://localhost:3000");
    }
  });
});
