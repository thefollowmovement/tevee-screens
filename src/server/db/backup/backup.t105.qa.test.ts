// T105 (QA) : cas limites de la conservation par défaut (30 jours).
// Règle réelle du code (removeOldBackups) : après une sauvegarde réussie, une
// sauvegarde est supprimée si elle a STRICTEMENT plus de 30 × 24 h ET qu'elle
// n'est pas parmi les 30 plus récentes (celles datées dans le futur mises à
// part). Exactement 30 × 24 h : gardée.
// Aucune date fixe : tout est calculé depuis la vraie date (règle T38), y
// compris les changements d'heure (dernier dimanche de mars et d'octobre).
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { backup, backupName, DEFAULT_KEEP_DAYS, listBackups, readKeepDays, type BackupOptions } from "./backup";
import { BackupError, describeBackupError, type DatabaseInfo, type RunTool } from "./common";

const MINUTE = 60_000;
const H = 60 * MINUTE;
const JOUR = 24 * H;
const MEDIA = "media/00000000-0000-4000-8000-000000000001.mp4";
const INFO: DatabaseInfo = {
  serverMajor: 16, sizeBytes: 1000, objects: 50, lastMigration: 1_790_000_000_000, migrations: { status: "current" }, mediaFiles: [MEDIA], otherFiles: [],
};
const MESSAGE = "BACKUP_KEEP_DAYS est invalide\u00a0: indiquez un nombre entier de jours, 1 au moins (30 si la ligne est absente).";
/** Durée de préparation : rien n'est supprimé pendant qu'on pose les anciennes sauvegardes. */
const SANS_MENAGE = { BACKUP_KEEP_DAYS: "99999" };

let dossier: string;
let stockage: string;
let sauvegardes: string;
beforeEach(() => {
  dossier = mkdtempSync(path.join(os.tmpdir(), "tevee-t105qa-"));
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
const env = (plus: Record<string, string | undefined> = {}) => ({
  DATABASE_URL: "postgres://u:p@hote.example.com/tevee", STORAGE_DIR: stockage, BACKUP_DIR: sauvegardes, ...plus,
});
const sauver = (date: Date, plus: Record<string, string | undefined> = {}, options: Partial<BackupOptions> = {}) =>
  backup({ env: env(plus), now: () => date, run: faux, inspect: async () => INFO, ...options });
const restantes = async () => (await listBackups(sauvegardes)).map((s) => s.folder);

/** 30 sauvegardes plus jeunes que `avant` (une par heure) : le nombre minimum ne protège plus les plus vieilles. */
async function trenteRecentes(avant: Date): Promise<void> {
  for (let heures = 30; heures >= 1; heures--) await sauver(new Date(avant.getTime() - heures * H), SANS_MENAGE);
}

// --- Heure de Paris, calculée depuis la vraie date ---------------------------

const PARIS = new Intl.DateTimeFormat("en-CA", {
  timeZone: "Europe/Paris", hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit",
});
const enParis = (date: Date) => {
  const p = Object.fromEntries(PARIS.formatToParts(date).map((x) => [x.type, x.value]));
  return `${p.year}-${p.month}-${p.day} ${p.hour}:${p.minute}`;
};
const deux = (n: number) => String(n).padStart(2, "0");
/** L'instant où il est `heure`:`minute` à Paris ce jour-là (heure non ambiguë). */
function aParis(annee: number, mois: number, jour: number, heure: number, minute: number): Date {
  const jourUtc = new Date(Date.UTC(annee, mois - 1, jour));
  const voulu = `${jourUtc.getUTCFullYear()}-${deux(jourUtc.getUTCMonth() + 1)}-${deux(jourUtc.getUTCDate())} ${deux(heure)}:${deux(minute)}`;
  for (const decalage of [2, 1]) {
    const essai = new Date(Date.UTC(annee, mois - 1, jour, heure - decalage, minute));
    if (enParis(essai) === voulu) return essai;
  }
  throw new Error(`heure inexistante à Paris : ${voulu}`);
}
/** Dernier dimanche du mois (1 à 12), jour du mois. */
function dernierDimanche(annee: number, mois: number): number {
  const dernier = new Date(Date.UTC(annee, mois, 0));
  return dernier.getUTCDate() - dernier.getUTCDay();
}
// L'année suivante : toujours après la vraie date, jamais figée.
const ANNEE = new Date().getUTCFullYear() + 1;
const OCTOBRE = dernierDimanche(ANNEE, 10);
const MARS = dernierDimanche(ANNEE, 3);

describe("T105 QA — lecture de BACKUP_KEEP_DAYS", () => {
  it("ligne absente, vide, espaces, tabulations ou retour à la ligne : 30", () => {
    expect(DEFAULT_KEEP_DAYS).toBe(30);
    for (const valeur of [undefined, "", " ", "    ", "\t", " \t\n ", "\r\n"]) expect(readKeepDays(valeur)).toBe(30);
  });

  it("valeur explicite toujours respectée : 14 (installation existante), 1, 30, 31, entourée d'espaces", () => {
    expect(readKeepDays("14")).toBe(14);
    expect(readKeepDays("  14  ")).toBe(14);
    expect(readKeepDays("1")).toBe(1);
    expect(readKeepDays("30")).toBe(30);
    expect(readKeepDays("31")).toBe(31);
  });

  it("valeur invalide (0, -1, abc, 30.5…) : message exact, avec espace insécable avant les deux-points", () => {
    for (const valeur of ["0", "-1", "abc", "30.5", "000", "+30", "3 0", "30 jours", "1e2", "999999"]) {
      let erreur: unknown = null;
      try {
        readKeepDays(valeur);
      } catch (e) {
        erreur = e;
      }
      expect(erreur, valeur).toBeInstanceOf(BackupError);
      expect((erreur as Error).message, valeur).toBe(MESSAGE);
      expect(describeBackupError(erreur), valeur).toBe(MESSAGE);
    }
    expect(MESSAGE).toContain("invalide\u00a0:");
    expect(MESSAGE).not.toContain(" :");
    expect(MESSAGE).not.toContain("14");
  });

  it("valeur invalide : la sauvegarde est refusée avant d'écrire quoi que ce soit, les anciennes restent", async () => {
    const maintenant = new Date();
    const ancienne = (await sauver(new Date(maintenant.getTime() - 40 * JOUR), SANS_MENAGE)).folder;
    for (const valeur of ["0", "-1", "abc", "30.5"]) {
      const erreur = await sauver(maintenant, { BACKUP_KEEP_DAYS: valeur }).catch((e: unknown) => e);
      expect(describeBackupError(erreur), valeur).toBe(MESSAGE);
    }
    expect(readdirSync(sauvegardes)).toEqual([path.basename(ancienne)]);
  });
});

describe("T105 QA — frontière des 30 jours (sans réglage)", () => {
  it("29 j 23 h et 30 j pile : gardées ; 30 j + 1 ms et 30 j + 1 h : supprimées", async () => {
    const maintenant = new Date();
    const age = (ms: number) => new Date(maintenant.getTime() - ms);
    const trenteJoursUneHeure = (await sauver(age(30 * JOUR + H), SANS_MENAGE)).folder;
    const trenteJoursUneMs = (await sauver(age(30 * JOUR + 1), SANS_MENAGE)).folder;
    const trenteJoursPile = (await sauver(age(30 * JOUR), SANS_MENAGE)).folder;
    const vingtNeufJours23h = (await sauver(age(29 * JOUR + 23 * H), SANS_MENAGE)).folder;
    await trenteRecentes(maintenant);

    const nuit = await sauver(maintenant, { BACKUP_KEEP_DAYS: undefined });
    expect(nuit.cleanupError).toBeNull();
    expect(nuit.removed).toBe(2);
    expect(existsSync(trenteJoursUneHeure)).toBe(false);
    expect(existsSync(trenteJoursUneMs)).toBe(false);
    expect(existsSync(trenteJoursPile)).toBe(true);
    expect(existsSync(vingtNeufJours23h)).toBe(true);
    expect(await restantes()).toHaveLength(33);
  });

  it("la même situation avec BACKUP_KEEP_DAYS=14 (installation existante) : 14 jours, pas 30", async () => {
    const maintenant = new Date();
    const age = (ms: number) => new Date(maintenant.getTime() - ms);
    const quinzeJours = (await sauver(age(15 * JOUR), SANS_MENAGE)).folder;
    const vingtNeufJours = (await sauver(age(29 * JOUR), SANS_MENAGE)).folder;
    const treizeJours = (await sauver(age(13 * JOUR), SANS_MENAGE)).folder;
    await trenteRecentes(maintenant);

    const nuit = await sauver(maintenant, { BACKUP_KEEP_DAYS: "14" });
    expect(nuit.removed).toBe(2);
    expect(existsSync(quinzeJours)).toBe(false);
    expect(existsSync(vingtNeufJours)).toBe(false);
    expect(existsSync(treizeJours)).toBe(true);
  });

  it("sans réglage, une sauvegarde de 15 jours et une de 29 jours restent (ce n'est plus 14)", async () => {
    const maintenant = new Date();
    const age = (ms: number) => new Date(maintenant.getTime() - ms);
    const quinzeJours = (await sauver(age(15 * JOUR), SANS_MENAGE)).folder;
    const vingtNeufJours = (await sauver(age(29 * JOUR), SANS_MENAGE)).folder;
    await trenteRecentes(maintenant);
    for (const vide of [undefined, "", "   "]) {
      const nuit = await sauver(new Date(maintenant.getTime() + MINUTE), { BACKUP_KEEP_DAYS: vide });
      expect(nuit.removed).toBe(0);
    }
    expect(existsSync(quinzeJours)).toBe(true);
    expect(existsSync(vingtNeufJours)).toBe(true);
  });
});

describe("T105 QA — au moins 30 sauvegardes gardées", () => {
  it("serveur éteint deux mois : 31 sauvegardes toutes trop vieilles, il en reste 30 (dont la nouvelle)", async () => {
    const maintenant = new Date();
    for (let nuit = 90; nuit >= 60; nuit--) await sauver(new Date(maintenant.getTime() - nuit * JOUR), SANS_MENAGE);
    const avant = await restantes();
    expect(avant).toHaveLength(31);

    const nuit = await sauver(maintenant);
    expect(nuit.removed).toBe(2);
    const apres = await restantes();
    expect(apres).toHaveLength(30);
    // Les deux plus vieilles partent, jamais la nouvelle.
    expect(apres).toEqual([...avant.slice(2), nuit.folder]);
  });

  it("29 sauvegardes d'un an et la nouvelle : aucune supprimée (30 au total)", async () => {
    const maintenant = new Date();
    for (let nuit = 29; nuit >= 1; nuit--) await sauver(new Date(maintenant.getTime() - (365 + nuit) * JOUR), SANS_MENAGE);
    const nuit = await sauver(maintenant);
    expect(nuit.removed).toBe(0);
    expect(await restantes()).toHaveLength(30);
  });

  it("une seule sauvegarde, très vieille : jamais supprimée", async () => {
    const maintenant = new Date();
    const seule = (await sauver(new Date(maintenant.getTime() - 400 * JOUR), SANS_MENAGE)).folder;
    expect((await sauver(maintenant)).removed).toBe(0);
    expect(existsSync(seule)).toBe(true);
  });
});

/**
 * Une sauvegarde chaque nuit à 3 h 30 (heure de Paris) pendant `nuits` nuits
 * à partir de `premier` (jour du mois de `mois`), réglage par défaut. Après
 * chaque nuit, ce qui reste doit être exactement : les 30 plus récentes, plus
 * celles qui n'ont pas plus de 30 × 24 h.
 */
async function chaqueNuit(mois: number, premier: number, nuits: number) {
  const faites: { folder: string; at: Date; nom: string }[] = [];
  const apres: { at: Date; reste: string[] }[] = [];
  for (let k = 0; k < nuits; k++) {
    const at = aParis(ANNEE, mois, premier + k, 3, 30);
    const nuit = await sauver(at);
    expect(nuit.cleanupError).toBeNull();
    faites.push({ folder: nuit.folder, at, nom: path.basename(nuit.folder) });
    const reste = await restantes();
    const attendu = faites
      .filter((f, i) => i >= faites.length - 30 || at.getTime() - f.at.getTime() <= 30 * JOUR)
      .map((f) => f.folder);
    expect(reste, enParis(at)).toEqual(attendu);
    expect(reste.length, enParis(at)).toBeGreaterThanOrEqual(Math.min(k + 1, 30));
    apres.push({ at, reste });
  }
  return { faites, apres };
}

describe("T105 QA — changements d'heure dans la fenêtre de 30 jours (Europe/Paris)", () => {
  it(`dernier dimanche d'octobre (${ANNEE}-10-${OCTOBRE}) : la nuit d'avant fait 721 h au bout de 30 nuits, supprimée ; il en reste 30`, async () => {
    // Du 10e jour avant le changement au 40e jour après.
    const { faites, apres } = await chaqueNuit(10, OCTOBRE - 10, 51);
    const veille = faites[9]!; // nuit du samedi au dimanche du changement (avant)
    expect(enParis(veille.at)).toBe(`${ANNEE}-10-${deux(OCTOBRE - 1)} 03:30`);
    const trentieme = apres[9 + 30]!;
    expect(trentieme.at.getTime() - veille.at.getTime()).toBe(30 * JOUR + H);
    expect(trentieme.reste).not.toContain(veille.folder);
    expect(trentieme.reste).toHaveLength(30);
    // Noms uniques, ordre alphabétique = ordre du temps.
    const noms = faites.map((f) => f.nom);
    expect(new Set(noms).size).toBe(noms.length);
    expect([...noms].sort()).toEqual(noms);
  });

  it(`dernier dimanche de mars (${ANNEE}-03-${MARS}) : la nuit d'avant fait 719 h au bout de 30 nuits, gardée ; supprimée la nuit suivante`, async () => {
    const { faites, apres } = await chaqueNuit(3, MARS - 10, 51);
    const veille = faites[9]!;
    expect(enParis(veille.at)).toBe(`${ANNEE}-03-${deux(MARS - 1)} 03:30`);
    const trentieme = apres[9 + 30]!;
    expect(trentieme.at.getTime() - veille.at.getTime()).toBe(30 * JOUR - H);
    expect(trentieme.reste).toContain(veille.folder);
    expect(trentieme.reste).toHaveLength(31);
    expect(apres[9 + 31]!.reste).not.toContain(veille.folder);
    const noms = faites.map((f) => f.nom);
    expect([...noms].sort()).toEqual(noms);
  });

  it("heure répétée d'octobre : 2 h 30 (1er passage) et 2 h 30 « bis » trente jours plus tard, départagées par l'heure réelle", async () => {
    // 2 h 30 à Paris, premier passage (heure d'été, UTC+2) puis second (UTC+1).
    const premier = new Date(Date.UTC(ANNEE, 9, OCTOBRE, 0, 30));
    const second = new Date(Date.UTC(ANNEE, 9, OCTOBRE, 1, 30));
    expect(enParis(premier)).toBe(enParis(second));
    expect(backupName(second)).toBe(`sauvegarde-${ANNEE}-10-${deux(OCTOBRE)}-02hbis30`);
    const a = (await sauver(premier, SANS_MENAGE)).folder;
    const b = (await sauver(second, SANS_MENAGE)).folder;
    expect(path.basename(a)).toBe(`sauvegarde-${ANNEE}-10-${deux(OCTOBRE)}-02h30`);
    expect(path.basename(b)).toBe(backupName(second));

    // 30 jours + 30 min après le premier passage = 30 jours - 30 min après le second.
    const maintenant = new Date(premier.getTime() + 30 * JOUR + 30 * MINUTE);
    await trenteRecentes(maintenant);
    const nuit = await sauver(maintenant);
    expect(nuit.removed).toBe(1);
    expect(existsSync(a)).toBe(false);
    expect(existsSync(b)).toBe(true);
  });
});

describe("T105 QA — textes de réglage", () => {
  const racine = path.resolve(__dirname, "../../../..");
  const lire = (fichier: string) => readFileSync(path.join(racine, fichier), "utf8");

  it(".env.example : la valeur proposée est la valeur par défaut, 30", () => {
    const ligne = lire(".env.example").split("\n").find((l) => l.startsWith("BACKUP_KEEP_DAYS="));
    expect(ligne).toBe("BACKUP_KEEP_DAYS=30");
    expect(readKeepDays(ligne!.slice("BACKUP_KEEP_DAYS=".length))).toBe(DEFAULT_KEEP_DAYS);
    expect(lire(".env.example")).toMatch(/30 par défaut/);
    expect(lire(".env.example")).not.toMatch(/14 par défaut/);
  });

  it("docs/installation.md : 30 jours, sur ce serveur seulement, plus aucune question « où copier ailleurs »", () => {
    const guide = lire("docs/installation.md");
    expect(guide).toContain("BACKUP_KEEP_DAYS=30");
    expect(guide).not.toContain("BACKUP_KEEP_DAYS=14");
    expect(guide).toContain("Les sauvegardes de plus de 30 jours sont supprimées");
    expect(guide).toContain("il en reste toujours au moins 30");
    expect(guide).not.toMatch(/\b14 jours\b|au moins 14\b/);
    expect(guide).toContain("Les sauvegardes restent sur ce serveur seulement");
    expect(guide).toMatch(/perdues \*\*en même temps que la base et les fichiers\*\*/);
    expect(guide).not.toMatch(/reste à décider par Mehdi/);
    expect(guide).not.toMatch(/copier `\/var\/backups\/tevee` ailleurs/);
  });
});
