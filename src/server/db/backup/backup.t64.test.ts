// T64 : sauvegarde et restauration, cas par cas, sans PostgreSQL (programmes
// et lecture de la base remplacés). L'aller-retour réel : backup-reel.t64.
import {
  chmodSync, chownSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, symlinkSync, utimesSync, writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { backup, backupName, isBackupName, readKeepDays, type BackupOptions } from "./backup";
import { BackupError, describeBackupError, lockFolder, postgresToolEnv, type DatabaseInfo, type RunTool } from "./common";
import { restore, type RestoreOptions } from "./restore";

const URL_BASE = "postgres://gerant_base:Mdp-Factice@hote.example.com:5433/tevee";
const SECRETS = /Mdp-Factice|gerant_base|hote\.example/;
const JOUR = 24 * 3_600_000;
const MEDIA = "media/00000000-0000-4000-8000-000000000001.mp4";
const DEBUT = new Date("2026-12-17T02:30:10Z"); // 03 h 30 à Paris

let dossier: string;
let stockage: string;
let sauvegardes: string;
beforeEach(() => {
  dossier = mkdtempSync(path.join(os.tmpdir(), "tevee-t64-"));
  stockage = path.join(dossier, "stockage");
  sauvegardes = path.join(dossier, "sauvegardes");
  mkdirSync(path.join(stockage, "media/incoming"), { recursive: true });
  mkdirSync(sauvegardes);
  ecrire(MEDIA, "video");
  ecrire("thumbnails/v.jpg", "vignette");
});
afterEach(() => rmSync(dossier, { recursive: true, force: true }));

function ecrire(relatif: string, contenu: string) {
  const fichier = path.join(stockage, relatif);
  mkdirSync(path.dirname(fichier), { recursive: true });
  writeFileSync(fichier, contenu);
  utimesSync(fichier, 1_700_000_000.5, 1_700_000_000.5);
}

const INFO: DatabaseInfo = {
  serverMajor: 16, sizeBytes: 1000, objects: 50, lastMigration: 1_790_000_000_000, migrations: { status: "current" }, mediaFiles: [MEDIA], otherFiles: [],
};

/** Faux pg_dump / pg_restore : note ses arguments et son environnement. */
function faux(options: { version?: number; code?: number; stderr?: string; pendant?: () => void } = {}) {
  const appels: { command: string; args: string[]; env: Record<string, string> }[] = [];
  const run: RunTool = async (command, args, { env }) => {
    appels.push({ command, args, env });
    if (args[0] === "--version") return { code: 0, stdout: `${command} (PostgreSQL) ${options.version ?? 16}.4 (Debian)\n`, stderr: "" };
    const sortie = args.find((a) => a.startsWith("--file="))?.slice(7);
    if (sortie) writeFileSync(sortie, "copie de la base");
    options.pendant?.();
    return { code: options.code ?? 0, stdout: "", stderr: options.stderr ?? "" };
  };
  return { run, appels };
}

const env = (plus: Record<string, string | undefined> = {}) => ({
  PATH: process.env.PATH, DATABASE_URL: URL_BASE, STORAGE_DIR: stockage, BACKUP_DIR: sauvegardes, ...plus,
});
const sauver = (options: Partial<BackupOptions> = {}) =>
  backup({ env: env(), now: () => DEBUT, run: faux().run, inspect: async () => INFO, ...options });

async function message(promesse: Promise<unknown>): Promise<string> {
  const erreur = await promesse.then(
    () => null,
    (e: unknown) => e,
  );
  expect(erreur).not.toBeNull();
  const texte = describeBackupError(erreur);
  expect(texte).not.toMatch(SECRETS);
  return texte;
}
const contenu = () => readdirSync(sauvegardes).sort();
const inode = (f: string) => lstatSync(f).ino;

describe("nom d'une sauvegarde", () => {
  it("heure de Paris, été comme hiver", () => {
    expect(backupName(DEBUT)).toBe("sauvegarde-2026-12-17-03h30");
    expect(backupName(new Date("2026-07-01T22:05:00Z"))).toBe("sauvegarde-2026-07-02-00h05");
  });

  it("changements d'heure : noms tous différents, ordre alphabétique = ordre du temps", () => {
    for (const debut of ["2026-10-24T22:00:00Z", "2026-03-28T22:00:00Z"]) {
      const noms = Array.from({ length: 24 * 4 }, (_, i) => backupName(new Date(Date.parse(debut) + i * 15 * 60_000)));
      expect(new Set(noms).size).toBe(noms.length);
      expect([...noms].sort()).toEqual(noms);
      expect(noms.every(isBackupName)).toBe(true);
    }
    expect(backupName(new Date("2026-10-25T00:30:00Z"))).toBe("sauvegarde-2026-10-25-02h30");
    expect(backupName(new Date("2026-10-25T01:30:00Z"))).toBe("sauvegarde-2026-10-25-02hbis30");
  });

  it("seul le nom exact est reconnu", () => {
    for (const nom of ["sauvegarde-2026-12-17-03h30-2", "sauvegarde-2026-12-17-03h30-10"]) expect(isBackupName(nom)).toBe(true);
    for (const nom of ["sauvegarde-2026-12-17-03h30-1", "sauvegarde-2026-12-17-03h30.old", "sauvegarde-2026-12-17", "Sauvegarde-2026-12-17-03h30", "x-sauvegarde-2026-12-17-03h30"]) {
      expect(isBackupName(nom)).toBe(false);
    }
  });
});

describe("réglages", () => {
  it("durée de conservation", () => {
    expect([undefined, "", " ", "1", " 45 "].map(readKeepDays)).toEqual([30, 30, 30, 1, 45]);
    for (const faux of ["0", "-1", "1.5", "14j", "quatorze", "1e2", "999999"]) expect(() => readKeepDays(faux)).toThrow(/BACKUP_KEEP_DAYS est invalide/);
  });

  it.each([
    ["BACKUP_DIR absent", { BACKUP_DIR: undefined }, /BACKUP_DIR manquant/],
    ["BACKUP_DIR vide", { BACKUP_DIR: "  " }, /BACKUP_DIR manquant/],
    ["BACKUP_DIR relatif", { BACKUP_DIR: "sauvegardes" }, /chemin complet/],
    ["durée invalide", { BACKUP_KEEP_DAYS: "0" }, /BACKUP_KEEP_DAYS/],
    ["PGlite sur disque", { DATABASE_URL: "pglite:./.pglite/dev" }, /réservée à PostgreSQL/],
    ["PGlite en mémoire", { DATABASE_URL: "pglite:memory" }, /réservée à PostgreSQL/],
    ["base absente", { DATABASE_URL: undefined }, /DATABASE_URL manquant/],
  ])("%s : refus", async (_nom, plus, attendu) => {
    expect(await message(sauver({ env: env(plus) }))).toMatch(attendu);
    expect(contenu()).toEqual([]);
  });

  it("dossiers absents ou imbriqués, même par un lien symbolique : refus", async () => {
    expect(await message(sauver({ env: env({ BACKUP_DIR: path.join(dossier, "absent") }) }))).toMatch(/BACKUP_DIR\) n'existe pas/);
    expect(await message(sauver({ env: env({ STORAGE_DIR: path.join(dossier, "absent") }) }))).toMatch(/STORAGE_DIR\) est introuvable/);
    symlinkSync(path.join(stockage, "media"), path.join(dossier, "lien"));
    for (const plus of [{ BACKUP_DIR: stockage }, { BACKUP_DIR: path.join(dossier, "lien") }, { BACKUP_DIR: dossier }]) {
      expect(await message(sauver({ env: env(plus) }))).toMatch(/jamais l'un dans l'autre/);
    }
  });
});

describe("mot de passe de la base", () => {
  it("jamais dans les arguments ; les autres secrets ne sont pas transmis", async () => {
    const { run, appels } = faux();
    await sauver({ run, env: env({ XIBO_CLIENT_SECRET: "autre-secret", PGSERVICE: "ailleurs" }) });
    expect(appels.map((a) => a.command)).toEqual(["pg_dump", "pg_dump"]);
    for (const { args, env: transmis } of appels) {
      expect(args.join(" ")).not.toMatch(SECRETS);
      expect(transmis).toMatchObject({ PGHOST: "hote.example.com", PGPORT: "5433", PGUSER: "gerant_base", PGPASSWORD: "Mdp-Factice", PGDATABASE: "tevee" });
      expect(transmis).not.toHaveProperty("XIBO_CLIENT_SECRET");
      expect(transmis).not.toHaveProperty("DATABASE_URL");
      expect(transmis).not.toHaveProperty("PGSERVICE");
    }
  });

  it("mot de passe encodé, sslmode", () => {
    expect(postgresToolEnv("postgres://u:a%40b%2Fc@localhost/b?sslmode=require", {})).toMatchObject({ PGPASSWORD: "a@b/c", PGPORT: "5432", PGSSLMODE: "require" });
  });

  it.each([
    [/refuse la connexion/, 'FATAL:  password authentication failed for user "gerant_base" at hote.example.com'],
    [/plus assez de place/, "could not write to output file: No space left on device"],
    [/trop ancien/, "pg_dump: error: aborting because of server version mismatch"],
    [/droits insuffisants/, "ERROR:  permission denied for table gerant_base"],
    [/ne répond pas/, 'connection to server at "hote.example.com" failed'],
    [/« pg_dump » a échoué \(code 1\)/, "Mdp-Factice gerant_base hote.example"],
  ])("pg_dump échoue : %s, sans recopier son texte, rien de laissé", async (attendu, stderr) => {
    expect(await message(sauver({ run: faux({ code: 1, stderr }).run }))).toMatch(attendu);
    expect(contenu()).toEqual([]);
  });
});

describe("contenu d'une sauvegarde", () => {
  it("base d'abord, fichiers ensuite : un ajout entre-temps est pris, une disparition ne gêne pas", async () => {
    const { folder, manifest } = await sauver({
      afterDump: async () => {
        ecrire("media/nouveau.jpg", "nouveau");
        rmSync(path.join(stockage, MEDIA));
      },
    });
    expect(readdirSync(path.join(folder, "fichiers/media"))).toEqual(["nouveau.jpg"]);
    expect(manifest.fichiers).toEqual({ nombre: 2, octets: "nouveau".length + "vignette".length });
    expect(JSON.parse(readFileSync(path.join(folder, "controle.json"), "utf8"))).toEqual(manifest);
    expect(manifest.heureDeParis).toBe("2026-12-17 03:30");
  });

  it("un fichier supprimé entre la liste et sa copie est passé", async () => {
    // Le signal est regardé juste avant chaque fichier : la vignette disparaît à son tour.
    const { signal } = new AbortController();
    signal.throwIfAborted = () => {
      const [enCours] = contenu();
      if (enCours && existsSync(path.join(sauvegardes, enCours, "fichiers/media"))) rmSync(path.join(stockage, "thumbnails/v.jpg"), { force: true });
    };
    const { folder, manifest } = await sauver({ signal });
    expect(manifest.fichiers.nombre).toBe(1);
    expect(existsSync(path.join(folder, "fichiers/thumbnails/v.jpg"))).toBe(false);
  });

  it("deux sauvegardes la même minute ne s'écrasent pas ; fichier inchangé lié, modifié recopié", async () => {
    const un = await sauver();
    ecrire("thumbnails/v.jpg", "vignette changée");
    const deux = await sauver();
    expect(contenu()).toEqual(["sauvegarde-2026-12-17-03h30", "sauvegarde-2026-12-17-03h30-2"]);
    expect(un.copied.count).toBe(2);
    expect(deux.copied).toEqual({ count: 1, bytes: Buffer.byteLength("vignette changée") });
    const f = (r: { folder: string }, nom: string) => path.join(r.folder, "fichiers", nom);
    expect(inode(f(un, MEDIA))).toBe(inode(f(deux, MEDIA)));
    expect(inode(f(un, MEDIA))).not.toBe(inode(path.join(stockage, MEDIA)));
    expect(readFileSync(f(un, "thumbnails/v.jpg"), "utf8")).toBe("vignette");
    // Supprimer la première ne touche pas la deuxième.
    rmSync(un.folder, { recursive: true });
    expect(readFileSync(f(deux, MEDIA), "utf8")).toBe("video");
  });
});

describe("ménage", () => {
  const il_y_a = (jours: number) => () => new Date(DEBUT.getTime() - jours * JOUR);

  it("après une réussite seulement ; jamais autre chose que nos sauvegardes", async () => {
    const vieille = (await sauver({ now: il_y_a(20) })).folder;
    const recente = (await sauver({ now: il_y_a(13) })).folder;
    // À ne jamais toucher : autre nom, sans contrôle, contrôle abîmé, lien symbolique, fichier.
    const ailleurs = path.join(dossier, "ailleurs");
    renameSync((await sauver({ now: il_y_a(30) })).folder, ailleurs);
    symlinkSync(ailleurs, path.join(sauvegardes, "sauvegarde-2026-01-01-03h30"));
    for (const nom of ["sauvegarde-2026-01-02-03h30", "sauvegarde-2026-01-03-03h30", "photos"]) mkdirSync(path.join(sauvegardes, nom));
    writeFileSync(path.join(sauvegardes, "sauvegarde-2026-01-03-03h30/controle.json"), "{");
    writeFileSync(path.join(sauvegardes, "sauvegarde-2026-01-04-03h30"), "fichier");
    const avant = contenu();

    await message(sauver({ run: faux({ code: 1 }).run }));
    expect(contenu()).toEqual(avant);

    // T71 : il reste toujours au moins BACKUP_KEEP_DAYS sauvegardes, d'où 2 ici et non 30.
    const { removed, cleanupError, folder } = await sauver({ env: env({ BACKUP_KEEP_DAYS: "2" }) });
    expect({ removed, cleanupError }).toEqual({ removed: 1, cleanupError: null });
    expect(existsSync(vieille)).toBe(false);
    expect(existsSync(recente)).toBe(true);
    expect(contenu()).toEqual([...avant.filter((n) => n !== path.basename(vieille)), path.basename(folder)].sort());
    expect(readdirSync(ailleurs)).toContain("controle.json");
  });

  it("la plus récente est gardée même quand toutes les autres sont trop vieilles", async () => {
    for (const jours of [40, 30, 20]) await sauver({ now: il_y_a(jours), env: env({ BACKUP_KEEP_DAYS: "90" }) });
    const { folder, removed } = await sauver({ env: env({ BACKUP_KEEP_DAYS: "1" }) });
    expect(removed).toBe(3);
    expect(contenu()).toEqual([path.basename(folder)]);
    expect(readFileSync(path.join(folder, "fichiers", MEDIA), "utf8")).toBe("video");
  });

  it("restes d'une sauvegarde interrompue retirés ; un dossier voisin au nom proche reste", async () => {
    mkdirSync(path.join(sauvegardes, ".en-cours-00000000-0000-4000-8000-000000000001/fichiers"), { recursive: true });
    mkdirSync(path.join(sauvegardes, ".en-cours-perso"));
    const { folder } = await sauver();
    expect(contenu()).toEqual([".en-cours-perso", path.basename(folder)]);
  });
});

describe("refus avant d'écrire", () => {
  it("deux en même temps : la deuxième refuse sans toucher à la première", async () => {
    let refus = "";
    const { folder } = await sauver({
      afterDump: async () => {
        refus = await message(sauver());
        expect(contenu()).toHaveLength(1);
      },
    });
    expect(refus).toMatch(/déjà en cours/);
    expect(contenu()).toEqual([path.basename(folder)]);
    await sauver(); // verrou bien rendu
  });

  it("place insuffisante : pg_dump n'est pas lancé ; les fichiers déjà sauvegardés ne comptent pas", async () => {
    const { run, appels } = faux();
    expect(await message(sauver({ run, free: async () => 1005 }))).toMatch(/pas assez de place.*Rien n'a été écrit/);
    expect(appels.map((a) => a.args[0])).toEqual(["--version"]);
    expect(contenu()).toEqual([]);
    await sauver();
    await sauver({ free: async () => 1005 });
  });

  it("base vide, fichiers disparus, pg_dump absent ou trop ancien", async () => {
    expect(await message(sauver({ inspect: async () => ({ ...INFO, lastMigration: null }) }))).toMatch(/rien à sauvegarder/);
    expect(await message(sauver({ run: faux({ version: 15 }).run }))).toMatch(/trop ancien \(version 15, il faut la version 16/);
    const absent = async () => Promise.reject(Object.assign(new Error("spawn"), { code: "ENOENT" }));
    expect(await message(sauver({ run: absent }))).toMatch(/« pg_dump » est introuvable/);
    rmSync(path.join(stockage, "media"), { recursive: true });
    rmSync(path.join(stockage, "thumbnails"), { recursive: true });
    expect(await message(sauver())).toMatch(/vide alors que la base contient des médias/);
    expect(contenu()).toEqual([]);
  });

  it("interruption (Ctrl+C) : rien de provisoire laissé", async () => {
    const arret = new AbortController();
    expect(await message(sauver({ signal: arret.signal, afterDump: async () => arret.abort() }))).toBe("commande interrompue.");
    expect(contenu()).toEqual([]);
  });

  it("erreur inconnue : jamais son texte", () => {
    expect(describeBackupError(new Error("postgres://gerant_base:Mdp-Factice@x"))).toBe("erreur inattendue.");
    expect(describeBackupError(Object.assign(new Error("x"), { code: "ENOSPC" }))).toMatch(/plus assez de place/);
  });
});

describe("restauration", () => {
  const VIDE: DatabaseInfo = { ...INFO, objects: 0, lastMigration: null };
  let cible: string;
  let source: string;
  beforeEach(async () => {
    cible = path.join(dossier, "cible");
    source = (await sauver()).folder;
    // Comme « tevee » : depuis T71, root ne crée jamais STORAGE_DIR (voir prevenir.t71).
    vi.spyOn(process, "getuid").mockReturnValue(1000);
  });
  afterEach(() => vi.restoreAllMocks());
  const restaurer = (options: Partial<RestoreOptions> = {}) =>
    restore({
      env: env({ STORAGE_DIR: cible }),
      folder: source,
      forcePostgres: true,
      run: faux().run,
      inspect: vi.fn(async () => INFO).mockResolvedValueOnce(VIDE),
      ...options,
    });

  it("remet les fichiers, sans lien avec la sauvegarde ; mot de passe jamais en argument", async () => {
    const { run, appels } = faux();
    expect(await restaurer({ run })).toEqual({ files: { count: 2, bytes: 13 }, missingMedia: 0, missingOther: 0, migrations: { status: "current" } });
    expect(readFileSync(path.join(cible, MEDIA), "utf8")).toBe("video");
    expect(inode(path.join(cible, MEDIA))).not.toBe(inode(path.join(source, "fichiers", MEDIA)));
    const { args } = appels.at(-1)!;
    expect(args).toEqual(expect.arrayContaining(["--single-transaction", "--exit-on-error", "--dbname=dbname='tevee'"]));
    expect(args.join(" ")).not.toMatch(SECRETS);
  });

  it.each([
    ["sans --force-postgres", { forcePostgres: false }, /--force-postgres/],
    ["sans dossier", { folder: undefined }, /indiquez le dossier/],
    ["dossier absent", { folder: "/absent-t64" }, /introuvable/],
    ["PGlite", { env: { DATABASE_URL: "pglite:./x" } }, /réservée à PostgreSQL/],
    ["base non vide", { inspect: async () => INFO }, /n'est pas vide\. Rien n'a été modifié\. Renommez-la/],
    ["place insuffisante", { free: async () => 3 }, /pas assez de place/],
    ["pg_restore trop ancien", { run: faux({ version: 15 }).run }, /« pg_restore » est trop ancien/],
  ] as [string, Partial<RestoreOptions>, RegExp][])("%s : refus, rien d'écrit", async (_nom, options, attendu) => {
    expect(await message(restaurer(options))).toMatch(attendu);
    expect(existsSync(cible)).toBe(false);
  });

  it("STORAGE_DIR déjà occupé : refus, rien de touché", async () => {
    mkdirSync(cible);
    writeFileSync(path.join(cible, "photo"), "à garder");
    const { run, appels } = faux();
    expect(await message(restaurer({ run }))).toMatch(/STORAGE_DIR\) n'est pas vide.*Renommez-le/);
    expect(appels).toEqual([]);
    expect(readdirSync(cible)).toEqual(["photo"]);
  });

  it.each([
    ["base modifiée (même taille)", () => writeFileSync(path.join(source, "base.dump"), "COPIE de la base")],
    ["fichier en moins", () => rmSync(path.join(source, "fichiers", MEDIA))],
    ["dossier des fichiers absent", () => rmSync(path.join(source, "fichiers"), { recursive: true })],
    ["contrôle absent", () => rmSync(path.join(source, "controle.json"))],
  ])("sauvegarde abîmée, %s : refus avant d'écrire", async (_nom, abimer) => {
    abimer();
    const { run, appels } = faux();
    expect(await message(restaurer({ run }))).toMatch(/abîmée|pas une sauvegarde complète/);
    expect(appels).toEqual([]);
    expect(existsSync(cible)).toBe(false);
  });

  it("pg_restore échoue : fichiers retirés, on peut recommencer ; reste d'un arrêt brutal accepté", async () => {
    const echec = restaurer({ run: faux({ code: 1, stderr: "Mdp-Factice" }).run, inspect: async () => VIDE });
    expect(await message(echec)).toMatch(/« pg_restore » a échoué \(code 1\)\. La base est restée vide/);
    expect(existsSync(cible)).toBe(false);
    mkdirSync(path.join(cible, ".restauration-en-cours/media"), { recursive: true });
    await restaurer();
    expect(readdirSync(cible).sort()).toEqual(["media", "thumbnails"]);
  });

  it("fichiers dont la base a besoin mais absents : comptés", async () => {
    const info = { ...INFO, mediaFiles: [MEDIA, "media/absent.jpg"], otherFiles: ["screenshots/absent.png"] };
    const { missingMedia, missingOther } = await restaurer({ inspect: vi.fn(async () => info).mockResolvedValueOnce(VIDE) });
    expect({ missingMedia, missingOther }).toEqual({ missingMedia: 1, missingOther: 1 });
  });
});

it("lost+found à la racine du disque des fichiers : ni sauvegardé, ni compté, ni touché", async () => {
  ecrire("lost+found/#12", "système");
  ecrire("media/lost+found", "pas à la racine");
  const { folder, manifest, ignored } = await sauver();
  expect({ ignored, nombre: manifest.fichiers.nombre }).toEqual({ ignored: 0, nombre: 3 });
  expect(readdirSync(path.join(folder, "fichiers")).sort()).toEqual(["media", "thumbnails"]);

  const cible = path.join(dossier, "disque");
  mkdirSync(path.join(cible, "lost+found"), { recursive: true });
  writeFileSync(path.join(cible, "lost+found/#12"), "système");
  const inspect = vi.fn(async () => INFO).mockResolvedValueOnce({ ...INFO, objects: 0 });
  const { files } = await restore({ env: env({ STORAGE_DIR: cible }), folder, forcePostgres: true, run: faux().run, inspect });
  expect(files.count).toBe(3);
  expect(readdirSync(cible).sort()).toEqual(["lost+found", "media", "thumbnails"]);
  expect(readFileSync(path.join(cible, "lost+found/#12"), "utf8")).toBe("système");
});

it.skipIf(process.getuid?.() !== 0)("lancées en root sur le dossier d'un autre utilisateur : refus, rien d'écrit", async () => {
  const { folder } = await sauver();
  const cible = path.join(dossier, "cible");
  mkdirSync(cible);
  chownSync(cible, 65534, 65534);
  const { run, appels } = faux();
  const inspect = async () => ({ ...INFO, objects: 0 });
  expect(await message(restore({ env: env({ STORAGE_DIR: cible }), folder, forcePostgres: true, run, inspect }))).toMatch(/ne lancez pas la restauration avec sudo.*sudo -iu tevee/);
  expect(readdirSync(cible)).toEqual([]);
  expect(await message(sauver({ run, env: env({ BACKUP_DIR: cible }) }))).toMatch(/ne lancez pas la sauvegarde avec sudo/);
  expect(readdirSync(cible)).toEqual([]);
  expect(appels).toEqual([]);
});

it("verrou rendu par le système : un arrêt brutal ne bloque rien (aucun fichier de verrou)", async () => {
  const rendre = await lockFolder(sauvegardes, "pris");
  await expect(lockFolder(sauvegardes, "pris")).rejects.toThrow(BackupError);
  expect(contenu()).toEqual([]);
  await rendre();
  await (await lockFolder(sauvegardes, "pris"))();
});

it.skipIf(process.getuid?.() === 0)("dossier des sauvegardes sans droit d'écriture : message clair", async () => {
  chmodSync(sauvegardes, 0o500);
  expect(await message(sauver())).toMatch(/droits insuffisants/);
  chmodSync(sauvegardes, 0o700);
});
