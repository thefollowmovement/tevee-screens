// T14c — QA tour 2 : en production, AUCUNE base PGlite en mémoire ne doit être
// acceptée (données perdues au redémarrage).
// - propriété « jamais acceptée en production ET en mémoire » sur une liste de
//   variantes (casse, espaces, suffixes, schémas PGlite) ;
// - même propriété avec la vraie règle de PGlite (`new PGlite(dataDir)`), qui
//   traite tout dossier commençant par `memory://` comme une base en mémoire ;
// - worker et scripts lancés en production avec `pglite:memory` : arrêt code 1 ;
// - la configuration des tests de bout en bout (Playwright, scripts npm) ne
//   s'appuie pas sur une base en mémoire en production.
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { PGlite } from "@electric-sql/pglite";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createDatabase, resolveDatabaseTarget } from "./client";
import { checkDatabaseUrl, DatabaseConfigError, pgliteDataDir } from "./database-url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");

afterEach(() => {
  vi.unstubAllEnvs();
});

/**
 * Comment PGlite (0.5.x, `@electric-sql/pglite`) interprète le dossier qu'on
 * lui passe : chaîne vide ou `memory://…` → en mémoire ; `idb://<nom>`,
 * `opfs-ahp://<nom>`, `memfs2opfs://<nom>` → stockages de navigateur (absents
 * sous Node) ; sinon → dossier sur disque.
 * T14zf : `idb://`, `opfs-ahp://`, `memfs2opfs://` SANS nom = base EN MÉMOIRE
 * pour PGlite, pas « navigateur ». Cette aide simplifiée les classe
 * « navigateur », mais ne les reçoit jamais : notre règle les transforme en
 * `dataDir: null` (mémoire). Règle exacte : `database-url.t14c2.qa.test.ts`.
 */
function pgliteFsType(dataDir: string | null): "memoire" | "navigateur" | "disque" {
  if (!dataDir || dataDir.startsWith("memory://")) return "memoire";
  if (/^(idb|opfs-ahp|memfs2opfs):\/\//.test(dataDir)) return "navigateur";
  return "disque";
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

/** Écritures plausibles (ou piégeuses) d'une base PGlite, dont toutes celles « en mémoire ». */
const VARIANTES = [
  "pglite:",
  "pglite:memory",
  "pglite:memory://",
  "pglite: memory",
  "pglite:  memory://  ",
  " pglite:memory ",
  "\tpglite:memory\n",
  "pglite: memory", // espace insécable
  "pglite:﻿memory", // BOM
  "pglite:MEMORY",
  "pglite:Memory",
  "pglite:memory/",
  "pglite:memory:/",
  "pglite:memory:",
  "pglite://memory",
  "pglite:memory?x",
  "pglite:memory#x",
  "pglite:./memory",
  "pglite:memory://qa",
  "pglite:memory://./.pglite/prod",
  "pglite: memory://prod ",
  "pglite:idb://tevee",
  "pglite:opfs-ahp://tevee",
  "pglite:memfs2opfs://tevee",
  "pglite:file://./.pglite/prod",
  "pglite:./.pglite/e2e",
  "pglite:/var/lib/tevee/pglite",
];

/** T14zf : stockages de navigateur avec un nom, refusés dans tous les modes. */
const NAMED_BROWSER = ["pglite:idb://tevee", "pglite:opfs-ahp://tevee", "pglite:memfs2opfs://tevee"];

describe("QA T14c tour 2 — propriété : jamais « acceptée en production ET en mémoire »", () => {
  it.each(VARIANTES)("%j : refusée en production, ou dossier non nul pour resolveDatabaseTarget", (valeur) => {
    if (!accepteeEnProduction(valeur)) {
      expect(() => resolveDatabaseTarget(valeur, "production")).toThrow(DatabaseConfigError);
      return;
    }
    const cible = resolveDatabaseTarget(valeur, "production");
    expect(cible.kind).toBe("pglite");
    expect(cible.kind === "pglite" ? cible.dataDir : "postgres").not.toBeNull();
  });

  it.each(VARIANTES)("%j : checkDatabaseUrl et resolveDatabaseTarget appliquent la même règle (hors production)", (valeur) => {
    // T14zf : attente changée (limite corrigée), décision du Chef : seules les
    // trois formes « stockage de navigateur avec un nom » sont refusées, et
    // alors aussi par resolveDatabaseTarget ; toutes les autres restent acceptées.
    // T96b : le refus des trois formes est EXIGÉ (avant : seulement accepté).
    if (NAMED_BROWSER.includes(valeur)) {
      expect(() => checkDatabaseUrl(valeur, "development")).toThrow(DatabaseConfigError);
      expect(() => resolveDatabaseTarget(valeur, "development")).toThrow(DatabaseConfigError);
      return;
    }
    const nettoyee = checkDatabaseUrl(valeur, "development");
    expect(resolveDatabaseTarget(valeur, "development")).toEqual({ kind: "pglite", dataDir: pgliteDataDir(nettoyee) });
  });

  it("garde-fou (T96b) : les trois formes « stockage de navigateur avec un nom » font partie des variantes", () => {
    expect(NAMED_BROWSER).toHaveLength(3);
    expect(VARIANTES).toEqual(expect.arrayContaining(NAMED_BROWSER));
  });

  it("écritures « en mémoire » de la règle pgliteDataDir : toutes refusées en production, avec le message clair", () => {
    const enMemoire = VARIANTES.filter((v) => pgliteDataDir(v.trim()) === null);
    // Garde-fou : la liste contient bien les formes du brief.
    expect(enMemoire.map((v) => v.trim())).toEqual(
      expect.arrayContaining(["pglite:", "pglite:memory", "pglite:memory://", "pglite: memory"]),
    );
    for (const v of enMemoire) {
      expect(() => checkDatabaseUrl(v, "production")).toThrow(/base en mémoire refusée en production/);
      // Hors production : toujours accepté, base en mémoire (dev et tests inchangés).
      for (const mode of ["development", "test", undefined]) {
        expect(resolveDatabaseTarget(v, mode)).toEqual({ kind: "pglite", dataDir: null });
      }
    }
  });

  it("`pglite:MEMORY`, `pglite:memory/`, `pglite:memory?x`, `pglite://memory` : dossiers sur disque (acceptés, pas en mémoire)", () => {
    for (const v of ["pglite:MEMORY", "pglite:memory/", "pglite:memory?x", "pglite://memory", "pglite:memory:/"]) {
      const cible = resolveDatabaseTarget(v, "production");
      expect(cible).toEqual({ kind: "pglite", dataDir: v.slice("pglite:".length) });
      expect(pgliteFsType(cible.kind === "pglite" ? cible.dataDir : null)).toBe("disque");
    }
  });
});

describe("QA T14c tour 2 — règle réelle de PGlite (`memory://<nom>`)", () => {
  it("preuve : PGlite garde `memory://<nom>` en mémoire (données perdues à la réouverture)", async () => {
    const premier = new PGlite("memory://qa-t14c");
    await premier.exec("create table preuve (x int)");
    await premier.close();
    const second = new PGlite("memory://qa-t14c");
    const r = await second.query<{ n: number }>("select count(*)::int as n from pg_tables where tablename = 'preuve'");
    await second.close();
    expect(r.rows[0]?.n).toBe(0);
    expect(existsSync(path.join(ROOT, "memory:"))).toBe(false);
  }, 120_000);

  it.each(["pglite:memory://qa", "pglite:memory://./.pglite/prod", "pglite: memory://prod "])(
    "production, %j : refusée (PGlite la garderait en mémoire)",
    (valeur) => {
      expect(() => checkDatabaseUrl(valeur, "production")).toThrow(/base en mémoire refusée en production/);
      expect(() => resolveDatabaseTarget(valeur, "production")).toThrow(DatabaseConfigError);
    },
  );

  it("propriété avec la règle de PGlite : aucune variante acceptée en production n'ouvre une base en mémoire", () => {
    const fautives = VARIANTES.filter((v) => {
      if (!accepteeEnProduction(v)) return false;
      const cible = resolveDatabaseTarget(v, "production");
      return cible.kind === "pglite" && pgliteFsType(cible.dataDir) === "memoire";
    });
    expect(fautives).toEqual([]);
  });

  it("production via createDatabase (chemin du worker et des scripts) : `pglite:memory://qa` refusée avant d'ouvrir la base", async () => {
    vi.stubEnv("NODE_ENV", "production");
    let handle: ReturnType<typeof createDatabase> | undefined;
    try {
      expect(() => {
        handle = createDatabase("pglite:memory://qa");
      }).toThrow(DatabaseConfigError);
    } finally {
      await handle?.close();
    }
  }, 120_000);
});

// Lancements réels (tsx) : lents sur une machine chargée, d'où le délai large.
const TSX = path.join(ROOT, "node_modules/.bin/tsx");
const TIMEOUT = 240_000;

function lancer(fichier: string, args: string[], env: Record<string, string>) {
  const r = spawnSync(TSX, ["--conditions=react-server", fichier, ...args], {
    cwd: ROOT,
    env: {
      ...process.env,
      XIBO_URL: "http://localhost:4010",
      XIBO_CLIENT_ID: "exemple",
      XIBO_CLIENT_SECRET: "secret-factice-01",
      ...env,
    },
    encoding: "utf8",
    timeout: TIMEOUT,
    input: "",
  });
  return { code: r.status, out: `${r.stdout}\n${r.stderr}` };
}

describe("QA T14c tour 2 — processus en production avec `pglite:memory`", () => {
  it(
    "worker : arrêt code 1, message « base en mémoire refusée »",
    () => {
      const { code, out } = lancer("src/worker/index.ts", [], { NODE_ENV: "production", DATABASE_URL: "pglite:memory" });
      expect(code).toBe(1);
      expect(out).toMatch(/base en mémoire refusée en production/);
    },
    TIMEOUT,
  );

  it(
    "db:seed : arrêt code 1 (pas de démonstration dans une base perdue)",
    () => {
      const { code, out } = lancer("scripts/seed.ts", [], { NODE_ENV: "production", DATABASE_URL: " pglite:memory:// " });
      expect(code).toBe(1);
      expect(out).toMatch(/base en mémoire refusée en production/);
    },
    TIMEOUT,
  );

  it(
    "create-admin : arrêt code 1 (pas d'admin créé dans une base perdue)",
    () => {
      const { code, out } = lancer(
        "scripts/create-admin.ts",
        ["--email", "admin@tevee.example.com", "--password", "mot-de-passe-solide-2026"],
        { NODE_ENV: "production", DATABASE_URL: "pglite:" },
      );
      expect(code).toBe(1);
      expect(out).toMatch(/base en mémoire refusée en production/);
    },
    TIMEOUT,
  );
});

describe("QA T14c tour 2 — configuration des tests de bout en bout et scripts npm", () => {
  const playwright = readFileSync(path.join(ROOT, "playwright.config.ts"), "utf8");
  const pkg = JSON.parse(readFileSync(path.join(ROOT, "package.json"), "utf8")) as { scripts: Record<string, string> };

  it("playwright (next start = production) : DATABASE_URL sur disque, acceptée en production", () => {
    const valeurs = [...playwright.matchAll(/DATABASE_URL:\s*["'`]([^"'`]*)["'`]/g)].map((m) => m[1]!);
    expect(valeurs).toEqual(["pglite:./.pglite/e2e"]);
    for (const v of valeurs) {
      expect(accepteeEnProduction(v)).toBe(true);
      expect(resolveDatabaseTarget(v, "production")).toEqual({ kind: "pglite", dataDir: "./.pglite/e2e" });
    }
    // Le serveur e2e est bien `next start` (mode production) : la règle s'applique.
    expect(playwright).toMatch(/next start/);
  });

  it("aucun script npm ne combine NODE_ENV=production et une base PGlite en mémoire", () => {
    for (const [nom, commande] of Object.entries(pkg.scripts)) {
      const url = /DATABASE_URL=(\S*)/.exec(commande)?.[1];
      if (/NODE_ENV=production/.test(commande) || /next start/.test(commande)) {
        if (url !== undefined) expect(accepteeEnProduction(url), `script ${nom}`).toBe(true);
      }
      if (url !== undefined) expect(url, `script ${nom}`).not.toMatch(/^pglite:(memory)?$/);
    }
  });

  it("`.env.example` (copié en .env.local par le worker) : valeur de dev, refusée en production avec un message clair", () => {
    const env = readFileSync(path.join(ROOT, ".env.example"), "utf8");
    const valeur = /^DATABASE_URL=(.*)$/m.exec(env)?.[1] ?? "";
    expect(valeur).toBe("pglite:memory");
    expect(() => checkDatabaseUrl(valeur, "production")).toThrow(/base en mémoire refusée en production/);
    expect(env).toMatch(/pglite:memory refusés en production/);
  });
});
