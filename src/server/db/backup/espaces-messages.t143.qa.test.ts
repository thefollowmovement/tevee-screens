// QA T143 : les autres messages de la sauvegarde et de la restauration, au
// texte exact (insécable comprise), là où les tests existants ne vérifient
// qu'un bout par expression régulière (NOTHING_DONE, OTHER_CONTENT, refus
// avant d'écrire, échec de pg_restore, dossiers de la sauvegarde). Chaque
// message est vraiment provoqué. Puis les lignes vues dans le terminal :
// `npm run restore` / `npm run backup` lancés pour de vrai ajoutent leur
// préfixe « Échec de … : » devant le même texte.
import { spawnSync } from "node:child_process";
import { chownSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NBSP } from "@/test-utils/espaces";
import { commandeNodeImportTsx, RACINE } from "@/test-utils/scripts-npm";
import { backup, type BackupOptions } from "./backup";
import { BackupError, describeBackupError, type DatabaseInfo, type RunTool } from "./common";
import { restore, type RestoreOptions } from "./restore";

const GUIDE = "Suivez docs/installation.md, « Revenir en arrière »";
const NOTHING_DONE = "commande interrompue\u00a0: la base est restée vide et les fichiers copiés ont été retirés. Vous pouvez recommencer.";
const OTHER_CONTENT =
  "commande interrompue. La base n'est plus vide, mais ne correspond pas à la sauvegarde\u00a0: un autre programme y a écrit. Les fichiers n'ont pas été mis en place. " +
  `Arrêtez l'application, créez une nouvelle base vide, puis recommencez. ${GUIDE}.`;

/** Vrai utilisateur, avant toute fausse valeur de `getuid`. */
const UID_REEL = process.getuid?.();
const MEDIA = "media/00000000-0000-4000-8000-000000000001.mp4";
const INFO: DatabaseInfo = {
  serverMajor: 16, sizeBytes: 1000, objects: 50, lastMigration: 1_790_000_000_000, migrations: { status: "current" }, mediaFiles: [MEDIA], otherFiles: [],
};
const VIDE: DatabaseInfo = { ...INFO, objects: 0, lastMigration: null };

/** Faux programmes de PostgreSQL. */
const faux =
  (fin: { code?: number | null; stderr?: string; pendant?: () => void } = {}): RunTool =>
  async (command, args) => {
    if (args[0] === "--version") return { code: 0, stdout: `${command} (PostgreSQL) 16.4\n`, stderr: "" };
    const sortie = args.find((a) => a.startsWith("--file="))?.slice(7);
    if (sortie) writeFileSync(sortie, "copie de la base");
    fin.pendant?.();
    return { code: fin.code === undefined ? 0 : fin.code, stdout: "", stderr: fin.stderr ?? "" };
  };
const interrompu = () => Object.assign(new Error("Interrompu."), { name: "AbortError" });
/** Base vide avant la restauration, puis `apres`. */
const suite = (apres: DatabaseInfo) => vi.fn(async () => apres).mockResolvedValueOnce(VIDE);

/** Erreur d'une promesse qui DOIT échouer : le test rougit si elle réussit. */
async function erreur(promesse: Promise<unknown>): Promise<Error> {
  const e = await promesse.then(
    () => null,
    (error: unknown) => error,
  );
  expect(e, "la commande aurait dû échouer").toBeInstanceOf(Error);
  return e as Error;
}
/** Texte affiché (describeBackupError), vérifié identique au message de l'erreur. */
async function texte(promesse: Promise<unknown>): Promise<string> {
  const e = await erreur(promesse);
  expect(e).toBeInstanceOf(BackupError);
  expect(describeBackupError(e)).toBe(e.message);
  return e.message;
}

let dossier: string;
let stockage: string;
let sauvegardes: string;
let cible: string;
let source: string;
const env = (plus: Record<string, string> = {}) => ({
  DATABASE_URL: "postgres://u:p@hote.example.com/tevee", STORAGE_DIR: stockage, BACKUP_DIR: sauvegardes, ...plus,
});
const sauver = (options: Partial<BackupOptions> = {}) =>
  backup({ env: env(), now: () => new Date("2026-12-17T02:30:00Z"), run: faux(), inspect: async () => INFO, ...options });
const restaurer = (options: Partial<RestoreOptions> = {}) =>
  restore({ env: env({ STORAGE_DIR: cible }), folder: source, forcePostgres: true, run: faux(), inspect: suite(INFO), ...options });

beforeEach(async () => {
  dossier = realpathSync(mkdtempSync(path.join(os.tmpdir(), "tevee-t143-qa-")));
  stockage = path.join(dossier, "stockage");
  sauvegardes = path.join(dossier, "sauvegardes");
  cible = path.join(dossier, "cible");
  mkdirSync(path.join(stockage, "media"), { recursive: true });
  mkdirSync(sauvegardes);
  writeFileSync(path.join(stockage, MEDIA), "video");
  vi.spyOn(process, "getuid").mockReturnValue(1000);
  source = (await sauver()).folder;
});
afterEach(() => {
  vi.restoreAllMocks();
  rmSync(dossier, { recursive: true, force: true });
});

describe("restauration interrompue : NOTHING_DONE et OTHER_CONTENT au texte exact", () => {
  it("NOTHING_DONE : arrêt pendant pg_restore, base restée vide (après la pause d'une seconde)", async () => {
    const arret = new AbortController();
    const pendant = () => {
      arret.abort();
      throw interrompu();
    };
    expect(await texte(restaurer({ signal: arret.signal, run: faux({ pendant }), inspect: suite(VIDE) }))).toBe(NOTHING_DONE);
    expect(existsSync(cible)).toBe(false);
  });

  it("NOTHING_DONE : arrêt avant pg_restore (pendant les contrôles), AbortError changé en message", async () => {
    const arret = new AbortController();
    const run = vi.fn(faux());
    const e = await erreur(restaurer({ signal: arret.signal, run, free: async () => (arret.abort(), Number.MAX_SAFE_INTEGER) }));
    expect(e).toBeInstanceOf(BackupError);
    expect(e.message).toBe(NOTHING_DONE);
    expect(describeBackupError(e)).toBe(NOTHING_DONE);
    expect(run.mock.calls.map((c) => c[1])).toEqual([["--version"]]);
    expect(existsSync(cible)).toBe(false);
  });

  it.each([
    ["pg_restore tué (code nul)", { code: null }],
    ["pg_restore « terminated by user »", { code: 1, stderr: "pg_restore: terminated by user" }],
  ])("%s, base restée vide : NOTHING_DONE ; base écrite par un autre programme : OTHER_CONTENT", async (_nom, fin) => {
    expect(await texte(restaurer({ run: faux(fin), inspect: suite(VIDE) }))).toBe(NOTHING_DONE);
    expect(existsSync(cible)).toBe(false);
    expect(await texte(restaurer({ run: faux(fin), inspect: suite({ ...INFO, lastMigration: 1 }) }))).toBe(OTHER_CONTENT);
    expect(existsSync(cible)).toBe(false);
  });
});

describe("restauration : refus avant d'écrire, au texte exact", () => {
  it("sans --force-postgres", async () => {
    expect(await texte(restaurer({ forcePostgres: false }))).toBe(
      "ajoutez --force-postgres à la fin de la commande pour confirmer que c'est bien la vraie base.",
    );
  });

  it("dossier de sauvegarde introuvable, ou qui n'est pas une sauvegarde", async () => {
    const absent = path.join(dossier, "absent");
    expect(await texte(restaurer({ folder: absent }))).toBe(`le dossier de sauvegarde est introuvable${NBSP}: ${absent}.`);
    expect(await texte(restaurer({ folder: stockage }))).toBe(
      `ce dossier n'est pas une sauvegarde complète (fichier de contrôle absent ou illisible)${NBSP}: ${stockage}.`,
    );
  });

  it("sauvegarde abîmée : copie de la base, puis fichiers", async () => {
    const abimee = (quoi: string) => `cette sauvegarde est abîmée (${quoi})${NBSP}: rien n'a été restauré. Prenez une autre sauvegarde.`;
    writeFileSync(path.join(source, "fichiers", MEDIA), "video coupée");
    expect(await texte(restaurer())).toBe(abimee("des fichiers manquent ou ont changé"));
    writeFileSync(path.join(source, "base.dump"), "copie de la basE");
    expect(await texte(restaurer())).toBe(abimee("la copie de la base ne correspond pas au fichier de contrôle"));
    expect(existsSync(cible)).toBe(false);
  });

  it("STORAGE_DIR : parent absent, dans la sauvegarde, pas vide", async () => {
    const perdu = path.join(dossier, "absent", "fichiers");
    expect(await texte(restaurer({ env: env({ STORAGE_DIR: perdu }) }))).toBe(
      `le dossier des fichiers (STORAGE_DIR) n'existe pas et ne peut pas être créé${NBSP}: ${perdu}. ${GUIDE}.`,
    );
    expect(await texte(restaurer({ env: env({ STORAGE_DIR: path.join(source, "dedans") }) }))).toBe(
      "STORAGE_DIR ne peut pas être dans le dossier de la sauvegarde.",
    );
    expect(await texte(restaurer({ env: env({ STORAGE_DIR: stockage }) }))).toBe(
      `le dossier des fichiers (STORAGE_DIR) n'est pas vide${NBSP}: ${stockage}. Rien n'a été modifié. Renommez-le et créez-en un vide, puis recommencez. ${GUIDE}.`,
    );
  });

  it("lancées avec sudo : restauration (STORAGE_DIR présent, puis absent) et sauvegarde", async () => {
    const sudo = (commande: string) => `ne lancez pas la ${commande} avec sudo${NBSP}: utilisez l'utilisateur de l'application (« sudo -iu tevee »).`;
    mkdirSync(cible);
    // Le dossier appartient à l'utilisateur de l'application, pas à root.
    if (UID_REEL === 0) {
      chownSync(cible, 65534, 65534);
      chownSync(sauvegardes, 65534, 65534);
    }
    vi.spyOn(process, "getuid").mockReturnValue(0);
    expect(await texte(restaurer())).toBe(sudo("restauration"));
    expect(await texte(sauver())).toBe(sudo("sauvegarde"));
    rmSync(cible, { recursive: true });
    expect(await texte(restaurer())).toBe(`${sudo("restauration")} Le dossier des fichiers (STORAGE_DIR) n'existe pas${NBSP}: ${cible}. Rien n'a été créé.`);
  });

  it("serveur plus ancien que la sauvegarde, base pas vide, pas assez de place", async () => {
    expect(await texte(restaurer({ inspect: async () => ({ ...VIDE, serverMajor: 15 }) }))).toBe(
      "cette sauvegarde vient de PostgreSQL 16, plus récent que ce serveur (PostgreSQL 15). Rien n'a été modifié. " +
        "Installez ici PostgreSQL 16 ou plus récent, puis recommencez.",
    );
    expect(await texte(restaurer({ inspect: async () => INFO }))).toBe(
      `la base indiquée dans DATABASE_URL n'est pas vide. Rien n'a été modifié. Renommez-la et créez-en une vide, puis recommencez. ${GUIDE}.`,
    );
    expect(await texte(restaurer({ free: async () => 2 }))).toBe(
      `pas assez de place pour les fichiers${NBSP}: il faut 5 o, il reste 2 o. Rien n'a été modifié.`,
    );
    expect(existsSync(cible)).toBe(false);
  });
});

describe("restauration : échec de pg_restore, au texte exact", () => {
  const ECHEC = faux({ code: 1, stderr: "relation already exists" });

  it("base restée vide, ou plus vide", async () => {
    expect(await texte(restaurer({ run: ECHEC, inspect: suite(VIDE) }))).toBe(
      `« pg_restore » a échoué (code 1). La base est restée vide${NBSP}: vous pouvez recommencer.`,
    );
    expect(await texte(restaurer({ run: ECHEC, inspect: suite(INFO) }))).toBe(
      "« pg_restore » a échoué (code 1). Avant de recommencer, vérifiez que la base est vide (ou créez-en une nouvelle).",
    );
    expect(existsSync(cible)).toBe(false);
  });

  it("ancienne sauvegarde (sans version du serveur), serveur plus ancien : la cause probable est dite", async () => {
    const controle = path.join(source, "controle.json");
    writeFileSync(controle, JSON.stringify({ ...(JSON.parse(readFileSync(controle, "utf8")) as object), versionServeur: undefined }));
    const ancien = vi.fn(async () => ({ ...VIDE, serverMajor: 15 }));
    expect(await texte(restaurer({ run: ECHEC, inspect: ancien }))).toBe(
      "« pg_restore » a échoué (code 1). La sauvegarde ou « pg_restore » vient de PostgreSQL 16, plus récent que ce serveur (15)" +
        `${NBSP}: c'est peut-être la cause. La base est restée vide${NBSP}: vous pouvez recommencer.`,
    );
  });
});

describe("sauvegarde : refus au texte exact", () => {
  it("dossiers : BACKUP_DIR relatif, STORAGE_DIR introuvable, BACKUP_DIR absent, l'un dans l'autre", async () => {
    expect(await texte(sauver({ env: env({ BACKUP_DIR: "sauvegardes" }) }))).toBe(
      "BACKUP_DIR doit être un chemin complet, qui commence par « / » (par exemple /var/backups/tevee).",
    );
    const absent = path.join(dossier, "absent");
    expect(await texte(sauver({ env: env({ STORAGE_DIR: absent }) }))).toBe(
      `le dossier des fichiers (STORAGE_DIR) est introuvable${NBSP}: ${absent}. Rien n'a été sauvegardé.`,
    );
    expect(await texte(sauver({ env: env({ BACKUP_DIR: absent }) }))).toBe(
      `le dossier des sauvegardes (BACKUP_DIR) n'existe pas${NBSP}: ${absent}. Créez-le comme dans docs/installation.md, « Sauvegarde automatique ».`,
    );
    mkdirSync(path.join(stockage, "sauvegardes"));
    expect(await texte(sauver({ env: env({ BACKUP_DIR: path.join(stockage, "sauvegardes") }) }))).toBe(
      "BACKUP_DIR et STORAGE_DIR doivent être deux dossiers séparés, jamais l'un dans l'autre.",
    );
  });

  it("base vide, STORAGE_DIR vide alors que la base a des médias, pas assez de place", async () => {
    expect(await texte(sauver({ inspect: async () => VIDE }))).toBe(
      `la base indiquée dans DATABASE_URL est vide${NBSP}: il n'y a rien à sauvegarder. Vérifiez le nom de la base. Les sauvegardes précédentes sont intactes.`,
    );
    writeFileSync(path.join(stockage, "media", "autre.jpg"), "image");
    expect(await texte(sauver({ free: async () => 10 }))).toBe(
      // La vidéo est déjà dans la sauvegarde d'avant : seule l'image (5 o) et la base (1000 o) comptent.
      `pas assez de place pour la sauvegarde${NBSP}: il faut environ 1 Ko, il reste 10 o dans ${sauvegardes}. ` +
        `Supprimez de gros fichiers inutiles ou agrandissez le disque (supprimer d'anciennes sauvegardes libère souvent peu de place${NBSP}: elles partagent leurs fichiers inchangés). Rien n'a été écrit.`,
    );
    rmSync(path.join(stockage, "media"), { recursive: true });
    expect(await texte(sauver())).toBe(
      `le dossier des fichiers (STORAGE_DIR) est vide alors que la base contient des médias${NBSP}: ${stockage}. Mauvais dossier, ou disque débranché${NBSP}?`,
    );
  });
});

describe("terminal : `npm run restore` et `npm run backup` lancés pour de vrai, préfixe compris", () => {
  const TIMEOUT = 120_000;
  let cwd: string;
  beforeEach(() => {
    cwd = mkdtempSync(path.join(os.tmpdir(), "tevee-t143-qa-cmd-"));
  });
  afterEach(() => rmSync(cwd, { recursive: true, force: true }));

  function lancer(nom: "backup" | "restore", args: string[], extra: Record<string, string>) {
    const node = commandeNodeImportTsx(nom);
    const variables: NodeJS.ProcessEnv = { ...process.env, NODE_ENV: "development", ...node.env, ...extra };
    for (const cle of ["DATABASE_URL", "BACKUP_DIR", "BACKUP_KEEP_DAYS", "STORAGE_DIR"]) if (!(cle in extra)) delete variables[cle];
    const r = spawnSync(node.programme, [...node.args, ...args], { cwd, env: variables, encoding: "utf8", timeout: TIMEOUT });
    // Ligne de Node lui-même (--env-file-if-exists sans .env.local) : pas un texte de l'application.
    const lignes = `${r.stdout}\n${r.stderr}`.split("\n").filter((l) => l.trim() !== "" && l !== ".env.local not found. Continuing without it.");
    return { code: r.status, lignes };
  }
  const PG = "postgres://u:p@localhost:1/tevee";

  it(
    "restauration : sans --force-postgres, puis sauvegarde abîmée — « Échec de la restauration : » + le texte exact",
    () => {
      const sans = lancer("restore", [source], { DATABASE_URL: PG, STORAGE_DIR: cible });
      expect(sans.code).toBe(1);
      expect(sans.lignes).toEqual([
        `Échec de la restauration${NBSP}: ajoutez --force-postgres à la fin de la commande pour confirmer que c'est bien la vraie base.`,
      ]);
      writeFileSync(path.join(source, "fichiers", MEDIA), "video coupée");
      const abimee = lancer("restore", [source, "--force-postgres"], { DATABASE_URL: PG, STORAGE_DIR: cible });
      expect(abimee.code).toBe(1);
      expect(abimee.lignes).toEqual([
        `Échec de la restauration${NBSP}: cette sauvegarde est abîmée (des fichiers manquent ou ont changé)${NBSP}: rien n'a été restauré. Prenez une autre sauvegarde.`,
      ]);
      expect(existsSync(cible)).toBe(false);
    },
    TIMEOUT,
  );

  it(
    "sauvegarde : BACKUP_DIR relatif — « Échec de la sauvegarde : » + le texte exact",
    () => {
      const r = lancer("backup", [], { DATABASE_URL: PG, BACKUP_DIR: "sauvegardes", STORAGE_DIR: stockage });
      expect(r.code).toBe(1);
      expect(r.lignes).toEqual([
        `Échec de la sauvegarde${NBSP}: BACKUP_DIR doit être un chemin complet, qui commence par « / » (par exemple /var/backups/tevee).`,
      ]);
    },
    TIMEOUT,
  );

  it("les messages profonds (INCOMPLETE, UNKNOWN_STATE…) passent par la même ligne : préfixe puis describeBackupError", () => {
    expect(readFileSync(path.join(RACINE, "scripts/restore.ts"), "utf8")).toContain(
      'console.error("Échec de la restauration\\u00a0:", describeBackupError(error));',
    );
    expect(readFileSync(path.join(RACINE, "scripts/backup.ts"), "utf8")).toContain(
      'console.error("Échec de la sauvegarde\\u00a0:", describeBackupError(error));',
    );
  });
});
