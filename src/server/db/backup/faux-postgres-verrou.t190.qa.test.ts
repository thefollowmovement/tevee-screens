// T190 (QA) : cas limites de l'aide partagée src/test-utils/faux-postgres.ts
// (valeurs par défaut, variantes) et du refus « une autre restauration est
// déjà en cours dans ce dossier. » provoqué dans d'autres ordres de lancement
// (verrou pris avant, deux restaurations lancées ensemble, autre chemin vers
// le même dossier), toujours comparé au texte exact.
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { baseMuette, baseVideAvant, fauxPostgres, INFO, interrompu, MEDIA, VIDE } from "@/test-utils/faux-postgres";
import { backup } from "./backup";
import { BackupError, describeBackupError, lockFolder, type RunTool } from "./common";
import { restore, type RestoreOptions } from "./restore";

const BUSY = "une autre restauration est déjà en cours dans ce dossier.";
const OPTS: Parameters<RunTool>[2] = { env: {} };

describe("aide partagée faux-postgres : valeurs par défaut et variantes", () => {
  let dossier: string;
  beforeEach(() => {
    dossier = mkdtempSync(path.join(os.tmpdir(), "tevee-t190-qa-faux-"));
  });
  afterEach(() => rmSync(dossier, { recursive: true, force: true }));

  it("--version : « <commande> (PostgreSQL) 16.4 » par défaut, la version demandée sinon ; rien d'écrit, `pendant` non appelé", async () => {
    const pendant = vi.fn();
    expect(await fauxPostgres({ pendant })("pg_dump", ["--version"], OPTS)).toEqual({ code: 0, stdout: "pg_dump (PostgreSQL) 16.4\n", stderr: "" });
    expect(await fauxPostgres({ version: 17, code: 3, stderr: "x" })("pg_restore", ["--version"], OPTS)).toEqual({
      code: 0, stdout: "pg_restore (PostgreSQL) 17.4\n", stderr: "",
    });
    expect(pendant).not.toHaveBeenCalled();
  });

  it("vraie commande : copie écrite dans --file=…, `pendant` appelé une fois, code 0 et stderr vide par défaut", async () => {
    const sortie = path.join(dossier, "base.dump");
    const pendant = vi.fn(() => expect(readFileSync(sortie, "utf8")).toBe("copie de la base"));
    expect(await fauxPostgres({ pendant })("pg_dump", ["--format=custom", `--file=${sortie}`], OPTS)).toEqual({ code: 0, stdout: "", stderr: "" });
    expect(pendant).toHaveBeenCalledTimes(1);
    expect(await fauxPostgres()("pg_restore", ["--dbname=x"], OPTS)).toEqual({ code: 0, stdout: "", stderr: "" });
    expect(readdirSync(dossier)).toEqual(["base.dump"]);
  });

  it("code `null` (commande tuée) gardé tel quel, pas remplacé par 0 ; code et stderr demandés rendus", async () => {
    expect(await fauxPostgres({ code: null })("pg_restore", ["--dbname=x"], OPTS)).toEqual({ code: null, stdout: "", stderr: "" });
    expect(await fauxPostgres({ code: 1, stderr: "relation already exists" })("pg_restore", [], OPTS)).toEqual({
      code: 1, stdout: "", stderr: "relation already exists",
    });
  });

  it("INFO, VIDE, MEDIA : base à jour avec un média ; VIDE ne diffère que par objects et lastMigration", () => {
    expect(MEDIA).toMatch(/^media\/[0-9a-f-]{36}\.mp4$/);
    expect(INFO).toEqual({
      serverMajor: 16, sizeBytes: 1000, objects: 50, lastMigration: 1_790_000_000_000, migrations: { status: "current" }, mediaFiles: [MEDIA], otherFiles: [],
    });
    expect(VIDE).toEqual({ ...INFO, objects: 0, lastMigration: null });
  });

  it("interrompu : une Error « Interrompu. » nommée AbortError, neuve à chaque appel", () => {
    const e = interrompu();
    expect(e).toBeInstanceOf(Error);
    expect(e.name).toBe("AbortError");
    expect(e.message).toBe("Interrompu.");
    expect(interrompu()).not.toBe(e);
  });

  it("baseMuette : VIDE (ou `avant`) une seule fois, puis « coupée » à chaque appel ; deux bases muettes sont indépendantes", async () => {
    const muette = baseMuette();
    expect(await muette()).toBe(VIDE);
    await expect(muette()).rejects.toThrow(new Error("coupée"));
    await expect(muette()).rejects.toThrow(new Error("coupée"));
    const autre = baseMuette(INFO);
    expect(await autre()).toBe(INFO);
    await expect(autre()).rejects.toThrow(new Error("coupée"));
    expect(await baseMuette()()).toBe(VIDE);
  });

  it("baseVideAvant : VIDE une seule fois, puis `apres` à chaque appel", async () => {
    const suite = baseVideAvant(INFO);
    expect(await suite()).toBe(VIDE);
    expect(await suite()).toBe(INFO);
    expect(await suite()).toBe(INFO);
    expect(await baseVideAvant(VIDE)()).toBe(VIDE);
  });
});

describe("refus « une autre restauration est déjà en cours » : autres ordres de lancement, texte exact", () => {
  let dossier: string;
  let stockage: string;
  let cible: string;
  let source: string;
  const env = (plus: Record<string, string> = {}) => ({
    DATABASE_URL: "postgres://u:p@hote.example.com/tevee", STORAGE_DIR: stockage, BACKUP_DIR: path.join(dossier, "sauvegardes"), ...plus,
  });
  const restaurer = (options: Partial<RestoreOptions> = {}, storageDir = cible) =>
    restore({ env: env({ STORAGE_DIR: storageDir }), folder: source, forcePostgres: true, run: fauxPostgres(), inspect: baseVideAvant(INFO), ...options });
  /** Erreur d'une promesse qui DOIT échouer : le test rougit si elle réussit. */
  const erreur = (promesse: Promise<unknown>) =>
    promesse.then(
      () => {
        throw new Error("la restauration aurait dû être refusée");
      },
      (e: unknown) => e,
    );
  const verifierRefus = (e: unknown) => {
    expect(e).toBeInstanceOf(BackupError);
    expect((e as Error).message).toBe(BUSY);
    expect(describeBackupError(e)).toBe(BUSY);
  };

  beforeEach(async () => {
    dossier = realpathSync(mkdtempSync(path.join(os.tmpdir(), "tevee-t190-qa-")));
    stockage = path.join(dossier, "stockage");
    cible = path.join(dossier, "cible");
    mkdirSync(path.join(stockage, "media"), { recursive: true });
    mkdirSync(path.join(dossier, "sauvegardes"));
    writeFileSync(path.join(stockage, MEDIA), "video");
    source = (await backup({ env: env(), now: () => new Date("2026-12-17T02:30:00Z"), run: fauxPostgres(), inspect: async () => INFO })).folder;
    vi.spyOn(process, "getuid").mockReturnValue(1000);
  });
  afterEach(() => {
    vi.restoreAllMocks();
    rmSync(dossier, { recursive: true, force: true });
  });

  it("verrou déjà pris AVANT le lancement (STORAGE_DIR pas encore créé) : refus au texte exact, ni PostgreSQL ni la base touchés, rien créé", async () => {
    const run = vi.fn(fauxPostgres());
    const inspect = baseVideAvant(INFO);
    const rendre = await lockFolder(cible, "pris par un autre");
    try {
      verifierRefus(await erreur(restaurer({ run, inspect })));
      expect(run).not.toHaveBeenCalled();
      expect(inspect).not.toHaveBeenCalled();
      expect(existsSync(cible)).toBe(false);
    } finally {
      await rendre();
    }
    // Verrou rendu : la même restauration passe.
    expect(await restaurer()).toMatchObject({ files: { count: 1 } });
    expect(readdirSync(cible)).toEqual(["media"]);
  });

  it("verrou déjà pris sur un STORAGE_DIR existant et vide, atteint par un lien symbolique : même refus, dossier laissé vide", async () => {
    mkdirSync(cible);
    const lien = path.join(dossier, "lien-vers-cible");
    symlinkSync(cible, lien);
    const rendre = await lockFolder(cible, "pris");
    try {
      verifierRefus(await erreur(restaurer({}, lien)));
      expect(readdirSync(cible)).toEqual([]);
    } finally {
      await rendre();
    }
  });

  it("deux restaurations lancées ensemble vers le même dossier : l'une passe, l'autre est refusée au texte exact (quel que soit l'ordre)", async () => {
    let ouvrir!: () => void;
    const porte = new Promise<void>((resolve) => (ouvrir = resolve));
    // Celle qui a le verrou attend, pendant pg_restore, que l'autre ait répondu.
    const run: RunTool = async (command, args, options) => {
      if (args[0] !== "--version") await porte;
      return fauxPostgres()(command, args, options);
    };
    const issues = [restaurer({ run }), restaurer({ run })].map((p) => p.then((r) => ({ ok: r }), (e: unknown) => ({ e })));
    const premiere = await Promise.race(issues);
    ouvrir();
    const [a, b] = await Promise.all(issues);
    expect("e" in premiere).toBe(true);
    const refus = [a, b].filter((issue) => "e" in issue);
    const reussies = [a, b].filter((issue) => "ok" in issue);
    expect(refus).toHaveLength(1);
    expect(reussies).toHaveLength(1);
    verifierRefus((refus[0] as { e: unknown }).e);
    expect(reussies[0]).toMatchObject({ ok: { files: { count: 1 } } });
    expect(readdirSync(cible)).toEqual(["media"]);
  });

  it("le verrou est par dossier : une restauration vers un autre STORAGE_DIR pendant la première n'est pas refusée", async () => {
    const autre = path.join(dossier, "autre-cible");
    let seconde: Promise<unknown> | undefined;
    const run: RunTool = async (command, args, options) => {
      if (args[0] !== "--version") seconde ??= restaurer({}, autre);
      await seconde;
      return fauxPostgres()(command, args, options);
    };
    expect(await restaurer({ run })).toMatchObject({ files: { count: 1 } });
    expect(await seconde).toMatchObject({ files: { count: 1 } });
    expect(readdirSync(autre)).toEqual(["media"]);
  });

  it("une restauration qui échoue (base pas vide) rend le verrou : la suivante n'est pas refusée « déjà en cours »", async () => {
    const e = await erreur(restaurer({ inspect: vi.fn(async () => INFO) }));
    expect(e).toBeInstanceOf(BackupError);
    expect((e as Error).message).not.toBe(BUSY);
    expect(await restaurer()).toMatchObject({ files: { count: 1 } });
  });
});
