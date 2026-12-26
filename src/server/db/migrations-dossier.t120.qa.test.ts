// T120 (QA) — dossier des migrations : cas limites (chemin relatif, espaces,
// liens symboliques, journal vide ou illisible), aucune connexion à
// PostgreSQL, base PGlite existante intacte, vraie commande `npm run db:migrate`.
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MIGRATIONS_FOLDER } from "./client";
import { DatabaseConfigError } from "./database-url";
import { checkMigrationsFolder } from "./migrate-database";
import { EXPECTED_MIGRATIONS } from "./migration-state";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const TIMEOUT = 240_000;
const INTROUVABLE_MIGRATIONS_DIR = /Dossier des migrations introuvable.*MIGRATIONS_DIR.*Rien n'a été modifié dans la base/;

let dossier: string;
beforeEach(() => {
  // Des espaces et un mot « secret » dans le chemin : ils ne doivent jamais sortir.
  dossier = mkdtempSync(path.join(os.tmpdir(), "tevee t120qa secretdir-"));
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.resetModules();
  rmSync(dossier, { recursive: true, force: true });
});

function erreurDe(fn: () => unknown): Error {
  try {
    fn();
  } catch (error) {
    return error as Error;
  }
  throw new Error("aucune erreur levée");
}

function journalDans(racine: string, contenu = JSON.stringify({ entries: [] })) {
  mkdirSync(path.join(racine, "meta"), { recursive: true });
  writeFileSync(path.join(racine, "meta", "_journal.json"), contenu);
  return racine;
}

/** Empreinte de tous les fichiers d'un dossier (chemin relatif, taille, contenu). */
function empreinte(racine: string): string[] {
  const lignes: string[] = [];
  const parcourir = (d: string) => {
    for (const nom of readdirSync(d).sort()) {
      const p = path.join(d, nom);
      const s = statSync(p);
      if (s.isDirectory()) parcourir(p);
      else lignes.push(`${path.relative(racine, p)} ${s.size} ${createHash("sha1").update(readFileSync(p)).digest("hex")}`);
    }
  };
  parcourir(racine);
  return lignes;
}

describe("checkMigrationsFolder : chemins particuliers", () => {
  it("chemin relatif (lu depuis le dossier courant, comme Drizzle) : présent accepté, absent refusé", () => {
    const present = journalDans(path.join(dossier, "migr"));
    expect(() => checkMigrationsFolder(path.relative(process.cwd(), present), true)).not.toThrow();
    const erreur = erreurDe(() => checkMigrationsFolder(path.relative(process.cwd(), path.join(dossier, "absent")), true));
    expect(erreur).toBeInstanceOf(DatabaseConfigError);
    expect(erreur.message).toMatch(INTROUVABLE_MIGRATIONS_DIR);
  });

  it("chemin avec espaces : présent accepté", () => {
    const present = journalDans(path.join(dossier, "mes migrations à moi"));
    expect(() => checkMigrationsFolder(present, true)).not.toThrow();
  });

  it("lien symbolique vers un vrai dossier de migrations : accepté", () => {
    const lien = path.join(dossier, "lien");
    symlinkSync(MIGRATIONS_FOLDER, lien, "dir");
    expect(() => checkMigrationsFolder(lien, true)).not.toThrow();
  });

  it("lien symbolique cassé : refusé", () => {
    const lien = path.join(dossier, "lien-casse");
    symlinkSync(path.join(dossier, "nulle-part"), lien, "dir");
    expect(() => checkMigrationsFolder(lien, true)).toThrow(INTROUVABLE_MIGRATIONS_DIR);
  });

  it("journal = lien vers un fichier : accepté ; lien vers un dossier : refusé", () => {
    const a = path.join(dossier, "a");
    mkdirSync(path.join(a, "meta"), { recursive: true });
    symlinkSync(path.join(MIGRATIONS_FOLDER, "meta", "_journal.json"), path.join(a, "meta", "_journal.json"));
    expect(() => checkMigrationsFolder(a, true)).not.toThrow();
    const b = path.join(dossier, "b");
    mkdirSync(path.join(b, "meta", "vrai-dossier"), { recursive: true });
    symlinkSync(path.join(b, "meta", "vrai-dossier"), path.join(b, "meta", "_journal.json"), "dir");
    expect(() => checkMigrationsFolder(b, true)).toThrow(INTROUVABLE_MIGRATIONS_DIR);
  });

  it("_journal.json mal écrit en casse (_Journal.json) : refusé (Linux distingue la casse)", () => {
    const d = path.join(dossier, "casse");
    mkdirSync(path.join(d, "meta"), { recursive: true });
    writeFileSync(path.join(d, "meta", "_Journal.json"), "{}");
    expect(() => checkMigrationsFolder(d, true)).toThrow(INTROUVABLE_MIGRATIONS_DIR);
  });

  it("message identique quel que soit le chemin, sans aucun morceau du chemin", () => {
    for (const custom of [true, false]) {
      const messages = new Set(
        [path.join(dossier, "x"), path.join(dossier, "autre chose", "y"), "relatif/inexistant", ""].map(
          (d) => erreurDe(() => checkMigrationsFolder(d, custom)).message,
        ),
      );
      expect(messages.size).toBe(1);
      const [message] = [...messages];
      expect(message).not.toMatch(/secretdir|t120qa|autre chose|relatif|inexistant|\/tmp/);
      expect(message).toContain("MIGRATIONS_DIR");
    }
  });
});

describe("migrateDatabase : rien n'est ouvert ni écrit", () => {
  async function migrateAvec(migrationsDir: string | undefined) {
    if (migrationsDir === undefined) vi.stubEnv("MIGRATIONS_DIR", "");
    else vi.stubEnv("MIGRATIONS_DIR", migrationsDir);
    vi.resetModules();
    return (await import("./migrate-database")).migrateDatabase;
  }

  it("PostgreSQL : aucune connexion n'arrive au serveur", async () => {
    let connexions = 0;
    const serveur = net.createServer((s) => {
      connexions += 1;
      s.destroy();
    });
    await new Promise<void>((ok) => serveur.listen(0, "127.0.0.1", ok));
    const port = (serveur.address() as net.AddressInfo).port;
    try {
      const migrate = await migrateAvec(path.join(dossier, "absent"));
      const p = migrate(`postgres://tevee:Factice42@127.0.0.1:${port}/tevee`);
      await expect(p).rejects.toMatchObject({ name: "DatabaseConfigError" });
      await expect(p).rejects.toThrow(INTROUVABLE_MIGRATIONS_DIR);
      // Laisse le temps à une éventuelle connexion d'arriver.
      await new Promise((ok) => setTimeout(ok, 300));
      expect(connexions).toBe(0);
    } finally {
      await new Promise((ok) => serveur.close(ok));
    }
  });

  it(
    "PGlite déjà à jour : refus (comportement nouveau, écrit dans decisions.md), fichiers de la base inchangés",
    async () => {
      const base = path.join(dossier, "base");
      const normal = await migrateAvec(undefined);
      await expect(normal(`pglite:${base}`)).resolves.toEqual({ status: "applied", count: EXPECTED_MIGRATIONS.length });
      const avant = empreinte(base);
      expect(avant.length).toBeGreaterThan(0);

      const absent = await migrateAvec(path.join(dossier, "absent"));
      await expect(absent(`pglite:${base}`)).rejects.toThrow(INTROUVABLE_MIGRATIONS_DIR);
      const sansJournal = await migrateAvec(path.join(dossier));
      await expect(sansJournal(`pglite:${base}`)).rejects.toThrow(INTROUVABLE_MIGRATIONS_DIR);
      expect(empreinte(base)).toEqual(avant);
    },
    TIMEOUT,
  );
});

describe("npm run db:migrate (vraie commande, .env.local)", () => {
  const scripts = (JSON.parse(readFileSync(path.join(ROOT, "package.json"), "utf8")) as { scripts: Record<string, string> }).scripts;

  function lancer(envLocal: string): Promise<{ code: number | null; out: string }> {
    writeFileSync(path.join(dossier, ".env.local"), envLocal);
    const [programme, ...options] = scripts["db:migrate"]!.split(" ");
    expect(programme).toBe("tsx");
    const env: NodeJS.ProcessEnv = { ...process.env, NODE_ENV: "development" };
    delete env.DATABASE_URL;
    delete env.MIGRATIONS_DIR;
    return new Promise((ok) => {
      execFile(
        path.join(ROOT, "node_modules/.bin/tsx"),
        ["--tsconfig", path.join(ROOT, "tsconfig.json"), ...options.map((o) => (o.startsWith("scripts/") ? path.join(ROOT, o) : o))],
        { cwd: dossier, env, encoding: "utf8", timeout: TIMEOUT },
        (error, stdout, stderr) => {
          const code = error ? (typeof error.code === "number" ? error.code : null) : 0;
          ok({ code, out: `${stdout}\n${stderr}` });
        },
      );
    });
  }

  it(
    "MIGRATIONS_DIR relatif avec espaces, absent ; DATABASE_URL relatif avec espaces : code 1, base non créée, aucun chemin",
    async () => {
      const r = await lancer("DATABASE_URL=pglite:./ma base\nMIGRATIONS_DIR=./mes migrations\n");
      expect(r.code).toBe(1);
      expect(r.out).toMatch(/Échec\u00a0: Dossier des migrations introuvable.*MIGRATIONS_DIR/);
      expect(r.out).not.toMatch(/secretdir|t120qa|mes migrations|ma base|erreur inattendue|Base mise à jour/);
      expect(existsSync(path.join(dossier, "ma base"))).toBe(false);
      expect(readdirSync(dossier)).toEqual([".env.local"]);
    },
    TIMEOUT,
  );

  it(
    "PostgreSQL et dossier absent : code 1, message du dossier, aucune connexion",
    async () => {
      let connexions = 0;
      const serveur = net.createServer((s) => {
        connexions += 1;
        s.destroy();
      });
      await new Promise<void>((ok) => serveur.listen(0, "127.0.0.1", ok));
      const port = (serveur.address() as net.AddressInfo).port;
      try {
        const r = await lancer(`DATABASE_URL=postgres://tevee:Factice42@127.0.0.1:${port}/tevee\nMIGRATIONS_DIR=${path.join(dossier, "absent")}\n`);
        expect(r.code).toBe(1);
        expect(r.out).toMatch(/Échec\u00a0: Dossier des migrations introuvable.*MIGRATIONS_DIR/);
        expect(r.out).not.toMatch(/Factice42|127\.0\.0\.1|secretdir|ne répond pas/);
        expect(connexions).toBe(0);
      } finally {
        await new Promise((ok) => serveur.close(ok));
      }
    },
    TIMEOUT,
  );

  it(
    "limite : journal présent mais illisible (JSON cassé) — code 1, « Rien n'a été enregistré », aucune migration",
    async () => {
      journalDans(path.join(dossier, "migr"), "{pas du json");
      const r = await lancer(`DATABASE_URL=pglite:./base\nMIGRATIONS_DIR=./migr\n`);
      expect(r.code).toBe(1);
      expect(r.out).toMatch(/Rien n'a été enregistré/);
      expect(r.out).not.toMatch(/Base mise à jour|secretdir|t120qa/);
    },
    TIMEOUT,
  );
});
