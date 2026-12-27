// T143 : messages de la restauration et de BACKUP_KEEP_DAYS au texte exact,
// insécable comprise. Chaque message est vraiment provoqué (faux programmes de
// PostgreSQL, comme prevenir.t71), puis comparé en entier : remettre une
// espace ordinaire avant « ; : ? ! » dans le code fait rougir ce fichier.
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { backup, readKeepDays } from "./backup";
import { BackupError, describeBackupError, type DatabaseInfo, type RunTool } from "./common";
import { restore, type RestoreOptions } from "./restore";

const GUIDE = "Suivez docs/installation.md, « Revenir en arrière »";
const INCOMPLETE =
  "la base est restaurée, mais les fichiers remis en place ne correspondent pas à la sauvegarde (l'application tournait-elle\u00a0?). " +
  "Ne démarrez pas l'application\u00a0: arrêtez tout, puis recommencez avec une base et un dossier vides.";
const UNKNOWN_STATE =
  "commande interrompue à la fin, et la base ne répond plus\u00a0: on ne sait pas si elle est restaurée. Les fichiers n'ont pas été mis en place. " +
  `Ne démarrez pas l'application\u00a0: créez une nouvelle base vide, puis recommencez. ${GUIDE}.`;
const IN_PLACE_UNCHECKED =
  "la base est restaurée et les fichiers sont en place, mais la base ne répond plus\u00a0: la dernière vérification n'a pas pu se faire. " +
  "Ne recommencez pas. Vérifiez que PostgreSQL est démarré, puis lancez « npm run db:migrate » avant de démarrer l'application.";
const KEEP_DAYS =
  "BACKUP_KEEP_DAYS est invalide\u00a0: indiquez un nombre entier de jours, 1 au moins (30 si la ligne est absente).";

const MEDIA = "media/00000000-0000-4000-8000-000000000001.mp4";
const INFO: DatabaseInfo = {
  serverMajor: 16, sizeBytes: 1000, objects: 50, lastMigration: 1_790_000_000_000, migrations: { status: "current" }, mediaFiles: [MEDIA], otherFiles: [],
};
const VIDE: DatabaseInfo = { ...INFO, objects: 0, lastMigration: null };

/** Faux programmes de PostgreSQL ; `pendant` : appelé pendant la vraie commande. */
const faux =
  (pendant?: () => void): RunTool =>
  async (command, args) => {
    if (args[0] === "--version") return { code: 0, stdout: `${command} (PostgreSQL) 16.4\n`, stderr: "" };
    const sortie = args.find((a) => a.startsWith("--file="))?.slice(7);
    if (sortie) writeFileSync(sortie, "copie de la base");
    pendant?.();
    return { code: 0, stdout: "", stderr: "" };
  };
/** Base vide avant la restauration, puis muette. */
const muette = () => vi.fn(async (): Promise<DatabaseInfo> => Promise.reject(new Error("coupée"))).mockResolvedValueOnce(VIDE);
const interrompu = () => Object.assign(new Error("Interrompu."), { name: "AbortError" });
const erreur = (promesse: Promise<unknown>) => promesse.then(() => null, (e: unknown) => e);

let dossier: string;
let stockage: string;
let cible: string;
let source: string;
const env = (plus: Record<string, string> = {}) => ({
  DATABASE_URL: "postgres://u:p@hote.example.com/tevee", STORAGE_DIR: stockage, BACKUP_DIR: path.join(dossier, "sauvegardes"), ...plus,
});
const restaurer = (options: Partial<RestoreOptions> = {}) =>
  restore({ env: env({ STORAGE_DIR: cible }), folder: source, forcePostgres: true, run: faux(), inspect: vi.fn(async () => INFO).mockResolvedValueOnce(VIDE), ...options });

beforeEach(async () => {
  dossier = mkdtempSync(path.join(os.tmpdir(), "tevee-t143-"));
  stockage = path.join(dossier, "stockage");
  cible = path.join(dossier, "cible");
  mkdirSync(path.join(stockage, "media"), { recursive: true });
  mkdirSync(path.join(dossier, "sauvegardes"));
  writeFileSync(path.join(stockage, MEDIA), "video");
  source = (await backup({ env: env(), now: () => new Date("2026-12-17T02:30:00Z"), run: faux(), inspect: async () => INFO })).folder;
  vi.spyOn(process, "getuid").mockReturnValue(1000);
});
afterEach(() => {
  vi.restoreAllMocks();
  rmSync(dossier, { recursive: true, force: true });
});

describe("restauration : messages au texte exact", () => {
  it("INCOMPLETE : un fichier arrivé dans STORAGE_DIR pendant pg_restore (compte faux)", async () => {
    const e = await erreur(restaurer({ run: faux(() => writeFileSync(path.join(cible, "intrus.txt"), "x")) }));
    expect(e).toBeInstanceOf(BackupError);
    expect((e as Error).message).toBe(INCOMPLETE);
    expect(describeBackupError(e)).toBe(INCOMPLETE);
  });

  it("INCOMPLETE : un dossier « media » arrivé pendant pg_restore (renommage impossible), cause gardée", async () => {
    const e = await erreur(
      restaurer({
        run: faux(() => {
          mkdirSync(path.join(cible, "media"));
          writeFileSync(path.join(cible, "media", "intrus.jpg"), "x");
        }),
      }),
    );
    expect(e).toBeInstanceOf(BackupError);
    expect((e as Error).message).toBe(INCOMPLETE);
    expect((e as Error).cause).toBeInstanceOf(Error);
  });

  it("UNKNOWN_STATE : arrêt pendant pg_restore, puis base muette", async () => {
    const arret = new AbortController();
    const pendant = () => {
      arret.abort();
      throw interrompu();
    };
    const e = await erreur(restaurer({ signal: arret.signal, run: faux(pendant), inspect: muette() }));
    expect(e).toBeInstanceOf(BackupError);
    expect((e as Error).message).toBe(UNKNOWN_STATE);
    expect(describeBackupError(e)).toBe(UNKNOWN_STATE);
    expect(existsSync(cible)).toBe(false);
  });

  it("IN_PLACE_UNCHECKED : tout est en place, la base ne répond plus à la dernière vérification", async () => {
    const e = await erreur(restaurer({ inspect: muette() }));
    expect(e).toBeInstanceOf(BackupError);
    expect((e as Error).message).toBe(IN_PLACE_UNCHECKED);
    expect(describeBackupError(e)).toBe(IN_PLACE_UNCHECKED);
    expect(readdirSync(cible)).toEqual(["media"]);
  });
});

describe("BACKUP_KEEP_DAYS invalide : message au texte exact", () => {
  it.each(["0", "-1", "1.5", "trente"])("readKeepDays(%j)", (valeur) => {
    expect(() => readKeepDays(valeur)).toThrow(new BackupError(KEEP_DAYS));
    const e = (() => {
      try {
        readKeepDays(valeur);
        return null;
      } catch (error) {
        return error;
      }
    })();
    expect((e as Error).message).toBe(KEEP_DAYS);
  });
});
