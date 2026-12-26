// T14c — QA tour 3 : propriété « aucune valeur acceptée en production n'ouvre
// une base PGlite en mémoire », vérifiée avec la VRAIE règle de PGlite 0.5.x
// (`@electric-sql/pglite`, fonctions de choix du système de fichiers dans
// `dist/chunk-*.js`) :
//   - `file://<x>` → disque (`file://` seul : erreur « Invalid dataDir ») ;
//   - `idb://<x>`, `opfs-ahp://<x>`, `memfs2opfs://<x>` → stockages de
//     navigateur, MAIS si le nom après le préfixe est VIDE, PGlite retombe sur
//     le système de fichiers EN MÉMOIRE (`else r = new MemoryFS`) ;
//   - vide ou `memory://…` → en mémoire ;
//   - sinon → dossier sur disque.
import { PGlite } from "@electric-sql/pglite";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createDatabase, resolveDatabaseTarget } from "./client";
import { checkDatabaseUrl, DatabaseConfigError } from "./database-url";

afterEach(() => {
  vi.unstubAllEnvs();
});

type Stockage = "memoire" | "navigateur" | "disque" | "erreur";

/** Recopie fidèle de la règle de PGlite 0.5.17 (parse du dataDir + choix du FS). */
function stockagePglite(dataDir: string | null): Stockage {
  let d = dataDir ?? "";
  if (d.startsWith("file://")) {
    d = d.slice(7);
    return d ? "disque" : "erreur";
  }
  let navigateur = false;
  if (d.startsWith("idb://")) [d, navigateur] = [d.slice(6), true];
  else if (d.startsWith("opfs-ahp://")) [d, navigateur] = [d.slice(11), true];
  else if (d.startsWith("memfs2opfs://")) [d, navigateur] = [d.slice(13), true];
  else if (!d || d.startsWith("memory://")) return "memoire";
  if (navigateur) return d ? "navigateur" : "memoire";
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

const NAVIGATEUR_VIDE = ["idb://", "opfs-ahp://", "memfs2opfs://"];

describe("QA T14c tour 3 — preuve avec la PGlite installée", () => {
  it.each(NAVIGATEUR_VIDE)(
    "new PGlite(%j) sous Node : s'ouvre EN MÉMOIRE (table perdue à la réouverture)",
    async (dataDir) => {
      const premier = new PGlite(dataDir);
      await premier.exec("create table preuve_qa3 (x int)");
      await premier.close();
      const second = new PGlite(dataDir);
      const r = await second.query<{ n: number }>(
        "select count(*)::int as n from pg_tables where tablename = 'preuve_qa3'",
      );
      await second.close();
      expect(r.rows[0]?.n).toBe(0);
      expect(stockagePglite(dataDir)).toBe("memoire");
    },
    120_000,
  );

  it("new PGlite(\"idb://<nom>\") sous Node : échoue (pas de base en mémoire silencieuse)", async () => {
    const db = new PGlite("idb://qa3");
    await expect(db.waitReady).rejects.toThrow(/indexedDB/);
    expect(stockagePglite("idb://qa3")).toBe("navigateur");
  }, 120_000);
});

describe("QA T14c tour 3 — production : stockages navigateur au nom vide = mémoire, donc refusés", () => {
  it.each(["pglite:idb://", "pglite:opfs-ahp://", "pglite:memfs2opfs://", " pglite: idb:// "])(
    "production, %j : refusée (PGlite la garderait en mémoire)",
    (valeur) => {
      expect(() => checkDatabaseUrl(valeur, "production")).toThrow(/base en mémoire refusée en production/);
      expect(() => resolveDatabaseTarget(valeur, "production")).toThrow(DatabaseConfigError);
    },
  );

  it("production via createDatabase : `pglite:idb://` refusée avant d'ouvrir la base", async () => {
    vi.stubEnv("NODE_ENV", "production");
    let handle: ReturnType<typeof createDatabase> | undefined;
    try {
      expect(() => {
        handle = createDatabase("pglite:idb://");
      }).toThrow(DatabaseConfigError);
    } finally {
      await handle?.close();
    }
  }, 120_000);
});

/** Écritures PGlite passant par chaque branche de la règle de PGlite. */
const VARIANTES = [
  "pglite:",
  "pglite:memory",
  "pglite:memory://",
  "pglite:memory://qa",
  "pglite: memory://prod ",
  "pglite:idb://",
  "pglite:idb://tevee",
  "pglite:opfs-ahp://",
  "pglite:opfs-ahp://tevee",
  "pglite:memfs2opfs://",
  "pglite:memfs2opfs://tevee",
  "pglite:file://",
  "pglite:file://./.pglite/prod",
  "pglite:file://memory://x",
  "pglite:IDB://",
  "pglite:./memory://x",
  "pglite:./.pglite/e2e",
  "pglite:/var/lib/tevee/pglite",
];

describe("QA T14c tour 3 — propriété avec la vraie règle de PGlite", () => {
  it("aucune valeur acceptée en production n'ouvre une base en mémoire", () => {
    const fautives = VARIANTES.filter((v) => {
      if (!accepteeEnProduction(v)) return false;
      const cible = resolveDatabaseTarget(v, "production");
      return cible.kind === "pglite" && stockagePglite(cible.dataDir) === "memoire";
    });
    expect(fautives).toEqual([]);
  });

  it("non-régression : dossiers sur disque et noms de stockage non vides acceptés en production", () => {
    for (const v of ["pglite:./.pglite/e2e", "pglite:/var/lib/tevee/pglite", "pglite:file://./.pglite/prod", "pglite:IDB://"]) {
      expect(accepteeEnProduction(v), v).toBe(true);
      const cible = resolveDatabaseTarget(v, "production");
      expect(stockagePglite(cible.kind === "pglite" ? cible.dataDir : null), v).toBe("disque");
    }
  });
});
