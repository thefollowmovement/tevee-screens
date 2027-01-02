// T20 — QA indépendante, tour 2 : média « en cours de conversion » dans Xibo,
// contre le Xibo simulé. Cas limites sur les corrections du tour 2 et sur la
// campagne / la publication : campagne remise en route pendant l'attente,
// refus « pending conversion » alors que la lecture dit « prêt », design déjà
// créé jamais recréé, relecture en panne après un refus (attente si le refus
// parle de conversion, erreur d'origine sinon), isolation entre clients sur
// la campagne et la publication.
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { nextId } from "../../mock-xibo/state";
import { createDataAccess, type DataAccess } from "@/server/auth";
import { listCampaignRows } from "@/server/campaigns/overview";
import { createCampaign, deleteCampaign, pauseCampaign, resumeCampaign, updateCampaign } from "@/server/campaigns/service";
import { CAMPAIGN_MESSAGES } from "@/server/campaigns/sync-messages";
import { jobs, media, screens } from "@/server/db/schema";
import { translate } from "@/i18n";
import { addScreenItem, getPublicationState, requestPublish } from "@/server/publish";
import { PUBLISH_WAITING_MEDIA } from "@/server/publish/state";
import { assignScreen } from "@/server/screens/assignment";
import { XiboUnavailableError } from "@/server/xibo";
import { campaignObjectPrefix } from "./jobs/campaign";
import { JOB_HANDLERS } from "./jobs/handlers";
import { MEDIA_CONVERSION_KEY } from "./jobs/media-ready";
import { runNextJob, type JobHandlers } from "./jobs/runner";
import { closeSharedDatabase, createBench, type Bench } from "./test-utils";

let b: Bench;
let data: DataAccess;
let frozen: Date | null = null;
beforeEach(async () => {
  b = await createBench({ jobRetryBaseMs: 0 });
  data = createDataAccess(b.handle.db);
  frozen = null;
  const realNow = b.deps.now;
  b.deps.now = () => frozen ?? realNow();
});
afterEach(async () => {
  vi.restoreAllMocks();
  await b?.close();
});
afterAll(closeSharedDatabase);

const MIN = 60_000;
const T0 = new Date("2026-12-02T09:00:00Z");
const JARGON = /xibo|widget|playlist|layout|http|\b[1-5]\d\d\b|token|displaygroup|conversion/i;
const handlers: JobHandlers = JOB_HANDLERS;

const clockAt = (at: Date | number) => {
  frozen = new Date(at);
};
const job = async (id: string) => (await b.handle.db.select().from(jobs).where(eq(jobs.id, id)))[0]!;
/**
 * Mises en page qui diffusent ce média. T22 : depuis le plein écran, une
 * mise en page diffuse une playlist dédiée (`type=playlist`) qui contient le
 * média et lui seul ; avant, le média directement (`type=media`).
 */
const layoutsOfMedia = (xiboMediaId: number | null) =>
  [...b.mock.state.layouts.values()].filter((l) => {
    if (l.sourceType === "media") return l.sourceId === xiboMediaId;
    const widgets = [...b.mock.state.widgets.values()].filter((w) => w.playlistId === l.sourceId);
    return widgets.length === 1 && widgets[0]!.mediaIds.length === 1 && widgets[0]!.mediaIds[0] === xiboMediaId;
  });
const fullscreenCalls = () => b.mock.requests().filter((r) => r.method === "POST" && r.path === "/api/layout/fullscreen");
const campaignLayouts = (campaignId: string) =>
  [...b.mock.state.layouts.values()].filter((l) => l.layout.startsWith(campaignObjectPrefix(campaignId)));
const release = (xiboMediaId: number | null, released = 1) =>
  b.mock.control({ type: "mediaReleased", mediaId: xiboMediaId!, released });
const refuse = (method: string, path: string, message: string, times = 1, status = 422) =>
  b.mock.control({
    type: "http",
    method,
    path,
    status,
    contentType: "application/json",
    body: JSON.stringify({ error: { message, code: status, data: [] } }),
    times,
  });

async function runAll(maxRuns = 30) {
  for (let i = 0; i < maxRuns; i++) if (!(await runNextJob(b.deps, handlers))) return;
}

async function prepare(screenId: string, clientId: string, name: string) {
  await b.handle.db.update(screens).set({ clientId: null }).where(eq(screens.id, screenId));
  const { job: j } = await assignScreen(b.ctx.admin, screenId, clientId, name, { data, storageDir: b.deps.config.storageDir });
  await runAll();
  expect((await job(j.id)).status).toBe("succeeded");
  return (await b.handle.db.select().from(screens).where(eq(screens.id, screenId)))[0]!;
}

async function makeMedia(name: string, released: number, clientId = b.ids.A) {
  const s = b.mock.state;
  const xiboMediaId = nextId(s, "media");
  s.media.set(xiboMediaId, {
    mediaId: xiboMediaId,
    name: `tevee-media-${name}`,
    mediaType: "image",
    storedAs: `${xiboMediaId}.jpg`,
    fileName: name,
    fileSize: 10,
    duration: 10,
    retired: 0,
    folderId: 1,
    tags: null,
    contentType: "image/jpeg",
    bytes: new Uint8Array([1]),
    released,
  });
  const [m] = await b.handle.db
    .insert(media)
    .values({ clientId, name, type: "image", sizeBytes: 10, mimeType: "image/jpeg", xiboMediaId })
    .returning();
  return m!;
}

/** La relecture `GET /library` tombe en panne juste après un appel donné (les autres lectures passent). */
function libraryDownRightAfter(method: string, path: string) {
  const original = b.deps.xibo.listMedia.bind(b.deps.xibo);
  const failures: number[] = [];
  vi.spyOn(b.deps.xibo, "listMedia").mockImplementation(async (filter) => {
    const last = b.mock.requests().at(-1);
    if (last && last.method === method && (path.endsWith("*") ? last.path.startsWith(path.slice(0, -1)) : last.path === path)) {
      failures.push(filter?.mediaId ?? -1);
      throw new XiboUnavailableError("Xibo injoignable", { operation: "GET /library" });
    }
    return original(filter);
  });
  return failures;
}

const base = {
  name: "Midi",
  frequency: "daily",
  allDay: true,
  startDate: "2026-12-02",
  endDate: "2026-12-31",
  mode: "replace",
} as const;

const rowOf = async (ctx = b.ctx.a, locale: "fr" | "en" = "fr") =>
  (await listCampaignRows(ctx, T0, { data, library: [], locale }))[0];

// ---------------------------------------------------------------------------
describe("T20 QA2 — campagne remise en route pendant l'attente", () => {
  it("pause puis reprise avant le passage suivant : la note revient (FR/EN), même tâche, même heure de début, puis mise à jour dès que prêt", async () => {
    const s1 = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    const fresh = await makeMedia("neuf.jpg", 0);
    clockAt(T0);
    const eventsBefore = b.mock.state.events.size;
    const { campaign, job: j } = await createCampaign(b.ctx.a, { ...base, mediaIds: [fresh.id], screenIds: [s1.id] }, { data, now: T0 });
    await runAll();
    expect((await job(j.id)).status).toBe("waiting");

    await pauseCampaign(b.ctx.a, campaign.id, { data });
    expect((await rowOf())!.sync).toEqual({ kind: "running" });
    const resumed = await resumeCampaign(b.ctx.a, campaign.id, { data, now: b.deps.now() });
    expect(resumed.job.id).toBe(j.id);
    for (const locale of ["fr", "en"] as const) {
      const row = await rowOf(b.ctx.a, locale);
      expect(row!.sync).toEqual({ kind: "running", note: translate(locale, "campaignSync.mediaPreparing") });
      expect((row!.sync as { note: string }).note).not.toMatch(JARGON);
    }

    // Passage suivant : toujours en préparation, attente comptée depuis T0 (pas remise à zéro), aucun essai consommé.
    clockAt(T0.getTime() + 30_000);
    await runAll();
    const w = await job(j.id);
    expect(w.status).toBe("waiting");
    expect(w.attempts).toBe(0);
    expect(w.payload[MEDIA_CONVERSION_KEY]).toEqual({ [String(fresh.xiboMediaId)]: T0.toISOString() });
    expect(b.mock.state.events.size).toBe(eventsBefore);

    release(fresh.xiboMediaId);
    clockAt(T0.getTime() + 2 * MIN);
    await runAll();
    expect((await job(j.id)).status).toBe("succeeded");
    expect(b.mock.state.events.size).toBeGreaterThan(eventsBefore);
    expect(layoutsOfMedia(fresh.xiboMediaId)).toHaveLength(1);
    expect((await rowOf())!.sync).toBeNull();
  });

  it("pause appliquée pendant l'attente, puis reprise : nouvelle tâche qui attend (note visible) puis met les écrans à jour", async () => {
    const s1 = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    const fresh = await makeMedia("neuf.jpg", 0);
    clockAt(T0);
    const eventsBefore = b.mock.state.events.size;
    const { campaign, job: j } = await createCampaign(b.ctx.a, { ...base, mediaIds: [fresh.id], screenIds: [s1.id] }, { data, now: T0 });
    await runAll();
    await pauseCampaign(b.ctx.a, campaign.id, { data });
    clockAt(T0.getTime() + 30_000);
    await runAll();
    expect((await job(j.id)).status).toBe("succeeded");

    clockAt(T0.getTime() + 5 * MIN);
    const { job: j2 } = await resumeCampaign(b.ctx.a, campaign.id, { data, now: b.deps.now() });
    expect(j2.id).not.toBe(j.id);
    await runAll();
    const w = await job(j2.id);
    expect(w.status).toBe("waiting");
    expect(w.error).toBe(CAMPAIGN_MESSAGES.mediaPreparing);
    // Nouvelle tâche : sa propre heure de début (la limite ne tombe pas à cause de l'attente d'avant).
    expect(w.payload[MEDIA_CONVERSION_KEY]).toEqual({ [String(fresh.xiboMediaId)]: new Date(T0.getTime() + 5 * MIN).toISOString() });
    expect((await rowOf())!.sync).toEqual({ kind: "running", note: translate("fr", "campaignSync.mediaPreparing") });
    expect(b.mock.state.events.size).toBe(eventsBefore);

    release(fresh.xiboMediaId);
    clockAt(T0.getTime() + 6 * MIN);
    await runAll();
    expect((await job(j2.id)).status).toBe("succeeded");
    expect(b.mock.state.events.size).toBeGreaterThan(eventsBefore);
    expect(layoutsOfMedia(fresh.xiboMediaId)).toHaveLength(1);
  });

  it("design en conversion remplacé par un design prêt pendant l'attente : la tâche repart avec le nouveau design, sans attendre l'ancien", async () => {
    const s1 = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    const fresh = await makeMedia("neuf.jpg", 0);
    const ready = await makeMedia("pret.jpg", 1);
    clockAt(T0);
    const eventsBefore = b.mock.state.events.size;
    const { campaign, job: j } = await createCampaign(b.ctx.a, { ...base, mediaIds: [fresh.id], screenIds: [s1.id] }, { data, now: T0 });
    await runAll();
    expect((await job(j.id)).status).toBe("waiting");
    const updated = await updateCampaign(b.ctx.a, campaign.id, { ...base, mediaIds: [ready.id], screenIds: [s1.id] }, { data, now: T0 });
    expect(updated.job.id).toBe(j.id);
    clockAt(T0.getTime() + 30_000);
    await runAll();
    expect((await job(j.id)).status).toBe("succeeded");
    expect(layoutsOfMedia(fresh.xiboMediaId)).toHaveLength(0);
    expect(layoutsOfMedia(ready.xiboMediaId)).toHaveLength(1);
    expect(b.mock.state.events.size).toBeGreaterThan(eventsBefore);
    expect((await rowOf())!.sync).toBeNull();
  });

  it("suppression demandée puis la page relue en anglais : jamais la note « design en préparation »", async () => {
    const s1 = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    const fresh = await makeMedia("neuf.jpg", 0);
    clockAt(T0);
    const { campaign } = await createCampaign(b.ctx.a, { ...base, mediaIds: [fresh.id], screenIds: [s1.id] }, { data, now: T0 });
    await runAll();
    await pauseCampaign(b.ctx.a, campaign.id, { data });
    await resumeCampaign(b.ctx.a, campaign.id, { data, now: b.deps.now() });
    await deleteCampaign(b.ctx.a, campaign.id, { data });
    const row = await rowOf(b.ctx.a, "en");
    expect(row!.deleting).toBe(true);
    expect(row!.sync).toEqual({ kind: "running" });
  });
});

// ---------------------------------------------------------------------------
describe("T20 QA2 — campagne : refus « pending conversion » et designs déjà créés", () => {
  it("refus « pending conversion » à la création de la mise en page alors que la lecture dit « prêt » : attente avec note, puis une seule mise en page", async () => {
    const s1 = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    const m = await makeMedia("promo.jpg", 1);
    clockAt(T0);
    refuse("POST", "/api/layout/fullscreen", "tevee-media-promo.jpg is pending conversion");
    const { campaign, job: j } = await createCampaign(b.ctx.a, { ...base, mediaIds: [m.id], screenIds: [s1.id] }, { data, now: T0 });
    await runAll();
    const w = await job(j.id);
    expect(w.status).toBe("waiting");
    expect(w.error).toBe(CAMPAIGN_MESSAGES.mediaPreparing);
    expect(w.attempts).toBe(0);
    expect(w.resultUncertain).toBe(false);
    expect((await rowOf())!.sync).toEqual({ kind: "running", note: translate("fr", "campaignSync.mediaPreparing") });

    clockAt(T0.getTime() + 30_000);
    await runAll();
    expect((await job(j.id)).status).toBe("succeeded");
    expect(campaignLayouts(campaign.id)).toHaveLength(1);
    expect(layoutsOfMedia(m.xiboMediaId)).toHaveLength(1);
  });

  it("trois designs, refus « pending conversion » à la publication du 2e : les designs déjà créés ne sont jamais recréés", async () => {
    const s1 = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    const d1 = await makeMedia("d1.jpg", 1);
    const d2 = await makeMedia("d2.jpg", 1);
    const d3 = await makeMedia("d3.jpg", 1);
    clockAt(T0);
    const calls0 = fullscreenCalls().length;
    // 1re publication (design 1) passe, 2e (design 2) refusée.
    let publishes = 0;
    const originalPublish = b.deps.xibo.publishLayout.bind(b.deps.xibo);
    vi.spyOn(b.deps.xibo, "publishLayout").mockImplementation(async (...args: Parameters<typeof originalPublish>) => {
      publishes += 1;
      if (publishes === 2) refuse("PUT", "/api/layout/publish/*", "There is an error with this Layout: tevee-media-d2.jpg is pending conversion");
      return originalPublish(...args);
    });
    const { campaign, job: j } = await createCampaign(
      b.ctx.a,
      { ...base, mediaIds: [d1.id, d2.id, d3.id], screenIds: [s1.id] },
      { data, now: T0 },
    );
    await runAll();
    expect((await job(j.id)).status).toBe("waiting");
    expect(fullscreenCalls().length - calls0).toBe(2);

    clockAt(T0.getTime() + 30_000);
    await runAll();
    expect((await job(j.id)).status).toBe("succeeded");
    // Seul le 3e design a été créé au nouvel essai.
    expect(fullscreenCalls().length - calls0).toBe(3);
    for (const d of [d1, d2, d3]) {
      expect(layoutsOfMedia(d.xiboMediaId)).toHaveLength(1);
      expect(layoutsOfMedia(d.xiboMediaId)[0]!.publishedStatusId).toBe(1);
    }
    expect(campaignLayouts(campaign.id)).toHaveLength(3);
  });

  it("design en conversion en 2e position : pendant 3 passages d'attente, le 1er design n'est créé qu'une fois", async () => {
    const s1 = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    const ready = await makeMedia("pret.jpg", 1);
    const fresh = await makeMedia("neuf.jpg", 0);
    clockAt(T0);
    const calls0 = fullscreenCalls().length;
    const { job: j } = await createCampaign(b.ctx.a, { ...base, mediaIds: [ready.id, fresh.id], screenIds: [s1.id] }, { data, now: T0 });
    await runAll();
    for (const at of [20_000, 40_000, 60_000]) {
      clockAt(T0.getTime() + at);
      await runAll();
      expect((await job(j.id)).status).toBe("waiting");
    }
    expect(fullscreenCalls().length - calls0).toBe(1);
    release(fresh.xiboMediaId);
    clockAt(T0.getTime() + 2 * MIN);
    await runAll();
    expect((await job(j.id)).status).toBe("succeeded");
    expect(fullscreenCalls().length - calls0).toBe(2);
  });
});

// ---------------------------------------------------------------------------
describe("T20 QA2 — relecture du média en panne juste après un refus", () => {
  it("campagne : refus « pending conversion » puis relecture impossible → attente (pas d'échec)", async () => {
    const s1 = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    const m = await makeMedia("promo.jpg", 1);
    clockAt(T0);
    refuse("POST", "/api/layout/fullscreen", "tevee-media-promo.jpg is pending conversion");
    const failures = libraryDownRightAfter("POST", "/api/layout/fullscreen");
    const { job: j } = await createCampaign(b.ctx.a, { ...base, mediaIds: [m.id], screenIds: [s1.id] }, { data, now: T0 });
    await runAll(1);
    expect(failures).toEqual([m.xiboMediaId]);
    const w = await job(j.id);
    expect(w.status).toBe("waiting");
    expect(w.error).toBe(CAMPAIGN_MESSAGES.mediaPreparing);
    expect(w.attempts).toBe(0);
  });

  it("campagne : autre refus puis relecture impossible → l'erreur d'origine (échec clair, jamais « en préparation »)", async () => {
    const s1 = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    const m = await makeMedia("promo.jpg", 1);
    clockAt(T0);
    refuse("POST", "/api/layout/fullscreen", "Invalid backgroundColor", 1000);
    const failures = libraryDownRightAfter("POST", "/api/layout/fullscreen");
    const { job: j } = await createCampaign(b.ctx.a, { ...base, mediaIds: [m.id], screenIds: [s1.id] }, { data, now: T0 });
    await runAll(1);
    expect(failures).toEqual([m.xiboMediaId]);
    const first = await job(j.id);
    expect(first.status).not.toBe("waiting");
    expect(first.error).not.toBe(CAMPAIGN_MESSAGES.mediaPreparing);
    expect(first.payload[MEDIA_CONVERSION_KEY]).toBeUndefined();
    // Une erreur réseau aurait été « temporaire » (nouvel essai) ; le refus d'origine est définitif.
    expect(first.status).toBe("failed");
    expect(first.error).toBe(CAMPAIGN_MESSAGES.failed);
    for (const locale of ["fr", "en"] as const) {
      const row = await rowOf(b.ctx.a, locale);
      expect(row!.sync).toEqual({ kind: "failed", message: translate(locale, "campaignSync.failed") });
    }
  });

  it("publication : autre refus à l'ajout puis relecture impossible → la publication échoue sur le refus d'origine, sans attendre", async () => {
    const s1 = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    const m = await makeMedia("promo.jpg", 1);
    await addScreenItem(b.ctx.a, s1.id, { mediaId: m.id }, data);
    refuse("POST", "/api/playlist/library/assign/*", "Invalid duration", 1000);
    const failures = libraryDownRightAfter("POST", "/api/playlist/library/assign/*");
    clockAt(T0);
    const { job: j } = await requestPublish(b.ctx.a, s1.id, data);
    await runAll(1);
    expect(failures).toEqual([m.xiboMediaId]);
    const r = await job(j.id);
    expect(r.status).toBe("failed");
    expect(r.error).not.toBe(PUBLISH_WAITING_MEDIA);
    expect(r.payload[MEDIA_CONVERSION_KEY]).toBeUndefined();
  });

  it("publication : refus « pending conversion » à l'ajout puis relecture impossible → attente", async () => {
    const s1 = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    const m = await makeMedia("promo.jpg", 1);
    await addScreenItem(b.ctx.a, s1.id, { mediaId: m.id }, data);
    refuse("POST", "/api/playlist/library/assign/*", "tevee-media-promo.jpg is pending conversion");
    const failures = libraryDownRightAfter("POST", "/api/playlist/library/assign/*");
    clockAt(T0);
    const { job: j } = await requestPublish(b.ctx.a, s1.id, data);
    await runAll(1);
    expect(failures).toEqual([m.xiboMediaId]);
    const w = await job(j.id);
    expect(w.status).toBe("waiting");
    expect(w.error).toBe(PUBLISH_WAITING_MEDIA);
    expect(w.attempts).toBe(0);
  });
});

// ---------------------------------------------------------------------------
describe("T20 QA2 — isolation entre clients (campagne et publication)", () => {
  it("campagne de A en attente : B ne la voit pas, ne peut ni la reprendre ni la supprimer ; une tâche forgée par B ne lit ni n'écrit rien", async () => {
    const s1 = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    await prepare(b.ids.screen2, b.ids.B, "Comptoir");
    const mA = await makeMedia("promo-a.jpg", 0, b.ids.A);
    clockAt(T0);
    const spy = vi.spyOn(b.deps.xibo, "listMedia");
    const { campaign, job: j } = await createCampaign(b.ctx.a, { ...base, mediaIds: [mA.id], screenIds: [s1.id] }, { data, now: T0 });
    await runAll();
    expect((await job(j.id)).status).toBe("waiting");
    expect(spy.mock.calls.map(([f]) => f?.mediaId)).toEqual([mA.xiboMediaId]);

    expect(await listCampaignRows(b.ctx.b, T0, { data, library: [] })).toEqual([]);
    await expect(data.jobs.get(b.ctx.b, j.id)).rejects.toThrow();
    await expect(resumeCampaign(b.ctx.b, campaign.id, { data, now: b.deps.now() })).rejects.toThrow();
    await expect(pauseCampaign(b.ctx.b, campaign.id, { data })).rejects.toThrow();
    await expect(deleteCampaign(b.ctx.b, campaign.id, { data })).rejects.toThrow();
    // Rien n'a été accroché à la tâche de A par B.
    const payloadBefore = (await job(j.id)).payload;

    spy.mockClear();
    const eventsBefore = b.mock.state.events.size;
    const layoutsBefore = b.mock.state.layouts.size;
    const [forged] = await b.handle.db
      .insert(jobs)
      .values({ type: "sync_campaign", clientId: b.ids.B, createdByRole: "client", payload: { campaignId: campaign.id, syncRequests: 0 } })
      .returning();
    await runNextJob(b.deps, handlers);
    const f = await job(forged!.id);
    expect(f.status === "succeeded" || f.status === "failed").toBe(true);
    expect(spy.mock.calls.map(([x]) => x?.mediaId)).not.toContain(mA.xiboMediaId);
    expect(f.payload[MEDIA_CONVERSION_KEY]).toBeUndefined();
    expect(b.mock.state.events.size).toBe(eventsBefore);
    expect(b.mock.state.layouts.size).toBe(layoutsBefore);
    expect((await job(j.id)).payload).toEqual(payloadBefore);
    expect((await job(j.id)).status).toBe("waiting");
  });

  it("publication de A en attente : B ne voit pas l'état ni le message, ne peut pas publier l'écran de A ; une tâche forgée par B n'écrit rien", async () => {
    const s1 = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    const s2 = await prepare(b.ids.screen2, b.ids.B, "Comptoir");
    const mA = await makeMedia("promo-a.jpg", 0, b.ids.A);
    await addScreenItem(b.ctx.a, s1.id, { mediaId: mA.id }, data);
    const widgetsOfS1 = () => [...b.mock.state.widgets.values()].filter((w) => w.playlistId === s1.xiboPlaylistId);
    const widgetsBefore = widgetsOfS1().length;

    // Tâche « publish » forgée par B sur l'écran de A (une seule tâche active par écran : avant celle de A).
    const spy = vi.spyOn(b.deps.xibo, "listMedia");
    const [forged] = await b.handle.db
      .insert(jobs)
      .values({ type: "publish", clientId: b.ids.B, createdByRole: "client", payload: { screenId: s1.id, publishRequests: 0 } })
      .returning();
    clockAt(T0);
    await runNextJob(b.deps, handlers);
    const f = await job(forged!.id);
    expect(f.status).toBe("failed");
    expect(f.error).not.toBe(PUBLISH_WAITING_MEDIA);
    expect(f.payload[MEDIA_CONVERSION_KEY]).toBeUndefined();
    expect(spy.mock.calls.map(([x]) => x?.mediaId)).not.toContain(mA.xiboMediaId);
    expect(widgetsOfS1()).toHaveLength(widgetsBefore);

    const { job: j } = await requestPublish(b.ctx.a, s1.id, data);
    await runAll(1);
    expect((await job(j.id)).status).toBe("waiting");
    expect((await getPublicationState(b.ctx.a, s1.id, data)).messageRef).toEqual({ key: "publication.waitingMedia" });

    await expect(getPublicationState(b.ctx.b, s1.id, data)).rejects.toThrow();
    await expect(requestPublish(b.ctx.b, s1.id, data)).rejects.toThrow();
    await expect(addScreenItem(b.ctx.b, s1.id, { mediaId: mA.id }, data)).rejects.toThrow();
    await expect(data.jobs.get(b.ctx.b, j.id)).rejects.toThrow();
    expect((await getPublicationState(b.ctx.b, s2.id, data)).messageRef).not.toEqual({ key: "publication.waitingMedia" });
    // B qui publie son propre écran n'est pas bloqué par l'attente de A.
    const { job: jB } = await requestPublish(b.ctx.b, s2.id, data);
    await runAll(3);
    // (Écran simulé hors ligne : la tâche de B attend son téléchargement, mais l'envoi est fait.)
    const rB = await job(jB.id);
    expect(rB.steps.find((x) => x.key === "sent")?.status).toBe("succeeded");
    expect(rB.error).not.toBe(PUBLISH_WAITING_MEDIA);
    expect(rB.payload[MEDIA_CONVERSION_KEY]).toBeUndefined();
    expect((await job(j.id)).status).toBe("waiting");

    // La tâche de A publie dès que son média est prêt.
    release(mA.xiboMediaId);
    clockAt(T0.getTime() + MIN);
    await runAll(3);
    // (Horloge figée au lendemain : l'écran simulé paraît hors ligne, la tâche attend son téléchargement.)
    const rA = await job(j.id);
    expect(rA.steps.find((x) => x.key === "sent")?.status).toBe("succeeded");
    expect(rA.error).not.toBe(PUBLISH_WAITING_MEDIA);
    expect(widgetsOfS1().map((w) => w.mediaIds[0])).toEqual([mA.xiboMediaId]);
    expect(widgetsOfS1()).toHaveLength(widgetsBefore + 1);
  });
});
