// T14zf — QA (tour 2) : préparation du dossier d'une base PGlite sur disque
// (`ensurePgliteParentDir`, utilisé par db:migrate, db:seed et create-admin).
// Règle de la PGlite installée (0.5.17, `dist/chunk-*.js` puis `fs/nodefs.js`) :
// `file://` est retiré UNE fois, en minuscules seulement ; le reste est passé à
// `path.resolve` (dossier courant) ; PGlite crée le dossier de la base avec un
// `mkdirSync` NON récursif, donc son dossier parent doit exister.
// Ici, chaque cas est confirmé par une vraie ouverture de PGlite : la base doit
// s'ouvrir juste après la préparation, et son `PG_VERSION` être là où on l'attend.
import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { sql } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createAdmin } from "@/server/auth/bootstrap";
import { createDatabase } from "./client";
import { DatabaseConfigError } from "./database-url";
import { migrateDatabase } from "./migrate-database";
import { ensurePgliteParentDir } from "./pglite-dir";
import { clients, users } from "./schema";
import { seed } from "./seed";

const LENT = 180_000;

let dossier: string;
let ancienDossier: string;

beforeEach(() => {
  dossier = mkdtempSync(path.join(os.tmpdir(), "tevee-t14zf-qa2-"));
  ancienDossier = process.cwd();
  // Les formes relatives sont résolues depuis le dossier courant (comme PGlite) :
  // on le place dans un dossier vide pour voir tout ce qui y apparaît.
  process.chdir(dossier);
});

afterEach(() => {
  process.chdir(ancienDossier);
  rmSync(dossier, { recursive: true, force: true });
  vi.unstubAllEnvs();
});

/** Ouvre vraiment la base (PGlite crée son dossier), lit une ligne, ferme. */
async function ouvrir(url: string): Promise<void> {
  const handle = createDatabase(url);
  try {
    await handle.db.execute(sql`select 1`);
  } finally {
    await handle.close();
  }
}

function contenu(...morceaux: string[]): string[] {
  return readdirSync(path.join(dossier, ...morceaux)).sort();
}

describe("T14zf QA2 — ensurePgliteParentDir : dossier parent de la base, comme PGlite", () => {
  it(
    "`pglite:file://<chemin absolu>` (donc file:///…) : crée le parent seulement, PGlite ouvre la base au bon endroit",
    async () => {
      const base = path.join(dossier, "abs", "profond", "base");
      const url = `pglite:file://${base}`;
      expect(url.startsWith("pglite:file:///")).toBe(true);
      ensurePgliteParentDir(url);
      expect(contenu()).toEqual(["abs"]);
      expect(contenu("abs", "profond")).toEqual([]);
      await ouvrir(url);
      expect(existsSync(path.join(base, "PG_VERSION"))).toBe(true);
      expect(contenu()).toEqual(["abs"]);
    },
    LENT,
  );

  it(
    "`pglite:file://./rel/base` et `pglite:file://rel2/base` (relatifs) : dossier `rel` et `rel2` dans le dossier courant",
    async () => {
      ensurePgliteParentDir("pglite:file://./rel/base");
      ensurePgliteParentDir("pglite:file://rel2/base");
      expect(contenu()).toEqual(["rel", "rel2"]);
      expect(contenu("rel")).toEqual([]);
      await ouvrir("pglite:file://./rel/base");
      await ouvrir("pglite:file://rel2/base");
      expect(existsSync(path.join(dossier, "rel", "base", "PG_VERSION"))).toBe(true);
      expect(existsSync(path.join(dossier, "rel2", "base", "PG_VERSION"))).toBe(true);
      expect(contenu()).toEqual(["rel", "rel2"]);
    },
    LENT,
  );

  it("témoin : sans préparation, PGlite ne crée pas le dossier parent (le test sait voir l'échec)", async () => {
    await expect(ouvrir("pglite:file://./absent/base")).rejects.toThrow();
  });

  it(
    "`pglite:FILE://maj/base` : PGlite ne reconnaît `file://` qu'en minuscules → dossier sur disque nommé « FILE: »",
    async () => {
      ensurePgliteParentDir("pglite:FILE://maj/base");
      // path.resolve("FILE://maj/base") = <courant>/FILE:/maj/base
      expect(contenu()).toEqual(["FILE:"]);
      expect(contenu("FILE:")).toEqual(["maj"]);
      expect(contenu("FILE:", "maj")).toEqual([]);
      await ouvrir("pglite:FILE://maj/base");
      expect(existsSync(path.join(dossier, "FILE:", "maj", "base", "PG_VERSION"))).toBe(true);
    },
    LENT,
  );

  it(
    "`pglite:file://idb://x/base` : `file://` retiré une seule fois → dossier « idb: » sur disque (pas un refus)",
    async () => {
      ensurePgliteParentDir("pglite:file://idb://x/base");
      expect(contenu()).toEqual(["idb:"]);
      await ouvrir("pglite:file://idb://x/base");
      expect(existsSync(path.join(dossier, "idb:", "x", "base", "PG_VERSION"))).toBe(true);
    },
    LENT,
  );

  it(
    "`pglite:file://file://y/base` : un seul `file://` retiré → dossier « file: » voulu, comme PGlite",
    async () => {
      ensurePgliteParentDir("pglite:file://file://y/base");
      expect(contenu()).toEqual(["file:"]);
      await ouvrir("pglite:file://file://y/base");
      expect(existsSync(path.join(dossier, "file:", "y", "base", "PG_VERSION"))).toBe(true);
    },
    LENT,
  );

  it("`pglite:file://memory://m/base` : sur disque (dossier « memory: »), pas en mémoire", () => {
    ensurePgliteParentDir("pglite:file://memory://m/base");
    expect(contenu()).toEqual(["memory:"]);
    expect(contenu("memory:")).toEqual(["m"]);
  });

  it(
    "espaces autour de l'adresse et après `pglite:` : ignorés, même dossier que PGlite",
    async () => {
      const url = "  pglite:  file://./esp/base \t";
      ensurePgliteParentDir(url);
      expect(contenu()).toEqual(["esp"]);
      await ouvrir(url);
      expect(existsSync(path.join(dossier, "esp", "base", "PG_VERSION"))).toBe(true);
    },
    LENT,
  );

  it("préparation répétée, dossier parent déjà là, chemin final avec « / » : sans erreur", () => {
    ensurePgliteParentDir("pglite:file://./deux/base");
    ensurePgliteParentDir("pglite:file://./deux/base");
    ensurePgliteParentDir("pglite:file://./deux/autre/");
    expect(contenu()).toEqual(["deux"]);
    expect(contenu("deux")).toEqual([]);
  });

  it("bases en mémoire et PostgreSQL : rien créé, aucune erreur (hors production)", () => {
    vi.stubEnv("NODE_ENV", "test");
    for (const url of [
      undefined,
      "",
      "   ",
      "pglite:",
      "pglite:memory",
      " pglite: memory ",
      "pglite:memory://nom",
      "pglite:idb://",
      "pglite:opfs-ahp://",
      "pglite:memfs2opfs://",
      "postgres://utilisateur:motdepasse@localhost:5432/base",
    ]) {
      expect(() => ensurePgliteParentDir(url), String(url)).not.toThrow();
    }
    expect(contenu()).toEqual([]);
  });

  it("formes refusées : DatabaseConfigError claire, rien créé", () => {
    vi.stubEnv("NODE_ENV", "test");
    const cas: Array<[string, RegExp]> = [
      ["pglite:file://", /il manque le dossier/],
      ["pglite:file://   ", /il manque le dossier/],
      ["pglite:idb://nav/base", /stockage de navigateur/],
      ["pglite:opfs-ahp://nav/base", /stockage de navigateur/],
      [" pglite: memfs2opfs://nav/base", /stockage de navigateur/],
      [`pglite:idb://${dossier}/nav/base`, /stockage de navigateur/],
      ["PGLITE:./maj/base", /n'est pas une adresse de base acceptée/],
      ["mysql://localhost/base", /n'est pas une adresse de base acceptée/],
    ];
    for (const [url, message] of cas) {
      let erreur: unknown;
      try {
        ensurePgliteParentDir(url);
      } catch (e) {
        erreur = e;
      }
      expect(erreur, url).toBeInstanceOf(DatabaseConfigError);
      expect((erreur as Error).message, url).toMatch(message);
      expect((erreur as Error).message, url).not.toContain("nav/base");
    }
    expect(contenu()).toEqual([]);
  });

  it("production (NODE_ENV « Production », avec espaces) : mémoire refusée, `pglite:file://<dossier>` préparé", () => {
    vi.stubEnv("NODE_ENV", " Production ");
    expect(() => ensurePgliteParentDir("pglite:memory")).toThrow(DatabaseConfigError);
    expect(() => ensurePgliteParentDir(undefined)).toThrow(DatabaseConfigError);
    expect(contenu()).toEqual([]);
    ensurePgliteParentDir("pglite:file://./prod/base");
    expect(contenu()).toEqual(["prod"]);
  });
});

describe("T14zf QA2 — parcours réels avec `pglite:file://` (dossiers absents au départ)", () => {
  it(
    "db:migrate sur `pglite:file://<dossier>/sous/base`, relecture, 2e lancement « à jour », même base sans file://",
    async () => {
      const base = path.join(dossier, "sous", "base");
      const url = `pglite:file://${base}`;
      const premier = await migrateDatabase(url);
      expect(premier).toMatchObject({ status: "applied" });
      expect((premier as { count: number }).count).toBeGreaterThan(0);
      expect(existsSync(path.join(base, "PG_VERSION"))).toBe(true);
      expect(contenu()).toEqual(["sous"]);
      await expect(migrateDatabase(url)).resolves.toEqual({ status: "current" });
      // Même dossier désigné sans file:// : la base déjà migrée est retrouvée.
      await expect(migrateDatabase(`pglite:${base}`)).resolves.toEqual({ status: "current" });
      const handle = createDatabase(url);
      try {
        const rows = await handle.db.select().from(clients);
        expect(rows).toEqual([]);
      } finally {
        await handle.close();
      }
    },
    LENT,
  );

  it(
    "db:seed sur `pglite:file://./graine/base` : données relues après fermeture",
    async () => {
      vi.spyOn(console, "log").mockImplementation(() => {});
      await seed("pglite:file://./graine/base");
      expect(contenu()).toEqual(["graine"]);
      const handle = createDatabase("pglite:file://./graine/base");
      try {
        const rows = await handle.db.select({ name: clients.name }).from(clients);
        expect(rows.map((r) => r.name).sort()).toEqual(["Boulangerie Martin", "Le Comptoir"]);
      } finally {
        await handle.close();
      }
    },
    LENT,
  );

  it(
    "create-admin sur `pglite:file://./admin/base` : compte créé, relu après fermeture, 2e lancement idempotent",
    async () => {
      const url = "pglite:file://./admin/base";
      const input = { email: "qa-t14zf@example.com", password: "un-mot-de-passe-solide" };
      await expect(createAdmin(url, input)).resolves.toMatchObject({ created: true });
      await expect(createAdmin(url, input)).resolves.toMatchObject({ created: false });
      expect(contenu()).toEqual(["admin"]);
      const handle = createDatabase(url);
      try {
        const rows = await handle.db.select({ email: users.email, role: users.role }).from(users);
        expect(rows).toEqual([{ email: "qa-t14zf@example.com", role: "admin" }]);
      } finally {
        await handle.close();
      }
    },
    LENT,
  );

  it("create-admin et db:seed avec une forme refusée : erreur claire, rien créé", async () => {
    const input = { email: "qa-t14zf@example.com", password: "un-mot-de-passe-solide" };
    await expect(createAdmin("pglite:idb://nav/base", input)).rejects.toBeInstanceOf(DatabaseConfigError);
    await expect(createAdmin("pglite:file://", input)).rejects.toBeInstanceOf(DatabaseConfigError);
    await expect(seed("pglite:opfs-ahp://nav/base")).rejects.toBeInstanceOf(DatabaseConfigError);
    await expect(seed("pglite:file://")).rejects.toBeInstanceOf(DatabaseConfigError);
    expect(contenu()).toEqual([]);
  });
});
