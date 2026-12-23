// T77a (point 5) : le dossier ne contient que des sauvegardes datées dans le
// futur. C'est l'horloge de la machine, pas un disque débranché : /admin et
// l'alerte le disent. Vrai dossier, aucune date fixe.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeEach, expect, it } from "vitest";
import { backup } from "@/server/db/backup/backup";
import type { DatabaseInfo } from "@/server/db/backup/common";
import { alerts, serviceState } from "@/server/db/schema";
import { backupState } from "@/server/health/backup-state";
import { checkBackups } from "./backup-check";
import { closeSharedDatabase, createBench, type Bench } from "./test-utils";

const H = 3_600_000;
let b: Bench;
let now: Date;
let root: string;
let dir: string;
beforeEach(async () => {
  b = await createBench();
  now = new Date();
  root = mkdtempSync(path.join(tmpdir(), "tevee-t77a-"));
  dir = path.join(root, "sauvegardes");
  mkdirSync(dir);
  mkdirSync(path.join(root, "stockage"));
  writeFileSync(path.join(root, "stockage", "a.jpg"), "a");
});
afterEach(async () => {
  rmSync(root, { recursive: true, force: true });
  await b.close();
});
afterAll(closeSharedDatabase);

const info: DatabaseInfo = { serverMajor: 16, sizeBytes: 1, objects: 1, lastMigration: 1, migrations: { status: "current" }, mediaFiles: [], otherFiles: [] };
/** Sauvegarde faite quand l'horloge de la machine indiquait `at`. */
const save = (at: Date) =>
  backup({
    env: { DATABASE_URL: "postgres://u:p@hote.example.com/b", STORAGE_DIR: path.join(root, "stockage"), BACKUP_DIR: dir },
    now: () => at,
    inspect: async () => info,
    run: async (command) => ({ code: 0, stdout: `${command} (PostgreSQL) 16.4`, stderr: "" }),
  });
const look = () => checkBackups({ ...b.deps, now: () => now, config: { ...b.deps.config, backupDir: dir } });
const at = (ms: number) => new Date(now.getTime() + ms);
const state = async () => (await b.handle.db.select().from(serviceState))[0]!;
const shown = async () => backupState(await state(), { kind: "ok" }, now);
const messages = async () => (await b.handle.db.select().from(alerts).orderBy(alerts.createdAt, alerts.id)).map((a) => a.message);

it("aucune sauvegarde connue avant : l'horloge, pas « aucune pour l'instant » ; une sauvegarde à la bonne heure remet tout en ordre", async () => {
  await save(at(90 * 24 * H));
  await look();
  expect(await state()).toMatchObject({ backupStatus: "future", backupLastAt: null, backupMissingSince: now });
  expect(await shown()).toEqual({ kind: "clock", lastAt: null });
  now = at(27 * H);
  await look();
  expect(await shown()).toEqual({ kind: "late", lastAt: null, missing: false, clock: true });
  expect(await messages()).toEqual([expect.stringMatching(/datées dans le futur, ignorées\u00a0: 1\. Vérifiez l'heure du serveur/)]);
  await save(now);
  await look();
  expect(await shown()).toEqual({ kind: "ok", lastAt: now });
});

it("sauvegarde connue avant : ni /admin ni l'alerte ne parlent d'un disque débranché", async () => {
  const last = now;
  await save(last);
  await look();
  rmSync(dir, { recursive: true });
  mkdirSync(dir);
  await save(at(90 * 24 * H));
  now = at(H);
  await look();
  expect(await shown()).toEqual({ kind: "clock", lastAt: last });
  now = at(26 * H);
  await look();
  expect(await shown()).toEqual({ kind: "late", lastAt: last, missing: false, clock: true });
  const [message] = await messages();
  expect(message).toMatch(/Dernière sauvegarde connue\u00a0: .*datées dans le futur/);
  expect(message).not.toContain("disque");
});

it("horloge de la machine reculée (les sauvegardes sont bonnes, c'est l'heure qui est fausse) : même message", async () => {
  await save(now);
  await look();
  now = at(-400 * 24 * H);
  await look();
  expect(await shown()).toEqual({ kind: "clock", lastAt: null });
});

it("dossier vraiment vide : toujours le disque (T75a) ; une bonne sauvegarde à côté d'une datée dans le futur : c'est elle qui compte", async () => {
  const last = now;
  await save(last);
  await save(at(90 * 24 * H));
  await look();
  expect(await shown()).toEqual({ kind: "ok", lastAt: last });
  rmSync(dir, { recursive: true });
  mkdirSync(dir);
  await look();
  expect(await shown()).toEqual({ kind: "missing", lastAt: last });
});
