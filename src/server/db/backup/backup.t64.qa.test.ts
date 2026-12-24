// QA T64 : cas limites de la sauvegarde et de la restauration, sans PostgreSQL.
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, symlinkSync, truncateSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { backup, type BackupOptions } from "./backup";
import { describeBackupError, type DatabaseInfo, type RunTool } from "./common";
import { restore } from "./restore";

const JOUR = 24 * 3_600_000;
const MEDIA = "media/00000000-0000-4000-8000-000000000001.mp4";
const INFO: DatabaseInfo = {
  serverMajor: 16, sizeBytes: 1000, objects: 50, lastMigration: 1_790_000_000_000, migrations: { status: "current" }, mediaFiles: [MEDIA], otherFiles: [],
};

let dossier: string;
let stockage: string;
let sauvegardes: string;
let precieux: string;
beforeEach(() => {
  dossier = mkdtempSync(path.join(os.tmpdir(), "tevee-t64-qa-"));
  stockage = path.join(dossier, "stockage");
  sauvegardes = path.join(dossier, "sauvegardes");
  precieux = path.join(dossier, "precieux");
  mkdirSync(path.join(stockage, "media"), { recursive: true });
  mkdirSync(sauvegardes);
  mkdirSync(precieux);
  writeFileSync(path.join(stockage, MEDIA), "video");
  writeFileSync(path.join(precieux, "garde"), "à garder");
});
afterEach(() => rmSync(dossier, { recursive: true, force: true }));

const faux = (sortie = "copie de la base", echec?: Error): RunTool => async (command, args) => {
  if (args[0] === "--version") return { code: 0, stdout: `${command} (PostgreSQL) 16.4\n`, stderr: "" };
  const fichier = args.find((a) => a.startsWith("--file="))?.slice(7);
  if (fichier) writeFileSync(fichier, sortie);
  if (echec) throw echec;
  return { code: 0, stdout: "", stderr: "" };
};
const env = (plus: Record<string, string> = {}) => ({
  DATABASE_URL: "postgres://u:p@hote.example.com/tevee", STORAGE_DIR: stockage, BACKUP_DIR: sauvegardes, ...plus,
});
const sauver = (date: Date, options: Partial<BackupOptions> = {}) =>
  backup({ env: env(), now: () => date, run: faux(), inspect: async () => INFO, ...options });

/** Instant UTC de 3 h 30 à Paris ce jour-là. */
function troisHeuresTrente(jour: Date): Date {
  for (const utc of [1, 2]) {
    const date = new Date(Date.UTC(jour.getUTCFullYear(), jour.getUTCMonth(), jour.getUTCDate(), utc, 30));
    if (new Intl.DateTimeFormat("fr-FR", { timeZone: "Europe/Paris", hour: "2-digit", hourCycle: "h23" }).format(date).startsWith("03")) return date;
  }
  throw new Error("introuvable");
}

describe("ménage nuit après nuit", () => {
  it.each([
    ["octobre", "2026-10-15"],
    ["mars", "2027-03-18"],
  ])("changement d'heure de %s : une sauvegarde par nuit, 30 jours gardés, jamais moins", async (_mois, debut) => {
    for (let nuit = 0; nuit < 32; nuit++) {
      const date = troisHeuresTrente(new Date(Date.parse(debut) + nuit * JOUR));
      const { folder, cleanupError } = await sauver(date);
      expect(cleanupError).toBeNull();
      const noms = readdirSync(sauvegardes).sort();
      expect(noms.at(-1)).toBe(path.basename(folder));
      expect(noms.length).toBeGreaterThanOrEqual(Math.min(nuit + 1, 30));
      expect(noms.length).toBeLessThanOrEqual(31);
    }
  });

  it("liens symboliques piégés : ni le lien provisoire ni un lien dans une vieille sauvegarde ne sont suivis", async () => {
    const maintenant = new Date("2026-12-17T02:30:00Z");
    const { folder } = await sauver(new Date(maintenant.getTime() - 30 * JOUR));
    symlinkSync(precieux, path.join(folder, "fichiers/lien"));
    const reste = path.join(sauvegardes, ".en-cours-00000000-0000-4000-8000-000000000008");
    mkdirSync(reste);
    symlinkSync(precieux, path.join(reste, "lien"));
    symlinkSync(precieux, path.join(sauvegardes, ".en-cours-00000000-0000-4000-8000-000000000009"));
    // Nom presque juste, contrôle valable : pas à nous.
    const proche = path.join(sauvegardes, "sauvegarde-2026-01-01-03h30\n");
    mkdirSync(proche);
    writeFileSync(path.join(proche, "controle.json"), readFileSync(path.join(folder, "controle.json")));

    // T71 : il reste toujours au moins BACKUP_KEEP_DAYS sauvegardes, d'où 1 ici et non 30.
    expect((await sauver(maintenant, { env: env({ BACKUP_KEEP_DAYS: "1" }) })).removed).toBe(1);
    expect(existsSync(folder)).toBe(false);
    expect(existsSync(reste)).toBe(false);
    expect(existsSync(proche)).toBe(true);
    expect(readdirSync(precieux)).toEqual(["garde"]);
  });

  it("liens dans STORAGE_DIR (vers la racine, vers les sauvegardes) : comptés, jamais suivis", async () => {
    symlinkSync("/", path.join(stockage, "racine"));
    symlinkSync(sauvegardes, path.join(stockage, "media/boucle"));
    const { ignored, manifest } = await sauver(new Date());
    expect({ ignored, nombre: manifest.fichiers.nombre }).toEqual({ ignored: 2, nombre: 1 });
  });
});

it("disque plein en pleine copie : message clair, rien de provisoire, les vieilles sauvegardes restent", async () => {
  const maintenant = new Date("2026-12-17T02:30:00Z");
  const vieille = (await sauver(new Date(maintenant.getTime() - 60 * JOUR))).folder;
  const plein = Object.assign(new Error("secret"), { code: "ENOSPC" });
  const erreur = await sauver(maintenant, { run: faux("début", plein) }).catch((e: unknown) => e);
  expect(describeBackupError(erreur)).toMatch(/plus assez de place sur le disque/);
  expect(readdirSync(sauvegardes)).toEqual([path.basename(vieille)]);
});

describe("sauvegarde abîmée ou piégée : la restauration refuse sans rien écrire", () => {
  it.each([
    ["base tronquée", (s: string) => truncateSync(path.join(s, "base.dump"), 3)],
    ["base remplacée par un lien", (s: string) => {
      renameSync(path.join(s, "base.dump"), path.join(precieux, "base.dump"));
      symlinkSync(path.join(precieux, "base.dump"), path.join(s, "base.dump"));
    }],
    ["fichiers remplacés par un lien", (s: string) => {
      renameSync(path.join(s, "fichiers"), path.join(precieux, "fichiers"));
      symlinkSync(path.join(precieux, "fichiers"), path.join(s, "fichiers"));
    }],
    ["média tronqué", (s: string) => truncateSync(path.join(s, "fichiers", MEDIA), 2)],
    ["fichier en trop", (s: string) => writeFileSync(path.join(s, "fichiers/media/intrus"), "")],
    ["contrôle vide", (s: string) => writeFileSync(path.join(s, "controle.json"), "")],
    ["contrôle « null »", (s: string) => writeFileSync(path.join(s, "controle.json"), "null")],
  ])("%s", async (_nom, abimer) => {
    const { folder } = await sauver(new Date());
    abimer(folder);
    const cible = path.join(dossier, "cible");
    const run = vi.fn(faux());
    const erreur = await restore({
      env: env({ STORAGE_DIR: cible }), folder, forcePostgres: true, run, inspect: async () => ({ ...INFO, objects: 0 }),
    }).catch((e: unknown) => e);
    expect(describeBackupError(erreur)).toMatch(/abîmée|pas une sauvegarde complète/);
    expect(run).not.toHaveBeenCalled();
    expect(existsSync(cible)).toBe(false);
  });
});

// Défaut trouvé par la QA, corrigé au tour 2 : « Pannes courantes » envoyait,
// après un db:migrate en échec, à une partie qui n'existait plus.
it("guide : une « partie » citée de « Revenir en arrière » existe vraiment", () => {
  const racine = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../..");
  const guide = readFileSync(path.join(racine, "docs/installation.md"), "utf8");
  const section = guide.slice(guide.indexOf("\n## Revenir en arrière"), guide.indexOf("\n## Pannes courantes"));
  const reperes = [...section.matchAll(/^(?:#+ |# |\*\*)(.*)$/gm)].map((m) => m[1]!);
  for (const [, nom] of guide.matchAll(/« Revenir en arrière », partie « ([^»]+) »/g)) {
    expect(reperes.some((r) => r.startsWith(nom!))).toBe(true);
  }
});
