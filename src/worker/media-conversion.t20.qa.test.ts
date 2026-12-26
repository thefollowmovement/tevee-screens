// T20 — QA indépendante : cas limites du média « en cours de conversion »
// dans Xibo, contre le Xibo simulé (diffusion express, campagne, publication
// d'écran) : annulation / fin / suppression pendant l'attente, média qui passe
// « trop grand », frontière des 15 min, panne de lecture, worker redémarré,
// réponse perdue, plusieurs médias, deux clients, valeurs bizarres de `released`,
// et parcours de bout en bout (envoi réel d'un fichier puis diffusion express).
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { nextId } from "../../mock-xibo/state";
import { createDataAccess, type DataAccess } from "@/server/auth";
import { listCampaignRows } from "@/server/campaigns/overview";
import { createCampaign, deleteCampaign, pauseCampaign } from "@/server/campaigns/service";
import { CAMPAIGN_MESSAGES } from "@/server/campaigns/sync-messages";
import { alerts, expressBroadcasts, jobs, media, screens } from "@/server/db/schema";
import { expressOverview } from "@/server/express/overview";
import { EXPRESS_MESSAGES } from "@/server/express/rules";
import { cancelExpressBroadcast, createExpressBroadcast } from "@/server/express/service";
import { translate } from "@/i18n";
import { importMedia } from "@/server/media";
import { MAGIC } from "@/server/media/test-samples";
import { NO_MEDIA_TOOLS } from "@/server/media/tools";
import { addScreenItem, getPublicationState, removeScreenItem, requestPublish } from "@/server/publish";
import { PUBLISH_WAITING_MEDIA } from "@/server/publish/state";
import { assignScreen } from "@/server/screens/assignment";
import { mediaReleaseState } from "@/server/xibo";
import { campaignObjectPrefix } from "./jobs/campaign";
import { expressLayoutName, scheduleExpressCleanups } from "./jobs/express";
import { JOB_HANDLERS } from "./jobs/handlers";
import { createUploadMediaHandler } from "./jobs/media";
import { MEDIA_CONVERSION_KEY } from "./jobs/media-ready";
import { runNextJob, type JobHandlers } from "./jobs/runner";
import { imageDeTest } from "@/server/xibo/test-utils";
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
const HOUR = 60 * MIN;
const JARGON = /xibo|widget|playlist|layout|http|\b[1-5]\d\d\b|token|displaygroup|conversion/i;
const T0 = new Date("2026-12-02T09:00:00Z");

const handlers: JobHandlers = { ...JOB_HANDLERS, upload_media: createUploadMediaHandler({ tools: async () => NO_MEDIA_TOOLS }) };
const clockAt = (at: Date | number) => {
  frozen = new Date(at);
};
const job = async (id: string) => (await b.handle.db.select().from(jobs).where(eq(jobs.id, id)))[0]!;
const broadcastRow = async (id: string) =>
  (await b.handle.db.select().from(expressBroadcasts).where(eq(expressBroadcasts.id, id)))[0]!;
const layoutsNamed = (name: string) => [...b.mock.state.layouts.values()].filter((l) => l.layout === name);
/**
 * Mises en page qui diffusent ce média. T22 : depuis le plein écran, une
 * mise en page diffuse une playlist dédiée (`type=playlist`) qui contient le
 * média et lui seul ; avant, le média directement (`type=media`).
 */
/** T22 : média diffusé par une mise en page (playlist dédiée qui ne contient que lui, ou média direct d'avant T22). */
const mediaOfLayout = (l: { sourceType: string; sourceId: number }) => {
  if (l.sourceType === "media") return l.sourceId;
  const widgets = [...b.mock.state.widgets.values()].filter((w) => w.playlistId === l.sourceId);
  return widgets.length === 1 && widgets[0]!.mediaIds.length === 1 ? widgets[0]!.mediaIds[0] : undefined;
};
const layoutsOfMedia = (xiboMediaId: number | null) =>
  [...b.mock.state.layouts.values()].filter((l) => {
    if (l.sourceType === "media") return l.sourceId === xiboMediaId;
    const widgets = [...b.mock.state.widgets.values()].filter((w) => w.playlistId === l.sourceId);
    return widgets.length === 1 && widgets[0]!.mediaIds.length === 1 && widgets[0]!.mediaIds[0] === xiboMediaId;
  });
const fullscreenCalls = (from = 0) =>
  b.mock
    .requests()
    .slice(from)
    .filter((r) => r.method === "POST" && r.path === "/api/layout/fullscreen");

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

const release = (xiboMediaId: number | null, released = 1) =>
  b.mock.control({ type: "mediaReleased", mediaId: xiboMediaId!, released });

const jobAlerts = async () => (await b.handle.db.select().from(alerts)).filter((a) => a.type === "job_failed");

// ---------------------------------------------------------------------------
describe("T20 QA — diffusion express : événements pendant l'attente", () => {
  let s1: typeof screens.$inferSelect;
  beforeEach(async () => {
    s1 = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
  });
  const launch = (mediaId: string, now = T0, endsAt = new Date(now.getTime() + HOUR), ctx = b.ctx.a, screenId = s1.id) => {
    clockAt(now);
    return createExpressBroadcast(ctx, { mediaId, screenIds: [screenId], endsAt }, { data, now });
  };

  it("annulée pendant l'attente : « Arrêt en cours » puis « Annulée », rien n'est jamais créé dans Xibo", async () => {
    const m = await makeMedia("promo.jpg", 0);
    const before = b.mock.requests().length;
    const eventsBefore = b.mock.state.events.size;
    const { broadcast, job: j } = await launch(m.id);
    await runAll();
    expect((await job(j.id)).status).toBe("waiting");

    clockAt(T0.getTime() + 5_000);
    await cancelExpressBroadcast(b.ctx.a, broadcast.id, { data, now: new Date(T0.getTime() + 5_000) });
    // Avant le prochain passage : jamais « en préparation » ni un échec.
    const pendingView = (await expressOverview(b.ctx.a, { data, now: new Date(T0.getTime() + 5_000) })).recent.find(
      (v) => v.id === broadcast.id,
    );
    const anyView =
      pendingView ??
      (await expressOverview(b.ctx.a, { data, now: new Date(T0.getTime() + 5_000) })).current.find((v) => v.id === broadcast.id);
    expect(anyView?.status).not.toBe("failed");
    expect(anyView?.status).not.toBe("preparing");

    // Le média finit sa conversion entre-temps : l'annulation l'emporte, rien n'est lancé.
    release(m.xiboMediaId);
    clockAt(T0.getTime() + 30_000);
    await runAll();
    expect((await job(j.id)).status).toBe("succeeded");
    expect((await broadcastRow(broadcast.id)).status).toBe("cancelled");
    expect((await broadcastRow(broadcast.id)).xiboEventId).toBeNull();
    expect(fullscreenCalls(before)).toEqual([]);
    expect(layoutsNamed(expressLayoutName(broadcast.id))).toEqual([]);
    expect(b.mock.state.events.size).toBe(eventsBefore);
    const all = await expressOverview(b.ctx.a, { data, now: new Date(T0.getTime() + 30_000) });
    const view = [...all.current, ...all.upcoming, ...all.recent].find((v) => v.id === broadcast.id)!;
    expect(view.status).toBe("cancelled");
    expect(view.message).toBeNull();
    // Ajout du tour 2 (relecteur) : aucune tâche de retrait de plus.
    expect(await scheduleExpressCleanups(b.deps)).toBe(0);
  });

  it("fin de la diffusion passée pendant l'attente : « Terminée » sans rien dans Xibo, jamais « N'a pas pu être lancée »", async () => {
    const m = await makeMedia("promo.jpg", 0);
    const before = b.mock.requests().length;
    const { broadcast, job: j } = await launch(m.id, T0, new Date(T0.getTime() + 10 * MIN));
    await runAll();
    expect((await job(j.id)).status).toBe("waiting");

    // La fin passe : la boucle du worker ne crée pas de 2e tâche (une tâche attend déjà).
    clockAt(T0.getTime() + 10 * MIN + 1);
    expect(await scheduleExpressCleanups(b.deps)).toBe(0);
    await runAll();
    const done = await job(j.id);
    expect(done.status).toBe("succeeded");
    expect((await broadcastRow(broadcast.id)).status).toBe("ended");
    expect(fullscreenCalls(before)).toEqual([]);
    expect(layoutsNamed(expressLayoutName(broadcast.id))).toEqual([]);
    expect(await jobAlerts()).toEqual([]);
    const all = await expressOverview(b.ctx.a, { data, now: new Date(T0.getTime() + 10 * MIN + 1) });
    const view = [...all.current, ...all.upcoming, ...all.recent].find((v) => v.id === broadcast.id)!;
    expect(view.status).toBe("ended");
    expect(view.message).toBeNull();
    // Ajout du tour 2 (relecteur) : aucune tâche de retrait en double, ni maintenant ni ensuite.
    expect(await scheduleExpressCleanups(b.deps)).toBe(0);
    const syncJobs = (await b.handle.db.select().from(jobs).where(eq(jobs.type, "sync_express"))).filter(
      (x) => x.payload.broadcastId === broadcast.id,
    );
    expect(syncJobs.map((x) => x.id)).toEqual([j.id]);
  });

  it("le média passe « trop grand » pendant l'attente : échec immédiat au passage suivant, message clair, rien laissé dans Xibo", async () => {
    const m = await makeMedia("promo.jpg", 0);
    const { broadcast, job: j } = await launch(m.id);
    await runAll();
    expect((await job(j.id)).status).toBe("waiting");
    release(m.xiboMediaId, 2);
    clockAt(T0.getTime() + 30_000);
    await runAll();
    const failed = await job(j.id);
    expect(failed.status).toBe("failed");
    expect(failed.error).toBe(EXPRESS_MESSAGES.mediaTooLarge);
    expect(failed.resultUncertain).toBe(false);
    expect((await broadcastRow(broadcast.id)).status).toBe("failed");
    // Retrait après échec : une seule tâche, rien à retirer.
    expect(await scheduleExpressCleanups(b.deps)).toBe(1);
    await runAll();
    expect(await scheduleExpressCleanups(b.deps)).toBe(0);
    expect(layoutsNamed(expressLayoutName(broadcast.id))).toEqual([]);
    expect(layoutsOfMedia(m.xiboMediaId)).toEqual([]);
    for (const locale of ["fr", "en"] as const) {
      const view = (await expressOverview(b.ctx.a, { data, now: new Date(T0.getTime() + 30_000), locale })).recent.find(
        (v) => v.id === broadcast.id,
      )!;
      expect(view.status).toBe("failed");
      expect(view.message).toBe(translate(locale, "expressSync.mediaTooLarge"));
      expect(view.message).not.toMatch(JARGON);
    }
  });

  it("frontière des 15 min : à 15 min moins 1 ms encore en attente (dernier essai prévu pile à la limite), à 15 min échec ; aucune alerte avant", async () => {
    const m = await makeMedia("promo.jpg", 0);
    const { broadcast, job: j } = await launch(m.id);
    await runAll();
    const limit = T0.getTime() + b.deps.config.mediaConversionWaitMs;
    expect(b.deps.config.mediaConversionWaitMs).toBe(15 * MIN);

    clockAt(limit - 1);
    await runAll();
    const still = await job(j.id);
    expect(still.status).toBe("waiting");
    expect(still.attempts).toBe(0);
    expect(still.runAfter!.getTime()).toBe(limit);
    expect(await jobAlerts()).toEqual([]);
    expect((await broadcastRow(broadcast.id)).status).toBe("pending");

    clockAt(limit);
    await runAll();
    const failed = await job(j.id);
    expect(failed.status).toBe("failed");
    expect(failed.error).toBe(EXPRESS_MESSAGES.mediaPreparingTimeout);
    expect((await broadcastRow(broadcast.id)).status).toBe("failed");
    // L'équipe Tevee est prévenue (le message le promet au commerçant).
    expect(await jobAlerts()).toHaveLength(1);
  });

  it("lecture GET /library en panne (réseau) pendant l'attente : pas d'échec définitif, heure de début gardée, puis lancement", async () => {
    const m = await makeMedia("promo.jpg", 0);
    const { broadcast, job: j } = await launch(m.id);
    await runAll();
    expect((await job(j.id)).status).toBe("waiting");

    b.mock.control({ type: "http", method: "GET", path: "/api/library", network: true, times: 1 });
    clockAt(T0.getTime() + 30_000);
    await runNextJob(b.deps, handlers);
    const afterFault = await job(j.id);
    expect(afterFault.status).not.toBe("failed");
    expect(afterFault.payload[MEDIA_CONVERSION_KEY]).toEqual({ [String(m.xiboMediaId)]: T0.toISOString() });
    // Toujours « en préparation » côté commerçant, jamais « N'a pas pu être lancée ».
    const view = (await expressOverview(b.ctx.a, { data, now: new Date(T0.getTime() + 30_000) })).current.find(
      (v) => v.id === broadcast.id,
    )!;
    expect(view.status).toBe("preparing");
    expect((await broadcastRow(broadcast.id)).status).toBe("pending");

    release(m.xiboMediaId);
    clockAt(T0.getTime() + 2 * MIN);
    await runAll();
    expect((await job(j.id)).status).toBe("succeeded");
    expect((await broadcastRow(broadcast.id)).status).toBe("active");
    expect(layoutsNamed(expressLayoutName(broadcast.id))).toHaveLength(1);
  });

  it("worker arrêté en pleine tâche pendant l'attente : la reprise garde l'heure de début (échec à T0 + 15 min, pas plus tard)", async () => {
    const m = await makeMedia("promo.jpg", 0);
    const { broadcast, job: j } = await launch(m.id);
    await runAll();
    expect((await job(j.id)).status).toBe("waiting");

    // À T0 + 1 min, un worker prend la tâche puis s'arrête net (bail expiré, tâche restée « en cours »).
    clockAt(T0.getTime() + MIN);
    await b.handle.db
      .update(jobs)
      .set({ status: "running", runAfter: new Date(T0.getTime() + MIN + 1_000) })
      .where(eq(jobs.id, j.id));
    clockAt(T0.getTime() + 2 * MIN);
    await runNextJob(b.deps, handlers);
    const resumed = await job(j.id);
    expect(resumed.status).toBe("waiting");
    expect(resumed.payload[MEDIA_CONVERSION_KEY]).toEqual({ [String(m.xiboMediaId)]: T0.toISOString() });
    expect(resumed.resultUncertain).toBe(false);

    clockAt(T0.getTime() + 15 * MIN);
    await runAll();
    expect((await job(j.id)).status).toBe("failed");
    expect((await job(j.id)).error).toBe(EXPRESS_MESSAGES.mediaPreparingTimeout);
    expect((await broadcastRow(broadcast.id)).status).toBe("failed");
  });

  it("heure de début illisible dans la tâche (valeur abîmée) : repart de maintenant, pas d'erreur interne", async () => {
    const m = await makeMedia("promo.jpg", 0);
    const { job: j } = await launch(m.id);
    await b.handle.db
      .update(jobs)
      .set({ payload: { ...(await job(j.id)).payload, [MEDIA_CONVERSION_KEY]: { [String(m.xiboMediaId)]: "pas une date" } } })
      .where(eq(jobs.id, j.id));
    await runAll();
    const w = await job(j.id);
    expect(w.status).toBe("waiting");
    expect(w.payload[MEDIA_CONVERSION_KEY]).toEqual({ [String(m.xiboMediaId)]: T0.toISOString() });

    await b.handle.db
      .update(jobs)
      .set({ payload: { ...(await job(j.id)).payload, [MEDIA_CONVERSION_KEY]: [1, 2] } })
      .where(eq(jobs.id, j.id));
    clockAt(T0.getTime() + 30_000);
    await runAll();
    const w2 = await job(j.id);
    expect(w2.status).toBe("waiting");
    expect(w2.payload[MEDIA_CONVERSION_KEY]).toEqual({ [String(m.xiboMediaId)]: new Date(T0.getTime() + 30_000).toISOString() });
  });

  // DÉFAUT CONNU, ANTÉRIEUR À T20 (docs/decisions.md T09b / T10a / T13a : « réponse perdue
  // de POST /layout/fullscreen avant le renommage → layout orphelin au nom du média »).
  // CORRIGÉ PAR T22 : le layout est retrouvé par le rapport d'utilisation de la playlist
  // dédiée, plus par son nom : `it.fails` devient `it` (docs/decisions.md, section T22).
  it("réponse perdue de POST /layout/fullscreen juste après la fin de la conversion : une seule mise en page dans Xibo", async () => {
    const m = await makeMedia("promo.jpg", 0);
    const { broadcast, job: j } = await launch(m.id);
    await runAll();
    expect((await job(j.id)).status).toBe("waiting");

    release(m.xiboMediaId);
    b.mock.control({ type: "http", method: "POST", path: "/api/layout/fullscreen", network: true, afterHandler: true, times: 1 });
    clockAt(T0.getTime() + 30_000);
    await runAll();
    expect((await job(j.id)).status).toBe("succeeded");
    expect((await broadcastRow(broadcast.id)).status).toBe("active");
    expect(layoutsNamed(expressLayoutName(broadcast.id))).toHaveLength(1);
    // Aucune mise en page en trop (orpheline au nom du média) : 1 seule pour ce média.
    expect(layoutsOfMedia(m.xiboMediaId)).toHaveLength(1);
  });

  it("réponse perdue de la publication de la mise en page (PUT /layout/publish) juste après la conversion : pas de doublon", async () => {
    const m = await makeMedia("promo.jpg", 0);
    const { broadcast, job: j } = await launch(m.id);
    await runAll();
    release(m.xiboMediaId);
    b.mock.control({ type: "http", method: "PUT", path: "/api/layout/publish/*", network: true, afterHandler: true, times: 1 });
    clockAt(T0.getTime() + 30_000);
    await runAll();
    expect((await job(j.id)).status).toBe("succeeded");
    expect((await broadcastRow(broadcast.id)).status).toBe("active");
    expect(layoutsOfMedia(m.xiboMediaId)).toHaveLength(1);
    expect([...b.mock.state.events.values()].filter((e) => e.campaignId === layoutsOfMedia(m.xiboMediaId)[0]!.campaignId)).toHaveLength(
      1,
    );
  });

  it("refus « pending conversion » à la publication de la mise en page (créée juste avant) : attente, puis publication sans 2e mise en page", async () => {
    const m = await makeMedia("promo.jpg", 1);
    const { broadcast, job: j } = await launch(m.id);
    b.mock.control({
      type: "http",
      method: "PUT",
      path: "/api/layout/publish/*",
      status: 422,
      contentType: "application/json",
      body: JSON.stringify({ error: { message: "There is an error with this Layout: tevee-media-promo.jpg is pending conversion", code: 422, data: [] } }),
      times: 1,
    });
    await runAll();
    const w = await job(j.id);
    expect(w.status).toBe("waiting");
    expect(w.error).toBe(EXPRESS_MESSAGES.mediaPreparing);
    expect(w.attempts).toBe(0);
    clockAt(T0.getTime() + 30_000);
    await runAll();
    expect((await job(j.id)).status).toBe("succeeded");
    expect((await broadcastRow(broadcast.id)).status).toBe("active");
    expect(layoutsOfMedia(m.xiboMediaId)).toHaveLength(1);
    expect(layoutsOfMedia(m.xiboMediaId)[0]!.publishedStatusId).toBe(1);
  });

  it("refus 400 (et non 422) avec le texte anglais d'origine : aussi traité comme temporaire", async () => {
    const m = await makeMedia("promo.jpg", 1);
    const { job: j } = await launch(m.id);
    b.mock.control({
      type: "http",
      method: "POST",
      path: "/api/layout/fullscreen",
      status: 400,
      contentType: "application/json",
      body: JSON.stringify({ error: { message: "Il y a un problème avec cette mise en page : tevee-media-promo.jpg is pending conversion", code: 400, data: [] } }),
      times: 1,
    });
    await runAll();
    expect((await job(j.id)).status).toBe("waiting");
    expect((await job(j.id)).resultUncertain).toBe(false);
  });

  it("refus « pending conversion » répété au-delà de 15 min (lecture toujours « prêt ») : échec clair, pas de boucle sans fin", async () => {
    const m = await makeMedia("promo.jpg", 1);
    const { job: j } = await launch(m.id);
    b.mock.control({
      type: "http",
      method: "POST",
      path: "/api/layout/fullscreen",
      status: 422,
      contentType: "application/json",
      body: JSON.stringify({ error: { message: "x is pending conversion", code: 422, data: [] } }),
      times: 1000,
    });
    await runAll();
    expect((await job(j.id)).status).toBe("waiting");
    clockAt(T0.getTime() + 15 * MIN);
    await runAll();
    expect((await job(j.id)).status).toBe("failed");
    expect((await job(j.id)).error).toBe(EXPRESS_MESSAGES.mediaPreparingTimeout);
  });
});

// ---------------------------------------------------------------------------
describe("T20 QA — campagne", () => {
  const base = {
    name: "Midi",
    frequency: "daily",
    allDay: true,
    startDate: "2026-12-02",
    endDate: "2026-12-31",
    mode: "replace",
  } as const;
  const campaignLayouts = (campaignId: string) =>
    [...b.mock.state.layouts.values()].filter((l) => l.layout.startsWith(campaignObjectPrefix(campaignId)));

  it("plusieurs designs dont un seul en conversion : rien n'est programmé pendant l'attente, puis une seule mise en page par design", async () => {
    const s1 = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    const ready = await makeMedia("pret.jpg", 1);
    const fresh = await makeMedia("neuf.jpg", 0);
    const ready2 = await makeMedia("pret2.jpg", 1);
    clockAt(T0);
    const eventsBefore = b.mock.state.events.size;
    const { campaign, job: j } = await createCampaign(
      b.ctx.a,
      { ...base, mediaIds: [ready.id, fresh.id, ready2.id], screenIds: [s1.id] },
      { data, now: T0 },
    );
    await runAll();
    expect((await job(j.id)).status).toBe("waiting");
    expect(b.mock.state.events.size).toBe(eventsBefore);
    expect([...b.mock.state.campaigns.values()].filter((c) => !c.isLayoutSpecific)).toHaveLength(0);

    // Deux passages d'attente de plus : toujours pas de doublon pour le design déjà prêt.
    for (const at of [30_000, 60_000]) {
      clockAt(T0.getTime() + at);
      await runAll();
    }
    expect(layoutsOfMedia(ready.xiboMediaId)).toHaveLength(1);

    release(fresh.xiboMediaId);
    clockAt(T0.getTime() + 2 * MIN);
    await runAll();
    expect((await job(j.id)).status).toBe("succeeded");
    const layouts = campaignLayouts(campaign.id);
    expect(layouts).toHaveLength(3);
    expect(layouts.map(mediaOfLayout).sort()).toEqual([ready.xiboMediaId, fresh.xiboMediaId, ready2.xiboMediaId].sort());
    for (const id of [ready, fresh, ready2]) expect(layoutsOfMedia(id.xiboMediaId)).toHaveLength(1);
    expect(b.mock.state.events.size).toBeGreaterThan(eventsBefore);
  });

  it("campagne supprimée pendant l'attente : tout ce qui a été préparé est retiré de Xibo, la ligne disparaît", async () => {
    const s1 = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    const ready = await makeMedia("pret.jpg", 1);
    const fresh = await makeMedia("neuf.jpg", 0);
    clockAt(T0);
    const { campaign, job: j } = await createCampaign(b.ctx.a, { ...base, mediaIds: [ready.id, fresh.id], screenIds: [s1.id] }, { data, now: T0 });
    await runAll();
    expect((await job(j.id)).status).toBe("waiting");
    expect(campaignLayouts(campaign.id)).toHaveLength(1);

    await deleteCampaign(b.ctx.a, campaign.id, { data });
    clockAt(T0.getTime() + 30_000);
    await runAll();
    expect((await job(j.id)).status).toBe("succeeded");
    expect(campaignLayouts(campaign.id)).toEqual([]);
    expect(await listCampaignRows(b.ctx.a, T0, { data, library: [] })).toEqual([]);
  });

  // Défaut corrigé au tour 2 : la note d'attente « vos écrans seront mis à jour dès qu'il est
  // prêt » n'est plus montrée pour une campagne en suppression ou en pause.
  it("campagne supprimée pendant l'attente, avant le passage suivant : jamais « vos écrans seront mis à jour dès qu'il est prêt »", async () => {
    const s1 = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    const fresh = await makeMedia("neuf.jpg", 0);
    clockAt(T0);
    const { campaign, job: j } = await createCampaign(b.ctx.a, { ...base, mediaIds: [fresh.id], screenIds: [s1.id] }, { data, now: T0 });
    await runAll();
    expect((await job(j.id)).status).toBe("waiting");
    await deleteCampaign(b.ctx.a, campaign.id, { data });
    const [row] = await listCampaignRows(b.ctx.a, T0, { data, library: [] });
    expect(row!.deleting).toBe(true);
    // Ce qu'affiche la page (src/app/(client)/campagnes/page.tsx, SyncNote).
    expect(row!.sync).toEqual({ kind: "running" });
  });

  // Même correction pour une mise en pause pendant l'attente.
  it("campagne mise en pause pendant l'attente, avant le passage suivant : pas de note « design en préparation »", async () => {
    const s1 = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    const fresh = await makeMedia("neuf.jpg", 0);
    clockAt(T0);
    const { campaign, job: j } = await createCampaign(b.ctx.a, { ...base, mediaIds: [fresh.id], screenIds: [s1.id] }, { data, now: T0 });
    await runAll();
    expect((await job(j.id)).status).toBe("waiting");
    await pauseCampaign(b.ctx.a, campaign.id, { data });
    const [row] = await listCampaignRows(b.ctx.a, T0, { data, library: [] });
    expect(row!.sync).toEqual({ kind: "running" });
    // Une fois la tâche repassée : plus rien en cours, la pause est faite.
    clockAt(T0.getTime() + 30_000);
    await runAll();
    expect((await job(j.id)).status).toBe("succeeded");
  });

  it("campagne mise en pause pendant l'attente : la tâche suivante fait la pause sans attendre le design", async () => {
    const s1 = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    const fresh = await makeMedia("neuf.jpg", 0);
    clockAt(T0);
    const { campaign, job: j } = await createCampaign(b.ctx.a, { ...base, mediaIds: [fresh.id], screenIds: [s1.id] }, { data, now: T0 });
    await runAll();
    await pauseCampaign(b.ctx.a, campaign.id, { data });
    clockAt(T0.getTime() + 30_000);
    await runAll();
    expect((await job(j.id)).status).toBe("succeeded");
    const [row] = await listCampaignRows(b.ctx.a, T0, { data, library: [] });
    expect(row!.sync).toBeNull();
  });

  it("design qui passe « trop grand » pendant l'attente : échec clair (FR/EN), sans jargon", async () => {
    const s1 = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    const fresh = await makeMedia("neuf.jpg", 0);
    clockAt(T0);
    const { job: j } = await createCampaign(b.ctx.a, { ...base, mediaIds: [fresh.id], screenIds: [s1.id] }, { data, now: T0 });
    await runAll();
    expect((await job(j.id)).status).toBe("waiting");
    release(fresh.xiboMediaId, 2);
    clockAt(T0.getTime() + 30_000);
    await runAll();
    expect((await job(j.id)).status).toBe("failed");
    expect((await job(j.id)).error).toBe(CAMPAIGN_MESSAGES.mediaTooLarge);
    for (const locale of ["fr", "en"] as const) {
      const [row] = await listCampaignRows(b.ctx.a, T0, { data, library: [], locale });
      expect(row!.sync).toEqual({ kind: "failed", message: translate(locale, "campaignSync.mediaTooLarge") });
      expect((row!.sync as { message: string }).message).not.toMatch(JARGON);
    }
  });

  it("deux designs en conversion : chaque design a sa propre heure de début (limite comptée par design)", async () => {
    const s1 = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    const a = await makeMedia("a.jpg", 0);
    const c = await makeMedia("c.jpg", 0);
    clockAt(T0);
    const { job: j } = await createCampaign(b.ctx.a, { ...base, mediaIds: [a.id, c.id], screenIds: [s1.id] }, { data, now: T0 });
    await runAll();
    expect((await job(j.id)).payload[MEDIA_CONVERSION_KEY]).toEqual({ [String(a.xiboMediaId)]: T0.toISOString() });
    release(a.xiboMediaId);
    clockAt(T0.getTime() + 10 * MIN);
    await runAll();
    const w = await job(j.id);
    expect(w.status).toBe("waiting");
    expect(w.payload[MEDIA_CONVERSION_KEY]).toEqual({
      [String(a.xiboMediaId)]: T0.toISOString(),
      [String(c.xiboMediaId)]: new Date(T0.getTime() + 10 * MIN).toISOString(),
    });
  });
});

// ---------------------------------------------------------------------------
describe("T20 QA — publication d'un écran", () => {
  it("média retiré de la liste pendant l'attente puis « Publier » : la publication repart sans lui et réussit", async () => {
    const s1 = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    const ready = await makeMedia("pret.jpg", 1);
    const fresh = await makeMedia("neuf.jpg", 0);
    await addScreenItem(b.ctx.a, s1.id, { mediaId: ready.id }, data);
    const item = await addScreenItem(b.ctx.a, s1.id, { mediaId: fresh.id }, data);
    const t0 = new Date();
    clockAt(t0);
    const { job: j } = await requestPublish(b.ctx.a, s1.id, data);
    await runAll(1);
    expect((await job(j.id)).status).toBe("waiting");
    expect((await job(j.id)).error).toBe(PUBLISH_WAITING_MEDIA);

    await removeScreenItem(b.ctx.a, item.id, data);
    await requestPublish(b.ctx.a, s1.id, data);
    clockAt(t0.getTime() + 30_000);
    for (let i = 0; i < 10; i++) {
      const all = await b.handle.db.select().from(jobs).where(eq(jobs.type, "publish"));
      if (all.every((x) => x.status === "succeeded" || x.status === "failed")) break;
      await runNextJob(b.deps, handlers);
    }
    const all = await b.handle.db.select().from(jobs).where(eq(jobs.type, "publish"));
    expect(all.map((x) => x.status)).not.toContain("failed");
    expect(
      [...b.mock.state.widgets.values()].filter((w) => w.playlistId === s1.xiboPlaylistId).map((w) => w.mediaIds[0]),
    ).toEqual([ready.xiboMediaId]);
  });

  it("refus « pending conversion » à l'ajout dans la liste (lecture « prêt ») : attente, puis un seul ajout", async () => {
    const s1 = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    const m = await makeMedia("promo.jpg", 1);
    await addScreenItem(b.ctx.a, s1.id, { mediaId: m.id }, data);
    b.mock.control({
      type: "http",
      method: "POST",
      path: "/api/playlist/library/assign/*",
      status: 422,
      contentType: "application/json",
      body: JSON.stringify({ error: { message: "tevee-media-promo.jpg is pending conversion", code: 422, data: [] } }),
      times: 1,
    });
    const t0 = new Date();
    clockAt(t0);
    const { job: j } = await requestPublish(b.ctx.a, s1.id, data);
    await runAll(1);
    expect((await job(j.id)).status).toBe("waiting");
    expect((await getPublicationState(b.ctx.a, s1.id, data)).messageRef).toEqual({ key: "publication.waitingMedia" });
    clockAt(t0.getTime() + MIN);
    for (let i = 0; i < 10 && (await job(j.id)).status !== "succeeded"; i++) await runNextJob(b.deps, handlers);
    expect((await job(j.id)).status).toBe("succeeded");
    expect([...b.mock.state.widgets.values()].filter((w) => w.playlistId === s1.xiboPlaylistId)).toHaveLength(1);
  });
});

// ---------------------------------------------------------------------------
describe("T20 QA — deux clients en même temps", () => {
  it("chacun attend son propre média ; prêt chez A ne débloque pas B ; aucune fuite de message ni de lecture", async () => {
    const s1 = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    const s2 = await prepare(b.ids.screen2, b.ids.B, "Comptoir");
    const mA = await makeMedia("promo-a.jpg", 0, b.ids.A);
    const mB = await makeMedia("promo-b.jpg", 0, b.ids.B);
    clockAt(T0);
    const spy = vi.spyOn(b.deps.xibo, "listMedia");
    const a = await createExpressBroadcast(b.ctx.a, { mediaId: mA.id, screenIds: [s1.id], endsAt: new Date(T0.getTime() + HOUR) }, { data, now: T0 });
    const bb = await createExpressBroadcast(b.ctx.b, { mediaId: mB.id, screenIds: [s2.id], endsAt: new Date(T0.getTime() + HOUR) }, { data, now: T0 });
    await runAll();
    expect((await job(a.job.id)).payload[MEDIA_CONVERSION_KEY]).toEqual({ [String(mA.xiboMediaId)]: T0.toISOString() });
    expect((await job(bb.job.id)).payload[MEDIA_CONVERSION_KEY]).toEqual({ [String(mB.xiboMediaId)]: T0.toISOString() });
    expect(new Set(spy.mock.calls.map(([f]) => f?.mediaId))).toEqual(new Set([mA.xiboMediaId, mB.xiboMediaId]));

    // B ne peut pas lancer une diffusion avec le média de A (même en conversion).
    await expect(
      createExpressBroadcast(b.ctx.b, { mediaId: mA.id, screenIds: [s2.id], endsAt: new Date(T0.getTime() + HOUR) }, { data, now: T0 }),
    ).rejects.toThrow();

    release(mA.xiboMediaId);
    clockAt(T0.getTime() + 30_000);
    await runAll();
    expect((await job(a.job.id)).status).toBe("succeeded");
    expect((await job(bb.job.id)).status).toBe("waiting");
    expect((await broadcastRow(a.broadcast.id)).status).toBe("active");
    expect((await broadcastRow(bb.broadcast.id)).status).toBe("pending");

    const viewA = await expressOverview(b.ctx.a, { data, now: new Date(T0.getTime() + 30_000) });
    const viewB = await expressOverview(b.ctx.b, { data, now: new Date(T0.getTime() + 30_000) });
    const idsA = [...viewA.current, ...viewA.upcoming, ...viewA.recent].map((v) => v.id);
    const idsB = [...viewB.current, ...viewB.upcoming, ...viewB.recent].map((v) => v.id);
    expect(idsA).toEqual([a.broadcast.id]);
    expect(idsB).toEqual([bb.broadcast.id]);
    expect(viewB.current[0]!.message).toBe(translate("fr", "expressSync.mediaPreparing"));
    expect(viewA.current[0]!.message).toBeNull();
    await expect(data.jobs.get(b.ctx.a, bb.job.id)).rejects.toThrow();
    await expect(data.jobs.get(b.ctx.b, a.job.id)).rejects.toThrow();
  });
});

// ---------------------------------------------------------------------------
describe("T20 QA — valeurs bizarres de `released`", () => {
  it.each([
    [null, "ready"],
    ["abc", "ready"],
    [3, "ready"],
    [-1, "ready"],
    ["-1", "ready"],
    [" 2 ", "tooLarge"],
    ["0", "converting"],
    [Number.NaN, "ready"],
    [1.5, "ready"],
  ] as const)("released = %j → %s (jamais d'exception)", (released, expected) => {
    expect(mediaReleaseState({ released: released as number | string | null })).toBe(expected);
  });

  it.each([null, "abc", 3, -1])("GET /library renvoie released = %j : la diffusion part sans attendre (Xibo décide)", async (released) => {
    const s1 = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    const m = await makeMedia("promo.jpg", 1);
    b.mock.control({
      type: "http",
      method: "GET",
      path: "/api/library",
      status: 200,
      contentType: "application/json",
      body: JSON.stringify([{ mediaId: m.xiboMediaId, name: "tevee-media-promo.jpg", mediaType: "image", duration: 10, released }]),
      times: 1,
    });
    clockAt(T0);
    const { broadcast, job: j } = await createExpressBroadcast(
      b.ctx.a,
      { mediaId: m.id, screenIds: [s1.id], endsAt: new Date(T0.getTime() + HOUR) },
      { data, now: T0 },
    );
    await runAll();
    expect((await job(j.id)).status).toBe("succeeded");
    expect((await broadcastRow(broadcast.id)).status).toBe("active");
  });

  it("GET /library renvoie un autre média que celui demandé (filtre ignoré) : on ne lit pas son état", async () => {
    const s1 = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    const m = await makeMedia("promo.jpg", 1);
    b.mock.control({
      type: "http",
      method: "GET",
      path: "/api/library",
      status: 200,
      contentType: "application/json",
      body: JSON.stringify([{ mediaId: 999_999, name: "autre", mediaType: "image", duration: 10, released: 0 }]),
      times: 1,
    });
    clockAt(T0);
    const { job: j } = await createExpressBroadcast(
      b.ctx.a,
      { mediaId: m.id, screenIds: [s1.id], endsAt: new Date(T0.getTime() + HOUR) },
      { data, now: T0 },
    );
    await runAll();
    expect((await job(j.id)).status).toBe("succeeded");
  });
});

// ---------------------------------------------------------------------------
describe("T20 QA — Xibo simulé", () => {
  it("le réglage de conversion est effacé par reset ; releaseAfterMs rend le média prêt tout seul", async () => {
    b.mock.control({ type: "mediaConversion", ms: 60_000 });
    b.mock.reset();
    const { mediaId } = await b.xibo.uploadMedia({ file: imageDeTest(), fileName: "x.png", name: "x" });
    expect((await b.xibo.listMedia({ mediaId }))[0]?.released).toBe(1);

    b.mock.control({ type: "mediaReleased", mediaId, released: 0, releaseAfterMs: 50 });
    expect((await b.xibo.listMedia({ mediaId }))[0]?.released).toBe(0);
    await new Promise((r) => setTimeout(r, 80));
    expect((await b.xibo.listMedia({ mediaId }))[0]?.released).toBe(1);
  });

  it("refus « trop grand » à la publication d'une mise en page existante ; rien n'est publié", async () => {
    const { mediaId } = await b.xibo.uploadMedia({ file: imageDeTest(), fileName: "y.png", name: "tevee-media-y" });
    const layout = await b.xibo.createFullscreenLayout({ id: mediaId, type: "media" });
    b.mock.control({ type: "mediaReleased", mediaId, released: 2 });
    await expect(b.xibo.publishLayout(layout.layoutId)).rejects.toThrow(/is too large/);
    expect(b.mock.state.layouts.get(layout.layoutId)!.publishedStatusId).toBe(2);
  });

  it("valeurs de contrôle invalides refusées (released 3, mediaId absent)", () => {
    expect(() => b.mock.control({ type: "mediaReleased", mediaId: 1, released: 3 } as never)).toThrow();
    expect(() => b.mock.control({ type: "mediaConversion", ms: Number.NaN })).toThrow();
  });
});

// ---------------------------------------------------------------------------
describe("T20 QA — parcours de bout en bout : envoi d'une image puis diffusion express immédiate", () => {
  it("vrai envoi (tâche upload_media) avec conversion simulée : « en préparation », puis « en cours », une seule mise en page", async () => {
    const s1 = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    b.mock.control({ type: "mediaConversion", ms: 60 * 60_000 });
    const { media: m, job: upload } = await importMedia(
      b.ctx.a,
      { fileName: "Promo.png", buffer: MAGIC.png() },
      { data, storageDir: b.deps.config.storageDir, tools: async () => NO_MEDIA_TOOLS },
    );
    await runAll();
    expect((await job(upload.id)).status).toBe("succeeded");
    const saved = (await b.handle.db.select().from(media).where(eq(media.id, m.id)))[0]!;
    expect(saved.xiboMediaId).not.toBeNull();
    expect(b.mock.state.media.get(saved.xiboMediaId!)!.released).toBe(0);

    clockAt(T0);
    const { broadcast, job: j } = await createExpressBroadcast(
      b.ctx.a,
      { mediaId: m.id, screenIds: [s1.id], endsAt: new Date(T0.getTime() + HOUR) },
      { data, now: T0 },
    );
    await runAll();
    expect((await job(j.id)).status).toBe("waiting");
    for (const locale of ["fr", "en"] as const) {
      const view = (await expressOverview(b.ctx.a, { data, now: T0, locale })).current.find((v) => v.id === broadcast.id)!;
      expect(view.status).toBe("preparing");
      expect(view.message).toBe(translate(locale, "expressSync.mediaPreparing"));
      expect(`${view.statusLabel} ${view.message}`).not.toMatch(JARGON);
      expect(view.statusLabel).not.toBe(translate(locale, "expressStatus.failed"));
    }

    b.mock.control({ type: "mediaReleased", mediaId: saved.xiboMediaId!, released: 1 });
    clockAt(T0.getTime() + 40_000);
    await runAll();
    expect((await job(j.id)).status).toBe("succeeded");
    expect((await broadcastRow(broadcast.id)).status).toBe("active");
    expect(layoutsOfMedia(saved.xiboMediaId)).toHaveLength(1);
    const view = (await expressOverview(b.ctx.a, { data, now: new Date(T0.getTime() + 40_000) })).current[0]!;
    expect(view.status).toBe("live");
  });
});
