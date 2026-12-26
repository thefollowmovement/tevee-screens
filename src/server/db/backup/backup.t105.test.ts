// T105 : sans réglage, les sauvegardes sont gardées 30 jours (choix de Mehdi).
// Dates relatives à maintenant : rien ne dépend du jour où le test tourne.
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { backup, DEFAULT_KEEP_DAYS, listBackups, readKeepDays, type BackupOptions } from "./backup";
import { BackupError, describeBackupError, type DatabaseInfo, type RunTool } from "./common";

const H = 3_600_000;
const JOUR = 24 * H;
const MEDIA = "media/00000000-0000-4000-8000-000000000001.mp4";
const INFO: DatabaseInfo = {
  serverMajor: 16, sizeBytes: 1000, objects: 50, lastMigration: 1_790_000_000_000, migrations: { status: "current" }, mediaFiles: [MEDIA], otherFiles: [],
};
const MESSAGE = "BACKUP_KEEP_DAYS est invalide\u00a0: indiquez un nombre entier de jours, 1 au moins (30 si la ligne est absente).";

let dossier: string;
let stockage: string;
let sauvegardes: string;
beforeEach(() => {
  dossier = mkdtempSync(path.join(os.tmpdir(), "tevee-t105-"));
  stockage = path.join(dossier, "stockage");
  sauvegardes = path.join(dossier, "sauvegardes");
  mkdirSync(path.join(stockage, "media"), { recursive: true });
  mkdirSync(sauvegardes);
  writeFileSync(path.join(stockage, MEDIA), "video");
});
afterEach(() => rmSync(dossier, { recursive: true, force: true }));

const faux: RunTool = async (command, args) => {
  if (args[0] === "--version") return { code: 0, stdout: `${command} (PostgreSQL) 16.4\n`, stderr: "" };
  const fichier = args.find((a) => a.startsWith("--file="))?.slice(7);
  if (fichier) writeFileSync(fichier, "copie de la base");
  return { code: 0, stdout: "", stderr: "" };
};
const env = (plus: Record<string, string> = {}) => ({
  DATABASE_URL: "postgres://u:p@hote.example.com/tevee", STORAGE_DIR: stockage, BACKUP_DIR: sauvegardes, ...plus,
});
const sauver = (date: Date, options: Partial<BackupOptions> = {}) =>
  backup({ env: env(), now: () => date, run: faux, inspect: async () => INFO, ...options });

describe("T105 — durée de conservation par défaut : 30 jours", () => {
  it("valeur par défaut : 30, ligne absente, vide ou faite d'espaces", () => {
    expect(DEFAULT_KEEP_DAYS).toBe(30);
    expect([undefined, "", "   "].map(readKeepDays)).toEqual([30, 30, 30]);
    // Une valeur posée reste lue telle quelle.
    expect(readKeepDays("14")).toBe(14);
  });

  it("sans réglage : une sauvegarde de 30 jours moins 1 h est gardée, une de 30 jours et 1 h est supprimée", async () => {
    const maintenant = new Date();
    const il_y_a = (ms: number) => new Date(maintenant.getTime() - ms);
    // Préparation avec une longue durée : rien n'est supprimé avant la sauvegarde testée.
    const longue = { env: env({ BACKUP_KEEP_DAYS: "90" }) };
    // 30 j ± 1 h : avec 29 jours, les deux partiraient ; avec 31, les deux resteraient. Seul 30 donne ce résultat.
    const vieille = (await sauver(il_y_a(30 * JOUR + H), longue)).folder;
    const recente = (await sauver(il_y_a(30 * JOUR - H), longue)).folder;
    // Assez de sauvegardes plus jeunes pour que le nombre gardé (30 au moins) ne protège ni l'une ni l'autre.
    for (let heures = 29; heures >= 1; heures--) await sauver(il_y_a(heures * H), longue);
    expect(await listBackups(sauvegardes)).toHaveLength(31);

    const nuit = await sauver(maintenant);
    expect(nuit.cleanupError).toBeNull();
    expect(nuit.removed).toBe(1);
    expect(existsSync(vieille)).toBe(false);
    expect(existsSync(recente)).toBe(true);
    expect(await listBackups(sauvegardes)).toHaveLength(31);
  });

  it("valeur invalide : message exact, qui rappelle 30 jours par défaut", async () => {
    for (const valeur of ["0", "-1", "1.5", "trente", "30j"]) {
      expect(() => readKeepDays(valeur)).toThrow(BackupError);
      expect(() => readKeepDays(valeur)).toThrow(MESSAGE);
    }
    const erreur = await sauver(new Date(), { env: env({ BACKUP_KEEP_DAYS: "zéro" }) }).catch((e: unknown) => e);
    expect(describeBackupError(erreur)).toBe(MESSAGE);
    expect(await listBackups(sauvegardes)).toHaveLength(0);
  });
});
