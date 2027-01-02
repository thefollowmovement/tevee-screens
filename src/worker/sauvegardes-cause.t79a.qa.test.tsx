// QA T79a (points 4 et 5) : vrai dossier de sauvegardes (vraies sauvegardes
// faites par `backup`, faux programmes PostgreSQL) : vide, seulement des
// illisibles, datées dans le futur + illisibles, mélange avec une bonne ; et
// alerte de retard dont la cause change : avant l'envoi de l'e-mail (un seul
// e-mail, avec le dernier texte), après « Marquer comme traitée » (vrai dépôt
// des alertes : ni réécrite ni rouverte, aucun e-mail), et quand seules les
// illisibles apparaissent ou disparaissent. Aucune date fixe.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { EtatSauvegarde } from "@/app/admin/etat-sauvegarde";
import type { Locale } from "@/i18n";
import { adminEn } from "@/i18n/admin/en";
import { adminFr } from "@/i18n/admin/fr";
import { createDataAccess } from "@/server/auth";
import { backup } from "@/server/db/backup/backup";
import type { DatabaseInfo, RunTool } from "@/server/db/backup/common";
import type { BackupsSeen } from "@/server/db/backup/latest";
import { alerts, serviceState } from "@/server/db/schema";
import { backupState } from "@/server/health/backup-state";
import { checkBackups } from "./backup-check";
import type { WorkerDeps } from "./deps";
import { createAlertNotifier, type AlertMail } from "./notify";
import { closeSharedDatabase, createBench, type Bench } from "./test-utils";

const MIN = 60_000;
const H = 60 * MIN;
const DAY = 24 * H;
const INFO: DatabaseInfo = {
  serverMajor: 16, sizeBytes: 1000, objects: 50, lastMigration: 1_790_000_000_000, migrations: { status: "current" }, mediaFiles: [], otherFiles: [],
};
const fakeTools: RunTool = async (_command, args) => {
  if (args[0] === "--version") return { code: 0, stdout: "pg_dump (PostgreSQL) 16.4\n", stderr: "" };
  const out = args.find((a) => a.startsWith("--file="))?.slice(7);
  if (out) writeFileSync(out, "copie de la base");
  return { code: 0, stdout: "", stderr: "" };
};

let root: string;
let folder: string;
let storage: string;
let b: Bench;
let now: Date;
beforeEach(async () => {
  root = mkdtempSync(path.join(os.tmpdir(), "tevee-t79a-qa-"));
  folder = path.join(root, "sauvegardes");
  storage = path.join(root, "stockage");
  mkdirSync(folder);
  mkdirSync(path.join(storage, "media"), { recursive: true });
  b = await createBench({ backupDir: folder });
  now = new Date();
});
afterEach(async () => {
  await b.close();
  rmSync(root, { recursive: true, force: true });
});
afterAll(closeSharedDatabase);

const deps = (): WorkerDeps => ({ ...b.deps, now: () => now });
const later = (ms: number) => (now = new Date(now.getTime() + ms));
/** Vraie sauvegarde complète, datée `date` (horloge de la machine à ce moment-là). */
const save = (date: Date) =>
  backup({ env: { DATABASE_URL: "postgres://u:p@hote.example.com/tevee", STORAGE_DIR: storage, BACKUP_DIR: folder }, now: () => date, run: fakeTools, inspect: async () => INFO });
/** Dossier au nom d'une sauvegarde, sans fichier de contrôle : illisible. */
const unreadable = (name: string) => mkdirSync(path.join(folder, name));
const state = async () => (await b.handle.db.select().from(serviceState))[0]!;
const shown = async () => backupState(await state(), { kind: "ok" }, now);
async function page(locale: Locale = "fr") {
  const html = renderToStaticMarkup(<EtatSauvegarde state={await state()} service={{ kind: "ok" } as never} now={now} locale={locale} />);
  return html.replace(/<[^>]+>/g, " ").replace(/&#x27;/g, "'").replace(/&quot;/g, '"').replace(/\s+/g, " ").trim();
}
const squash = (text: string) => text.replace(/\s+/g, " ");
const rows = () => b.handle.db.select().from(alerts).orderBy(alerts.createdAt, alerts.id);

describe("QA T79a point 4 — vrai dossier", () => {
  it("datée dans le futur + illisible : « future_unreadable », plus « toutes », en français et en anglais", async () => {
    await save(new Date(now.getTime() + 365 * DAY));
    unreadable("sauvegarde-2020-01-01-03h00");
    await checkBackups(deps());
    expect(await state()).toMatchObject({ backupStatus: "future_unreadable" });
    expect(await shown()).toMatchObject({ kind: "clock", unreadableToo: true });
    const fr = await page();
    expect(fr).toContain(squash(adminFr["admin.backup.clockSome"]));
    expect(fr).not.toContain(squash(adminFr["admin.backup.clock"]));
    const en = await page("en");
    expect(en).toContain(squash(adminEn["admin.backup.clockSome"]));
    expect(en).not.toContain(squash(adminEn["admin.backup.clock"]));
    expect(en).not.toMatch(/lisibles|illisibles|datées/);
  });

  it("dossier vide : ni « toutes » ni « celles qui sont lisibles »", async () => {
    await checkBackups(deps());
    expect((await state()).backupStatus).toBe("none");
    const fr = await page();
    expect(fr).not.toContain(squash(adminFr["admin.backup.clock"]));
    expect(fr).not.toContain(squash(adminFr["admin.backup.clockSome"]));
  });

  it("seulement des illisibles : jamais une phrase d'horloge", async () => {
    unreadable("sauvegarde-2020-01-01-03h00");
    unreadable("sauvegarde-2020-01-02-03h00");
    await checkBackups(deps());
    expect((await state()).backupStatus).toBe("unreadable");
    const fr = await page();
    expect(fr).not.toContain(squash(adminFr["admin.backup.clock"]));
    expect(fr).not.toContain(squash(adminFr["admin.backup.clockSome"]));
  });

  it("mélange : une bonne sauvegarde, une du futur, une illisible : tout va bien, aucune phrase d'horloge", async () => {
    await save(new Date(now.getTime() - H));
    await save(new Date(now.getTime() + 365 * DAY));
    unreadable("sauvegarde-2020-01-01-03h00");
    await checkBackups(deps());
    expect((await state()).backupStatus).toBe("found");
    expect((await shown()).kind).toBe("ok");
    const fr = await page();
    expect(fr).not.toContain(squash(adminFr["admin.backup.clockSome"]));
  });

  it("l'illisible est retirée : retour à « Toutes celles du dossier »", async () => {
    await save(new Date(now.getTime() + 365 * DAY));
    unreadable("sauvegarde-2020-01-01-03h00");
    await checkBackups(deps());
    expect((await state()).backupStatus).toBe("future_unreadable");
    rmSync(path.join(folder, "sauvegarde-2020-01-01-03h00"), { recursive: true });
    later(15 * MIN);
    await checkBackups(deps());
    expect((await state()).backupStatus).toBe("future");
    expect(await page()).toContain(squash(adminFr["admin.backup.clock"]));
  });
});

describe("QA T79a point 5 — cause du retard qui change", () => {
  const seen = (lastAt: Date | null, more: Partial<BackupsSeen> = {}) => async (): Promise<BackupsSeen> => ({ lastAt, future: 0, unreadable: 0, running: false, ...more });
  const check = (lastAt: Date | null, more?: Partial<BackupsSeen>) => checkBackups(deps(), seen(lastAt, more));
  function mails() {
    const sent: AlertMail[] = [];
    const notifier = createAlertNotifier({
      config: { enabled: true, smtpUrl: "smtp://u:mdp-factice@smtp.example.com", to: ["equipe@example.com"], from: "t@example.com", server: "x" },
      mailer: { send: async (mail) => void sent.push(mail) },
    });
    return { sent, notifier };
  }
  const DISK = /vérifiez d'abord que le disque des sauvegardes est branché/;
  const CLOCK = /Sauvegardes datées dans le futur, ignorées/;
  /** Retard ouvert par un dossier vide (disque débranché ?), alerte créée « maintenant » en base. */
  async function lateByDisk() {
    now = new Date(Date.now() - 28 * H);
    await check(now);
    later(20 * H);
    await check(null);
    later(7 * H);
    await check(null);
    const all = await rows();
    expect(all).toHaveLength(1);
    expect(all[0]!.message).toMatch(DISK);
    return all[0]!;
  }

  it("cause changée AVANT l'envoi de l'e-mail : un seul e-mail, avec le texte de l'horloge", async () => {
    const { sent, notifier } = mails();
    const opened = await lateByDisk();
    later(15 * MIN);
    await check(null, { future: 1 });
    await notifier.run(deps());
    await notifier.run(deps());
    expect(sent).toHaveLength(1);
    expect(sent[0]!.text).toMatch(CLOCK);
    expect(sent[0]!.text).not.toMatch(DISK);
    const after = await rows();
    expect(after.map((a) => a.id)).toEqual([opened.id]);
  });

  it("marquée comme traitée par l'équipe (vrai dépôt) : allers-retours disque/horloge/illisible sans réécriture, sans réouverture, sans e-mail", async () => {
    const { sent, notifier } = mails();
    const opened = await lateByDisk();
    await createDataAccess(b.handle.db).alerts.markHandled(b.ctx.admin, opened.id);
    for (const more of [{ future: 1 }, {}, { future: 2, unreadable: 1 }, { unreadable: 3 }, {}]) {
      later(15 * MIN);
      await check(null, more);
    }
    await notifier.run(deps());
    expect(sent).toHaveLength(0);
    const all = await rows();
    expect(all).toHaveLength(1);
    expect(all[0]!.resolved).toBe(true);
    expect(all[0]!.message).toBe(opened.message);
    expect(all[0]!.details).toEqual(opened.details);
  });

  it("horloge seule, puis horloge + illisibles, puis horloge seule : une alerte, texte suivi, un seul e-mail", async () => {
    const { sent, notifier } = mails();
    await lateByDisk();
    await notifier.run(deps());
    expect(sent).toHaveLength(1);
    later(15 * MIN);
    await check(null, { future: 1 });
    expect((await rows())[0]!.message).not.toMatch(/fichier de contrôle absent/);
    later(15 * MIN);
    await check(null, { future: 1, unreadable: 2 });
    const mixed = await rows();
    expect(mixed).toHaveLength(1);
    expect(mixed[0]!.message).toMatch(CLOCK);
    expect(mixed[0]!.message).toContain("Sauvegardes au fichier de contrôle absent ou illisible, ignorées\u00a0: 2.");
    expect(mixed[0]!.message).not.toMatch(DISK);
    expect(await page()).toContain("Celles du dossier qui sont lisibles sont datées dans le futur");
    later(15 * MIN);
    await check(null, { future: 1 });
    const back = await rows();
    expect(back).toHaveLength(1);
    expect(back[0]!.message).not.toMatch(/fichier de contrôle absent/);
    expect(await page()).toContain(squash(adminFr["admin.backup.clock"]));
    await notifier.run(deps());
    expect(sent).toHaveLength(1);
  });

  it("dossier devenu illisible pendant le retard, puis revenu (horloge) : une seule alerte réécrite à chaque fois", async () => {
    const { sent, notifier } = mails();
    const opened = await lateByDisk();
    await notifier.run(deps());
    later(15 * MIN);
    await checkBackups(deps(), async () => {
      throw Object.assign(new Error("refusé"), { code: "EACCES" });
    });
    const unreadableNow = await rows();
    expect(unreadableNow.map((a) => a.id)).toEqual([opened.id]);
    expect(unreadableNow[0]!.message).toContain("ne peut pas être lu\u00a0: droits insuffisants");
    later(15 * MIN);
    await check(null, { future: 1 });
    const clock = await rows();
    expect(clock.map((a) => a.id)).toEqual([opened.id]);
    expect(clock[0]!.message).toMatch(CLOCK);
    expect(clock[0]!.message).not.toContain("ne peut pas être lu");
    await notifier.run(deps());
    expect(sent).toHaveLength(1);
  });
});
