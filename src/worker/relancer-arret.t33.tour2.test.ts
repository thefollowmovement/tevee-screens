// T33 (tour 2) : « Relancer l'arrêt » quand un écran n'appartient plus au
// client (libéré ou passé à un autre client) après un arrêt raté : sa tâche en
// échec ne compte plus, mais un écran ENCORE au client qui diffuse garde
// « Arrêt incomplet ». Relance qui ne demanderait aucune tâche : refus, rien
// écrit. Xibo simulé.
import { eq, inArray } from "drizzle-orm";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { nextId } from "../../mock-xibo/state";
import {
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
  auditLog,
  campaignXiboEvents,
  campaigns,
  clients,
  expressBroadcasts,
  jobs,
  media,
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

/**
 * A : 2 écrans ; campagne en cours et diffusion express sur l'écran 1 seulement
 * (l'écran 3 peut ainsi être libéré puis donné à B) ; B : 1 écran, 1 campagne.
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
const retry = (ctx: AccessContext = b.ctx.admin, clientId = b.ids.A, now = later(60_000)) =>
  retryClientStop(ctx, clientId, { data, now });

/** A désactivé pendant une panne de Xibo : « Arrêt incomplet ». */
async function failedStop(clientId = b.ids.A) {
  breakXibo();
  await setClientActive(b.ctx.admin, clientId, false, { data, now: NOW });
  await runAll();
  expect((await stateOf(clientId)).kind).toBe("stopFailed");
}

describe("T33 — écran qui n'appartient plus au client après un arrêt raté", () => {
  const stopRetryAudit = async () =>
    (await b.handle.db.select().from(auditLog)).filter((l) => l.action === "client.stop_retry");
  const allJobs = async () => b.handle.db.select().from(jobs);
  const storage = () => ({ data, storageDir: b.deps.config.storageDir });

  it("seul l'écran 3 a échoué, puis il passe à B : A « Tout est arrêté », pas de bouton, relance refusée sans rien écrire ; suivi et tâches de B intacts", async () => {
    // B a déjà un suivi (désactivé puis réactivé, sans panne) : « remis ».
    await setClientActive(b.ctx.admin, b.ids.B, false, { data, now: NOW });
    await runAll();
    await setClientActive(b.ctx.admin, b.ids.B, true, { data, now: later(1000) });
    await runAll();
    expect(await stateOf(b.ids.B, true)).toMatchObject({ kind: "resumed" });

    // Seul le retrait de la liste habituelle de l'écran 3 échoue.
    const always3 = alwaysOf(w.s3)[0]!;
    b.mock.control({
      type: "http",
      path: `/api/schedule/${always3.eventId}`,
      method: "DELETE",
      status: 500,
      times: 1000,
    });
    await setClientActive(b.ctx.admin, b.ids.A, false, { data, now: later(2000) });
    await runAll();
    const failed = await stateOf(b.ids.A);
    expect(failed).toMatchObject({ kind: "stopFailed", canRetryStop: true });
    expect(failed.text).toMatch(/en échec\u00a0: 1\/4/);
    expect(eventsOn(g(w.s1))).toEqual([]);

    // Xibo revient ; l'équipe Tevee libère l'écran 3 puis le donne à B.
    b.mock.clearFaults();
    await unassignScreen(b.ctx.admin, w.s3.id, storage());
    await runAll();
    await assignScreen(b.ctx.admin, w.s3.id, b.ids.B, "Caisse B", storage());
    await runAll();
    expect((await screenRow(w.s3.id)).clientId).toBe(b.ids.B);
    const bState = await stateOf(b.ids.B, true);
    const bJobs = await jobsOf(b.ids.B);

    // A : la tâche ratée de l'écran 3 ne compte plus ; tout le reste est arrêté.
    const done = await stateOf(b.ids.A);
    expect(done).toMatchObject({ kind: "stopped", canRetryStop: false, active: false });
    expect(done.text).toBe("Tout est arrêté sur les écrans du client\u00a0: liste habituelle, campagnes et diffusion express.");
    const count = (await allJobs()).length;
    expect(await retry(b.ctx.admin, b.ids.A, later(HOUR))).toEqual({ status: "notNeeded" });
    expect((await allJobs()).length).toBe(count);
    expect(await stopRetryAudit()).toEqual([]);

    // B : suivi, tâches et diffusion sur l'écran 3 inchangés.
    expect(await stateOf(b.ids.B, true)).toEqual(bState);
    expect(await jobsOf(b.ids.B)).toEqual(bJobs);
    expect(alwaysOf(await screenRow(w.s3.id))).toHaveLength(1);
  });

  it("isolation : l'écran 3 libéré, mais l'écran 1 (encore à A) garde sa diffusion → jamais « Tout est arrêté », bouton toujours là", async () => {
    await failedStop();
    b.mock.clearFaults();
    await unassignScreen(b.ctx.admin, w.s3.id, storage());
    await runAll();
    expect((await screenRow(w.s3.id)).clientId).toBeNull();
    expect(alwaysOf(w.s1)).toHaveLength(1);

    const st = await stateOf(b.ids.A);
    // Écran 1, campagne, express : encore en échec ; seul l'écran 3 ne compte plus.
    expect(st).toMatchObject({ kind: "stopFailed", canRetryStop: true });
    expect(st.text).toMatch(/en échec\u00a0: 3\/4/);

    expect(await retry()).toEqual({ status: "requested", screens: 1, campaigns: 1, express: 1 });
    await runAll();
    expect(await stateOf(b.ids.A)).toMatchObject({ kind: "stopped", canRetryStop: false });
    expect(eventsOn(g(w.s1))).toEqual([]);
  });

  it("des tâches en échec, mais plus rien à arrêter chez le client : refus « plus rien à arrêter », aucune tâche, aucun audit, suivi inchangé", async () => {
    await failedStop();
    b.mock.clearFaults();
    // Situation rare, construite à la main : les tâches ratées visent une
    // campagne et une express qui n'existent plus, et le client n'a plus d'écran.
    const stop = (await jobsOf(b.ids.A)).filter((j) => j.payload[CLIENT_STATE_KEY] === "inactive");
    const at = stop[0]!.payload[CLIENT_STATE_AT_KEY];
    await b.handle.db.delete(jobs).where(eq(jobs.clientId, b.ids.A));
    await b.handle.db.insert(jobs).values({
      clientId: b.ids.A,
      type: "sync_campaign",
      status: "failed",
      error: "Service indisponible.",
      payload: { campaignId: "00000000-0000-4000-8000-000000000001", [CLIENT_STATE_KEY]: "inactive", [CLIENT_STATE_AT_KEY]: at },
    });
    await b.handle.db.update(screens).set({ clientId: null }).where(eq(screens.clientId, b.ids.A));
    const aCampaigns = await b.handle.db.select().from(campaigns).where(eq(campaigns.clientId, b.ids.A));
    await b.handle.db.delete(campaignXiboEvents).where(
      inArray(
        campaignXiboEvents.campaignId,
        aCampaigns.map((c) => c.id),
      ),
    );
    await b.handle.db.update(campaigns).set({ status: "paused" }).where(eq(campaigns.clientId, b.ids.A));
    await b.handle.db
      .update(expressBroadcasts)
      .set({ xiboEventId: null })
      .where(eq(expressBroadcasts.clientId, b.ids.A));
    const before = await stateOf(b.ids.A);
    expect(before.kind).toBe("stopFailed");
    const jobsBefore = await allJobs();

    expect(await retry()).toEqual({ status: "nothingLeft" });
    expect(await allJobs()).toEqual(jobsBefore);
    expect(await stopRetryAudit()).toEqual([]);
    // Pas de nouveau suivi : la fiche ne change pas.
    expect(await stateOf(b.ids.A)).toEqual(before);
    expect(await clientActive(b.ids.A)).toBe(false);
  });
});
