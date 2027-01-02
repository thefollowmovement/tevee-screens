// QA T77a (point 5) : passages d'un état à l'autre (disque, horloge, illisible, bonne sauvegarde).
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

it("horloge fausse pendant une alerte déjà ouverte (disque vide) : /admin passe à l'horloge, une seule alerte, fermée par une bonne sauvegarde", async () => {
  const last = now;
  await save(last);
  await look();
  rmSync(dir, { recursive: true });
  mkdirSync(dir);
  now = at(27 * H);
  await look();
  expect(await shown()).toEqual({ kind: "late", lastAt: last, missing: true });
  await save(at(90 * 24 * H));
  await look();
  expect(await shown()).toEqual({ kind: "late", lastAt: last, missing: false, clock: true });
  expect(await messages()).toHaveLength(1);
  await save(now);
  await look();
  expect(await shown()).toEqual({ kind: "ok", lastAt: now });
  expect((await b.handle.db.select().from(alerts)).every((a) => a.resolved)).toBe(true);
});

it("le temps rattrape la sauvegarde datée dans le futur : elle redevient une sauvegarde normale ; quelques minutes d'avance ne sont pas une horloge fausse", async () => {
  const future = at(10 * H);
  await save(future);
  await look();
  expect(await shown()).toEqual({ kind: "clock", lastAt: null });
  now = future;
  await look();
  expect(await shown()).toEqual({ kind: "ok", lastAt: future });
  now = new Date(future.getTime() - 60_000);
  await look();
  expect(await shown()).toEqual({ kind: "ok", lastAt: future });
});

it("dossier devenu illisible après le constat d'horloge : « illisible », plus l'horloge ; constat trop vieux : on ne sait pas", async () => {
  await save(at(90 * 24 * H));
  await look();
  rmSync(dir, { recursive: true });
  await look();
  expect((await shown()).kind).toBe("unreadable");
  mkdirSync(dir);
  await save(at(90 * 24 * H));
  await look();
  now = at(H);
  expect(await shown()).toEqual({ kind: "unknown" });
});
