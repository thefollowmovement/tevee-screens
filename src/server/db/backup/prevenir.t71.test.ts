// T71 : horloge fausse, médias sans fichier, versions de PostgreSQL, root et
// arrêt à la fin de la restauration, sans PostgreSQL. Le réel : reel.t71.
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { backup, listBackups, type BackupOptions } from "./backup";
import { describeBackupError, readManifest, runTool, type DatabaseInfo, type RunTool } from "./common";
import { readBackups } from "./latest";
import { restore, type RestoreOptions } from "./restore";

const HEURE = 3_600_000;
const JOUR = 24 * HEURE;
const MAINTENANT = new Date("2026-12-17T02:30:00Z");
const MEDIA = "media/00000000-0000-4000-8000-000000000001.mp4";
const AUTRE = "media/00000000-0000-4000-8000-000000000002.mp4";
const INFO: DatabaseInfo = {
  serverMajor: 16, sizeBytes: 1000, objects: 50, lastMigration: 1_790_000_000_000, migrations: { status: "current" }, mediaFiles: [MEDIA], otherFiles: [],
};
const VIDE: DatabaseInfo = { ...INFO, objects: 0, lastMigration: null };

let dossier: string;
let stockage: string;
let sauvegardes: string;
beforeEach(() => {
  dossier = mkdtempSync(path.join(os.tmpdir(), "tevee-t71-"));
  stockage = path.join(dossier, "stockage");
  sauvegardes = path.join(dossier, "sauvegardes");
  mkdirSync(path.join(stockage, "media"), { recursive: true });
  mkdirSync(sauvegardes);
  writeFileSync(path.join(stockage, MEDIA), "video");
});
afterEach(() => {
  vi.restoreAllMocks();
  rmSync(dossier, { recursive: true, force: true });
});

/** Faux programmes de PostgreSQL ; `pendant` : appelé pendant la vraie commande. */
const faux =
  (options: { version?: number; code?: number; stderr?: string; pendant?: () => void } = {}): RunTool =>
  async (command, args) => {
    if (args[0] === "--version") return { code: 0, stdout: `${command} (PostgreSQL) ${options.version ?? 16}.4\n`, stderr: "" };
    const sortie = args.find((a) => a.startsWith("--file="))?.slice(7);
    if (sortie) writeFileSync(sortie, "copie de la base");
    options.pendant?.();
    return { code: options.code ?? 0, stdout: "", stderr: options.stderr ?? "" };
  };
const env = (plus: Record<string, string> = {}) => ({
  DATABASE_URL: "postgres://u:p@hote.example.com/tevee", STORAGE_DIR: stockage, BACKUP_DIR: sauvegardes, ...plus,
});
const sauver = (date: Date, options: Partial<BackupOptions> = {}) => backup({ env: env(), now: () => date, run: faux(), inspect: async () => INFO, ...options });
const message = (promesse: Promise<unknown>) =>
  promesse.then(
    () => "réussi",
    (e: unknown) => describeBackupError(e),
  );
const plus = (ms: number) => new Date(MAINTENANT.getTime() + ms);

describe("horloge fausse", () => {
  it("sauvegarde faite avec une horloge en avance d'un an : aucune bonne sauvegarde n'est supprimée, même plusieurs nuits de suite", async () => {
    const bonnes: string[] = [];
    for (let nuit = 29; nuit >= 0; nuit--) bonnes.push((await sauver(plus(-nuit * JOUR))).folder);
    for (let nuit = 0; nuit < 3; nuit++) expect((await sauver(plus((365 + nuit) * JOUR))).cleanupError).toBeNull();
    // Il reste 30 sauvegardes complètes (la durée par défaut), et pas seulement celles à la date fausse.
    expect(await listBackups(sauvegardes)).toHaveLength(30);
    expect(bonnes.filter((b) => existsSync(b))).toHaveLength(27);
  });

  it("horloge remise à l'heure : la sauvegarde « du futur » n'est ni comptée, ni supprimée, ni prise comme modèle ; elle est signalée", async () => {
    const futur = (await sauver(plus(365 * JOUR))).folder;
    writeFileSync(path.join(stockage, AUTRE), "nouveau média");
    await sauver(plus(-JOUR), { env: env({ BACKUP_KEEP_DAYS: "1" }) });
    const nuit = await sauver(MAINTENANT, { env: env({ BACKUP_KEEP_DAYS: "1" }) });
    // Le nouveau média, absent de celle du futur, n'est pas recopié chaque nuit.
    expect(nuit.copied.count).toBe(0);
    expect(nuit.future).toEqual([futur]);
    const apres = await sauver(plus(3 * JOUR), { env: env({ BACKUP_KEEP_DAYS: "1" }) });
    expect((await listBackups(sauvegardes)).map((s) => s.folder)).toEqual([apres.folder, futur]);

    expect(await readBackups(sauvegardes, plus(3 * JOUR))).toMatchObject({ lastAt: plus(3 * JOUR), future: 1 });
    // Seule restante : « aucune », jamais « tout va bien ».
    rmSync(apres.folder, { recursive: true });
    expect(await readBackups(sauvegardes, plus(3 * JOUR))).toMatchObject({ lastAt: null, future: 1 });
  });

  it("horloge en retard : les bonnes sauvegardes, qui semblent dans le futur, restent", async () => {
    await sauver(MAINTENANT);
    await sauver(plus(JOUR));
    await sauver(new Date("2020-01-01T00:00:00Z"), { env: env({ BACKUP_KEEP_DAYS: "1" }) });
    expect(await listBackups(sauvegardes)).toHaveLength(3);
  });

  it("longue panne : les vieilles sauvegardes restent tant qu'il n'y en a pas assez de récentes", async () => {
    for (const jours of [60, 59]) await sauver(plus(-jours * JOUR), { env: env({ BACKUP_KEEP_DAYS: "3" }) });
    expect((await sauver(plus(-JOUR), { env: env({ BACKUP_KEEP_DAYS: "3" }) })).removed).toBe(0);
    expect((await sauver(MAINTENANT, { env: env({ BACKUP_KEEP_DAYS: "3" }) })).removed).toBe(1);
  });
});

describe("médias de la base sans fichier", () => {
  it("comptés, sans échec", async () => {
    const { missingMedia, folder } = await sauver(MAINTENANT, { inspect: async () => ({ ...INFO, mediaFiles: [MEDIA, AUTRE] }) });
    expect(missingMedia).toBe(1);
    expect(existsSync(folder)).toBe(true);
    expect((await sauver(MAINTENANT)).missingMedia).toBe(0);
  });

  it("supprimé par un commerçant pendant la sauvegarde : pas de fausse alarme ; base muette à la fin : compté quand même", async () => {
    writeFileSync(path.join(stockage, AUTRE), "x");
    const avant = { ...INFO, mediaFiles: [MEDIA, AUTRE] };
    const supprimer = async () => rmSync(path.join(stockage, AUTRE), { force: true });
    const inspect = vi.fn(async () => INFO).mockResolvedValueOnce(avant);
    expect((await sauver(MAINTENANT, { inspect, afterDump: supprimer })).missingMedia).toBe(0);
    const muette = vi.fn(async (): Promise<DatabaseInfo> => Promise.reject(new Error("coupée"))).mockResolvedValueOnce(avant);
    expect((await sauver(MAINTENANT, { inspect: muette, afterDump: supprimer })).missingMedia).toBe(1);
  });
});

describe("restauration", () => {
  let cible: string;
  let source: string;
  beforeEach(async () => {
    cible = path.join(dossier, "cible");
    source = (await sauver(MAINTENANT)).folder;
    vi.spyOn(process, "getuid").mockReturnValue(1000);
  });
  const restaurer = (options: Partial<RestoreOptions> = {}) =>
    restore({ env: env({ STORAGE_DIR: cible }), folder: source, forcePostgres: true, run: faux(), inspect: vi.fn(async () => INFO).mockResolvedValueOnce(VIDE), ...options });

  function changerControle(changement: Record<string, unknown>) {
    const fichier = path.join(source, "controle.json");
    writeFileSync(fichier, JSON.stringify({ ...(JSON.parse(readFileSync(fichier, "utf8")) as object), ...changement }));
  }

  it("serveur plus ancien que celui de la sauvegarde : refus avant d'écrire ; plus récent : accepté", async () => {
    expect((await readManifest(source))!.versionServeur).toBe(16);
    const run = vi.fn(faux());
    const texte = await message(restaurer({ run, inspect: async () => ({ ...VIDE, serverMajor: 15 }) }));
    expect(texte).toMatch(/vient de PostgreSQL 16, plus récent que ce serveur \(PostgreSQL 15\)\. Rien n'a été modifié/);
    expect(run.mock.calls.map((c) => c[1])).toEqual([["--version"]]);
    expect(existsSync(cible)).toBe(false);
    await restaurer({ inspect: vi.fn(async () => INFO).mockResolvedValueOnce({ ...VIDE, serverMajor: 17 }) });
    expect(existsSync(path.join(cible, MEDIA))).toBe(true);
  });

  it("ancienne sauvegarde, sans la version du serveur : lisible ; un échec dit la cause probable", async () => {
    changerControle({ versionServeur: undefined });
    expect(await readManifest(source)).toMatchObject({ versionPgDump: 16 });
    const run = faux({ code: 1, stderr: 'ERROR:  unrecognized configuration parameter "transaction_timeout"' });
    expect(await message(restaurer({ run, inspect: async () => ({ ...VIDE, serverMajor: 15 }) }))).toMatch(
      /PostgreSQL plus récent que ce serveur.*PostgreSQL 16, plus récent que ce serveur \(15\).*La base est restée vide/,
    );
    await restaurer();
    expect(existsSync(path.join(cible, MEDIA))).toBe(true);
    changerControle({ versionServeur: "16" });
    expect(await readManifest(source)).toBeNull();
  });

  it("root et STORAGE_DIR absent : refus net, rien créé, quel que soit le propriétaire du dossier parent", async () => {
    vi.spyOn(process, "getuid").mockReturnValue(0);
    const run = vi.fn(faux());
    const avant = readdirSync(dossier);
    expect(await message(restaurer({ run }))).toMatch(/ne lancez pas la restauration avec sudo.*STORAGE_DIR\) n'existe pas.*Rien n'a été créé/);
    expect(run).not.toHaveBeenCalled();
    expect(readdirSync(dossier)).toEqual(avant);
  });

  describe("arrêt demandé (Ctrl+C, SIGTERM)", () => {
    const interrompu = () => Object.assign(new Error("Interrompu."), { name: "AbortError" });

    it("pg_restore a fini, ou a été coupé juste après l'enregistrement : mené au bout, et dit", async () => {
      for (const coupe of [false, true]) {
        const arret = new AbortController();
        const pendant = () => {
          arret.abort();
          if (coupe) throw interrompu();
        };
        const resultat = await restaurer({ signal: arret.signal, run: faux({ pendant }) });
        expect(resultat).toMatchObject({ stoppedTooLate: true, files: { count: 1 } });
        expect(readdirSync(cible)).toEqual(["media"]);
        rmSync(cible, { recursive: true });
      }
    });

    it("avant l'enregistrement, ou pendant la copie des fichiers : base vide, fichiers retirés, on peut recommencer", async () => {
      const arret = new AbortController();
      const pendant = () => {
        arret.abort();
        throw interrompu();
      };
      expect(await message(restaurer({ signal: arret.signal, run: faux({ pendant }), inspect: async () => VIDE }))).toMatch(/base est restée vide et les fichiers copiés ont été retirés/);
      expect(existsSync(cible)).toBe(false);
      const copie = new AbortController();
      const run = vi.fn(faux());
      const free = async () => (setTimeout(() => copie.abort()), Number.MAX_SAFE_INTEGER);
      for (let i = 0; i < 300; i++) writeFileSync(path.join(stockage, `media/m${i}.jpg`), `${i}`);
      const gros = (await sauver(MAINTENANT)).folder;
      expect(await message(restaurer({ folder: gros, signal: copie.signal, run, free }))).toMatch(/Vous pouvez recommencer/);
      expect(run).toHaveBeenCalledTimes(1);
      expect(existsSync(cible)).toBe(false);
    });

    it("base muette après l'arrêt : dit qu'on ne sait pas ; muette après la fin : dit que tout est en place", async () => {
      const arret = new AbortController();
      const pendant = () => {
        arret.abort();
        throw interrompu();
      };
      const muette = () => vi.fn(async (): Promise<DatabaseInfo> => Promise.reject(new Error("coupée"))).mockResolvedValueOnce(VIDE);
      expect(await message(restaurer({ signal: arret.signal, run: faux({ pendant }), inspect: muette() }))).toMatch(/on ne sait pas si elle est restaurée\. Les fichiers n'ont pas été mis en place/);
      expect(existsSync(cible)).toBe(false);
      expect(await message(restaurer({ inspect: muette() }))).toMatch(/la base est restaurée et les fichiers sont en place.*Ne recommencez pas/);
      expect(readdirSync(cible)).toEqual(["media"]);
    });

    it("pg_restore arrêté avant que la commande voie l'arrêt (terminal) : base vide, complète, ou à quelqu'un d'autre ; un vrai échec reste un échec", async () => {
      const suite = (apres: DatabaseInfo) => vi.fn(async () => apres).mockResolvedValueOnce(VIDE);
      for (const fin of [{ code: null }, { code: 1, stderr: "pg_restore: terminated by user" }]) {
        const run: RunTool = async (commande, args, options) => (args[0] === "--version" ? faux()(commande, args, options) : { stdout: "", stderr: "", ...fin });
        expect(await message(restaurer({ run, inspect: suite(VIDE) }))).toMatch(/commande interrompue\u00a0: la base est restée vide/);
        expect(await message(restaurer({ run, inspect: suite({ ...INFO, lastMigration: null }) }))).toMatch(/ne correspond pas à la sauvegarde\u00a0: un autre programme/);
        expect(existsSync(cible)).toBe(false);
        expect(await restaurer({ run, inspect: suite(INFO) })).toMatchObject({ stoppedTooLate: true });
        rmSync(cible, { recursive: true });
      }
      const echec = faux({ code: 1, stderr: "relation already exists" });
      expect(await message(restaurer({ run: echec, inspect: suite(INFO) }))).toMatch(/a échoué \(code 1\)/);
      const coupe: RunTool = async (commande, args, options) => (args[0] === "--version" ? faux()(commande, args, options) : { code: null, stdout: "", stderr: "" });
      expect(await message(sauver(MAINTENANT, { run: coupe }))).toBe("commande interrompue.");
    });

    it("un programme qui finit bien malgré l'arrêt est une réussite, pas une interruption", async () => {
      const bin = path.join(dossier, "bin");
      mkdirSync(bin);
      writeFileSync(path.join(bin, "pg_restore"), "#!/bin/sh\ntrap 'exit 0' TERM\necho pret\nwhile :; do sleep 0.05; done\n", { mode: 0o755 });
      const arret = new AbortController();
      setTimeout(() => arret.abort(), 500);
      expect((await runTool("pg_restore", [], { env: { PATH: `${bin}:${process.env.PATH}` }, signal: arret.signal })).code).toBe(0);
    });
  });
});

describe("lecture du dossier par le worker", () => {
  it("dossier absent, chemin relatif, contrôles illisibles : une erreur, jamais « aucune sauvegarde »", async () => {
    await expect(readBackups(path.join(dossier, "absent"), MAINTENANT)).rejects.toThrow(/n'existe pas/);
    await expect(readBackups("sauvegardes", MAINTENANT)).rejects.toThrow(/chemin complet/);
    await expect(readBackups(path.join(stockage, MEDIA), MAINTENANT)).rejects.toThrow(/n'existe pas/);
    mkdirSync(path.join(sauvegardes, "sauvegarde-2026-12-16-03h30"));
    await expect(readBackups(sauvegardes, MAINTENANT)).rejects.toThrow(/aucun fichier de contrôle lisible/);
    await sauver(plus(-HEURE));
    expect(await readBackups(sauvegardes, MAINTENANT)).toEqual({ lastAt: plus(-HEURE), future: 0, unreadable: 1, running: false });
  });

  it("dossier vide, lien vers le dossier, autres fichiers ; sauvegarde en cours seulement si elle est récente", async () => {
    expect(await readBackups(sauvegardes, MAINTENANT)).toEqual({ lastAt: null, future: 0, unreadable: 0, running: false });
    symlinkSync(sauvegardes, path.join(dossier, "lien"));
    writeFileSync(path.join(sauvegardes, "sauvegarde-2026-12-16-03h30"), "un fichier");
    const enCours = path.join(sauvegardes, ".en-cours-00000000-0000-4000-8000-000000000001");
    mkdirSync(enCours);
    for (const [heures, running] of [[5, true], [7, false]] as const) {
      utimesSync(enCours, plus(-heures * HEURE), plus(-heures * HEURE));
      expect(await readBackups(path.join(dossier, "lien"), MAINTENANT)).toEqual({ lastAt: null, future: 0, unreadable: 0, running });
    }
  });

  it.skipIf(process.getuid?.() === 0)("droits insuffisants : une erreur", async () => {
    chmodSync(sauvegardes, 0o000);
    await expect(readBackups(sauvegardes, MAINTENANT)).rejects.toThrow();
    chmodSync(sauvegardes, 0o700);
  });
});

it("guide : le bloc « code d'avant les sauvegardes » est complet, dans l'ordre, avant le bloc normal, sans rien supprimer", () => {
  const guide = readFileSync(path.resolve(import.meta.dirname, "../../../../docs/installation.md"), "utf8");
  const partie = guide.slice(guide.indexOf("\n## Revenir en arrière"), guide.indexOf("\n## Pannes courantes"));
  const debut = partie.indexOf("```sh\n");
  const bloc = partie.slice(debut, partie.indexOf("\n```", debut));
  const places = ["npm run restore -- ", "git checkout CODE-NOTE", "npm ci", "npm run db:migrate    #", "npm run build", "exit"].map((c) => bloc.indexOf(`\n${c}`));
  expect(places).not.toContain(-1);
  expect(places).toEqual([...places].sort((a, b) => a - b));
  expect(bloc).not.toMatch(/dropdb|\brm\b/);
  expect(partie.indexOf("```bash\nsudo -iu tevee")).toBeGreaterThan(debut);
});
