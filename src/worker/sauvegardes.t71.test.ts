// T71 : le worker regarde BACKUP_DIR, note le résultat et prévient l'équipe.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { loadAdminAlerts, loadClientAlerts } from "@/server/alerts/view";
import { createDataAccess } from "@/server/auth";
import { backup } from "@/server/db/backup/backup";
import { BackupError, type DatabaseInfo } from "@/server/db/backup/common";
import type { BackupsSeen } from "@/server/db/backup/latest";
import { alerts, serviceState } from "@/server/db/schema";
import { BACKUP_CHECK_INTERVAL_MS, checkBackups } from "./backup-check";
import { readWorkerConfig } from "./config";
import type { WorkerDeps } from "./deps";
import { createWorkerLoop, DEFAULT_WORKER_STEPS } from "./loop";
import { createAlertNotifier, type AlertMail } from "./notify";
import { closeSharedDatabase, createBench, type Bench } from "./test-utils";

const H = 3_600_000;
const DIR = "/sauvegardes-t71";
let b: Bench;
let now: Date;
beforeEach(async () => {
  b = await createBench({ backupDir: DIR });
  now = new Date();
});
afterEach(() => b.close());
afterAll(closeSharedDatabase);

const deps = (): WorkerDeps => ({ ...b.deps, now: () => now });
const seen = (lastAt: Date | null, more: Partial<BackupsSeen> = {}) => async (): Promise<BackupsSeen> => ({ lastAt, future: 0, unreadable: 0, running: false, ...more });
const illisible = async () => Promise.reject(new BackupError(`ce dossier n'existe pas\u00a0: ${DIR}`));
const later = (hours: number) => (now = new Date(now.getTime() + hours * H));
const rows = () => b.handle.db.select().from(alerts).orderBy(alerts.createdAt, alerts.id);
const resolved = async () => (await rows()).map((a) => a.resolved);
const state = async () => (await b.handle.db.select().from(serviceState))[0]!;

describe("alerte « pas de sauvegarde récente »", () => {
  it("rien à 26 h juste, ouverte après, une seule, fermée par une sauvegarde récente, rouverte à la période suivante", async () => {
    const last = now;
    await checkBackups(deps(), seen(last));
    expect(await state()).toMatchObject({ backupStatus: "found", backupLastAt: last, backupLateSince: null });
    later(26);
    await checkBackups(deps(), seen(last));
    expect(await rows()).toHaveLength(0);
    now = new Date(now.getTime() + 1);
    await checkBackups(deps(), seen(last));
    later(5);
    await checkBackups(deps(), seen(last));
    const [alert] = await rows();
    expect(await rows()).toHaveLength(1);
    expect(alert).toMatchObject({ type: "backup_late", adminOnly: true, clientId: null, level: "warning", resolved: false });
    expect(alert!.message).toMatch(/plus de 26 heures.*Dernière sauvegarde connue\u00a0: .*journalctl -u tevee-sauvegarde.*docs\/installation\.md/);
    // Une sauvegarde plus récente mais déjà trop vieille ne ferme rien.
    await checkBackups(deps(), seen(new Date(now.getTime() - 27 * H)));
    expect(await resolved()).toEqual([false]);
    await checkBackups(deps(), seen(now));
    expect(await resolved()).toEqual([true]);
    expect(await state()).toMatchObject({ backupLateSince: null });
    const second = now;
    later(27);
    await checkBackups(deps(), seen(second));
    expect(await resolved()).toEqual([true, false]);
  });

  it("octobre, nuit de 25 heures : pas d'alerte avant la sauvegarde suivante ; heure répétée précisée dans le message", async () => {
    now = new Date("2026-10-25T02:30:00Z"); // 3 h 30, heure d'hiver
    await checkBackups(deps(), seen(new Date("2026-10-24T01:30:00Z"))); // 3 h 30 la veille, heure d'été
    expect(await rows()).toHaveLength(0);
    now = new Date("2026-10-26T03:00:00Z");
    await checkBackups(deps(), seen(new Date("2026-10-25T00:30:00Z")));
    expect((await rows())[0]!.message).toContain("25/10/2026 02:30 (heure d'été)");
  });

  it("aucune sauvegarde : 26 h après le premier constat, pas avant ; un constat daté dans le futur ne bloque pas tout", async () => {
    await checkBackups(deps(), seen(null));
    const first = now;
    expect(await state()).toMatchObject({ backupStatus: "none", backupMissingSince: first });
    later(26);
    await checkBackups(deps(), seen(null));
    expect(await rows()).toHaveLength(0);
    later(0.5);
    await checkBackups(deps(), seen(null, { future: 2 }));
    expect((await rows())[0]!.message).toMatch(/Aucune sauvegarde connue.*datées dans le futur, ignorées\u00a0: 2/);

    await b.handle.db.delete(alerts);
    await b.handle.db.update(serviceState).set({ backupLateSince: null, backupMissingSince: new Date(now.getTime() + 9000 * H) });
    await checkBackups(deps(), seen(null));
    expect((await state()).backupMissingSince).toEqual(now);
    later(27);
    await checkBackups(deps(), seen(null));
    expect(await rows()).toHaveLength(1);
  });

  it("dossier illisible : dit comme tel, la dernière connue reste la référence, jamais une fermeture à tort", async () => {
    const last = now;
    await checkBackups(deps(), seen(last));
    later(2);
    const d = deps();
    await checkBackups(d, illisible);
    await checkBackups(d, illisible);
    expect(await state()).toMatchObject({ backupStatus: "unreadable", backupLastAt: last, backupError: `ce dossier n'existe pas\u00a0: ${DIR}` });
    expect(await rows()).toHaveLength(0);
    expect(b.logs.filter((l) => /illisible/.test(l.message))).toHaveLength(1);
    later(25);
    await checkBackups(d, illisible);
    expect((await rows())[0]!.message).toMatch(/ne peut pas être lu\u00a0: ce dossier n'existe pas/);
    await checkBackups(d, seen(null)); // disque remonté vide : toujours pas de sauvegarde récente
    await checkBackups(d, async () => Promise.reject(Object.assign(new Error("secret"), { code: "EACCES" })));
    expect((await state()).backupError).toBe(`droits insuffisants pour lire ${DIR}`);
    expect(await resolved()).toEqual([false]);
    await checkBackups(d, seen(now));
    expect(await resolved()).toEqual([true]);
    expect((await state()).backupError).toBeNull();
  });

  it("marquée comme traitée, worker relancé, deux workers ensemble : jamais une deuxième alerte", async () => {
    const old = new Date(now.getTime() - 40 * H);
    await Promise.all([checkBackups(deps(), seen(old)), checkBackups(deps(), seen(old)), checkBackups(deps(), seen(old))]);
    expect(await rows()).toHaveLength(1);
    await createDataAccess(b.handle.db).alerts.markHandled(b.ctx.admin, (await rows())[0]!.id);
    later(24);
    await checkBackups(deps(), seen(old));
    expect(await resolved()).toEqual([true]);
  });

  it("sauvegarde en cours (longue, ou rattrapée au démarrage) : l'alerte attend, sans fermer celle déjà ouverte", async () => {
    const old = new Date(now.getTime() - 30 * H);
    await checkBackups(deps(), seen(old, { running: true }));
    expect(await rows()).toHaveLength(0);
    await checkBackups(deps(), seen(old));
    await checkBackups(deps(), seen(old, { running: true }));
    expect(await resolved()).toEqual([false]);
  });

  it("BACKUP_DIR absent : « non réglée », aucune alerte, celle ouverte se ferme, aucune lecture", async () => {
    await checkBackups(deps(), seen(new Date(now.getTime() - 40 * H)));
    const read = vi.fn(seen(now));
    const off = { ...deps(), config: { ...b.deps.config, backupDir: null } };
    await checkBackups(off, read);
    expect(await resolved()).toEqual([true]);
    expect(await state()).toMatchObject({ backupStatus: "off", backupLastAt: null, backupLateSince: null });
    later(100);
    await checkBackups(off, read);
    expect(read).not.toHaveBeenCalled();
    expect(await rows()).toHaveLength(1);
    expect(readWorkerConfig({ BACKUP_DIR: "  " }).backupDir).toBeNull();
    expect(readWorkerConfig({ BACKUP_DIR: ` ${DIR} ` }).backupDir).toBe(DIR);
  });

  it("e-mail à l'équipe ; jamais chez un commerçant ni dans son espace ; filtre et libellé FR/EN sur /admin", async () => {
    await checkBackups(deps(), seen(new Date(now.getTime() - 40 * H)));
    const sent: AlertMail[] = [];
    const notifier = createAlertNotifier({
      config: { enabled: true, smtpUrl: "smtp://u:mdp-factice@smtp.example.com", to: ["equipe@example.com"], from: "t@example.com", server: "x" },
      mailer: { send: async (mail) => void sent.push(mail) },
    });
    expect(await notifier.run(b.deps)).toEqual({ sent: 1 });
    expect(sent[0]!.subject).toBe("[Tevee Screens] Pas de sauvegarde récente");
    expect(sent[0]!.text).toContain("sudo journalctl -u tevee-sauvegarde");
    const data = createDataAccess(b.handle.db);
    for (const ctx of [b.ctx.a, b.ctx.b, { ...b.ctx.admin, actingAsClientId: b.ids.A }, { ...b.ctx.a, restaurantIds: [b.ids.restaurantA] }]) {
      expect(await data.alerts.list(ctx)).toEqual([]);
      expect((await loadClientAlerts(ctx, new Date(), { data })).open).toEqual([]);
    }
    expect((await loadAdminAlerts(b.ctx.admin, { data, type: "backup_late" })).alerts[0]).toMatchObject({ typeLabel: "Pas de sauvegarde récente", target: "Sauvegardes du serveur", emailed: true });
    expect((await loadAdminAlerts(b.ctx.admin, { data, locale: "en" })).alerts[0]).toMatchObject({ typeLabel: "No recent backup", target: "Server backups" });
  });
});

describe("le worker n'est jamais arrêté ni bloqué", () => {
  it("disque figé : abandonné après le délai, dit illisible, jamais deux lectures à la fois", async () => {
    let finish: (value: BackupsSeen) => void = () => {};
    const read = vi.fn(() => new Promise<BackupsSeen>((resolve) => (finish = resolve)));
    const d = deps();
    await checkBackups(d, read, 20);
    await checkBackups(d, read, 20);
    expect(read).toHaveBeenCalledTimes(1);
    expect(await state()).toMatchObject({ backupStatus: "unreadable", backupError: `ce dossier ne répond pas\u00a0: ${DIR}` });
    finish(await seen(now)());
    await new Promise((resolve) => setTimeout(resolve, 5));
    await checkBackups(d, seen(now), 20);
    expect((await state()).backupStatus).toBe("found");
  });

  it("boucle : au premier tour puis toutes les 15 min, avant l'e-mail, même si l'horloge recule ; une erreur ne l'arrête pas", async () => {
    let tours = 0;
    const order: string[] = [];
    const check = vi.fn(async () => {
      order.push("sauvegardes");
      throw new Error("boum");
    });
    expect(DEFAULT_WORKER_STEPS.checkBackups).toBe(checkBackups);
    const loop = createWorkerLoop(
      { ...b.deps, config: { ...b.deps.config, syncIntervalMs: 1, jobPollMs: 1 } },
      {},
      { sync: (async () => ({ ok: true, n: tours++ })) as never, runJob: async () => false, checkBackups: check },
      { run: async () => (order.push("e-mail"), { sent: 0 }) },
    );
    const running = loop.run();
    await vi.waitFor(() => expect(tours).toBeGreaterThan(5), { timeout: 5000 });
    expect(check).toHaveBeenCalledTimes(1);
    b.shift(BACKUP_CHECK_INTERVAL_MS);
    await vi.waitFor(() => expect(check).toHaveBeenCalledTimes(2), { timeout: 5000 });
    b.shift(-365 * 24 * H);
    await vi.waitFor(() => expect(check).toHaveBeenCalledTimes(3), { timeout: 5000 });
    loop.stop();
    await running;
    expect(order.slice(0, 2)).toEqual(["sauvegardes", "e-mail"]);
    expect(b.logs.some((l) => /Contrôle des sauvegardes interrompu/.test(l.message))).toBe(true);
  });

  it("vrai dossier, vraie sauvegarde : lue telle quelle", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "tevee-t71-"));
    try {
      const info: DatabaseInfo = { serverMajor: 16, sizeBytes: 1, objects: 1, lastMigration: 1, migrations: { status: "current" }, mediaFiles: [], otherFiles: [] };
      await backup({
        env: { DATABASE_URL: "postgres://u:p@hote.example.com/b", STORAGE_DIR: b.deps.config.storageDir, BACKUP_DIR: root },
        now: () => now,
        inspect: async () => info,
        run: async (command) => ({ code: 0, stdout: `${command} (PostgreSQL) 16.4`, stderr: "" }),
      });
      await checkBackups({ ...deps(), config: { ...b.deps.config, backupDir: root } });
      expect(await state()).toMatchObject({ backupStatus: "found", backupLastAt: now });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
