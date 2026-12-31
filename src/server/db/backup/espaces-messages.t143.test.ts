// T143 : messages de la restauration et de BACKUP_KEEP_DAYS au texte exact,
// insécable comprise. Chaque message est vraiment provoqué (faux programmes de
// PostgreSQL, comme prevenir.t71), puis comparé en entier : remettre une
// espace ordinaire avant « ; : ? ! » dans le code fait rougir ce fichier.
import { existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { format } from "node:util";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { baseMuette, fauxPostgres, INFO, interrompu, MEDIA, VIDE } from "@/test-utils/faux-postgres";
import { backup, readKeepDays } from "./backup";
import { BackupError, describeBackupError, lockFolder, type RunTool } from "./common";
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
const BUSY = "une autre restauration est déjà en cours dans ce dossier.";

/** Faux programmes de PostgreSQL (src/test-utils/faux-postgres.ts) ; `pendant` : appelé pendant la vraie commande. */
const faux = (pendant?: () => void): RunTool => fauxPostgres({ pendant });
/** Base vide avant la restauration, puis muette. */
const muette = () => baseMuette();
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

  it("une autre restauration vers le même STORAGE_DIR est en cours : refus au texte exact, rien touché, verrou rendu à la fin", async () => {
    let seconde: Promise<unknown> | undefined;
    // Pendant le pg_restore de la première restauration, une deuxième vers le même dossier.
    const run: RunTool = async (command, args, options) => {
      if (args[0] !== "--version") seconde ??= erreur(restaurer());
      await seconde;
      return faux()(command, args, options);
    };
    expect(await restaurer({ run })).toMatchObject({ files: { count: 1 } });
    const e = await seconde;
    expect(e).toBeInstanceOf(BackupError);
    expect((e as Error).message).toBe(BUSY);
    expect(describeBackupError(e)).toBe(BUSY);
    // Ligne de `npm run restore` : console.error("Échec de la restauration\u00a0:", describeBackupError(error)).
    expect(format("Échec de la restauration\u00a0:", describeBackupError(e))).toBe(
      "Échec de la restauration\u00a0: une autre restauration est déjà en cours dans ce dossier.",
    );
    expect(readdirSync(cible)).toEqual(["media"]);
    // La première a rendu le verrou : il se reprend.
    const rendre = await lockFolder(realpathSync(cible), BUSY);
    await rendre();
  });
});

describe("BACKUP_KEEP_DAYS invalide : message au texte exact", () => {
  // Une seule forme : `toThrow(new BackupError(…))` compare le type ET le texte exact (témoins ci-dessous).
  it.each(["0", "-1", "1.5", "trente"])("readKeepDays(%j)", (valeur) => {
    expect(() => readKeepDays(valeur)).toThrow(new BackupError(KEEP_DAYS));
  });

  it("témoins : une simple Error au même texte, ou le texte à l'espace ordinaire, ne passent pas", () => {
    expect(() => expect(() => readKeepDays("0")).toThrow(new Error(KEEP_DAYS))).toThrow();
    expect(() => expect(() => readKeepDays("0")).toThrow(new BackupError(KEEP_DAYS.replace("\u00a0", " ")))).toThrow();
  });
});
