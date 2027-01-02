// T33 : « Relancer l'arrêt » d'un client désactivé dont l'arrêt est incomplet
// (panne de Xibo pendant le retrait). Les mêmes tâches de retrait sont
// redemandées, le client reste désactivé, rien ne revient à l'écran ; jamais
// de doublon (double clic), refus si le client a été réactivé entre-temps,
// admin global seulement, un autre client jamais touché. Xibo simulé.
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { nextId } from "../../mock-xibo/state";
import {
  AccessDeniedError,
  CLIENT_STATE_AT_KEY,
  CLIENT_STATE_KEY,
  createDataAccess,
  type AccessContext,
  type DataAccess,
} from "@/server/auth";
import { loadClientScreensState } from "@/server/admin/client-state";
import { retryClientStop, setClientActive } from "@/server/admin/management";
import { createCampaign, type CampaignFormInput } from "@/server/campaigns/service";
import {
  alerts,
  auditLog,
  campaignXiboEvents,
  clients,
  expressBroadcasts,
  jobs,
  media,
  screens,
} from "@/server/db/schema";
import { createExpressBroadcast } from "@/server/express/service";
import { assignScreen } from "@/server/screens/assignment";
import { XIBO_EVENT_TYPE } from "@/server/xibo";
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

async function runAll(maxRuns = 120) {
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

/** A : 2 écrans, 1 campagne en cours, 1 diffusion express ; B : 1 écran, 1 campagne en cours. */
beforeEach(async () => {
  const s1 = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
  const s3 = await prepare(b.ids.screen3, b.ids.A, "Caisse");
  const s2 = await prepare(b.ids.screen2, b.ids.B, "Comptoir B");
  w = { s1, s3, s2 };
  const mA = await makeMedia("Promo café", b.ids.A);
  const mB = await makeMedia("Baguette", b.ids.B);
  await createCampaign(b.ctx.a, form(mA.id, [s1.id, s3.id], "Happy hour"), { data, now: NOW });
  await createCampaign(b.ctx.b, form(mB.id, [s2.id], "Chez B"), { data, now: NOW });
  await runAll();
  await createExpressBroadcast(
    b.ctx.a,
    { mediaId: mA.id, screenIds: [s1.id], endsAt: later(2 * HOUR) },
    { data, now: NOW },
  );
  await runAll();
  expect(alwaysOf(s1)).toHaveLength(1);
  expect(campaignEventsOn(s1)).toHaveLength(1);
  expect(expressEventsOn(s1)).toHaveLength(1);
  expect(alwaysOf(s2)).toHaveLength(1);
});

/** Xibo refuse toute suppression d'événement (panne durable pendant le retrait). */
const breakXibo = () =>
  b.mock.control({ type: "http", path: "/api/schedule/*", method: "DELETE", status: 500, times: 1000 });

const stateOf = (clientId: string, active = false, locale: "fr" | "en" = "fr") =>
  loadClientScreensState(b.ctx.admin, { id: clientId, active }, NOW, { data, locale });
const clientActive = async (id: string) =>
  (await b.handle.db.select().from(clients).where(eq(clients.id, id)))[0]!.active;
const jobsOf = async (clientId: string) => b.handle.db.select().from(jobs).where(eq(jobs.clientId, clientId));
const openJobAlerts = async (clientId: string) =>
  (await b.handle.db.select().from(alerts)).filter(
    (a) => a.type === "job_failed" && !a.resolved && a.clientId === clientId,
  );
const retry = (ctx: AccessContext = b.ctx.admin, clientId = b.ids.A, now = later(60_000)) =>
  retryClientStop(ctx, clientId, { data, now });

/** A désactivé pendant une panne de Xibo : « Arrêt incomplet ». */
async function failedStop(clientId = b.ids.A) {
  breakXibo();
  await setClientActive(b.ctx.admin, clientId, false, { data, now: NOW });
  await runAll();
  expect((await stateOf(clientId)).kind).toBe("stopFailed");
}

describe("T33 — relancer l'arrêt d'un client désactivé", () => {
  it("arrêt en échec → bouton proposé ; relance → nouvelles tâches ; Xibo revenu → « Tout est arrêté », client toujours désactivé, rien ne revient", async () => {
    await failedStop();
    const failedState = await stateOf(b.ids.A);
    expect(failedState).toMatchObject({ kind: "stopFailed", canRetryStop: true });
    expect(failedState.text).toMatch(/^Arrêt incomplet \(en échec\u00a0: \d+\/4\)\. .*« Relancer l'arrêt »\.$/);
    // Encore à l'écran : la panne a empêché le retrait ; alerte ouverte pour l'équipe Tevee.
    expect(alwaysOf(w.s1)).toHaveLength(1);
    expect((await openJobAlerts(b.ids.A)).length).toBeGreaterThan(0);
    const bEvents = JSON.stringify(eventsOn(g(w.s2)));
    const bJobs = (await jobsOf(b.ids.B)).length;

    b.mock.clearFaults();
    const result = await retry();
    // 2 écrans, 1 campagne (passages enregistrés), 1 diffusion express (arrêtée, encore dans Xibo).
    expect(result).toEqual({ status: "requested", screens: 2, campaigns: 1, express: 1 });
    expect(await clientActive(b.ids.A)).toBe(false);
    const running = await stateOf(b.ids.A);
    expect(running).toMatchObject({ kind: "stopping", active: true, canRetryStop: false });
    expect(running.text).toBe("Arrêt en cours sur les écrans (avancement\u00a0: 0/4).");
    // Nouvelles tâches : même marqueur « inactive », date renouvelée.
    const fresh = (await jobsOf(b.ids.A)).filter(
      (j) => j.payload[CLIENT_STATE_KEY] === "inactive" && j.payload[CLIENT_STATE_AT_KEY] === later(60_000).toISOString(),
    );
    expect(fresh.map((j) => j.type).sort()).toEqual(["prepare_screen", "prepare_screen", "sync_campaign", "sync_express"]);

    await runAll();
    expect(await stateOf(b.ids.A)).toMatchObject({ kind: "stopped", active: false, canRetryStop: false });
    expect(await clientActive(b.ids.A)).toBe(false);
    // Plus rien sur les écrans de A : ni liste habituelle, ni campagne, ni express.
    expect(eventsOn(g(w.s1))).toEqual([]);
    expect(eventsOn(g(w.s3))).toEqual([]);
    const [x] = await b.handle.db.select().from(expressBroadcasts).where(eq(expressBroadcasts.clientId, b.ids.A));
    expect(x).toMatchObject({ status: "cancelled", xiboEventId: null });
    // B : rien changé.
    expect(JSON.stringify(eventsOn(g(w.s2)))).toBe(bEvents);
    expect((await jobsOf(b.ids.B)).length).toBe(bJobs);
    // Journal d'audit : une ligne « arrêt relancé » par l'admin, pas de changement d'état.
    const lines = (await b.handle.db.select().from(auditLog)).filter((l) => l.clientId === b.ids.A);
    expect(lines.filter((l) => l.action === "client.stop_retry")).toEqual([
      expect.objectContaining({
        actorUserId: b.ids.admin,
        targetType: "client",
        targetId: b.ids.A,
        details: expect.objectContaining({ screens: 2, campaigns: 1, express: 1 }),
      }),
    ]);
    expect(lines.filter((l) => l.action === "client.update")).toHaveLength(1);
    // Les alertes « tâche en échec » de l'arrêt raté sont fermées par la réussite de la relance.
    expect(await openJobAlerts(b.ids.A)).toEqual([]);
  });

  it("Xibo toujours en panne : la relance échoue à nouveau, le bouton revient (« Arrêt incomplet »)", async () => {
    await failedStop();
    expect(await retry()).toMatchObject({ status: "requested" });
    await runAll();
    expect(await stateOf(b.ids.A)).toMatchObject({ kind: "stopFailed", canRetryStop: true });
    b.mock.clearFaults();
    expect(await retry(b.ctx.admin, b.ids.A, later(120_000))).toMatchObject({ status: "requested" });
    await runAll();
    expect(await stateOf(b.ids.A)).toMatchObject({ kind: "stopped" });
    expect(eventsOn(g(w.s1))).toEqual([]);
  });

  it("horloge en retard (relance « avant » la désactivation) : le suivi repart quand même sur les nouvelles tâches", async () => {
    await failedStop();
    b.mock.clearFaults();
    expect(await retry(b.ctx.admin, b.ids.A, new Date(NOW.getTime() - HOUR))).toMatchObject({ status: "requested" });
    expect((await stateOf(b.ids.A)).kind).toBe("stopping");
    await runAll();
    expect((await stateOf(b.ids.A)).kind).toBe("stopped");
  });

  it("pas de bouton, et refus sans tâche : client actif, arrêt en cours, arrêt complet", async () => {
    // Client actif (jamais désactivé).
    expect((await stateOf(b.ids.A, true)).canRetryStop).toBe(false);
    const before = (await jobsOf(b.ids.A)).length;
    expect(await retry()).toEqual({ status: "clientActive" });
    expect((await jobsOf(b.ids.A)).length).toBe(before);

    // Arrêt en cours (tâches pas encore passées).
    await setClientActive(b.ctx.admin, b.ids.A, false, { data, now: NOW });
    expect(await stateOf(b.ids.A)).toMatchObject({ kind: "stopping", canRetryStop: false });
    const queued = (await jobsOf(b.ids.A)).length;
    expect(await retry()).toEqual({ status: "running" });
    expect((await jobsOf(b.ids.A)).length).toBe(queued);

    // Arrêt complet.
    await runAll();
    expect(await stateOf(b.ids.A)).toMatchObject({ kind: "stopped", canRetryStop: false });
    expect(await retry()).toEqual({ status: "notNeeded" });
    expect((await jobsOf(b.ids.A)).length).toBe(queued);
    expect((await b.handle.db.select().from(auditLog)).filter((l) => l.action === "client.stop_retry")).toEqual([]);
  });

  it("client actif dont la remise en route a échoué : pas de bouton « Relancer l'arrêt »", async () => {
    await setClientActive(b.ctx.admin, b.ids.A, false, { data, now: NOW });
    await runAll();
    breakXibo();
    b.mock.control({ type: "http", path: "/api/schedule", method: "POST", status: 500, times: 1000 });
    await setClientActive(b.ctx.admin, b.ids.A, true, { data, now: later(1000) });
    await runAll();
    expect(await stateOf(b.ids.A, true)).toMatchObject({ kind: "resumeFailed", canRetryStop: false });
    expect(await retry()).toEqual({ status: "clientActive" });
  });

  it("double clic (deux relances de suite, ou en même temps) : une seule série de tâches", async () => {
    await failedStop();
    b.mock.clearFaults();
    const before = (await jobsOf(b.ids.A)).length;
    expect(await retry()).toMatchObject({ status: "requested" });
    expect(await retry(b.ctx.admin, b.ids.A, later(61_000))).toEqual({ status: "running" });
    expect((await jobsOf(b.ids.A)).length).toBe(before + 4);
    await runAll();

    // Nouvel échec, puis deux clics simultanés.
    breakXibo();
    await setClientActive(b.ctx.admin, b.ids.A, true, { data, now: later(2 * HOUR) });
    await runAll();
    await setClientActive(b.ctx.admin, b.ids.A, false, { data, now: later(3 * HOUR) });
    await runAll();
    expect((await stateOf(b.ids.A)).kind).toBe("stopFailed");
    b.mock.clearFaults();
    const count = (await jobsOf(b.ids.A)).length;
    const both = await Promise.all([
      retry(b.ctx.admin, b.ids.A, later(4 * HOUR)),
      retry(b.ctx.admin, b.ids.A, later(4 * HOUR)),
    ]);
    expect(both.map((r) => r.status).sort()).toEqual(["requested", "running"]);
    const created = (await jobsOf(b.ids.A)).length - count;
    expect(created).toBeGreaterThan(0);
    expect(created).toBeLessThanOrEqual(4);
    await runAll();
    expect((await stateOf(b.ids.A)).kind).toBe("stopped");
  });

  it("course : client réactivé (autre onglet) avant le clic → refus, aucune tâche de retrait, la liste revient normalement", async () => {
    await failedStop();
    b.mock.clearFaults();
    await setClientActive(b.ctx.admin, b.ids.A, true, { data, now: later(1000) });
    const before = await jobsOf(b.ids.A);
    expect(await retry()).toEqual({ status: "clientActive" });
    const after = await jobsOf(b.ids.A);
    expect(after.length).toBe(before.length);
    await runAll();
    expect(await clientActive(b.ids.A)).toBe(true);
    expect(alwaysOf(w.s1)).toHaveLength(1);
    expect((await b.handle.db.select().from(auditLog)).filter((l) => l.action === "client.stop_retry")).toEqual([]);
  });

  it("A et B désactivés, arrêt incomplet chez les deux : relancer pour A ne crée aucune tâche pour B", async () => {
    breakXibo();
    await setClientActive(b.ctx.admin, b.ids.A, false, { data, now: NOW });
    await setClientActive(b.ctx.admin, b.ids.B, false, { data, now: NOW });
    await runAll();
    expect((await stateOf(b.ids.A)).kind).toBe("stopFailed");
    expect((await stateOf(b.ids.B)).kind).toBe("stopFailed");
    b.mock.clearFaults();
    const bJobs = await jobsOf(b.ids.B);
    const bEvents = JSON.stringify(eventsOn(g(w.s2)));

    expect(await retry()).toMatchObject({ status: "requested" });
    expect(await jobsOf(b.ids.B)).toEqual(bJobs);
    await runAll();
    expect((await stateOf(b.ids.A)).kind).toBe("stopped");
    expect(eventsOn(g(w.s1))).toEqual([]);
    // B : toujours « Arrêt incomplet », rien retiré chez lui par la relance de A.
    expect(await stateOf(b.ids.B)).toMatchObject({ kind: "stopFailed", canRetryStop: true });
    expect(JSON.stringify(eventsOn(g(w.s2)))).toBe(bEvents);
    expect(await jobsOf(b.ids.B)).toEqual(bJobs);
  });

  it("admin dans l'espace d'un client, utilisateurs clients, gérant : refusés, aucune tâche", async () => {
    await failedStop();
    const before = (await b.handle.db.select().from(jobs)).length;
    const denied: AccessContext[] = [
      { ...b.ctx.admin, actingAsClientId: b.ids.A },
      { ...b.ctx.admin, actingAsClientId: b.ids.B },
      b.ctx.a,
      b.ctx.b,
      { ...b.ctx.a, restaurantIds: [b.ids.restaurantA] },
    ];
    for (const ctx of denied) {
      await expect(retry(ctx)).rejects.toBeInstanceOf(AccessDeniedError);
      await expect(data.clients.retryStop(ctx, b.ids.A, NOW)).rejects.toBeInstanceOf(AccessDeniedError);
    }
    expect((await b.handle.db.select().from(jobs)).length).toBe(before);
    expect((await stateOf(b.ids.A)).kind).toBe("stopFailed");
  });

  it("textes du suivi en anglais : « Retry the stop » proposé, sans mot technique", async () => {
    await failedStop();
    const en = await stateOf(b.ids.A, false, "en");
    expect(en.text).toMatch(/^Stop incomplete \(failed: \d+\/4\)\. An alert was opened; to try again, use “Retry the stop”\.$/);
    expect(en.text).not.toMatch(/xibo|http|\b[45]\d\d\b/i);
  });

  it("passages de campagne : aucun ne revient après la relance (base et Xibo)", async () => {
    await failedStop();
    b.mock.clearFaults();
    await retry();
    await runAll();
    const recorded = await b.handle.db.select().from(campaignXiboEvents);
    const aCampaignEvents = recorded.filter((r) => r.displayGroupId === g(w.s1) || r.displayGroupId === g(w.s3));
    expect(aCampaignEvents).toEqual([]);
    expect(campaignEventsOn(w.s1)).toEqual([]);
    expect(campaignEventsOn(w.s3)).toEqual([]);
    expect(campaignEventsOn(w.s2)).toHaveLength(1);
  });
});
