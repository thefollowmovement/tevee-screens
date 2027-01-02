// T33 QA (tour 2) — « un écran qui n'est plus au client ne compte plus » :
// cas limites contre le Xibo simulé.
//   - écran libéré (ou passé à B) dont le NETTOYAGE Xibo n'est pas fait
//     (tâche encore en file, ou Xibo en panne) : la diffusion de A est encore
//     là, la fiche de A ne doit jamais dire « Tout est arrêté » ;
//   - écran rendu à A : sa tâche ratée compte de nouveau ;
//   - réattribution à A pendant la désactivation : refusée ;
//   - écran libéré + campagne encore en échec ;
//   - réactivation ratée sur un écran ensuite libéré : le suivi « remis » ne
//     ment pas pour les autres écrans ;
//   - `nothingLeft` / `notNeeded` / `running` dans les bons cas ;
//   - isolation A / B.
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { nextId } from "../../mock-xibo/state";
import {
  AccessDeniedError,
  CLIENT_STATE_AT_KEY,
  CLIENT_STATE_KEY,
  createDataAccess,
  summarizeClientStateJobs,
  ValidationError,
  type AccessContext,
  type DataAccess,
} from "@/server/auth";
import { loadClientScreensState } from "@/server/admin/client-state";
import { retryClientStop, setClientActive } from "@/server/admin/management";
import { createCampaign, type CampaignFormInput } from "@/server/campaigns/service";
import { auditLog, clients, jobs, media, screens } from "@/server/db/schema";
import { createExpressBroadcast } from "@/server/express/service";
import { assignScreen, unassignScreen } from "@/server/screens/assignment";
import { XIBO_EVENT_TYPE } from "@/server/xibo";
import { assignScreenWithoutXiboJob } from "@/test-utils/screens-assign";
import { JOB_HANDLERS } from "./jobs/handlers";
import { runNextJob } from "./jobs/runner";
import { closeSharedDatabase, createBench, type Bench } from "./test-utils";

let b: Bench;
let data: DataAccess;
beforeEach(async () => {
  b = await createBench({ jobRetryBaseMs: 0 });
  data = createDataAccess(b.handle.db);
  b.shift(NOW.getTime() - Date.now());
});
afterEach(async () => {
  await b?.close();
});
afterAll(closeSharedDatabase);

/** Jeudi 10 décembre 2026, 11:00 à Paris. */
const NOW = new Date("2026-12-10T10:00:00Z");
const HOUR = 3_600_000;
const later = (ms: number) => new Date(NOW.getTime() + ms);

type ScreenRow = typeof screens.$inferSelect;
const screenRow = async (id: string) => (await b.handle.db.select().from(screens).where(eq(screens.id, id)))[0]!;
const g = (s: ScreenRow) => s.xiboDisplayGroupId!;

async function runAll(maxRuns = 150) {
  for (let i = 0; i < maxRuns; i++) if (!(await runNextJob(b.deps, JOB_HANDLERS))) return;
}

const eventsOn = (groupId: number) =>
  [...b.mock.state.events.values()].filter((e) => e.displayGroupIds.includes(groupId));
const alwaysOf = (s: ScreenRow) =>
  eventsOn(g(s)).filter(
    (e) => e.eventTypeId === XIBO_EVENT_TYPE.layout && e.campaignId === s.xiboCampaignId && e.isPriority === 0,
  );
const campaignEventsOn = (s: ScreenRow) => eventsOn(g(s)).filter((e) => e.eventTypeId === XIBO_EVENT_TYPE.campaign);
const expressEventsOn = (s: ScreenRow) =>
  eventsOn(g(s)).filter((e) => e.eventTypeId === XIBO_EVENT_TYPE.layout && e.isPriority > 0);

async function prepare(screenId: string, clientId: string, name: string) {
  await b.handle.db.update(screens).set({ clientId: null }).where(eq(screens.id, screenId));
  await assignScreen(b.ctx.admin, screenId, clientId, name, { data, storageDir: b.deps.config.storageDir });
  await runAll();
  return screenRow(screenId);
}

async function makeMedia(name: string, clientId: string) {
  const s = b.mock.state;
  const xiboMediaId = nextId(s, "media");
  s.media.set(xiboMediaId, {
    mediaId: xiboMediaId,
    name: `tevee-media-${name}`,
    mediaType: "image",
    storedAs: `${xiboMediaId}.bin`,
    fileName: name,
    fileSize: 10,
    duration: 10,
    retired: 0,
    folderId: 1,
    tags: null,
    contentType: "image/png",
    bytes: new Uint8Array([1]),
  });
  const [m] = await b.handle.db
    .insert(media)
    .values({ clientId, name, type: "image", sizeBytes: 10, mimeType: "image/png", xiboMediaId })
    .returning();
  return m!;
}

const form = (mediaId: string, screenIds: string[], name: string): CampaignFormInput => ({
  name,
  frequency: "daily",
  allDay: true,
  startTime: null,
  endTime: null,
  startDate: "2026-12-01",
  endDate: "2027-01-31",
  mode: "replace",
  mediaIds: [mediaId],
  screenIds,
});

interface World {
  s1: ScreenRow;
  s3: ScreenRow;
  s2: ScreenRow;
}
let w: World;

/**
 * A : écrans 1 et 3 ; campagne « Happy hour » et diffusion express sur l'écran 1
 * seulement (l'écran 3 peut être libéré). B : écran 2, campagne en cours.
 * Arrêt complet de A = 4 tâches (2 écrans, 1 campagne, 1 express).
 */
beforeEach(async () => {
  const s1 = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
  const s3 = await prepare(b.ids.screen3, b.ids.A, "Caisse");
  const s2 = await prepare(b.ids.screen2, b.ids.B, "Comptoir B");
  w = { s1, s3, s2 };
  const mA = await makeMedia("Promo café", b.ids.A);
  const mB = await makeMedia("Baguette", b.ids.B);
  await createCampaign(b.ctx.a, form(mA.id, [s1.id], "Happy hour"), { data, now: NOW });
  await createCampaign(b.ctx.b, form(mB.id, [s2.id], "Chez B"), { data, now: NOW });
  await runAll();
  await createExpressBroadcast(
    b.ctx.a,
    { mediaId: mA.id, screenIds: [s1.id], endsAt: later(2 * HOUR) },
    { data, now: NOW },
  );
  await runAll();
  expect(alwaysOf(s1)).toHaveLength(1);
  expect(alwaysOf(s3)).toHaveLength(1);
  expect(campaignEventsOn(s1)).toHaveLength(1);
  expect(expressEventsOn(s1)).toHaveLength(1);
  expect(alwaysOf(s2)).toHaveLength(1);
});

const storage = () => ({ data, storageDir: b.deps.config.storageDir });
const stateOf = (clientId: string, active = false) =>
  loadClientScreensState(b.ctx.admin, { id: clientId, active }, NOW, { data, locale: "fr" });
const clientActive = async (id: string) =>
  (await b.handle.db.select().from(clients).where(eq(clients.id, id)))[0]!.active;
const jobsOf = async (clientId: string) => b.handle.db.select().from(jobs).where(eq(jobs.clientId, clientId));
const allJobs = async () => b.handle.db.select().from(jobs);
const releaseJobsOf = async (screenId: string) =>
  (await b.handle.db.select().from(jobs)).filter(
    (j) => j.type === "prepare_screen" && j.clientId === null && j.payload.screenId === screenId,
  );
const stopRetryAudit = async () =>
  (await b.handle.db.select().from(auditLog)).filter((l) => l.action === "client.stop_retry");
const retry = (ctx: AccessContext = b.ctx.admin, clientId: unknown = b.ids.A, now = later(60_000)) =>
  retryClientStop(ctx, clientId, { data, now });

/** Seul le retrait de la liste habituelle de l'écran 3 de A échoue (Xibo refuse cette suppression). */
async function stopFailedOnScreen3Only(clientId = b.ids.A, at = NOW) {
  const always3 = alwaysOf(await screenRow(w.s3.id))[0]!;
  b.mock.control({ type: "http", path: `/api/schedule/${always3.eventId}`, method: "DELETE", status: 500, times: 10_000 });
  await setClientActive(b.ctx.admin, clientId, false, { data, now: at });
  await runAll();
  const st = await stateOf(clientId);
  expect(st).toMatchObject({ kind: "stopFailed", canRetryStop: true });
  return always3;
}

/** Xibo complètement en panne (toute requête refusée). */
const xiboDown = () => b.mock.control({ type: "http", path: "/api/*", status: 500, times: 100_000 });

/**
 * La liste publiée de A sur l'écran 3 : un widget de son média dans la
 * playlist dédiée de l'écran (comme après une publication du commerçant).
 */
function putAContentOnScreen3(): number {
  const s = b.mock.state;
  const mediaId = [...s.media.values()].find((m) => m.name === "tevee-media-Promo café")!.mediaId;
  const widgetId = nextId(s, "widget");
  s.widgets.set(widgetId, {
    widgetId,
    playlistId: w.s3.xiboPlaylistId!,
    type: "image",
    name: "Promo café",
    duration: 10,
    useDuration: 1,
    displayOrder: 1,
    fromDt: null,
    toDt: null,
    deleteOnExpiry: 0,
    mediaIds: [mediaId],
  });
  return widgetId;
}
/** Contenu de A encore diffusé sur l'écran 3 : événement « toujours » + widget de A dans sa playlist. */
const aStillOnScreen3 = () =>
  alwaysOf(w.s3).length > 0 &&
  [...b.mock.state.widgets.values()].some((x) => x.playlistId === w.s3.xiboPlaylistId && x.name === "Promo café");

// ---------------------------------------------------------------------------

describe("T33 QA2 — écran libéré dont le nettoyage Xibo n'est pas (encore) fait", () => {
  it("écran 3 libéré, tâche de libération encore en file : la liste de A y est encore → jamais « Tout est arrêté »", async () => {
    putAContentOnScreen3();
    await stopFailedOnScreen3Only();
    b.mock.clearFaults();
    await unassignScreen(b.ctx.admin, w.s3.id, storage());
    // Le worker n'est pas encore passé : l'événement « toujours » de A est encore sur l'écran 3.
    expect(aStillOnScreen3()).toBe(true);
    expect((await releaseJobsOf(w.s3.id)).map((j) => j.status)).toEqual(["pending"]);

    const st = await stateOf(b.ids.A);
    expect(st.kind).not.toBe("stopped");
  });

  it("écran 3 libéré pendant une panne durable : la libération échoue, la liste de A diffuse encore → jamais « Tout est arrêté » ; une fois la libération refaite, « Tout est arrêté »", async () => {
    putAContentOnScreen3();
    await stopFailedOnScreen3Only();
    b.mock.clearFaults();
    xiboDown();
    await unassignScreen(b.ctx.admin, w.s3.id, storage());
    await runAll();
    expect((await releaseJobsOf(w.s3.id)).map((j) => j.status)).toEqual(["failed"]);
    // Rien n'a été nettoyé : la liste de A passe toujours sur l'écran 3.
    expect(aStillOnScreen3()).toBe(true);

    const st = await stateOf(b.ids.A);
    expect(st.kind).not.toBe("stopped");
    expect(st.text).not.toMatch(/Tout est arrêté/);

    // Xibo revient, l'équipe Tevee refait la libération (même « client » : nouvelle tâche).
    b.mock.clearFaults();
    await unassignScreen(b.ctx.admin, w.s3.id, storage());
    await runAll();
    expect(aStillOnScreen3()).toBe(false);
    expect(await stateOf(b.ids.A)).toMatchObject({ kind: "stopped", canRetryStop: false });
  });

  it("écran 3 donné à B pendant une panne durable : la préparation pour B échoue, la liste de A est encore sur l'écran → jamais « Tout est arrêté » pour A", async () => {
    putAContentOnScreen3();
    await stopFailedOnScreen3Only();
    b.mock.clearFaults();
    xiboDown();
    await unassignScreen(b.ctx.admin, w.s3.id, storage());
    await assignScreen(b.ctx.admin, w.s3.id, b.ids.B, "Caisse B", storage());
    await runAll();
    const bJobs = (await jobsOf(b.ids.B)).filter((j) => j.type === "prepare_screen" && j.payload.screenId === w.s3.id);
    expect(bJobs.map((j) => j.status)).toEqual(["failed"]);
    expect(aStillOnScreen3()).toBe(true);

    const st = await stateOf(b.ids.A);
    expect(st.kind).not.toBe("stopped");
  });
});

describe("T33 QA2 — écran rendu à A, ou réattribué pendant la désactivation", () => {
  it("écran 3 libéré puis réattribué à A pendant la désactivation : refusé, aucune tâche, fiche de A inchangée", async () => {
    await stopFailedOnScreen3Only();
    b.mock.clearFaults();
    await unassignScreen(b.ctx.admin, w.s3.id, storage());
    await runAll();
    const before = await stateOf(b.ids.A);
    const count = (await allJobs()).length;
    await expect(assignScreen(b.ctx.admin, w.s3.id, b.ids.A, "Caisse", storage())).rejects.toBeInstanceOf(
      ValidationError,
    );
    expect((await screenRow(w.s3.id)).clientId).toBeNull();
    expect((await allJobs()).length).toBe(count);
    expect(await stateOf(b.ids.A)).toEqual(before);
  });

  it("écran 3 passé à B puis rendu à A (sans préparation) : la tâche ratée de A compte de nouveau, la relance coupe vraiment la diffusion", async () => {
    await stopFailedOnScreen3Only();
    // Libération et passage à B (Xibo encore en panne sur cet événement : rien n'est nettoyé).
    await assignScreenWithoutXiboJob(b.handle.db, b.ctx.admin, w.s3.id, null);
    await assignScreenWithoutXiboJob(b.handle.db, b.ctx.admin, w.s3.id, b.ids.B);
    // L'écran revient à A (même désactivé : seule la garde de l'interface le refuse).
    await assignScreenWithoutXiboJob(b.handle.db, b.ctx.admin, w.s3.id, null);
    await b.handle.db.update(screens).set({ clientId: b.ids.A }).where(eq(screens.id, w.s3.id));
    expect(alwaysOf(w.s3)).toHaveLength(1);

    const st = await stateOf(b.ids.A);
    expect(st).toMatchObject({ kind: "stopFailed", canRetryStop: true });
    expect(st.text).toMatch(/en échec\u00a0: 1\/4/);

    b.mock.clearFaults();
    expect(await retry()).toMatchObject({ status: "requested", screens: 2 });
    await runAll();
    expect(alwaysOf(w.s3)).toEqual([]);
    expect(await stateOf(b.ids.A)).toMatchObject({ kind: "stopped", canRetryStop: false });
  });
});

describe("T33 QA2 — écran libéré + campagne encore en échec", () => {
  it("écran 3 libéré (nettoyé) mais la campagne de l'écran 1 est encore dans Xibo : « Arrêt incomplet », relance qui ne vise que l'écran 1 et la campagne, puis « Tout est arrêté »", async () => {
    putAContentOnScreen3();
    const campaignEvent = campaignEventsOn(w.s1)[0]!;
    b.mock.control({
      type: "http",
      path: `/api/schedule/${campaignEvent.eventId}`,
      method: "DELETE",
      status: 500,
      times: 10_000,
    });
    await stopFailedOnScreen3Only();
    expect((await stateOf(b.ids.A)).text).toMatch(/en échec\u00a0: 2\/4/);
    expect(campaignEventsOn(w.s1)).toHaveLength(1);
    expect(alwaysOf(w.s1)).toEqual([]);
    expect(expressEventsOn(w.s1)).toEqual([]);

    // Seul l'écran 3 est libéré, Xibo accepte sa libération (la panne visait d'autres événements… sauf le sien).
    b.mock.clearFaults();
    b.mock.control({
      type: "http",
      path: `/api/schedule/${campaignEvent.eventId}`,
      method: "DELETE",
      status: 500,
      times: 10_000,
    });
    await unassignScreen(b.ctx.admin, w.s3.id, storage());
    await runAll();
    expect(aStillOnScreen3()).toBe(false);

    const st = await stateOf(b.ids.A);
    expect(st).toMatchObject({ kind: "stopFailed", canRetryStop: true });
    expect(st.text).toMatch(/en échec\u00a0: 1\/4/);

    b.mock.clearFaults();
    const r = await retry();
    expect(r).toMatchObject({ status: "requested", screens: 1, campaigns: 1 });
    // L'écran libéré n'est jamais visé par la relance.
    const retryAt = later(60_000).toISOString();
    const retried = (await jobsOf(b.ids.A)).filter((j) => j.payload[CLIENT_STATE_AT_KEY] === retryAt);
    expect(retried.filter((j) => j.payload.screenId === w.s3.id)).toEqual([]);
    await runAll();
    expect(campaignEventsOn(w.s1)).toEqual([]);
    expect(await stateOf(b.ids.A)).toMatchObject({ kind: "stopped", canRetryStop: false });
  });
});

describe("T33 QA2 — réactivation ratée sur un écran ensuite libéré", () => {
  /**
   * Réactivation où la préparation des écrans `failing` échoue : l'écran Xibo
   * a disparu du CMS (préparation impossible, jamais « réussie »).
   */
  async function reactivateWithCollectFailures(failing: ScreenRow[]) {
    await setClientActive(b.ctx.admin, b.ids.A, false, { data, now: NOW });
    await runAll();
    expect((await stateOf(b.ids.A)).kind).toBe("stopped");
    for (const s of failing) b.mock.state.displays.delete(s.xiboDisplayId);
    await setClientActive(b.ctx.admin, b.ids.A, true, { data, now: later(60_000) });
    await runAll();
    const resume = (await jobsOf(b.ids.A)).filter(
      (j) => j.payload[CLIENT_STATE_KEY] === "active" && j.type === "prepare_screen",
    );
    for (const s of failing) {
      expect(resume.find((j) => j.payload.screenId === s.id)?.status).toBe("failed");
    }
  }

  it("seule la préparation de l'écran 3 a échoué, puis il est libéré : « remis » (plus rien de A à remettre)", async () => {
    await reactivateWithCollectFailures([w.s3]);
    expect((await stateOf(b.ids.A, true)).kind).toBe("resumeFailed");
    b.mock.clearFaults();
    await unassignScreen(b.ctx.admin, w.s3.id, storage());
    await runAll();
    expect((await stateOf(b.ids.A, true)).kind).toBe("resumed");
  });

  it("écrans 1 ET 3 en échec, l'écran 3 libéré : l'écran 1 de A reste en échec → jamais « remis »", async () => {
    await reactivateWithCollectFailures([w.s1, w.s3]);
    const before = await stateOf(b.ids.A, true);
    expect(before.kind).toBe("resumeFailed");
    expect(before.text).toMatch(/2/);
    b.mock.clearFaults();
    await unassignScreen(b.ctx.admin, w.s3.id, storage());
    await runAll();
    const st = await stateOf(b.ids.A, true);
    expect(st.kind).toBe("resumeFailed");
    expect(st.canRetryStop).toBe(false);
  });
});

describe("T33 QA2 — nothingLeft / notNeeded / running", () => {
  it("client désactivé sans aucun suivi (désactivé directement en base) : notNeeded, rien écrit", async () => {
    await b.handle.db.update(clients).set({ active: false }).where(eq(clients.id, b.ids.A));
    const count = (await allJobs()).length;
    expect(await retry()).toEqual({ status: "notNeeded" });
    expect((await allJobs()).length).toBe(count);
    expect(await stopRetryAudit()).toEqual([]);
  });

  it("arrêt complet : notNeeded ; client actif : clientActive", async () => {
    await setClientActive(b.ctx.admin, b.ids.A, false, { data, now: NOW });
    await runAll();
    expect(await retry()).toEqual({ status: "notNeeded" });
    expect(await retry(b.ctx.admin, b.ids.B)).toEqual({ status: "clientActive" });
  });

  it("arrêt raté, tâche de l'écran 1 encore en file : running ; l'écran 3 ensuite libéré ne fait pas passer à « nothingLeft »", async () => {
    await stopFailedOnScreen3Only();
    b.mock.clearFaults();
    // Une tâche de l'arrêt est remise en file (nouvel essai prévu).
    const stop = (await jobsOf(b.ids.A)).filter(
      (j) => j.payload[CLIENT_STATE_KEY] === "inactive" && j.type === "prepare_screen" && j.payload.screenId === w.s1.id,
    );
    await b.handle.db.update(jobs).set({ status: "pending" }).where(eq(jobs.id, stop[0]!.id));
    expect(await retry()).toEqual({ status: "running" });
    expect(await stopRetryAudit()).toEqual([]);
  });

  it("dernière tâche ratée = écran 3, libéré et nettoyé : notNeeded (pas nothingLeft), bouton absent", async () => {
    await stopFailedOnScreen3Only();
    b.mock.clearFaults();
    await unassignScreen(b.ctx.admin, w.s3.id, storage());
    await runAll();
    expect(await stateOf(b.ids.A)).toMatchObject({ kind: "stopped", canRetryStop: false });
    const count = (await allJobs()).length;
    expect(await retry()).toEqual({ status: "notNeeded" });
    expect((await allJobs()).length).toBe(count);
  });
});

describe("T33 QA2 — isolation A / B", () => {
  it("écran 3 passé de A à B, puis B désactivé avec une panne sur l'écran 3 : l'échec compte pour B seulement ; relance de A sans effet, relance de B ne touche rien de A", async () => {
    await stopFailedOnScreen3Only();
    b.mock.clearFaults();
    await unassignScreen(b.ctx.admin, w.s3.id, storage());
    await runAll();
    await assignScreen(b.ctx.admin, w.s3.id, b.ids.B, "Caisse B", storage());
    await runAll();
    expect(await stateOf(b.ids.A)).toMatchObject({ kind: "stopped" });

    await stopFailedOnScreen3Only(b.ids.B, later(1000));
    const bState = await stateOf(b.ids.B);
    expect(bState.text).toMatch(/en échec\u00a0: 1\/3/);
    expect(await stateOf(b.ids.A)).toMatchObject({ kind: "stopped", canRetryStop: false });

    const aJobs = await jobsOf(b.ids.A);
    expect(await retry(b.ctx.admin, b.ids.A, later(HOUR))).toEqual({ status: "notNeeded" });
    // Le client B lui-même (ou A) ne peut pas relancer.
    await expect(retry(b.ctx.b, b.ids.B, later(HOUR))).rejects.toBeInstanceOf(AccessDeniedError);
    await expect(retry(b.ctx.a, b.ids.B, later(HOUR))).rejects.toBeInstanceOf(AccessDeniedError);

    b.mock.clearFaults();
    expect(await retry(b.ctx.admin, b.ids.B, later(HOUR))).toMatchObject({ status: "requested", screens: 2, campaigns: 1 });
    await runAll();
    expect(await stateOf(b.ids.B)).toMatchObject({ kind: "stopped" });
    expect(await jobsOf(b.ids.A)).toEqual(aJobs);
    expect(await clientActive(b.ids.A)).toBe(false);
    expect(await clientActive(b.ids.B)).toBe(false);
  });

  it("summarizeClientStateJobs : un écran possédé garde son échec, un écran non possédé compte comme fait, une campagne en échec reste en échec", () => {
    const failed = (type: "prepare_screen" | "sync_campaign", payload: Record<string, unknown>) => ({
      type,
      status: "failed" as const,
      error: "Service indisponible.",
      payload,
    });
    const jobsList = [
      failed("prepare_screen", { screenId: "s-own" }),
      failed("prepare_screen", { screenId: "s-gone" }),
      failed("sync_campaign", { campaignId: "c1", screenId: "s-gone" }),
      failed("prepare_screen", {}),
    ];
    expect(summarizeClientStateJobs(jobsList, ["s-own"], new Map())).toEqual({ total: 4, done: 1, failed: 3, running: 0 });
  });
});
