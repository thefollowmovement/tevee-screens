// T33 QA — « Relancer l'arrêt » : cas limites, contre le Xibo simulé.
// Relance pendant qu'une tâche de l'arrêt précédent tourne encore, relance
// puis réactivation (la réactivation gagne, aucune tâche de retrait en retard
// ne recoupe), nouvelles pannes (500, délai, token expiré, réponse perdue),
// campagne / express créées pendant la désactivation, écran retiré ou passé à
// un autre client, client sans écran, relances répétées, formulaire forgé,
// suivi de la fiche et de l'écran après relance.
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { nextId } from "../../mock-xibo/state";
import type { MockControlCommand } from "../../mock-xibo/server";
import {
  AccessDeniedError,
  CLIENT_STATE_AT_KEY,
  CLIENT_STATE_KEY,
  createDataAccess,
  NotFoundError,
  ValidationError,
  type AccessContext,
  type DataAccess,
} from "@/server/auth";
import { loadClientScreensState } from "@/server/admin/client-state";
import { retryClientStop, setClientActive } from "@/server/admin/management";
import { loadAdminScreen } from "@/server/admin/overview";
import { createCampaign, type CampaignFormInput } from "@/server/campaigns/service";
import {
  alerts,
  auditLog,
  campaignXiboEvents,
  clients,
  expressBroadcasts,
  jobs,
  media,
  restaurants,
  screens,
} from "@/server/db/schema";
import { createExpressBroadcast } from "@/server/express/service";
import { assignScreen, unassignScreen } from "@/server/screens/assignment";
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
  mA: typeof media.$inferSelect;
}
let w: World;

/**
 * A : écrans 1 et 3 ; campagne « Happy hour » sur l'écran 1 seulement (l'écran 3
 * peut ainsi être libéré), diffusion express sur l'écran 1.
 * B : écran 2, campagne en cours.
 * Arrêt complet de A = 4 tâches (2 écrans, 1 campagne, 1 express).
 */
beforeEach(async () => {
  const s1 = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
  const s3 = await prepare(b.ids.screen3, b.ids.A, "Caisse");
  const s2 = await prepare(b.ids.screen2, b.ids.B, "Comptoir B");
  const mA = await makeMedia("Promo café", b.ids.A);
  const mB = await makeMedia("Baguette", b.ids.B);
  w = { s1, s3, s2, mA };
  await createCampaign(b.ctx.a, form(mA.id, [s1.id], "Happy hour"), { data, now: NOW });
  await createCampaign(b.ctx.b, form(mB.id, [s2.id], "Chez B"), { data, now: NOW });
  await runAll();
  await createExpressBroadcast(b.ctx.a, { mediaId: mA.id, screenIds: [s1.id], endsAt: later(2 * HOUR) }, { data, now: NOW });
  await runAll();
  expect(alwaysOf(s1)).toHaveLength(1);
  expect(alwaysOf(s3)).toHaveLength(1);
  expect(campaignEventsOn(s1)).toHaveLength(1);
  expect(expressEventsOn(s1)).toHaveLength(1);
  expect(alwaysOf(s2)).toHaveLength(1);
  expect(campaignEventsOn(s2)).toHaveLength(1);
});

const DELETE_SCHEDULE = { type: "http", path: "/api/schedule/*", method: "DELETE" } as const;
/** Xibo refuse toute suppression d'événement (panne durable pendant le retrait). */
const breakXibo = (extra: Partial<MockControlCommand> = {}) =>
  b.mock.control({ ...DELETE_SCHEDULE, status: 500, times: 10_000, ...extra } as MockControlCommand);

const stateOf = (clientId: string, active = false, locale: "fr" | "en" = "fr") =>
  loadClientScreensState(b.ctx.admin, { id: clientId, active }, NOW, { data, locale });
const clientActive = async (id: string) =>
  (await b.handle.db.select().from(clients).where(eq(clients.id, id)))[0]!.active;
const jobsOf = async (clientId: string) => b.handle.db.select().from(jobs).where(eq(jobs.clientId, clientId));
const stopJobsOf = async (clientId: string) =>
  (await jobsOf(clientId)).filter((j) => j.payload[CLIENT_STATE_KEY] === "inactive");
const allJobs = async () => b.handle.db.select().from(jobs);
const openJobAlerts = async (clientId: string) =>
  (await b.handle.db.select().from(alerts)).filter(
    (a) => a.type === "job_failed" && !a.resolved && a.clientId === clientId,
  );
const stopRetryAudit = async () =>
  (await b.handle.db.select().from(auditLog)).filter((l) => l.action === "client.stop_retry");
const retry = (ctx: AccessContext = b.ctx.admin, clientId: unknown = b.ids.A, now = later(60_000)) =>
  retryClientStop(ctx, clientId, { data, now });
const job = async (id: string) => (await b.handle.db.select().from(jobs).where(eq(jobs.id, id)))[0]!;

/** A (ou un autre client) désactivé pendant une panne de Xibo : « Arrêt incomplet ». */
async function failedStop(clientId = b.ids.A) {
  breakXibo();
  await setClientActive(b.ctx.admin, clientId, false, { data, now: NOW });
  await runAll();
  expect(await stateOf(clientId)).toMatchObject({ kind: "stopFailed", canRetryStop: true });
}

/** Plus rien de A à l'écran (écrans 1 et 3). */
function expectNothingOfA() {
  expect(eventsOn(g(w.s1))).toEqual([]);
  expect(eventsOn(g(w.s3))).toEqual([]);
}

// ---------------------------------------------------------------------------

describe("T33 QA — relance pendant qu'une tâche de l'arrêt précédent tourne encore", () => {
  it("3 tâches en échec, la 4e en plein passage dans le worker : pas de bouton, relance refusée sans rien demander ; une fois finie (échec), relance possible", async () => {
    breakXibo();
    await setClientActive(b.ctx.admin, b.ids.A, false, { data, now: NOW });
    // Le worker passe les tâches une à une jusqu'à ce qu'il n'en reste qu'une.
    for (let i = 0; i < 40; i++) {
      const stop = await stopJobsOf(b.ids.A);
      if (stop.filter((j) => j.status === "failed").length >= 3) break;
      await runNextJob(b.deps, JOB_HANDLERS);
    }
    const stop = await stopJobsOf(b.ids.A);
    expect(stop.filter((j) => j.status === "failed")).toHaveLength(3);
    const last = stop.find((j) => j.status !== "failed")!;
    expect(last).toBeDefined();

    // Xibo encore en panne, et lent : la 4e tâche est en cours quand l'admin clique.
    b.mock.clearFaults();
    breakXibo({ delayMs: 400 });
    const running = runNextJob(b.deps, JOB_HANDLERS);
    await new Promise((r) => setTimeout(r, 150));
    expect((await job(last.id)).status).toBe("running");
    expect(await stateOf(b.ids.A)).toMatchObject({ kind: "stopping", canRetryStop: false });
    const count = (await allJobs()).length;
    expect(await retry()).toEqual({ status: "running" });
    expect((await allJobs()).length).toBe(count);
    expect(await stopRetryAudit()).toEqual([]);
    await running;

    await runAll();
    expect(await stateOf(b.ids.A)).toMatchObject({ kind: "stopFailed", canRetryStop: true });
    b.mock.clearFaults();
    expect(await retry(b.ctx.admin, b.ids.A, later(5 * 60_000))).toMatchObject({ status: "requested" });
    await runAll();
    expect(await stateOf(b.ids.A)).toMatchObject({ kind: "stopped", canRetryStop: false });
    expectNothingOfA();
  });
});

describe("T33 QA — relance puis réactivation : la réactivation gagne", () => {
  it("réactivation juste après la relance (worker pas encore passé) : liste et campagne reviennent, l'express jamais, suivi « remis »", async () => {
    await failedStop();
    b.mock.clearFaults();
    expect(await retry()).toMatchObject({ status: "requested" });
    await setClientActive(b.ctx.admin, b.ids.A, true, { data, now: later(2 * 60_000) });
    await runAll();
    expect(await clientActive(b.ids.A)).toBe(true);
    expect(alwaysOf(w.s1)).toHaveLength(1);
    expect(alwaysOf(w.s3)).toHaveLength(1);
    expect(campaignEventsOn(w.s1)).toHaveLength(1);
    expect(expressEventsOn(w.s1)).toEqual([]);
    expect((await stateOf(b.ids.A, true)).kind).toBe("resumed");
    // Plus aucune tâche en file.
    expect((await allJobs()).filter((j) => ["pending", "waiting", "running"].includes(j.status))).toEqual([]);
  });

  it("tâches de retrait de la relance retardées (nouvel essai) qui passent APRÈS la réactivation : rien n'est recoupé", async () => {
    await failedStop();
    b.mock.clearFaults();
    expect(await retry()).toMatchObject({ status: "requested" });
    const retryAt = later(60_000).toISOString();
    const retried = (await stopJobsOf(b.ids.A)).filter((j) => j.payload[CLIENT_STATE_AT_KEY] === retryAt);
    expect(retried.map((j) => j.type).sort()).toEqual(["prepare_screen", "prepare_screen", "sync_campaign", "sync_express"]);
    // Les tâches d'écran et d'express de la relance attendent un nouvel essai dans 1 h.
    for (const j of retried.filter((x) => x.type !== "sync_campaign")) {
      await b.handle.db.update(jobs).set({ runAfter: later(HOUR) }).where(eq(jobs.id, j.id));
    }
    await setClientActive(b.ctx.admin, b.ids.A, true, { data, now: later(2 * 60_000) });
    await runAll();
    expect(alwaysOf(w.s1)).toHaveLength(1);
    expect(alwaysOf(w.s3)).toHaveLength(1);
    expect(campaignEventsOn(w.s1)).toHaveLength(1);

    // 2 h plus tard : les tâches retardées de la relance passent enfin.
    b.shift(later(2 * HOUR).getTime() - Date.now());
    await runAll();
    for (const j of retried.filter((x) => x.type !== "sync_campaign")) {
      expect((await job(j.id)).status).toBe("succeeded");
    }
    expect(await clientActive(b.ids.A)).toBe(true);
    expect(alwaysOf(await screenRow(w.s1.id))).toHaveLength(1);
    expect(alwaysOf(await screenRow(w.s3.id))).toHaveLength(1);
    expect(campaignEventsOn(w.s1)).toHaveLength(1);
    expect(expressEventsOn(w.s1)).toEqual([]);
  });

  it("relance et réactivation lancées en même temps (deux onglets) : quel que soit l'ordre, tout revient", async () => {
    await failedStop();
    b.mock.clearFaults();
    const [r] = await Promise.all([
      retry(),
      setClientActive(b.ctx.admin, b.ids.A, true, { data, now: later(2 * 60_000) }),
    ]);
    expect(["requested", "clientActive"]).toContain(r.status);
    if (r.status === "clientActive") expect(await stopRetryAudit()).toEqual([]);
    await runAll();
    expect(await clientActive(b.ids.A)).toBe(true);
    expect(alwaysOf(w.s1)).toHaveLength(1);
    expect(alwaysOf(w.s3)).toHaveLength(1);
    expect(campaignEventsOn(w.s1)).toHaveLength(1);
    expect(expressEventsOn(w.s1)).toEqual([]);
  });

  it("réactivation pendant qu'une tâche de retrait de la relance est en plein passage (Xibo lent) : la liste revient", async () => {
    await failedStop();
    b.mock.clearFaults();
    expect(await retry()).toMatchObject({ status: "requested" });
    breakXibo({ status: undefined, delayMs: 400, times: 1 });
    const running = runNextJob(b.deps, JOB_HANDLERS);
    await new Promise((r) => setTimeout(r, 150));
    expect((await stopJobsOf(b.ids.A)).some((j) => j.status === "running")).toBe(true);
    await setClientActive(b.ctx.admin, b.ids.A, true, { data, now: later(2 * 60_000) });
    await running;
    await runAll();
    expect(alwaysOf(w.s1)).toHaveLength(1);
    expect(alwaysOf(w.s3)).toHaveLength(1);
    expect(campaignEventsOn(w.s1)).toHaveLength(1);
    expect(expressEventsOn(w.s1)).toEqual([]);
  });
});

describe("T33 QA — relance puis nouvelle panne de Xibo", () => {
  const passing: [string, () => void][] = [
    ["erreur 500 passagère (2 refus)", () => breakXibo({ times: 2 })],
    ["token expiré", () => b.mock.control({ type: "expireTokens" })],
    ["délai dépassé une fois (réponse trop lente)", () => breakXibo({ status: undefined, delayMs: 1500, times: 1 })],
    [
      "réponse perdue après la suppression (Xibo l'a faite)",
      () => breakXibo({ status: undefined, afterHandler: true, network: true, times: 1 }),
    ],
  ];
  it.each(passing)("%s : nouvel essai, tout est retiré, « Tout est arrêté », aucune alerte ouverte", async (_label, fault) => {
    await failedStop();
    b.mock.clearFaults();
    expect(await retry()).toMatchObject({ status: "requested" });
    fault();
    await runAll();
    expect(await stateOf(b.ids.A)).toMatchObject({ kind: "stopped", canRetryStop: false });
    expect(await clientActive(b.ids.A)).toBe(false);
    expectNothingOfA();
    expect(await openJobAlerts(b.ids.A)).toEqual([]);
    expect(alwaysOf(w.s2)).toHaveLength(1);
    expect(campaignEventsOn(w.s2)).toHaveLength(1);
  });

  it("coupure réseau durable : la relance échoue, le bouton revient, rien n'est revenu à l'écran", async () => {
    await failedStop();
    b.mock.clearFaults();
    b.mock.control({ type: "http", path: "/api/*", network: true, times: 10_000 });
    expect(await retry()).toMatchObject({ status: "requested" });
    await runAll();
    expect(await stateOf(b.ids.A)).toMatchObject({ kind: "stopFailed", canRetryStop: true });
    expect(await clientActive(b.ids.A)).toBe(false);
    // Rien de remis à l'écran (la panne a seulement empêché le retrait).
    expect(alwaysOf(w.s1)).toHaveLength(1);
    expect(campaignEventsOn(w.s1)).toHaveLength(1);
    expect(expressEventsOn(w.s1)).toHaveLength(1);
  });
});

describe("T33 QA — relances répétées", () => {
  it("3 relances pendant une panne qui dure, puis Xibo revenu : chaque suivi repart à 0/4 (pas de mélange), dates croissantes, 4 lignes d'audit, tout arrêté, plus aucune alerte", async () => {
    await failedStop();
    const ats: string[] = [];
    for (let i = 1; i <= 3; i++) {
      expect(await retry(b.ctx.admin, b.ids.A, later(i * 60_000))).toEqual({
        status: "requested",
        screens: 2,
        campaigns: 1,
        express: 1,
      });
      const st = await stateOf(b.ids.A);
      expect(st).toMatchObject({ kind: "stopping", canRetryStop: false });
      expect(st.text).toBe("Arrêt en cours sur les écrans (avancement\u00a0: 0/4).");
      await runAll();
      const failed = await stateOf(b.ids.A);
      expect(failed).toMatchObject({ kind: "stopFailed", canRetryStop: true });
      expect(failed.text).toMatch(/^Arrêt incomplet \(en échec\u00a0: 4\/4\)\./);
      ats.push(later(i * 60_000).toISOString());
    }
    b.mock.clearFaults();
    expect(await retry(b.ctx.admin, b.ids.A, later(10 * 60_000))).toMatchObject({ status: "requested" });
    await runAll();
    expect(await stateOf(b.ids.A)).toMatchObject({ kind: "stopped", canRetryStop: false });
    expectNothingOfA();

    const markers = new Set((await stopJobsOf(b.ids.A)).map((j) => j.payload[CLIENT_STATE_AT_KEY] as string));
    expect([...markers].sort()).toEqual([NOW.toISOString(), ...ats, later(10 * 60_000).toISOString()].sort());
    expect(await stopJobsOf(b.ids.A)).toHaveLength(5 * 4);
    expect(await stopRetryAudit()).toHaveLength(4);
    expect(await openJobAlerts(b.ids.A)).toEqual([]);
    expect(await clientActive(b.ids.A)).toBe(false);
    // B jamais touché.
    expect(await stopJobsOf(b.ids.B)).toEqual([]);
    expect(alwaysOf(w.s2)).toHaveLength(1);
  });
});

describe("T33 QA — créé pendant la désactivation", () => {
  it("campagne et diffusion express créées pendant la désactivation (requête déjà partie), puis relance : rien ne revient ; réactivé, les campagnes reviennent, jamais l'express", async () => {
    // Arrêt incomplet : seule la suppression de l'express échoue (les écrans sont « prêts »).
    const [x0] = await b.handle.db.select().from(expressBroadcasts).where(eq(expressBroadcasts.clientId, b.ids.A));
    b.mock.control({ ...DELETE_SCHEDULE, path: `/api/schedule/${x0!.xiboEventId}`, status: 500, times: 10_000 });
    await setClientActive(b.ctx.admin, b.ids.A, false, { data, now: NOW });
    await runAll();
    expect(await stateOf(b.ids.A)).toMatchObject({ kind: "stopFailed", canRetryStop: true });
    // Requêtes du commerçant parties avant la désactivation, arrivées après.
    const { campaign: late } = await createCampaign(b.ctx.a, form(w.mA.id, [w.s3.id], "Tardive"), { data, now: NOW });
    const { broadcast } = await createExpressBroadcast(
      b.ctx.a,
      { mediaId: w.mA.id, screenIds: [w.s3.id], endsAt: later(HOUR) },
      { data, now: NOW },
    );
    b.mock.clearFaults();
    // L'admin relance avant que le worker ne passe sur ces nouvelles demandes.
    expect(await retry()).toEqual({ status: "requested", screens: 2, campaigns: 2, express: 2 });
    await runAll();
    expect(await stateOf(b.ids.A)).toMatchObject({ kind: "stopped" });
    expectNothingOfA();
    for (const id of [x0!.id, broadcast.id]) {
      const [x] = await b.handle.db.select().from(expressBroadcasts).where(eq(expressBroadcasts.id, id));
      expect(x).toMatchObject({ status: "cancelled", xiboEventId: null });
    }
    expect(
      (await b.handle.db.select().from(campaignXiboEvents)).filter((row) => row.campaignId === late.id),
    ).toEqual([]);

    await setClientActive(b.ctx.admin, b.ids.A, true, { data, now: later(HOUR) });
    await runAll();
    expect(campaignEventsOn(w.s1)).toHaveLength(1);
    expect(campaignEventsOn(w.s3)).toHaveLength(1);
    expect(expressEventsOn(w.s1)).toEqual([]);
    expect(expressEventsOn(w.s3)).toEqual([]);
  });
});

describe("T33 QA — écran retiré du client pendant la désactivation", () => {
  it("écran 3 attribué à B après l'arrêt raté : la relance de A ne le touche pas (ni tâche, ni événement)", async () => {
    await failedStop();
    b.mock.clearFaults();
    await unassignScreen(b.ctx.admin, w.s3.id, { data, storageDir: b.deps.config.storageDir });
    await runAll();
    await assignScreen(b.ctx.admin, w.s3.id, b.ids.B, "Caisse B", { data, storageDir: b.deps.config.storageDir });
    await runAll();
    const s3 = await screenRow(w.s3.id);
    expect(s3.clientId).toBe(b.ids.B);
    expect(alwaysOf(s3)).toHaveLength(1);
    const s3Events = JSON.stringify(eventsOn(g(s3)));
    const bJobs = await jobsOf(b.ids.B);

    expect(await retry()).toEqual({ status: "requested", screens: 1, campaigns: 1, express: 1 });
    const retryJobs = (await stopJobsOf(b.ids.A)).filter(
      (j) => j.payload[CLIENT_STATE_AT_KEY] === later(60_000).toISOString(),
    );
    expect(retryJobs.filter((j) => j.payload.screenId === s3.id)).toEqual([]);
    expect(await jobsOf(b.ids.B)).toEqual(bJobs);
    await runAll();
    expect(await stateOf(b.ids.A)).toMatchObject({ kind: "stopped", canRetryStop: false });
    expect(eventsOn(g(w.s1))).toEqual([]);
    expect(JSON.stringify(eventsOn(g(await screenRow(s3.id))))).toBe(s3Events);
    expect(await jobsOf(b.ids.B)).toEqual(bJobs);
  });

  it("écran 3 libéré (plus à personne) après l'arrêt raté : la relance ne le touche pas", async () => {
    await failedStop();
    b.mock.clearFaults();
    await unassignScreen(b.ctx.admin, w.s3.id, { data, storageDir: b.deps.config.storageDir });
    await runAll();
    const s3 = await screenRow(w.s3.id);
    expect(s3.clientId).toBeNull();
    const s3Events = JSON.stringify(eventsOn(g(s3)));
    const before = b.mock.requests().length;

    expect(await retry()).toMatchObject({ status: "requested", screens: 1 });
    await runAll();
    expect(await stateOf(b.ids.A)).toMatchObject({ kind: "stopped" });
    expect(eventsOn(g(w.s1))).toEqual([]);
    expect(JSON.stringify(eventsOn(g(s3)))).toBe(s3Events);
    // Aucune écriture dans Xibo visant le groupe de l'écran 3.
    const writes = b.mock
      .requests()
      .slice(before)
      .filter((r) => r.method !== "GET" && r.path.includes(`/${g(s3)}`));
    expect(writes).toEqual([]);
  });
});

describe("T33 QA — client sans écran", () => {
  async function newClient(name: string) {
    const [c] = await b.handle.db.insert(clients).values({ name }).returning();
    await b.handle.db.insert(restaurants).values({ clientId: c!.id, name });
    return c!.id;
  }

  it("client sans écran désactivé : rien à arrêter, pas de bouton, relance refusée (« pas en échec »), aucune tâche ni audit", async () => {
    const C = await newClient("Fleuriste");
    await setClientActive(b.ctx.admin, C, false, { data, now: NOW });
    expect(await stateOf(C)).toMatchObject({ kind: null, canRetryStop: false });
    const count = (await allJobs()).length;
    expect(await retry(b.ctx.admin, C)).toEqual({ status: "notNeeded" });
    expect((await allJobs()).length).toBe(count);
    expect(await stopRetryAudit()).toEqual([]);
  });

  it("arrêt raté puis écran retiré au client (il n'a plus rien) : après la relance, plus de « Arrêt incomplet » avec un bouton qui ne fait rien", async () => {
    const C = await newClient("Fleuriste");
    // L'écran 3 passe de A à C.
    await unassignScreen(b.ctx.admin, w.s3.id, { data, storageDir: b.deps.config.storageDir });
    await runAll();
    await assignScreen(b.ctx.admin, w.s3.id, C, "Fleurs", { data, storageDir: b.deps.config.storageDir });
    await runAll();
    await failedStop(C);
    b.mock.clearFaults();
    // L'équipe Tevee libère l'écran de C (nettoyage fait dans Xibo).
    await unassignScreen(b.ctx.admin, w.s3.id, { data, storageDir: b.deps.config.storageDir });
    await runAll();
    expect((await screenRow(w.s3.id)).clientId).toBeNull();

    const result = await retry(b.ctx.admin, C);
    await runAll();
    // Rien à refaire (plus d'écran, ni campagne, ni express). Attendu : pas de
    // « Arrêt relancé » sans aucune tâche demandée, et plus de bouton qui, à
    // chaque clic, répond « Arrêt relancé » sans rien changer à la fiche.
    expect(result).not.toEqual({ status: "requested", screens: 0, campaigns: 0, express: 0 });
    expect((await stateOf(C)).canRetryStop).toBe(false);
  });
});

describe("T33 QA — formulaire forgé", () => {
  it("identifiant vide, mal formé, trop long, injecté, pas une chaîne, client inexistant : refus propre (introuvable / invalide), rien demandé", async () => {
    await failedStop();
    b.mock.clearFaults();
    const count = (await allJobs()).length;
    const forged: unknown[] = [
      "",
      " ",
      "x' OR '1'='1",
      "../../admin",
      `${b.ids.A} `,
      `${b.ids.A}\u0000`,
      "a".repeat(5000),
      "00000000-0000-4000-8000-000000000000",
      42,
      null,
      undefined,
      [b.ids.A],
      { id: b.ids.A },
    ];
    for (const id of forged) {
      const error = await retryClientStop(b.ctx.admin, id, { data, now: later(60_000) }).then(
        () => null,
        (e: unknown) => e,
      );
      expect(error, `identifiant ${JSON.stringify(id)?.slice(0, 40)}`).not.toBeNull();
      expect(
        error instanceof NotFoundError || error instanceof ValidationError,
        `identifiant ${JSON.stringify(id)?.slice(0, 40)} : ${String(error)}`,
      ).toBe(true);
    }
    expect((await allJobs()).length).toBe(count);
    expect(await stopRetryAudit()).toEqual([]);
    expect(await stateOf(b.ids.A)).toMatchObject({ kind: "stopFailed", canRetryStop: true });
  });

  it("identifiant d'un AUTRE client dans le formulaire : commerçant de A, commerçant de B, admin dans l'espace de A ou de B → refusés, rien demandé chez personne", async () => {
    breakXibo();
    await setClientActive(b.ctx.admin, b.ids.A, false, { data, now: NOW });
    await setClientActive(b.ctx.admin, b.ids.B, false, { data, now: NOW });
    await runAll();
    b.mock.clearFaults();
    const count = (await allJobs()).length;
    const attempts: [AccessContext, string][] = [
      [b.ctx.a, b.ids.B],
      [b.ctx.b, b.ids.A],
      [{ ...b.ctx.admin, actingAsClientId: b.ids.A }, b.ids.B],
      [{ ...b.ctx.admin, actingAsClientId: b.ids.B }, b.ids.A],
      [{ ...b.ctx.a, restaurantIds: [b.ids.restaurantA] }, b.ids.B],
    ];
    for (const [ctx, target] of attempts) {
      await expect(retry(ctx, target)).rejects.toBeInstanceOf(AccessDeniedError);
    }
    expect((await allJobs()).length).toBe(count);
    expect(await stopRetryAudit()).toEqual([]);
    expect((await stateOf(b.ids.A)).kind).toBe("stopFailed");
    expect((await stateOf(b.ids.B)).kind).toBe("stopFailed");
  });
});

describe("T33 QA — fiche et suivi après relance", () => {
  const screenView = async (id: string) =>
    (await loadAdminScreen(b.ctx.admin, id, NOW, { data, locale: "fr" })).screen.latestJob;

  it("suivi groupé : 2/4 à mi-chemin (jamais les anciennes tâches en échec), puis « Tout est arrêté » ; vue de l'écran : « Arrêt en cours » puis « Diffusion coupée »", async () => {
    await failedStop();
    expect((await screenView(w.s1.id))!.title).toBe("Arrêt en échec (client désactivé)");
    b.mock.clearFaults();
    await retry();
    expect((await screenView(w.s1.id))!).toMatchObject({ kind: "suspend", state: "pending" });
    expect((await screenView(w.s1.id))!.title).toBe("Arrêt en cours (client désactivé)");

    await runNextJob(b.deps, JOB_HANDLERS);
    await runNextJob(b.deps, JOB_HANDLERS);
    const half = await stateOf(b.ids.A);
    expect(half).toMatchObject({ kind: "stopping", canRetryStop: false });
    expect(half.text).toBe("Arrêt en cours sur les écrans (avancement\u00a0: 2/4).");

    await runAll();
    const done = await stateOf(b.ids.A);
    expect(done).toMatchObject({ kind: "stopped", canRetryStop: false });
    expect(done.text).toBe("Tout est arrêté sur les écrans du client\u00a0: liste habituelle, campagnes et diffusion express.");
    for (const s of [w.s1, w.s3]) {
      const v = (await screenView(s.id))!;
      expect(v).toMatchObject({ kind: "suspend", state: "succeeded" });
      expect(v.title).toBe("Diffusion coupée (client désactivé)");
    }
    // Les anciennes tâches en échec restent en échec dans l'historique (pas réécrites).
    const old = (await stopJobsOf(b.ids.A)).filter((j) => j.payload[CLIENT_STATE_AT_KEY] === NOW.toISOString());
    expect(old).toHaveLength(4);
    expect(old.every((j) => j.status === "failed")).toBe(true);
  });

  it("ancien arrêt en partie réussi (seule l'express a échoué) : la relance redemande tout, sans doublon à l'écran", async () => {
    // Seule la suppression de l'événement express échoue.
    const [x] = await b.handle.db.select().from(expressBroadcasts).where(eq(expressBroadcasts.clientId, b.ids.A));
    b.mock.control({ type: "http", path: `/api/schedule/${x!.xiboEventId}`, method: "DELETE", status: 500, times: 10_000 });
    await setClientActive(b.ctx.admin, b.ids.A, false, { data, now: NOW });
    await runAll();
    const st = await stateOf(b.ids.A);
    expect(st).toMatchObject({ kind: "stopFailed", canRetryStop: true });
    expect(st.text).toMatch(/en échec\u00a0: 1\/4/);
    expect(alwaysOf(w.s1)).toEqual([]);
    expect(expressEventsOn(w.s1)).toHaveLength(1);

    b.mock.clearFaults();
    expect(await retry()).toEqual({ status: "requested", screens: 2, campaigns: 1, express: 1 });
    await runAll();
    expect(await stateOf(b.ids.A)).toMatchObject({ kind: "stopped" });
    expectNothingOfA();
    expect((await jobsOf(b.ids.A)).filter((j) => ["pending", "waiting", "running"].includes(j.status))).toEqual([]);
  });
});
