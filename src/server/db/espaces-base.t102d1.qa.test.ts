// QA T102d1 : cas limites des espaces insécables dans les textes de la base et
// des commandes d'exploitation. (1) Alerte « sauvegardes en retard » déjà
// ouverte avec un ancien texte : ni e-mail, ni deuxième alerte, invisible des
// commerçants, fermée par une sauvegarde récente ; une vraie nouvelle cause
// réécrit toujours le texte. (2) Commandes à recopier (npm run …, createdb,
// sudo …) : jamais d'insécable DANS la commande, vraies commandes lancées.
// (3) /admin en français et en anglais. (4) Lignes de journal : une seule
// sorte d'espace avant « ; : ? ! » (hors préfixes de src/server/auth, T102d2).
// Aucune date fixe ; vraie lecture du dossier (latest.ts) quand c'est possible.
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { eq } from "drizzle-orm";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { BaseCompatible } from "@/app/admin/base-compatible";
import { EtatSauvegarde } from "@/app/admin/etat-sauvegarde";
import type { Locale } from "@/i18n";
import { adminEn } from "@/i18n/admin/en";
import { readAlertEmailConfig } from "@/server/alerts/email-config";
import { BACKUP_LATE_ALERT } from "@/server/alerts/types";
import { loadAdminAlerts, loadClientAlerts } from "@/server/alerts/view";
import { createDataAccess, type DataAccess } from "@/server/auth";
import { NBSP, NNBSP, spaceVariants } from "@/test-utils/espaces";
import { commandeNodeImportTsx } from "@/test-utils/scripts-npm";
import { checkBackups } from "@/worker/backup-check";
import { checkPostgresDatabase } from "@/worker/database-check";
import type { Logger, WorkerDeps } from "@/worker/deps";
import { createAlertNotifier, type AlertMail } from "@/worker/notify";
import { closeSharedDatabase, createBench, type Bench } from "@/worker/test-utils";
import { describeBackupError, toolMajor, tooOldMessage } from "./backup/common";
import { readBackups, type BackupsSeen } from "./backup/latest";
import { restore } from "./backup/restore";
import { databaseProblemMessage, type DatabaseProblem } from "./compatibility";
import { compatibilityLogLines, describeDatabaseError, lateDatabaseMessage, NEWER_DATABASE_MESSAGE } from "./migration-state";
import { alerts, serviceState } from "./schema";

const ROOT = path.resolve(import.meta.dirname, "../../..");
const MIN = 60_000;
/** Espace ordinaire ou fine insécable devant « ; : ? ! » : interdite dans les textes du ticket. */
const BAD_SPACE = /[ \u202f](?=[;:?!])/;
/** Liste de caractères à éviter dans le mot de passe (migration-state.ts) : pas une ponctuation, exception voulue. */
const CHAR_LIST = "(@ : / # % ?)";
const withoutCharList = (text: string) => text.split(CHAR_LIST).join("");

/** Une seule sorte d'espace avant « ; : ? ! » : l'insécable (et au moins un signe, sinon le test ne vérifie rien). */
function expectOneSpaceKind(line: string) {
  const text = withoutCharList(line);
  expect(text, line).toMatch(/\u00a0[;:?!]/);
  expect(text, line).not.toMatch(BAD_SPACE);
}

/** Toute insécable sert la ponctuation : suivie de « ; : ? ! », jamais ailleurs (dans une commande, une adresse…). */
function expectNbspOnlyBeforeSigns(text: string) {
  expect(text.replace(/\u00a0(?=[;:?!])/g, ""), text).not.toMatch(/[\u00a0\u202f]/);
}

/** Morceaux entre guillemets « … » (commandes et réglages à recopier). */
const quoted = (text: string) => [...text.matchAll(/«([^»]*)»/g)].map((m) => m[1]!);

/** Message d'erreur d'une promesse qui DOIT échouer : le test rougit si elle réussit. */
async function rejectionMessage(promise: Promise<unknown>): Promise<string> {
  let error: unknown;
  try {
    await promise;
  } catch (e) {
    error = e;
  }
  expect(error, "la fonction aurait dû échouer").toBeInstanceOf(Error);
  return (error as Error).message;
}

describe("alerte « sauvegardes en retard » déjà ouverte avec un ancien texte", () => {
  let parent: string;
  let dir: string;
  let b: Bench;
  let data: DataAccess;
  let sent: AlertMail[] = [];
  let now: Date;
  let worker: WorkerDeps;
  beforeEach(async () => {
    parent = mkdtempSync(path.join(os.tmpdir(), "tevee-t102d1-qa-"));
    // Absolu, absent au départ : la vraie lecture répond « ce dossier n'existe pas : … ».
    dir = path.join(parent, "sauvegardes");
    b = await createBench({ backupDir: dir });
    data = createDataAccess(b.handle.db);
    sent = [];
    now = new Date();
    // Un seul objet : le worker retient par lui la dernière erreur notée au journal.
    worker = { ...b.deps, now: () => now };
  }, 60_000);
  afterEach(async () => {
    await b?.close();
    rmSync(parent, { recursive: true, force: true });
  }, 60_000);
  afterAll(closeSharedDatabase);

  const config = readAlertEmailConfig({
    ALERT_SMTP_URL: "smtp://127.0.0.1:2525",
    ALERT_EMAIL_TO: "equipe@example.com",
    ALERT_EMAIL_FROM: "tevee@example.com",
  });
  const notify = () =>
    createAlertNotifier({ config, mailer: { send: async (mail: AlertMail) => void sent.push(mail) }, appUrl: "http://localhost:3000/" }).run(b.deps);
  const ofType = () => b.handle.db.select().from(alerts).where(eq(alerts.type, BACKUP_LATE_ALERT));
  const seen = (lastAt: Date) => async (): Promise<BackupsSeen> => ({ lastAt, future: 0, unreadable: 0, running: false });
  const later = (ms: number) => (now = new Date(now.getTime() + ms));

  /** Ouvre l'alerte (dossier absent), puis la remet comme écrite avant le ticket, e-mail déjà parti. */
  async function openedWith(rewrite: (message: string) => string) {
    await checkBackups(worker, seen(now));
    later(27 * 60 * MIN);
    await checkBackups(worker, readBackups);
    const [opened, ...others] = await ofType();
    expect(others).toEqual([]);
    expect(opened!.message).toContain(`ne peut pas être lu${NBSP}: ce dossier n'existe pas${NBSP}: ${dir}.`);
    expectOneSpaceKind(opened!.message);
    const old = rewrite(opened!.message);
    expect(old).not.toBe(opened!.message);
    const notifiedAt = new Date(now.getTime() - MIN);
    await b.handle.db.update(alerts).set({ message: old, notifiedAt }).where(eq(alerts.id, opened!.id));
    return { id: opened!.id, old, notifiedAt, newText: opened!.message };
  }

  it("ancien texte (espace ordinaire) : trois relectures sans e-mail ni deuxième alerte ; invisible des commerçants ; fermée par une sauvegarde récente", async () => {
    const { id, old, notifiedAt } = await openedWith((m) => spaceVariants(m).ordinary);
    const logsBefore = b.logs.length;
    for (let i = 0; i < 3; i++) {
      later(15 * MIN);
      await checkBackups(worker, readBackups);
      expect(await notify()).toEqual({ sent: 0 });
    }
    expect((await ofType()).map((a) => [a.id, a.message, a.resolved, a.notifiedAt])).toEqual([[id, old, false, notifiedAt]]);
    expect(b.logs.slice(logsBefore)).toEqual([]);
    expect(sent).toEqual([]);

    // L'équipe Tevee voit l'alerte ; les deux commerçants, rien (ni liste, ni lecture directe).
    expect((await loadAdminAlerts(b.ctx.admin, { data })).alerts.map((a) => [a.id, a.message])).toEqual([[id, old]]);
    for (const ctx of [b.ctx.a, b.ctx.b]) {
      expect(await data.alerts.list(ctx, { limit: 200 })).toEqual([]);
      const view = await loadClientAlerts(ctx, now, { data, emailConfigured: true });
      expect([...view.open, ...view.recent]).toEqual([]);
      await expect(data.alerts.get(ctx, id)).rejects.toThrow();
      await expect(loadAdminAlerts(ctx, { data })).rejects.toThrow();
    }

    // Le dossier revient avec une sauvegarde récente : l'alerte se ferme, au texte exact du journal.
    later(15 * MIN);
    await checkBackups(worker, seen(new Date(now.getTime() - MIN)));
    expect((await ofType()).map((a) => [a.id, a.resolved])).toEqual([[id, true]]);
    expect(b.logs.slice(logsBefore).map((l) => l.message)).toEqual([
      "Dossier des sauvegardes de nouveau lisible.",
      `Sauvegarde récente trouvée${NBSP}: alerte fermée.`,
    ]);
    expect(await notify()).toEqual({ sent: 0 });
    expect(sent).toEqual([]);
  });

  it("ancien texte à l'espace fine insécable : reconnu de même (pas réécrit, pas d'e-mail)", async () => {
    const { id, old, notifiedAt } = await openedWith((m) => spaceVariants(m).nnbsp);
    later(15 * MIN);
    await checkBackups(worker, readBackups);
    expect((await ofType()).map((a) => [a.id, a.message, a.notifiedAt])).toEqual([[id, old, notifiedAt]]);
    expect(await notify()).toEqual({ sent: 0 });
  });

  it("texte mêlé (cadre du worker déjà en insécable, cause de latest.ts encore ordinaire) : jamais d'e-mail ni de deuxième alerte", async () => {
    const { id, old, notifiedAt, newText } = await openedWith((m) => m.replace(`n'existe pas${NBSP}:`, "n'existe pas :"));
    later(15 * MIN);
    await checkBackups(worker, readBackups);
    later(15 * MIN);
    await checkBackups(worker, readBackups);
    const rows = await ofType();
    expect(rows.map((a) => [a.id, a.resolved, a.notifiedAt])).toEqual([[id, false, notifiedAt]]);
    // Le mélange n'est pas une des trois écritures de spaceSpellings, mais la comparaison est
    // normalisée (T142) : le texte est gardé tel quel, jamais réécrit, jamais d'e-mail.
    expect(rows[0]!.message).toBe(old);
    expect(old).not.toBe(newText);
    expect(b.logs.filter((l) => l.message.includes("cause changée"))).toEqual([]);
    expect(await notify()).toEqual({ sent: 0 });
    expect(sent).toEqual([]);
  });

  it("vraie nouvelle cause (sauvegarde illisible, lancée avec sudo) : texte réécrit à l'insécable, sans e-mail", async () => {
    const { id, notifiedAt } = await openedWith((m) => spaceVariants(m).ordinary);
    mkdirSync(path.join(dir, "sauvegarde-2026-01-01-03h00"), { recursive: true });
    later(15 * MIN);
    await checkBackups(worker, readBackups);
    const [row, ...others] = await ofType();
    expect(others).toEqual([]);
    expect([row!.id, row!.notifiedAt]).toEqual([id, notifiedAt]);
    expect(row!.message).toContain(
      `Le dossier des sauvegardes (BACKUP_DIR) ne peut pas être lu${NBSP}: aucun fichier de contrôle lisible dans les sauvegardes de ${dir} (une sauvegarde lancée avec sudo${NBSP}?).`,
    );
    expectOneSpaceKind(row!.message);
    expect(b.logs.at(-1)!.message).toBe(`Sauvegardes toujours en retard, cause changée${NBSP}: texte de l'alerte mis à jour.`);
    expect(await notify()).toEqual({ sent: 0 });
  });

  it("journal du worker : chaque ligne écrite pendant ces contrôles n'a qu'une sorte d'espace", async () => {
    await checkBackups(worker, seen(now));
    later(27 * 60 * MIN);
    await checkBackups(worker, readBackups);
    mkdirSync(path.join(dir, "sauvegarde-2026-01-01-03h00"), { recursive: true });
    later(15 * MIN);
    await checkBackups(worker, readBackups);
    later(15 * MIN);
    await checkBackups(worker, seen(new Date(now.getTime() - MIN)));
    const lines = b.logs.map((l) => l.message).filter((m) => /[;:?!]/.test(m));
    expect(lines).toEqual([
      `Dossier des sauvegardes illisible${NBSP}: ce dossier n'existe pas${NBSP}: ${dir}.`,
      `Pas de sauvegarde complète depuis plus de 26 h${NBSP}: alerte ouverte.`,
      `Dossier des sauvegardes illisible${NBSP}: aucun fichier de contrôle lisible dans les sauvegardes de ${dir} (une sauvegarde lancée avec sudo${NBSP}?).`,
      `Sauvegardes toujours en retard, cause changée${NBSP}: texte de l'alerte mis à jour.`,
      `Sauvegarde récente trouvée${NBSP}: alerte fermée.`,
    ]);
    for (const line of lines) expectOneSpaceKind(line);
  });

  async function page(locale: Locale) {
    const [state] = await b.handle.db.select().from(serviceState);
    const html = renderToStaticMarkup(createElement(EtatSauvegarde, { state: state!, service: { kind: "ok" } as never, now, locale }));
    const text = (h: string) => h.replace(/<[^>]+>/g, " ").replace(/&#x27;/g, "'").replace(/&quot;/g, '"').replace(/[^\S\u00a0]+/g, " ").trim();
    const detail = /<details[\s\S]*?<\/details>/.exec(html)?.[0] ?? "";
    return { all: text(html), outside: text(html.replace(detail, "")), detail: text(detail) };
  }

  it("/admin : cause du dossier illisible au texte exact en français ; la page anglaise ne gagne pas de français", async () => {
    await checkBackups(worker, readBackups);
    const fr = await page("fr");
    expect(fr.detail).toBe(`Détail technique ce dossier n'existe pas${NBSP}: ${dir}`);
    expect(fr.outside).toContain(`Attention${NBSP}: le dossier des sauvegardes ne peut pas être lu.`);
    const en = await page("en");
    expect(en.outside).toContain(adminEn["admin.backup.unreadableTitle"]);
    // Hors du détail technique (cause brute, en français comme avant le ticket) : ni insécable ni français.
    expect(en.outside).not.toMatch(/[\u00a0\u202f]/);
    // Seuls noms propres gardés en français (déjà avant le ticket) : le service « tevee-sauvegarde » et la section du guide.
    const names = en.outside.split("\u201ctevee-sauvegarde\u201d").join("").split("\u201cSauvegarde automatique\u201d").join("");
    expect(names).not.toMatch(/dossier|sauvegarde|Attention|ne peut pas/i);
    expect(en.detail).toBe(`Technical details ce dossier n'existe pas${NBSP}: ${dir}`);
  });
});

describe("/admin : compatibilité de la base (textes traduits, inchangés par le ticket)", () => {
  const PROBLEMS: DatabaseProblem[] = [
    { kind: "version", version: "12" },
    { kind: "version", version: null },
    { kind: "encoding", encoding: "SQL_ASCII" },
    { kind: "encoding", encoding: null },
    { kind: "uppercase", setting: "C" },
    { kind: "uppercase", setting: null },
    { kind: "uppercase", setting: null, provider: "builtin" },
  ];
  const text = (locale: Locale) =>
    renderToStaticMarkup(createElement(BaseCompatible, { problems: PROBLEMS, locale }))
      .replace(/<[^>]+>/g, " ")
      .replace(/&#x27;/g, "'")
      .replace(/&quot;/g, '"');

  it("anglais : aucune insécable ni texte français de compatibility.ts", () => {
    const en = text("en");
    expect(en).toContain(adminEn["admin.database.title"]);
    expect(en).not.toMatch(/[\u00a0\u202f]/);
    expect(en).not.toMatch(/médiathèque|Créez|createdb/);
  });

  it("français : insécable avant les signes, aucune espace ordinaire ou fine devant", () => {
    const fr = text("fr");
    expect(fr).toContain(`Attention${NBSP}: la recherche de la médiathèque ne marche pas bien sur ce serveur.`);
    expect(fr).not.toMatch(BAD_SPACE);
  });
});

describe("commandes à recopier : jamais d'insécable dans la commande", () => {
  const scripts = (JSON.parse(readFileSync(path.join(ROOT, "package.json"), "utf8")) as { scripts: Record<string, string> }).scripts;
  const ALL_PROBLEMS: DatabaseProblem[] = [
    { kind: "version", version: "12" },
    { kind: "version", version: null },
    { kind: "encoding", encoding: "LATIN1" },
    { kind: "encoding", encoding: "LATIN1", provider: "builtin" },
    { kind: "encoding", encoding: null },
    { kind: "uppercase", setting: "POSIX" },
    { kind: "uppercase", setting: null },
    { kind: "uppercase", setting: "C", provider: "builtin" },
    { kind: "uppercase", setting: null, provider: "builtin" },
  ];

  it("conseils de compatibilité : commandes « createdb … » et requêtes SQL sans insécable, ponctuation à l'insécable", () => {
    for (const problem of ALL_PROBLEMS) {
      const message = databaseProblemMessage(problem);
      expectNbspOnlyBeforeSigns(message);
      expect(message, message).not.toMatch(BAD_SPACE);
      for (const command of quoted(message)) expect(command, message).not.toMatch(/[\u00a0\u202f]/);
    }
    const builtin = databaseProblemMessage({ kind: "uppercase", setting: "C", provider: "builtin" });
    expect(quoted(builtin).map((q) => q.trim())).toEqual([
      "builtin",
      "C",
      "CRÈME",
      "Crème",
      "createdb --template=template0 --encoding=UTF8 --locale-provider=builtin --builtin-locale=C.UTF-8 <nom_de_la_nouvelle_base>",
      "createdb --template=template0 --encoding=UTF8 --locale-provider=libc --locale=C.UTF-8 <nom_de_la_nouvelle_base>",
      "Revenir en arrière",
    ]);
    expect(builtin).toContain(
      `» (ou « createdb --template=template0 --encoding=UTF8 --locale-provider=libc --locale=C.UTF-8 <nom_de_la_nouvelle_base> »${NBSP}; remplacez <nom_de_la_nouvelle_base> par le nom de la base à créer${NBSP}; fr_FR.UTF-8`,
    );
  });

  it("outils PostgreSQL absents ou trop anciens : « sudo apt install … » copiable", async () => {
    const missing = await rejectionMessage(toolMajor(async () => ({ code: 127, stdout: "", stderr: "" }) as never, "pg_dump", {}));
    expect(missing).toBe(`le programme « pg_dump » est introuvable ou ne marche pas. Installez-le${NBSP}: « sudo apt install postgresql-client ».`);
    const old = tooOldMessage("pg_restore", 14, 16);
    expect(old).toBe(
      `« pg_restore » est trop ancien (version 14, il faut la version 16 ou plus récente). Installez-la${NBSP}: « sudo apt install postgresql-client-16 ».`,
    );
    for (const message of [missing, old]) {
      expectNbspOnlyBeforeSigns(message);
      for (const command of quoted(message)) expect(command).not.toMatch(/[\u00a0\u202f]/);
    }
  });

  it("messages de la base : « npm run db:migrate » copiable, et chaque « npm run X » cité existe dans package.json", () => {
    const messages = [
      lateDatabaseMessage(1),
      lateDatabaseMessage(3),
      NEWER_DATABASE_MESSAGE,
      ...["ENOTFOUND", "ECONNREFUSED", "ENOENT", "28P01", "3D000", "42501", "ERR_INVALID_URL", "XX000"].map((code) =>
        describeDatabaseError(Object.assign(new Error("x"), { code })),
      ),
    ];
    expect(lateDatabaseMessage(3)).toBe(
      "La base de données est en retard sur cette version de l'application (3 mises à jour n'ont pas été appliquées). " +
        "Dans le dossier de l'application, lancez « npm run db:migrate », puis recommencez.",
    );
    for (const message of messages) {
      expectNbspOnlyBeforeSigns(message);
      expect(withoutCharList(message), message).not.toMatch(BAD_SPACE);
    }
    // Tous les textes du périmètre qui citent « npm run X » : X existe.
    const sources = ["src/server/db/backup/backup.ts", "src/server/db/backup/common.ts", "src/server/db/backup/restore.ts", "src/server/db/migration-state.ts", "src/server/db/seed.ts", "src/server/db/database-url.ts", "scripts/restore.ts", "scripts/seed.ts"]
      .map((file) => readFileSync(path.join(ROOT, file), "utf8"))
      .join("\n");
    const named = new Set([...sources.matchAll(/npm run ([a-z:-]+)/g)].map((m) => m[1]!));
    expect(named.size).toBeGreaterThan(1);
    for (const name of named) expect(Object.keys(scripts), name).toContain(name);
  });

  it("restauration sans dossier : la commande à taper est donnée sans insécable", async () => {
    const message = await rejectionMessage(restore({ env: { DATABASE_URL: "postgres://u:p@localhost:1/x" }, folder: undefined, forcePostgres: true }));
    expect(message).toBe(`indiquez le dossier de la sauvegarde${NBSP}: npm run restore -- /chemin/de/la/sauvegarde --force-postgres`);
    expect(message.split(`${NBSP}: `)[1]).toMatch(/^[\x21-\x7e ]+$/);
  });

  // --- Vraies commandes lancées comme dans package.json, depuis un dossier sans .env.local ---
  const TIMEOUT = 120_000;
  let cwd: string;
  beforeEach(() => {
    cwd = mkdtempSync(path.join(os.tmpdir(), "tevee-t102d1-qa-cmd-"));
  });
  afterEach(() => rmSync(cwd, { recursive: true, force: true }));

  function run(name: "backup" | "restore" | "db:migrate" | "db:seed", args: string[], extra: Record<string, string>) {
    // T104 : backup et restore sont `node … --import tsx`, db:migrate et db:seed restent sur l'exécutable `tsx`.
    const node = name === "backup" || name === "restore" ? commandeNodeImportTsx(name) : null;
    const [program, ...options] = scripts[name]!.split(" ");
    expect(program).toBe(node ? "node" : "tsx");
    const env: NodeJS.ProcessEnv = { ...process.env, NODE_ENV: "development", ...node?.env, ...extra };
    for (const key of ["DATABASE_URL", "BACKUP_DIR", "BACKUP_KEEP_DAYS", "STORAGE_DIR"]) if (!(key in extra)) delete env[key];
    const r = node
      ? spawnSync(node.programme, [...node.args, ...args], { cwd, env, encoding: "utf8", timeout: TIMEOUT })
      : spawnSync(
          path.join(ROOT, "node_modules/.bin/tsx"),
          ["--tsconfig", path.join(ROOT, "tsconfig.json"), ...options.map((o) => (o.startsWith("scripts/") ? path.join(ROOT, o) : o)), ...args],
          { cwd, env, encoding: "utf8", timeout: TIMEOUT },
        );
    // Ligne de Node lui-même (--env-file-if-exists sans .env.local) : pas un texte de l'application.
    const lines = `${r.stdout}\n${r.stderr}`.split("\n").filter((l) => l.trim() !== "" && l !== ".env.local not found. Continuing without it.");
    return { code: r.status, lines };
  }
  const PG = "postgres://u:p@localhost:1/x";

  it(
    "npm run restore : argument inconnu, puis dossier absent — « Tapez : » suivi d'une commande copiable",
    () => {
      const bad = run("restore", ["/a", "/b"], { DATABASE_URL: PG });
      expect(bad.code).toBe(1);
      expect(bad.lines).toEqual([
        `Échec de la restauration${NBSP}: commande mal écrite. Tapez${NBSP}: npm run restore -- /chemin/de/la/sauvegarde --force-postgres`,
      ]);
      const command = bad.lines[0]!.split(`Tapez${NBSP}: `)[1]!;
      expect(command).toMatch(/^[\x21-\x7e ]+$/);
      expect(command.startsWith(`npm run restore -- `)).toBe(true);
      expect(Object.keys(scripts)).toContain("restore");

      const none = run("restore", ["--force-postgres"], { DATABASE_URL: PG });
      expect(none.code).toBe(1);
      expect(none.lines).toEqual([
        `Échec de la restauration${NBSP}: indiquez le dossier de la sauvegarde${NBSP}: npm run restore -- /chemin/de/la/sauvegarde --force-postgres`,
      ]);
      for (const line of [...bad.lines, ...none.lines]) {
        expectOneSpaceKind(line);
        expectNbspOnlyBeforeSigns(line);
      }
    },
    TIMEOUT,
  );

  it(
    "npm run backup : BACKUP_DIR manquant, BACKUP_KEEP_DAYS invalide — une seule sorte d'espace",
    () => {
      const missing = run("backup", [], { DATABASE_URL: PG });
      expect(missing.code).toBe(1);
      expect(missing.lines).toEqual([
        `Échec de la sauvegarde${NBSP}: BACKUP_DIR manquant${NBSP}: dans .env.local, indiquez le dossier où ranger les sauvegardes (par exemple BACKUP_DIR=/var/backups/tevee).`,
      ]);
      const days = run("backup", [], { DATABASE_URL: PG, BACKUP_KEEP_DAYS: "deux" });
      expect(days.lines).toEqual([
        `Échec de la sauvegarde${NBSP}: BACKUP_KEEP_DAYS est invalide${NBSP}: indiquez un nombre entier de jours, 1 au moins (30 si la ligne est absente).`,
      ]);
      for (const line of [...missing.lines, ...days.lines]) {
        expectOneSpaceKind(line);
        expectNbspOnlyBeforeSigns(line);
        // Réglage à recopier dans .env.local : sans insécable.
        if (line.includes("BACKUP_DIR=")) expect(/BACKUP_DIR=[^\s)]+/.exec(line)![0]).toBe("BACKUP_DIR=/var/backups/tevee");
      }
    },
    TIMEOUT,
  );

  it(
    "npm run db:migrate : base en mémoire refusée — exemple d'adresse copiable, une seule sorte d'espace",
    () => {
      const r = run("db:migrate", [], { DATABASE_URL: "pglite:memory" });
      expect(r.code).toBe(1);
      expect(r.lines).toHaveLength(1);
      const [line] = r.lines;
      expect(line).toMatch(new RegExp(`^Échec${NBSP}: DATABASE_URL désigne une base en mémoire${NBSP}: tout serait perdu à la fin de la commande\\. `));
      expect(line).toContain("(postgres://utilisateur:motdepasse@hote:5432/base)");
      expect(line).toContain("(pglite:./.pglite/dev)");
      expectOneSpaceKind(line!);
      expectNbspOnlyBeforeSigns(line!);
    },
    TIMEOUT,
  );

  it(
    "npm run db:seed : base PostgreSQL sans --force-postgres — refus au texte exact, drapeau copiable",
    () => {
      const r = run("db:seed", [], { DATABASE_URL: PG });
      expect(r.code).toBe(1);
      expect(r.lines).toEqual([
        `Échec du chargement des données de démonstration${NBSP}: Refusé${NBSP}: DATABASE_URL ne désigne pas une base PGlite. ` +
          "Les données de démonstration ne vont jamais dans une vraie base sans le drapeau --force-postgres.",
      ]);
      expectOneSpaceKind(r.lines[0]!);
      expectNbspOnlyBeforeSigns(r.lines[0]!);
    },
    TIMEOUT,
  );
});

describe("journal du worker : « Attention\\u00a0: » + texte de compatibility.ts / migration-state.ts", () => {
  it("tous les problèmes de compatibilité et toutes les erreurs de lecture : une seule sorte d'espace (hors liste de caractères)", async () => {
    const lines: string[] = [];
    const logger: Logger = { info: (m) => void lines.push(m), warn: (m) => void lines.push(m), error: (m) => void lines.push(m) };
    const problems: DatabaseProblem[] = [
      { kind: "version", version: null },
      { kind: "encoding", encoding: null },
      { kind: "encoding", encoding: "LATIN1", provider: "builtin" },
      { kind: "uppercase", setting: null, provider: "builtin" },
      { kind: "uppercase", setting: "POSIX" },
    ];
    await checkPostgresDatabase("postgres://u:p@localhost:5432/tevee", logger, async () => ({ status: "current", compatibility: { ok: true, problems } }) as never);
    for (const code of ["ENOTFOUND", "ECONNREFUSED", "28P01", "3D000", "XX000"]) {
      const error = Object.assign(new Error("panne"), { code });
      await checkPostgresDatabase("postgres://u:p@localhost:5432/tevee", logger, async () => ({ status: "current", compatibility: { ok: false, error } }) as never);
    }
    expect(lines).toHaveLength(problems.length + 5);
    for (const line of lines) {
      expect(line.startsWith(`Attention${NBSP}: `), line).toBe(true);
      expectOneSpaceKind(line);
    }
    // La liste « (@ : / # % ?) » est la seule à garder ses espaces ordinaires, et elle est intacte.
    const notFound = lines.find((l) => l.includes("ENOTFOUND"))!;
    expect(notFound).toContain(`caractères spéciaux ${CHAR_LIST}, l'adresse est mal lue${NBSP}: utilisez`);

    // Démarrage refusé (base en retard, base injoignable) : texte rendu au lanceur, une seule sorte d'espace.
    const late = await checkPostgresDatabase("postgres://u:p@localhost:5432/tevee", logger, async () => ({ status: "late", missing: 2 }) as never);
    expect(late).toBe(`Le worker ne démarre pas. ${lateDatabaseMessage(2)}`);
    const down = await checkPostgresDatabase("postgres://u:p@localhost:5432/tevee", logger, async () => {
      throw Object.assign(new Error("x"), { code: "ECONNREFUSED" });
    });
    expect(down).toBe(
      `Le worker ne démarre pas${NBSP}: la base de données ne répond pas (code ECONNREFUSED). Vérifiez que PostgreSQL est démarré et que l'hôte et le port de DATABASE_URL sont justes.`,
    );
    expectOneSpaceKind(down!);
  });

  it("compatibilityLogLines : chaque ligne exacte n'a que l'insécable, et sa variante ordinaire est bien différente (le test vérifie quelque chose)", () => {
    const [line] = compatibilityLogLines({ ok: true, problems: [{ kind: "encoding", encoding: "LATIN1" }] });
    expect(line).toBe(
      `base en LATIN1 et non en UTF8${NBSP}: la recherche de la médiathèque ne marchera pas. Créez une base en UTF8 avec ` +
        `« createdb --template=template0 --encoding=UTF8 --lc-ctype=C.UTF-8 <nom_de_la_nouvelle_base> » ` +
        `(remplacez <nom_de_la_nouvelle_base> par le nom de la base à créer${NBSP}; fr_FR.UTF-8 convient aussi à la place de C.UTF-8, si le serveur la connaît), ` +
        "puis restaurez-y une sauvegarde (guide d'installation, « Revenir en arrière »).",
    );
    expect(spaceVariants(line!).ordinary).not.toBe(line);
    expect(line).not.toContain(NNBSP);
    expect(describeBackupError(Object.assign(new Error("x"), { code: "EACCES", path: "/srv/tevee" }))).toBe(
      `droits insuffisants sur un fichier ou un dossier${NBSP}: /srv/tevee. Lancez la commande avec l'utilisateur de l'application (« tevee » dans le guide).`,
    );
  });
});
