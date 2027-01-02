// QA T71 : vrais dossiers, vraies sauvegardes (faux programmes de PostgreSQL),
// horloge fausse, dossier qui disparaît puis revient, changements d'heure,
// commerçant curieux, `pg_restore` coupé après l'enregistrement.
import { mkdirSync, mkdtempSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createDataAccess } from "@/server/auth";
import { backup, listBackups } from "@/server/db/backup/backup";
import { describeBackupError, type DatabaseInfo, type RunTool } from "@/server/db/backup/common";
import { restore } from "@/server/db/backup/restore";
import { alerts, serviceState } from "@/server/db/schema";
import { backupState } from "@/server/health/backup-state";
import { checkBackups } from "./backup-check";
import type { WorkerDeps } from "./deps";
import { closeSharedDatabase, createBench, type Bench } from "./test-utils";

const H = 3_600_000;
const INFO: DatabaseInfo = { serverMajor: 16, sizeBytes: 1, objects: 9, lastMigration: 1, migrations: { status: "current" }, mediaFiles: [], otherFiles: [] };
const run: RunTool = async (command) => ({ code: 0, stdout: `${command} (PostgreSQL) 16.4`, stderr: "" });

let b: Bench;
let root: string;
let dir: string;
let now: Date;
beforeEach(async () => {
  root = mkdtempSync(path.join(tmpdir(), "tevee-t71-qa-"));
  dir = path.join(root, "sauvegardes");
  mkdirSync(dir);
  mkdirSync(path.join(root, "stockage"));
  writeFileSync(path.join(root, "stockage/a.jpg"), "a");
  b = await createBench({ backupDir: dir });
  now = new Date();
});
afterEach(async () => {
  vi.restoreAllMocks();
  await b.close();
  rmSync(root, { recursive: true, force: true });
});
afterAll(closeSharedDatabase);

const deps = (): WorkerDeps => ({ ...b.deps, now: () => now });
const check = () => checkBackups(deps());
const save = (at: Date, keep = "14") =>
  backup({ env: { DATABASE_URL: "postgres://u:p@hote.example.com/b", STORAGE_DIR: path.join(root, "stockage"), BACKUP_DIR: dir, BACKUP_KEEP_DAYS: keep }, now: () => at, inspect: async () => INFO, run });
const later = (hours: number) => (now = new Date(now.getTime() + hours * H));
const resolved = async () => (await b.handle.db.select().from(alerts).orderBy(alerts.createdAt, alerts.id)).map((a) => a.resolved);
const state = async () => (await b.handle.db.select().from(serviceState))[0]!;
const shown = async () => backupState(await state(), { kind: "ok" } as never, now).kind;

describe("dossier qui disparaît puis revient", () => {
  it("disparu, revenu vide, disparu encore, revenu plein : une seule alerte, fermée à la fin seulement", async () => {
    await save(now);
    await check();
    expect(await shown()).toBe("ok");
    renameSync(dir, `${dir}-ailleurs`);
    later(1);
    await check();
    expect(await shown()).toBe("unreadable");
    later(26);
    await check();
    expect(await resolved()).toEqual([false]);
    mkdirSync(dir);
    await check();
    expect(await shown()).toBe("late");
    rmSync(dir, { recursive: true });
    await check();
    renameSync(`${dir}-ailleurs`, dir);
    await check(); // la vieille sauvegarde est revenue : toujours en retard
    expect(await resolved()).toEqual([false]);
    expect(await shown()).toBe("late");
    await save(now);
    await check();
    expect(await resolved()).toEqual([true]);
    expect(await shown()).toBe("ok");
  });

  it("traitée à la main : /admin continue d'avertir ; pas de deuxième alerte ; la période suivante en ouvre une", async () => {
    await save(new Date(now.getTime() - 30 * H));
    await check();
    const [alert] = await b.handle.db.select().from(alerts);
    await createDataAccess(b.handle.db).alerts.markHandled(b.ctx.admin, alert!.id);
    for (let nuit = 0; nuit < 3; nuit++) {
      later(24);
      await check();
      expect(await shown()).toBe("late");
    }
    expect(await resolved()).toEqual([true]);
    await save(now);
    await check();
    later(27);
    await check();
    expect(await resolved()).toEqual([true, false]);
  });
});

describe("horloge fausse", () => {
  it("serveur en avance d'un an pendant une nuit, puis remis à l'heure : fausse alerte refermée, puis vraie alerte quand il faut", async () => {
    await save(new Date(now.getTime() - H));
    await check();
    const vraie = now;
    later(365 * 24);
    await check();
    expect(await resolved()).toEqual([false]);
    await save(now); // sauvegarde datée d'un an trop tard
    await check();
    expect(await resolved()).toEqual([true]);
    now = new Date(vraie.getTime() + H);
    await check();
    expect(await state()).toMatchObject({ backupStatus: "found", backupLastAt: new Date(vraie.getTime() - H), backupLateSince: null });
    later(26);
    await check();
    expect(await resolved()).toEqual([true, false]);
    expect((await b.handle.db.select().from(alerts)).at(-1)!.message).toMatch(/datées dans le futur, ignorées\u00a0: 1/);
  });

  it("horloge en avance pendant un mois : il reste toujours autant de sauvegardes complètes ; remise à l'heure, aucune n'est effacée", async () => {
    for (let nuit = 5; nuit > 0; nuit--) await save(new Date(now.getTime() - nuit * 24 * H), "5");
    for (let nuit = 0; nuit < 30; nuit++) await save(new Date(now.getTime() + (400 + nuit) * 24 * H), "5");
    expect((await listBackups(dir)).length).toBeGreaterThanOrEqual(5);
    for (let nuit = 0; nuit < 8; nuit++) await save(new Date(now.getTime() + nuit * 24 * H), "5");
    const dates = (await listBackups(dir)).map((s) => Date.parse(s.manifest.date) - now.getTime());
    expect(dates.filter((d) => d > 300 * 24 * H).length).toBeGreaterThanOrEqual(5);
    expect(dates.filter((d) => d < 300 * 24 * H).length).toBeGreaterThanOrEqual(5);
  });
});

it("nuits de changement d'heure, sauvegarde à 3 h 30, contrôle toutes les 15 min : jamais de fausse alerte", async () => {
  for (const [debut, nuits] of [
    ["2027-10-30T01:30:00Z", ["2027-10-31T02:30:00Z", "2027-11-01T02:30:00Z"]],
    ["2027-03-27T02:30:00Z", ["2027-03-28T01:30:00Z", "2027-03-29T01:30:00Z"]],
  ] as const) {
    rmSync(dir, { recursive: true });
    mkdirSync(dir);
    now = new Date(debut);
    await save(now);
    for (const nuit of nuits) {
      const fin = new Date(nuit);
      // Les dernières heures suffisent : c'est là que la sauvegarde est la plus vieille.
      for (now = new Date(fin.getTime() - 2 * H); now <= new Date(fin.getTime() + 45 * 60_000); later(0.25)) {
        await check();
        expect(await shown()).toBe("ok");
      }
      await save(fin); // finie 45 min plus tard
    }
    await check();
    expect(await resolved()).toEqual([]);
  }
});

it("commerçant, employé, admin dans un espace : ni état, ni alerte, ni « traitée » en devinant le numéro", async () => {
  await save(new Date(now.getTime() - 30 * H));
  await check();
  const [alert] = await b.handle.db.select().from(alerts);
  const data = createDataAccess(b.handle.db);
  for (const ctx of [b.ctx.a, b.ctx.b, { ...b.ctx.a, restaurantIds: [b.ids.restaurantA] }, { ...b.ctx.admin, actingAsClientId: b.ids.A }]) {
    await expect(data.serviceState.get(ctx)).rejects.toThrow();
    await expect(data.alerts.markHandled(ctx, alert!.id)).rejects.toThrow();
    expect(await data.alerts.list(ctx)).toEqual([]);
  }
  expect(await resolved()).toEqual([false]);
});

// Dans un terminal, Ctrl+C touche aussi `pg_restore` : il peut mourir avant que
// la commande n'ait vu l'arrêt demandé (code nul, rien de « demandé »).
it("pg_restore tué par un signal juste après l'enregistrement : le message dit que la base est restaurée", async () => {
  vi.spyOn(process, "getuid").mockReturnValue(1000);
  await save(now);
  const [made] = await listBackups(dir);
  const cible = path.join(root, "cible");
  const tue: RunTool = async (command, args, options) => (args[0] === "--version" ? run(command, args, options) : { code: null, stdout: "", stderr: "" });
  const texte = await restore({
    env: { DATABASE_URL: "postgres://u:p@hote.example.com/b", STORAGE_DIR: cible },
    folder: made!.folder,
    forcePostgres: true,
    run: tue,
    inspect: vi.fn(async () => INFO).mockResolvedValueOnce({ ...INFO, objects: 0, lastMigration: null }),
  }).then(
    () => `mené au bout, fichiers : ${readdirSync(cible).join()}`,
    (error: unknown) => describeBackupError(error),
  );
  expect(texte).toMatch(/^mené au bout, fichiers : a\.jpg$|base (est|était) (déjà )?restaurée/);
});
