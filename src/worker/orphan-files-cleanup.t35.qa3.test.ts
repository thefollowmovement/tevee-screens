// T35 — QA tour 3 : garde-fou « base vide » limité aux médias et aux écrans
// ATTRIBUÉS. Boucle réelle du worker (étapes de production PostgreSQL :
// synchro, entretien, fin des express, migrations de campagnes, réconciliation,
// tâches réelles, nettoyage des envois puis des orphelins), base PGlite vide
// branchée sur un Xibo simulé REMPLI (écrans autorisés et non autorisés,
// médias, playlists, layouts, campagnes, événements, captures), horloge
// injectée : un passage de nettoyage par heure simulée.
import { randomUUID } from "node:crypto";
import { lstat, mkdir, utimes, writeFile } from "node:fs/promises";
import path from "node:path";
import { isNotNull, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { PLACEHOLDER_PNG } from "../../mock-xibo/state";
import { createDataAccess, type AccessContext } from "@/server/auth";
import type { Database } from "@/server/db";
import { clients, jobs, media, restaurants, screens, users } from "@/server/db/schema";
import { assignScreen, unassignScreen } from "@/server/screens/assignment";
import type { WorkerDeps } from "./deps";
import { JOB_HANDLERS } from "./jobs/handlers";
import { createWorkerLoop, workerStepsFor } from "./loop";
import {
  cleanOrphanFiles,
  databaseReferences,
  ORPHAN_FILE_MAX_AGE_MS,
  removeOrphanStoredFiles,
  type OrphanCleanupResult,
} from "./orphan-files-cleanup";
import { closeSharedDatabase, createBench, type Bench } from "./test-utils";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const EMPTY_WARNING =
  "Nettoyage des fichiers orphelins ignoré\u00a0: la base ne contient aucun média ni aucun écran attribué alors que le stockage contient des fichiers (normal sur une installation neuve)\u00a0; sinon, vérifier DATABASE_URL et STORAGE_DIR.";

afterAll(closeSharedDatabase);

let b: Bench;
let db: Database;
let storage: string;
beforeEach(async () => {
  b = await createBench();
  db = b.deps.db;
  storage = b.deps.config.storageDir;
}, 60_000);
afterEach(async () => {
  await b.close();
});

const at = (relative: string) => path.join(storage, relative);
const exists = (full: string) =>
  lstat(full).then(
    () => true,
    () => false,
  );
async function put(relative: string, mtime: Date): Promise<string> {
  const full = at(relative);
  await mkdir(path.dirname(full), { recursive: true });
  await writeFile(full, "x");
  await utimes(full, mtime, mtime);
  return full;
}
const oldDate = () => new Date(Date.now() - 30 * DAY);
async function oldOrphans() {
  return [
    await put(`media/${randomUUID()}.mp4`, oldDate()),
    await put(`media/${randomUUID()}.png`, oldDate()),
    await put(`thumbnails/${randomUUID()}.jpg`, oldDate()),
    await put(`screenshots/${randomUUID()}.png`, oldDate()),
    await put(`screenshots/${randomUUID()}.jpg`, oldDate()),
  ];
}

/** Base vide comme une base PostgreSQL fraîchement migrée ou restaurée vide (aucune ligne métier). */
async function emptyDatabase() {
  await db.execute(
    sql`TRUNCATE audit_log, alerts, jobs, screen_items, campaign_media, campaign_screens, campaign_xibo_events, campaigns, express_broadcast_screens, express_broadcasts, media, screens, restaurants, users, clients CASCADE`,
  );
}

/** Xibo simulé rempli comme une installation en service. */
function fillXibo() {
  const s = b.mock.state;
  const nowSeconds = Math.floor(Date.now() / 1000);
  for (const [displayId, authorised] of [
    [4, 1],
    [5, 1],
    [6, 0],
  ] as const) {
    s.displays.set(displayId, {
      displayId,
      display: `Écran magasin ${displayId}`,
      displayGroupId: displayId,
      authorised,
      loggedIn: 1,
      lastAccessed: nowSeconds - 20,
      mediaInventoryStatus: 1,
      clientType: "android",
      clientVersion: "4 R406",
      screenShotRequested: 0,
      folderId: 1,
    });
    s.displayGroups.set(displayId, {
      displayGroupId: displayId,
      displayGroup: `Écran magasin ${displayId}`,
      description: null,
      isDisplaySpecific: 1,
      isDynamic: 0,
      folderId: 1,
      tags: null,
      displayIds: [displayId],
      override: null,
    });
  }
  s.folders.set(150, { id: 150, text: "client-ancien", parentId: 1, isRoot: 0 });
  for (const mediaId of [551, 552]) {
    s.media.set(mediaId, {
      mediaId,
      name: `ancien-${mediaId}`,
      mediaType: mediaId === 551 ? "video" : "image",
      storedAs: `${mediaId}.bin`,
      fileName: `ancien-${mediaId}`,
      fileSize: 3,
      duration: 10,
      retired: 0,
      folderId: 150,
      tags: null,
      contentType: mediaId === 551 ? "video/mp4" : "image/png",
      bytes: new Uint8Array([1, 2, 3]),
    });
  }
  s.playlists.set(351, { playlistId: 351, name: "ecran-ancien", isDynamic: 0, folderId: 150, tags: null });
  s.widgets.set(451, {
    widgetId: 451,
    playlistId: 351,
    type: "video",
    name: null,
    duration: 10,
    useDuration: 0,
    displayOrder: 1,
    fromDt: null,
    toDt: null,
    deleteOnExpiry: 0,
    mediaIds: [551],
  });
  s.layouts.set(651, {
    layoutId: 651,
    campaignId: 751,
    layout: "ecran-ancien",
    publishedStatusId: 1,
    publishedDate: null,
    resolutionId: 1,
    width: 1920,
    height: 1080,
    backgroundColor: "#000000",
    duration: 10,
    sourceType: "playlist",
    sourceId: 351,
    folderId: 150,
    regions: [{ regionId: 951, width: 1920, height: 1080, top: 0, left: 0, zIndex: 0 }],
    fullscreen: true,
  });
  s.campaigns.set(751, { campaignId: 751, isLayoutSpecific: 1, layoutIds: [651] });
  s.campaigns.set(752, { campaignId: 752, isLayoutSpecific: 0, layoutIds: [651], name: "campagne-ancienne", folderId: 150 });
  for (const [eventId, campaignId, dayPartId] of [
    [851, 751, 2],
    [852, 752, 1],
  ] as const) {
    s.events.set(eventId, {
      eventId,
      eventTypeId: 1,
      campaignId,
      displayGroupIds: [1, 4],
      fromDt: dayPartId === 1 ? "2026-12-01 00:00:00" : null,
      toDt: dayPartId === 1 ? "2027-01-01 00:00:00" : null,
      isPriority: 0,
      displayOrder: 0,
      dayPartId,
      syncTimezone: 0,
      recurrenceType: null,
      recurrenceDetail: null,
      recurrenceRange: null,
      recurrenceRepeatsOn: null,
    });
  }
  for (const displayId of [1, 3, 4]) s.screenshots.set(displayId, { png: PLACEHOLDER_PNG, takenAt: Date.now() - HOUR });
}

const assignedCount = () => db.$count(screens, isNotNull(screens.clientId));

interface PassReport {
  result: OrphanCleanupResult;
  media: number;
  assigned: number;
}

/**
 * Boucle réelle (étapes de production PostgreSQL, tâches réelles), horloge
 * injectée avancée d'une heure après chaque passage de nettoyage. `before`
 * est appelé juste avant le n-ième passage (1, 2, …), dans la boucle.
 */
async function runHourlyPasses(passes: number, before?: (pass: number) => Promise<void>) {
  let clock = Date.now();
  const reports: PassReport[] = [];
  const deps: WorkerDeps = {
    ...b.deps,
    config: { ...b.deps.config, syncIntervalMs: 1, jobPollMs: 1, reconcileIntervalMs: 1 },
    now: () => new Date(clock),
  };
  const loop = createWorkerLoop(deps, JOB_HANDLERS, {
    ...workerStepsFor("postgres"),
    cleanOrphans: async (d) => {
      await before?.(reports.length + 1);
      // État de la base vu par le contrôle, au moment même du passage.
      const state = { media: await db.$count(media), assigned: await assignedCount() };
      const result = await cleanOrphanFiles(d);
      reports.push({ result, ...state });
      clock += HOUR;
      if (reports.length >= passes) loop.stop();
      return result;
    },
  });
  const running = loop.run();
  const deadline = Date.now() + 60_000;
  while (reports.length < passes && Date.now() < deadline) await new Promise((r) => setTimeout(r, 10));
  loop.stop();
  await running;
  expect(reports).toHaveLength(passes);
  return reports;
}

const warnings = () => b.logs.filter((l) => l.level === "warn" && l.message === EMPTY_WARNING);
const SKIPPED = { removed: 0, failed: 0, skippedEmptyDatabase: true };

describe("T35 QA3 — base vide branchée sur un Xibo rempli : boucle réelle, passages horaires", () => {
  it("8 passages horaires : aucun média ni écran attribué créé par le worker, rien supprimé, un avertissement par passage", async () => {
    await emptyDatabase();
    fillXibo();
    const files = await oldOrphans();
    const reports = await runHourlyPasses(8);

    // Chaque passage a vu une base sans média ni écran attribué, et n'a rien supprimé.
    for (const r of reports) {
      expect(r.media).toBe(0);
      expect(r.assigned).toBe(0);
      expect(r.result).toEqual(SKIPPED);
    }
    for (const f of files) expect(await exists(f), path.relative(storage, f)).toBe(true);
    expect(warnings()).toHaveLength(8);
    expect(b.logs.some((l) => l.message.includes("orphelin(s) du stockage supprimé"))).toBe(false);
    expect(b.logs.filter((l) => l.level === "error" && l.message.includes("orphelins"))).toEqual([]);

    // La synchro a bien créé les écrans AUTORISÉS de Xibo (1 à 5), tous sans client.
    const rows = await db.select({ x: screens.xiboDisplayId, client: screens.clientId }).from(screens);
    expect(rows.map((r) => r.x).sort()).toEqual([1, 2, 3, 4, 5]);
    expect(rows.every((r) => r.client === null)).toBe(true);
    // Aucune ligne métier créée depuis Xibo (médias, clients) ; aucune tâche.
    expect(await db.$count(media)).toBe(0);
    expect(await db.$count(clients)).toBe(0);
    expect(await db.$count(jobs)).toBe(0);
    expect(await databaseReferences.isDatabasePopulated!(db)).toBe(false);
  }, 90_000);

  it("base vide + clients, restaurants et utilisateurs créés par l'admin, mais aucun écran attribué ni média : rien supprimé", async () => {
    await emptyDatabase();
    fillXibo();
    const [c] = await db.insert(clients).values({ name: "Nouveau client" }).returning();
    await db.insert(restaurants).values({ clientId: c!.id, name: "Nouveau client" });
    await db.insert(users).values({ email: "admin@example.com", name: "Admin", role: "admin" });
    const files = await oldOrphans();
    const reports = await runHourlyPasses(3);
    for (const r of reports) expect(r.result).toEqual(SKIPPED);
    for (const f of files) expect(await exists(f)).toBe(true);
  }, 90_000);

  it("premier écran attribué par l'admin (vraie attribution + préparation dans Xibo) au 4e passage : rien avant, nettoyage normal ensuite", async () => {
    await emptyDatabase();
    fillXibo();
    const [c] = await db.insert(clients).values({ name: "Le Comptoir" }).returning();
    await db.insert(restaurants).values({ clientId: c!.id, name: "Le Comptoir" });
    const [admin] = await db.insert(users).values({ email: "admin@example.com", name: "Admin", role: "admin" }).returning();
    const adminCtx: AccessContext = { userId: admin!.id, role: "admin", clientId: null };
    const data = createDataAccess(db);
    const files = await oldOrphans();
    // Fichier ancien mais RÉCENT au sens du nettoyage : jamais supprimé.
    const recent = await put(`media/${randomUUID()}.mp4`, new Date(Date.now() - ORPHAN_FILE_MAX_AGE_MS + DAY));

    const reports = await runHourlyPasses(6, async (pass) => {
      if (pass !== 4) return;
      const [screen] = await db.select().from(screens).limit(1);
      await assignScreen(adminCtx, screen!.id, c!.id, "Vitrine", { data, storageDir: storage });
    });
    expect(reports.slice(0, 3).map((r) => r.result)).toEqual([SKIPPED, SKIPPED, SKIPPED]);
    expect(reports[3]!.assigned).toBe(1);
    expect(reports[3]!.result).toEqual({ removed: files.length, failed: 0 });
    for (const r of reports.slice(4)) expect(r.result).toEqual({ removed: 0, failed: 0 });
    for (const f of files) expect(await exists(f)).toBe(false);
    expect(await exists(recent)).toBe(true);
    expect(warnings()).toHaveLength(3);
    // La préparation de l'écran (tâche réelle) a été lancée par la boucle, sans créer de média.
    const prepared = await db.select({ type: jobs.type, status: jobs.status }).from(jobs);
    expect(prepared.map((j) => j.type)).toEqual(["prepare_screen"]);
    expect(prepared[0]!.status).not.toBe("pending");
    expect(await db.$count(media)).toBe(0);
  }, 90_000);

  it("premier média créé (même en cours de suppression) au 3e passage, aucun écran attribué : nettoyage normal dès ce passage, son fichier gardé", async () => {
    await emptyDatabase();
    fillXibo();
    const [c] = await db.insert(clients).values({ name: "Boulangerie" }).returning();
    const files = await oldOrphans();
    let kept = "";
    const reports = await runHourlyPasses(4, async (pass) => {
      if (pass !== 3) return;
      const [row] = await db
        .insert(media)
        .values({
          clientId: c!.id,
          name: "Affiche",
          type: "image",
          sizeBytes: 1,
          mimeType: "image/png",
          deletingAt: new Date(),
        })
        .returning({ id: media.id });
      kept = await put(`media/${row!.id}.png`, oldDate());
    });
    expect(reports.slice(0, 2).map((r) => r.result)).toEqual([SKIPPED, SKIPPED]);
    expect(reports[2]!.assigned).toBe(0);
    expect(reports[2]!.result).toEqual({ removed: files.length, failed: 0 });
    for (const f of files) expect(await exists(f)).toBe(false);
    expect(await exists(kept)).toBe(true);
  }, 90_000);
});

describe("T35 QA3 — base normale : aucune régression dans la boucle réelle", () => {
  it("écrans attribués + média avec vignette + capture référencée : orphelins anciens supprimés, références et récents gardés, puis supprimés quand ils vieillissent", async () => {
    fillXibo();
    const [row] = await db
      .insert(media)
      .values({ clientId: b.ids.A, name: "Pub", type: "video", sizeBytes: 1, mimeType: "video/mp4", thumbnailPath: `thumbnails/${randomUUID()}.jpg` })
      .returning({ id: media.id, thumb: media.thumbnailPath });
    const keptMedia = await put(`media/${row!.id}.mp4`, oldDate());
    const keptThumb = await put(row!.thumb!, oldDate());
    const shot = `screenshots/${randomUUID()}.png`;
    await db.update(screens).set({ lastScreenshotPath: shot }).where(sql`${screens.id} = ${b.ids.screen2}`);
    const keptShot = await put(shot, oldDate());
    const files = await oldOrphans();
    const youngOrphan = await put(`thumbnails/${randomUUID()}.jpg`, new Date(Date.now() - 6 * DAY));

    const reports = await runHourlyPasses(3, async (pass) => {
      // Au 3e passage, l'orphelin « jeune » a vieilli au-delà de 7 jours (heure simulée).
      if (pass === 3) for (const f of [youngOrphan]) await utimes(f, new Date(Date.now() - 8 * DAY), new Date(Date.now() - 8 * DAY));
    });
    expect(reports[0]!.result).toEqual({ removed: files.length, failed: 0 });
    expect(reports[1]!.result).toEqual({ removed: 0, failed: 0 });
    expect(reports[2]!.result).toEqual({ removed: 1, failed: 0 });
    for (const f of [...files, youngOrphan]) expect(await exists(f)).toBe(false);
    for (const f of [keptMedia, keptThumb, keptShot]) expect(await exists(f), path.relative(storage, f)).toBe(true);
    expect(warnings()).toEqual([]);
  }, 90_000);
});

describe("T35 QA3 — écran attribué puis libéré (client_id remis à null)", () => {
  // Comportement constaté et documenté : quand le DERNIER écran attribué est
  // libéré et qu'aucun média n'existe, la base redevient « vide » pour le
  // garde-fou : le nettoyage est suspendu (rien supprimé, avertissement à
  // chaque passage horaire) jusqu'à la prochaine attribution ou au premier
  // média. Sens sûr (aucune suppression à tort) ; l'avertissement parle de
  // DATABASE_URL alors que la base est la bonne (faux positif accepté).
  it("dernier écran libéré (vraie libération), aucun média : nettoyage suspendu ; réattribué : reprend", async () => {
    fillXibo();
    const data = createDataAccess(db);
    // Seul l'écran 1 reste attribué ; les écrans 2 et 3 sont libérés directement en base.
    await db.update(screens).set({ clientId: null, restaurantId: null }).where(sql`${screens.id} <> ${b.ids.screen1}`);
    expect(await assignedCount()).toBe(1);
    const firstBatch = await oldOrphans();
    let secondBatch: string[] = [];
    let thirdBatch: string[] = [];
    const reports = await runHourlyPasses(5, async (pass) => {
      if (pass === 2) {
        await unassignScreen(b.ctx.admin, b.ids.screen1, { data, storageDir: storage });
        secondBatch = await oldOrphans();
      }
      if (pass === 4) {
        await assignScreen(b.ctx.admin, b.ids.screen2, b.ids.B, "Comptoir", { data, storageDir: storage });
        thirdBatch = await oldOrphans();
      }
    });
    expect(reports[0]!.result).toEqual({ removed: firstBatch.length, failed: 0 });
    expect(reports[1]!.assigned).toBe(0);
    expect(reports[1]!.result).toEqual(SKIPPED);
    expect(reports[2]!.result).toEqual(SKIPPED);
    expect(reports[3]!.assigned).toBe(1);
    expect(reports[3]!.result).toEqual({ removed: secondBatch.length + thirdBatch.length, failed: 0 });
    expect(reports[4]!.result).toEqual({ removed: 0, failed: 0 });
    expect(warnings()).toHaveLength(2);
    for (const f of [...firstBatch, ...secondBatch, ...thirdBatch]) expect(await exists(f)).toBe(false);
  }, 90_000);

  it("un écran libéré alors qu'un autre reste attribué : nettoyage normal, l'ancienne capture de l'écran libéré n'est plus protégée", async () => {
    const shot = `screenshots/${randomUUID()}.png`;
    await db.update(screens).set({ lastScreenshotPath: shot }).where(sql`${screens.id} = ${b.ids.screen3}`);
    const shotFile = await put(shot, oldDate());
    // Libération directe en base (sans l'action admin qui efface la capture) : la capture reste référencée.
    await db.update(screens).set({ clientId: null, restaurantId: null }).where(sql`${screens.id} = ${b.ids.screen3}`);
    expect(await removeOrphanStoredFiles(storage, db, new Date())).toEqual({ removed: 0, failed: 0 });
    expect(await exists(shotFile)).toBe(true);
    // Écran sans client qui porte encore une capture : toujours référencée, gardée.
    // Chemin effacé (comme le fait la vraie libération) : orphelin, supprimé.
    await db.update(screens).set({ lastScreenshotPath: null }).where(sql`${screens.id} = ${b.ids.screen3}`);
    expect(await removeOrphanStoredFiles(storage, db, new Date())).toEqual({ removed: 1, failed: 0 });
    expect(await exists(shotFile)).toBe(false);
  });
});
