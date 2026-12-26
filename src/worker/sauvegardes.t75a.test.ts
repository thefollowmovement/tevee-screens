// T75a : disque des sauvegardes débranché (dossier vide), et alerte qui attend
// le deuxième contrôle après un démarrage du worker.
import { mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createDataAccess } from "@/server/auth";
import { backup } from "@/server/db/backup/backup";
import type { DatabaseInfo } from "@/server/db/backup/common";
import type { BackupsSeen } from "@/server/db/backup/latest";
import { alerts, serviceState } from "@/server/db/schema";
import { backupState } from "@/server/health/backup-state";
import { BACKUP_CHECK_INTERVAL_MS, checkBackups } from "./backup-check";
import type { WorkerDeps } from "./deps";
import { createWorkerLoop } from "./loop";
import { closeSharedDatabase, createBench, type Bench } from "./test-utils";

const MIN = 60_000;
const H = 60 * MIN;
let b: Bench;
let now: Date;
beforeEach(async () => {
  b = await createBench({ backupDir: "/sauvegardes-t75a" });
  now = new Date();
});
afterEach(() => b.close());
afterAll(closeSharedDatabase);

const deps = (): WorkerDeps => ({ ...b.deps, now: () => now });
const seen = (lastAt: Date | null, more: Partial<BackupsSeen> = {}) => async (): Promise<BackupsSeen> => ({ lastAt, future: 0, unreadable: 0, running: false, ...more });
const check = (lastAt: Date | null, more?: Partial<BackupsSeen>) => checkBackups(deps(), seen(lastAt, more));
/** Premier contrôle d'un worker qui vient de démarrer. */
const start = (lastAt: Date | null, more?: Partial<BackupsSeen>) => checkBackups(deps(), seen(lastAt, more), undefined, true);
const later = (ms: number) => (now = new Date(now.getTime() + ms));
const rows = () => b.handle.db.select().from(alerts).orderBy(alerts.createdAt, alerts.id);
const resolved = async () => (await rows()).map((a) => a.resolved);
const state = async () => (await b.handle.db.select().from(serviceState))[0]!;
const shown = async () => backupState(await state(), { kind: "ok" }, now);

describe("dossier vide après une sauvegarde connue", () => {
  it("vrais dossiers : date gardée, délai qui continue, alerte à 26 h ; disque rebranché et sauvegarde faite : fermée", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "tevee-t75a-"));
    const dir = path.join(root, "disque");
    const stockage = path.join(root, "stockage");
    mkdirSync(dir);
    mkdirSync(stockage);
    writeFileSync(path.join(stockage, "a.jpg"), "a");
    const info: DatabaseInfo = { serverMajor: 16, sizeBytes: 1, objects: 1, lastMigration: 1, migrations: { status: "current" }, mediaFiles: [], otherFiles: [] };
    const save = (at: Date) =>
      backup({
        env: { DATABASE_URL: "postgres://u:p@hote.example.com/b", STORAGE_DIR: stockage, BACKUP_DIR: dir },
        now: () => at,
        inspect: async () => info,
        run: async (command) => ({ code: 0, stdout: `${command} (PostgreSQL) 16.4`, stderr: "" }),
      });
    const look = () => checkBackups({ ...deps(), config: { ...b.deps.config, backupDir: dir } });
    try {
      const last = now;
      await save(last);
      await look();
      expect(await shown()).toEqual({ kind: "ok", lastAt: last });

      renameSync(dir, `${dir}-debranche`);
      mkdirSync(dir);
      later(20 * H);
      await look();
      expect(await state()).toMatchObject({ backupStatus: "none", backupLastAt: last, backupMissingSince: null, backupLateSince: null });
      expect(await shown()).toEqual({ kind: "missing", lastAt: last });
      // Rebranché à temps : comme si de rien n'était.
      rmSync(dir, { recursive: true });
      renameSync(`${dir}-debranche`, dir);
      await look();
      expect(await shown()).toEqual({ kind: "ok", lastAt: last });
      renameSync(dir, `${dir}-debranche`);
      mkdirSync(dir);

      later(6 * H);
      await look();
      expect(await rows()).toHaveLength(0);
      later(1);
      await look();
      expect(await resolved()).toEqual([false]);
      expect((await rows())[0]!.message).toMatch(/Dernière sauvegarde connue\u00a0: .*ne contient plus cette sauvegarde\u00a0: vérifiez d'abord que le disque des sauvegardes est branché/);
      expect(await shown()).toEqual({ kind: "late", lastAt: last, missing: true });

      rmSync(dir, { recursive: true });
      renameSync(`${dir}-debranche`, dir);
      await look();
      expect(await shown()).toEqual({ kind: "late", lastAt: last, missing: false });
      await save(now);
      await look();
      expect(await resolved()).toEqual([true]);
      expect(await shown()).toEqual({ kind: "ok", lastAt: now });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("une date seulement gardée ne ferme jamais une alerte ouverte", async () => {
    const last = now;
    await check(last);
    later(27 * H);
    await check(null);
    now = new Date(last.getTime() + H); // l'horloge était en avance
    await check(null);
    expect(await resolved()).toEqual([false]);
    await check(last);
    expect(await resolved()).toEqual([true]);
  });

  it("BACKUP_DIR changé pour un nouveau dossier vide : jamais « tout va bien », normal dès la première sauvegarde", async () => {
    const last = now;
    await check(last);
    later(H);
    const moved = { ...deps(), config: { ...b.deps.config, backupDir: "/nouveau" } };
    await checkBackups(moved, seen(null), undefined, true);
    expect(await shown()).toEqual({ kind: "missing", lastAt: last });
    await checkBackups(moved, seen(now));
    expect(await shown()).toEqual({ kind: "ok", lastAt: now });
    expect(await rows()).toHaveLength(0);
  });

  it("premier démarrage sans aucune sauvegarde : comme T71", async () => {
    await start(null);
    expect(await state()).toMatchObject({ backupStatus: "none", backupLastAt: null, backupMissingSince: now });
    expect(await shown()).toEqual({ kind: "none" });
    later(26 * H);
    await check(null);
    expect(await rows()).toHaveLength(0);
    later(1);
    await check(null);
    expect(await shown()).toEqual({ kind: "late", lastAt: null, missing: false });
    expect((await rows())[0]!.message).not.toContain("ne contient plus");
  });

  it("changements d'heure : 26 h réelles, dossier vide", async () => {
    // 24 octobre 3 h 30 (été) → 25 octobre 4 h 30 (hiver) ; 27 mars 3 h 30 (hiver) → 28 mars 6 h 30 (été).
    for (const [debut, limite] of [["2026-10-24T01:30:00Z", "2026-10-25T03:30:00Z"], ["2027-03-27T02:30:00Z", "2027-03-28T04:30:00Z"]] as const) {
      await b.handle.db.delete(alerts);
      now = new Date(debut);
      await check(now);
      now = new Date(limite);
      await check(null);
      expect((await shown()).kind).toBe("missing");
      expect(await rows()).toHaveLength(0);
      later(1);
      await check(null);
      expect(await rows()).toHaveLength(1);
    }
  });
});

describe("après un démarrage, l'alerte attend le deuxième contrôle", () => {
  it("pas d'alerte au premier contrôle, /admin avertit déjà ; pas de rattrapage : alerte au deuxième", async () => {
    const old = new Date(now.getTime() - 30 * H);
    await start(old);
    expect(await rows()).toHaveLength(0);
    expect(await shown()).toEqual({ kind: "late", lastAt: old, missing: false });
    later(BACKUP_CHECK_INTERVAL_MS);
    await check(old);
    expect(await resolved()).toEqual([false]);
  });

  it("rattrapage fait, ou encore en cours, au deuxième contrôle : aucune alerte", async () => {
    const old = new Date(now.getTime() - 30 * H);
    await start(old);
    later(BACKUP_CHECK_INTERVAL_MS);
    await check(old, { running: true });
    later(BACKUP_CHECK_INTERVAL_MS);
    await check(now);
    expect(await rows()).toHaveLength(0);
    expect((await shown()).kind).toBe("ok");
  });

  it("même attente si le dossier est vide ou illisible au démarrage", async () => {
    const last = now;
    await check(last);
    later(30 * H);
    await start(null);
    expect(await shown()).toEqual({ kind: "late", lastAt: last, missing: true });
    await checkBackups(deps(), async () => Promise.reject(new Error("illisible")), undefined, true);
    expect(await rows()).toHaveLength(0);
    later(BACKUP_CHECK_INTERVAL_MS);
    await check(null);
    expect(await rows()).toHaveLength(1);
  });

  it("worker relancé sans cesse, jamais de deuxième contrôle : l'alerte part quand même après 15 min, une seule fois", async () => {
    const old = new Date(now.getTime() - 30 * H);
    for (let minute = 0; minute < 15; minute += 4) {
      await start(old);
      expect(await rows()).toHaveLength(0);
      expect((await shown()).kind).toBe("late");
      later(4 * MIN);
    }
    await start(old);
    later(4 * MIN);
    await start(old);
    expect(await resolved()).toEqual([false]);
    // Constat de nouveau à jour : /admin ne finit pas par dire « on ne sait pas ».
    expect((await state()).backupCheckedAt).toEqual(now);
  });

  it("relancé toutes les heures : alerte au deuxième démarrage ; une nuit éteinte de plus : on attend de nouveau", async () => {
    const old = new Date(now.getTime() - 30 * H);
    await start(old);
    later(H);
    await start(old);
    expect(await resolved()).toEqual([false]);
    const newer = now;
    await check(newer);
    later(20 * H); // dernier contrôle avant l'arrêt : pas encore en retard
    await check(newer);
    later(9 * H);
    await start(newer);
    expect(await resolved()).toEqual([true]);
    expect((await shown()).kind).toBe("late");
  });

  it("alerte déjà ouverte avant l'arrêt : ni fermée ni doublée au démarrage", async () => {
    const old = new Date(now.getTime() - 30 * H);
    await check(old);
    later(10 * H);
    await start(old);
    expect(await resolved()).toEqual([false]);
  });

  it("boucle du worker : seul le premier contrôle est signalé comme celui du démarrage, même s'il échoue", async () => {
    const old = new Date(b.deps.now().getTime() - 30 * H);
    const starts: (boolean | undefined)[] = [];
    const loop = createWorkerLoop(
      { ...b.deps, config: { ...b.deps.config, syncIntervalMs: 1, jobPollMs: 1 } },
      {},
      {
        sync: (async () => ({ ok: true })) as never,
        runJob: async () => false,
        checkBackups: async (d, _read, timeout, afterStart) => {
          await checkBackups(d, seen(old), timeout, afterStart);
          starts.push(afterStart);
          if (afterStart) throw new Error("boum");
        },
      },
    );
    const running = loop.run();
    try {
      await vi.waitFor(() => expect(starts).toEqual([true]), { timeout: 5000 });
      expect(await rows()).toHaveLength(0);
      b.shift(BACKUP_CHECK_INTERVAL_MS);
      await vi.waitFor(() => expect(starts).toEqual([true, false]), { timeout: 5000 });
      expect(await resolved()).toEqual([false]);
    } finally {
      loop.stop();
      await running;
    }
  });
});

it("équipe Tevee seulement : ni l'état ni l'alerte du dossier vide pour un commerçant ou dans son espace", async () => {
  await check(now);
  later(27 * H);
  await check(null);
  const data = createDataAccess(b.handle.db);
  expect(await data.serviceState.get(b.ctx.admin)).toMatchObject({ backupStatus: "none" });
  for (const ctx of [b.ctx.a, b.ctx.b, { ...b.ctx.a, restaurantIds: [b.ids.restaurantA] }, { ...b.ctx.admin, actingAsClientId: b.ids.A }]) {
    await expect(data.serviceState.get(ctx)).rejects.toThrow();
    expect(await data.alerts.list(ctx)).toEqual([]);
  }
});
