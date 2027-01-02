// T96a : `pgliteDiskPath` testé directement (chemin absolu `pglite:file:///…`
// et relatif), et `ensurePgliteParentDir` qui ne vérifie l'adresse qu'une fois,
// avec les mêmes refus et les mêmes messages qu'avant.
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resolveDatabaseTarget } from "./client";
import * as databaseUrl from "./database-url";
import { ensurePgliteParentDir } from "./pglite-dir";

const { pgliteDiskPath } = databaseUrl;

describe("pgliteDiskPath", () => {
  it("chemin absolu (pglite:file:///…) : file:// retiré une fois, chemin absolu gardé", () => {
    expect(pgliteDiskPath("pglite:file:///var/lib/tevee/base")).toBe("/var/lib/tevee/base");
    expect(pgliteDiskPath("pglite:/var/lib/tevee/base")).toBe("/var/lib/tevee/base");
  });

  it("chemin relatif : rendu tel quel, avec ou sans file://", () => {
    expect(pgliteDiskPath("pglite:./.pglite/dev")).toBe("./.pglite/dev");
    expect(pgliteDiskPath("pglite:file://./.pglite/dev")).toBe("./.pglite/dev");
    expect(pgliteDiskPath("pglite:.pglite/dev")).toBe(".pglite/dev");
  });

  it.each(["", "pglite:", "pglite:memory", "pglite:memory://x", "pglite:idb://", "pglite:idb://nom", "pglite:file://"])(
    "%j : pas sur disque → null",
    (value) => {
      expect(pgliteDiskPath(value)).toBeNull();
    },
  );
});

describe("ensurePgliteParentDir : une seule vérification de l'adresse", () => {
  let dossier: string;
  let ancienDossier: string;

  beforeEach(() => {
    dossier = mkdtempSync(path.join(os.tmpdir(), "tevee-t96a-"));
    ancienDossier = process.cwd();
    process.chdir(dossier);
  });

  afterEach(() => {
    process.chdir(ancienDossier);
    rmSync(dossier, { recursive: true, force: true });
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  it("chemin absolu et relatif : dossier parent créé, base elle-même pas créée", () => {
    const absolu = path.join(dossier, "abs", "base");
    ensurePgliteParentDir(`pglite:file://${absolu}`);
    expect(existsSync(path.dirname(absolu))).toBe(true);
    expect(existsSync(absolu)).toBe(false);

    ensurePgliteParentDir("pglite:./rel/base");
    expect(existsSync(path.join(dossier, "rel"))).toBe(true);
    expect(existsSync(path.join(dossier, "rel", "base"))).toBe(false);
  });

  it.each(["pglite:./rel/base", "pglite:memory", "postgres://u:p@localhost:5432/tevee", "", undefined])(
    "%j : checkDatabaseUrl appelé une seule fois",
    (url) => {
      const espion = vi.spyOn(databaseUrl, "checkDatabaseUrl");
      ensurePgliteParentDir(url);
      expect(espion).toHaveBeenCalledTimes(1);
    },
  );

  it("PostgreSQL et base en mémoire : rien créé", () => {
    ensurePgliteParentDir("postgres://u:p@localhost:5432/tevee");
    ensurePgliteParentDir("pglite:memory");
    ensurePgliteParentDir("");
    ensurePgliteParentDir(undefined);
    expect(existsSync(path.join(dossier, "postgres:"))).toBe(false);
    expect(existsSync(path.join(dossier, "s:"))).toBe(false);
  });

  it.each([
    "pglite:idb://nom",
    "pglite:opfs-ahp://nom",
    "pglite:memfs2opfs://nom",
    "pglite:file://",
    "mysql://localhost/tevee",
    "PGLITE:./x",
  ])("%j : même refus, même message que resolveDatabaseTarget, rien créé", (url) => {
    let attendu: unknown;
    try {
      resolveDatabaseTarget(url);
    } catch (error) {
      attendu = error;
    }
    expect(attendu).toBeInstanceOf(databaseUrl.DatabaseConfigError);
    expect(() => ensurePgliteParentDir(url)).toThrow((attendu as Error).message);
    expect(() => ensurePgliteParentDir(url)).toThrow(databaseUrl.DatabaseConfigError);
  });

  it("production : base en mémoire refusée comme avant", () => {
    vi.stubEnv("NODE_ENV", "production");
    expect(() => ensurePgliteParentDir("pglite:memory")).toThrow(databaseUrl.DatabaseConfigError);
    expect(() => ensurePgliteParentDir(undefined)).toThrow(databaseUrl.DatabaseConfigError);
    ensurePgliteParentDir("pglite:./prod/base");
    expect(existsSync(path.join(dossier, "prod"))).toBe(true);
  });
});
