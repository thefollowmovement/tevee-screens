// T20 : média « en cours de conversion » dans Xibo (constaté sur Xibo 4.5.6).
// Contre le Xibo simulé : diffusion express, campagne et publication d'écran
// attendent qu'un média neuf soit prêt (statut « en attente », jamais un
// échec), échouent clairement après 15 min ou si l'image est trop grande,
// traitent un refus « pending conversion » comme temporaire ; isolation.
import { eq, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { nextId } from "../../mock-xibo/state";
import { createDataAccess, type DataAccess } from "@/server/auth";
import { listCampaignRows } from "@/server/campaigns/overview";
import { createCampaign } from "@/server/campaigns/service";
import { CAMPAIGN_MESSAGES } from "@/server/campaigns/sync-messages";
import { expressBroadcasts, jobs, media, screens } from "@/server/db/schema";
import { expressOverview } from "@/server/express/overview";
import { EXPRESS_MESSAGES } from "@/server/express/rules";
import { createExpressBroadcast } from "@/server/express/service";
import { translate } from "@/i18n";
import { addScreenItem, getPublicationState, requestPublish } from "@/server/publish";
import { PUBLISH_MEDIA_PREPARING_TIMEOUT, PUBLISH_MEDIA_TOO_LARGE, PUBLISH_WAITING_MEDIA } from "@/server/publish/state";
import { assignScreen } from "@/server/screens/assignment";
import { expressLayoutName } from "./jobs/express";
import { JOB_HANDLERS } from "./jobs/handlers";
import { XiboUnavailableError, XiboValidationError, type XiboClient } from "@/server/xibo";
import { MEDIA_CONVERSION_KEY, MediaConvertingError, usingMedia } from "./jobs/media-ready";
import { runNextJob } from "./jobs/runner";
import { closeSharedDatabase, createBench, type Bench } from "./test-utils";

let b: Bench;
let data: DataAccess;
/** Horloge du worker figée (null = heure réelle) : les 15 min se comptent exactement. */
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

const job = async (id: string) => (await b.handle.db.select().from(jobs).where(eq(jobs.id, id)))[0]!;
const broadcastRow = async (id: string) =>
  (await b.handle.db.select().from(expressBroadcasts).where(eq(expressBroadcasts.id, id)))[0]!;
const fullscreenCalls = (from = 0) =>
  b.mock
    .requests()
    .slice(from)
    .filter((r) => r.method === "POST" && r.path === "/api/layout/fullscreen");

/** Horloge du worker figée sur `at`. */
const clockAt = (at: Date) => {
  frozen = at;
};

async function runAll(maxRuns = 30) {
  for (let i = 0; i < maxRuns; i++) if (!(await runNextJob(b.deps, JOB_HANDLERS))) return;
}

async function prepare(screenId: string, clientId: string, name: string) {
  await b.handle.db.update(screens).set({ clientId: null }).where(eq(screens.id, screenId));
  const { job: j } = await assignScreen(b.ctx.admin, screenId, clientId, name, { data, storageDir: b.deps.config.storageDir });
  await runAll();
  expect((await job(j.id)).status).toBe("succeeded");
  return (await b.handle.db.select().from(screens).where(eq(screens.id, screenId)))[0]!;
}

/** Média envoyé à Xibo, dans l'état `released` donné (0 = en cours de conversion). */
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

describe("T20 — diffusion express avec un visuel en cours de préparation", () => {
  let s1: typeof screens.$inferSelect;
  beforeEach(async () => {
    s1 = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
  });

  async function launch(mediaId: string, now: Date) {
    clockAt(now);
    return createExpressBroadcast(b.ctx.a, { mediaId, screenIds: [s1.id], endsAt: new Date(now.getTime() + HOUR) }, { data, now });
  }

  it("attend (en préparation, message clair FR/EN, aucune mise en page), puis démarre dès que le visuel est prêt", async () => {
    const now = new Date("2026-12-02T09:00:00Z");
    const m = await makeMedia("promo.jpg", 0);
    const { broadcast, job: j } = await launch(m.id, now);
    const before = b.mock.requests().length;
    await runAll();

    const waiting = await job(j.id);
    expect(waiting.status).toBe("waiting");
    expect(waiting.error).toBe(EXPRESS_MESSAGES.mediaPreparing);
    expect(waiting.attempts).toBe(0);
    expect(waiting.resultUncertain).toBe(false);
    expect(waiting.runAfter!.getTime()).toBe(now.getTime() + b.deps.config.mediaConversionRecheckMs);
    expect(waiting.payload[MEDIA_CONVERSION_KEY]).toEqual({ [String(m.xiboMediaId)]: now.toISOString() });
    expect(waiting.steps.find((s) => s.key === "content")?.status).toBe("waiting");
    expect((await broadcastRow(broadcast.id)).status).toBe("pending");
    // Aucune tentative de mise en page tant que le visuel n'est pas prêt.
    expect(fullscreenCalls(before)).toEqual([]);
    expect([...b.mock.state.layouts.values()].filter((l) => l.layout === expressLayoutName(broadcast.id))).toEqual([]);

    for (const locale of ["fr", "en"] as const) {
      const view = (await expressOverview(b.ctx.a, { data, now, locale })).current.find((v) => v.id === broadcast.id)!;
      expect(view.status).toBe("preparing");
      expect(view.statusLabel).toBe(translate(locale, "expressStatus.preparing"));
      expect(view.message).toBe(translate(locale, "expressSync.mediaPreparing"));
      expect(view.message).not.toMatch(JARGON);
    }
    expect(translate("fr", "expressSync.mediaPreparing")).toBe(
      "Votre visuel est en cours de préparation, la diffusion démarre dès qu'il est prêt.",
    );

    // Toujours en conversion au deuxième passage : toujours en attente, même heure de début.
    clockAt(new Date(now.getTime() + 21_000));
    await runAll();
    expect((await job(j.id)).status).toBe("waiting");
    expect((await job(j.id)).payload[MEDIA_CONVERSION_KEY]).toEqual({ [String(m.xiboMediaId)]: now.toISOString() });

    // Prêt : la diffusion démarre.
    release(m.xiboMediaId);
    clockAt(new Date(now.getTime() + 2 * MIN));
    await runAll();
    const done = await job(j.id);
    expect(done.status).toBe("succeeded");
    expect(done.error).toBeNull();
    const saved = await broadcastRow(broadcast.id);
    expect(saved.status).toBe("active");
    expect(saved.xiboEventId).not.toBeNull();
    const view = (await expressOverview(b.ctx.a, { data, now: new Date(now.getTime() + 2 * MIN) })).current[0]!;
    expect(view.status).toBe("live");
    expect(view.message).toBeNull();
  });

  it("visuel jamais prêt : en attente pendant 15 min, puis « N'a pas pu être lancée » avec un message clair", async () => {
    const now = new Date("2026-12-02T09:00:00Z");
    const m = await makeMedia("lourd.jpg", 0);
    const { broadcast, job: j } = await launch(m.id, now);
    await runAll();
    expect((await job(j.id)).status).toBe("waiting");

    clockAt(new Date(now.getTime() + 14 * MIN));
    await runAll();
    expect((await job(j.id)).status).toBe("waiting");
    // Dernier essai prévu au plus tard à la limite.
    expect((await job(j.id)).runAfter!.getTime()).toBeLessThanOrEqual(now.getTime() + 15 * MIN);

    clockAt(new Date(now.getTime() + 15 * MIN));
    await runAll();
    const failed = await job(j.id);
    expect(failed.status).toBe("failed");
    expect(failed.error).toBe(EXPRESS_MESSAGES.mediaPreparingTimeout);
    expect((await broadcastRow(broadcast.id)).status).toBe("failed");
    const view = (await expressOverview(b.ctx.a, { data, now: new Date(now.getTime() + 15 * MIN), locale: "en" })).recent.find(
      (v) => v.id === broadcast.id,
    )!;
    expect(view.status).toBe("failed");
    expect(view.message).toBe(translate("en", "expressSync.mediaPreparingTimeout"));
    expect(view.message).not.toMatch(JARGON);
  });

  it("image trop grande (released = 2) : échec immédiat avec un message clair, aucune attente", async () => {
    const now = new Date("2026-12-02T09:00:00Z");
    const m = await makeMedia("geante.jpg", 2);
    const { broadcast, job: j } = await launch(m.id, now);
    await runAll();
    const failed = await job(j.id);
    expect(failed.status).toBe("failed");
    expect(failed.error).toBe(EXPRESS_MESSAGES.mediaTooLarge);
    expect((await broadcastRow(broadcast.id)).status).toBe("failed");
    const view = (await expressOverview(b.ctx.a, { data, now })).recent.find((v) => v.id === broadcast.id)!;
    expect(view.message).toBe(translate("fr", "expressSync.mediaTooLarge"));
    expect(view.message).not.toMatch(JARGON);
  });

  it("Xibo refuse « pending conversion » alors que la lecture dit prêt : nouvel essai plus tard, pas d'échec ni de doublon", async () => {
    const now = new Date("2026-12-02T09:00:00Z");
    const m = await makeMedia("promo.jpg", 1);
    const { broadcast, job: j } = await launch(m.id, now);
    b.mock.control({
      type: "http",
      method: "POST",
      path: "/api/layout/fullscreen",
      status: 422,
      contentType: "application/json",
      body: JSON.stringify({
        error: { message: `Il y a un problème avec cette mise en page : tevee-media-promo.jpg is pending conversion`, code: 422, data: [] },
      }),
      times: 1,
    });
    await runAll();
    const waiting = await job(j.id);
    expect(waiting.status).toBe("waiting");
    expect(waiting.error).toBe(EXPRESS_MESSAGES.mediaPreparing);
    expect(waiting.attempts).toBe(0);
    expect((await broadcastRow(broadcast.id)).status).toBe("pending");

    clockAt(new Date(now.getTime() + MIN));
    await runAll();
    expect((await job(j.id)).status).toBe("succeeded");
    expect((await broadcastRow(broadcast.id)).status).toBe("active");
    expect([...b.mock.state.layouts.values()].filter((l) => l.layout === expressLayoutName(broadcast.id))).toHaveLength(1);
  });

  it("refus « pending conversion » relu « en conversion » (langue du CMS indifférente) : attente", async () => {
    const now = new Date("2026-12-02T09:00:00Z");
    const m = await makeMedia("promo.jpg", 1);
    const { job: j } = await launch(m.id, now);
    // La lecture d'avant dit prêt, Xibo refuse avec un texte traduit, la relecture dit « en conversion ».
    const listMedia = b.deps.xibo.listMedia.bind(b.deps.xibo);
    let reads = 0;
    vi.spyOn(b.deps.xibo, "listMedia").mockImplementation(async (filter) => {
      reads += 1;
      if (reads === 2) release(m.xiboMediaId, 0);
      return listMedia(filter);
    });
    b.mock.control({
      type: "http",
      method: "POST",
      path: "/api/layout/fullscreen",
      status: 422,
      contentType: "application/json",
      body: JSON.stringify({ error: { message: "Dieser Inhalt wird noch konvertiert", code: 422, data: [] } }),
      times: 1,
    });
    await runAll();
    expect((await job(j.id)).status).toBe("waiting");
    expect(reads).toBe(2);
  });

  it("autre refus de Xibo (pas une conversion) : échec comme avant", async () => {
    const now = new Date("2026-12-02T09:00:00Z");
    const m = await makeMedia("promo.jpg", 1);
    const { broadcast, job: j } = await launch(m.id, now);
    b.mock.control({
      type: "http",
      method: "POST",
      path: "/api/layout/fullscreen",
      status: 422,
      contentType: "application/json",
      body: JSON.stringify({ error: { message: "Invalid backgroundColor", code: 422, data: [] } }),
      times: 1,
    });
    await runAll();
    expect((await job(j.id)).status).toBe("failed");
    expect((await job(j.id)).error).toBe(EXPRESS_MESSAGES.failed);
    expect((await broadcastRow(broadcast.id)).status).toBe("failed");
  });
});

describe("T20 — usingMedia : relecture du média après un refus (tour 2)", () => {
  const refusal = (message: string) =>
    new XiboValidationError(message, { operation: "POST /layout/fullscreen", status: 422, resultatIncertain: false });
  const brokenLibrary = {
    listMedia: async () => {
      throw new XiboUnavailableError("Xibo injoignable", { operation: "GET /library" });
    },
  } as unknown as XiboClient;

  it("relecture impossible après un refus sans rapport avec la conversion : l'erreur d'origine remonte", async () => {
    const original = refusal("Invalid backgroundColor");
    await expect(usingMedia(brokenLibrary, 5, { tooLarge: "trop grand" }, () => Promise.reject(original))).rejects.toBe(original);
  });

  it("relecture impossible après un refus « is pending conversion » : attente", async () => {
    const error = await usingMedia(brokenLibrary, 5, { tooLarge: "trop grand" }, () =>
      Promise.reject(refusal("x is pending conversion")),
    ).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(MediaConvertingError);
    expect((error as MediaConvertingError).xiboMediaId).toBe(5);
  });
});

describe("T20 — heure de début d'attente dans le futur (tour 2)", () => {
  it("ramenée à maintenant : la limite des 15 min se compte depuis maintenant", async () => {
    const s1 = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    const T0 = new Date("2026-12-02T09:00:00Z");
    const m = await makeMedia("promo.jpg", 0);
    clockAt(T0);
    const { job: j } = await createExpressBroadcast(
      b.ctx.a,
      { mediaId: m.id, screenIds: [s1.id], endsAt: new Date(T0.getTime() + 2 * HOUR) },
      { data, now: T0 },
    );
    await runAll();
    expect((await job(j.id)).status).toBe("waiting");
    // Valeur abîmée : début enregistré une heure dans le futur.
    const future = new Date(T0.getTime() + HOUR).toISOString();
    await b.handle.db
      .update(jobs)
      .set({ payload: sql`${jobs.payload} || jsonb_build_object(${MEDIA_CONVERSION_KEY}::text, jsonb_build_object(${String(m.xiboMediaId)}::text, ${future}::text))` })
      .where(eq(jobs.id, j.id));

    const t1 = new Date(T0.getTime() + 21_000);
    clockAt(t1);
    await runAll();
    const w = await job(j.id);
    expect(w.status).toBe("waiting");
    expect(w.payload[MEDIA_CONVERSION_KEY]).toEqual({ [String(m.xiboMediaId)]: t1.toISOString() });

    clockAt(new Date(t1.getTime() + 15 * MIN));
    await runAll();
    expect((await job(j.id)).status).toBe("failed");
    expect((await job(j.id)).error).toBe(EXPRESS_MESSAGES.mediaPreparingTimeout);
  });
});

describe("T20 — campagne avec un design en cours de préparation", () => {
  it("attend (message d'attente, pas d'échec), puis se met à jour dès que le design est prêt", async () => {
    const s1 = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    const ready = await makeMedia("pret.jpg", 1);
    const fresh = await makeMedia("neuf.jpg", 0);
    const NOW = new Date("2026-12-01T10:00:00Z");
    clockAt(NOW);
    const { campaign, job: j } = await createCampaign(
      b.ctx.a,
      {
        name: "Happy hour",
        frequency: "daily",
        allDay: false,
        startTime: "17:00",
        endTime: "19:00",
        startDate: "2026-12-01",
        endDate: "2026-12-31",
        mode: "replace",
        mediaIds: [ready.id, fresh.id],
        screenIds: [s1.id],
      },
      { data, now: NOW },
    );
    await runAll();
    const waiting = await job(j.id);
    expect(waiting.status).toBe("waiting");
    expect(waiting.error).toBe(CAMPAIGN_MESSAGES.mediaPreparing);
    expect(waiting.steps.find((s) => s.key === "content")?.status).toBe("waiting");

    for (const locale of ["fr", "en"] as const) {
      const [row] = await listCampaignRows(b.ctx.a, NOW, { data, library: [], locale });
      expect(row!.sync).toEqual({ kind: "running", note: translate(locale, "campaignSync.mediaPreparing") });
      expect((row!.sync as { note: string }).note).not.toMatch(JARGON);
    }

    release(fresh.xiboMediaId);
    clockAt(new Date(NOW.getTime() + MIN));
    await runAll();
    expect((await job(j.id)).status).toBe("succeeded");
    const [row] = await listCampaignRows(b.ctx.a, NOW, { data, library: [] });
    expect(row!.sync).toBeNull();
    expect(campaign.id).toBe(row!.id);
  });

  it("design jamais prêt : échec clair après 15 min ; image trop grande : échec immédiat", async () => {
    const s1 = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    const fresh = await makeMedia("neuf.jpg", 0);
    const NOW = new Date("2026-12-01T10:00:00Z");
    clockAt(NOW);
    const base = {
      name: "Midi",
      frequency: "daily",
      allDay: true,
      startDate: "2026-12-01",
      endDate: "2026-12-31",
      mode: "replace",
      screenIds: [s1.id],
    } as const;
    const { job: j } = await createCampaign(b.ctx.a, { ...base, mediaIds: [fresh.id] }, { data, now: NOW });
    await runAll();
    expect((await job(j.id)).status).toBe("waiting");
    clockAt(new Date(NOW.getTime() + 15 * MIN + 1));
    await runAll();
    expect((await job(j.id)).status).toBe("failed");
    expect((await job(j.id)).error).toBe(CAMPAIGN_MESSAGES.mediaPreparingTimeout);
    const rows = await listCampaignRows(b.ctx.a, NOW, { data, library: [], locale: "en" });
    expect(rows[0]!.sync).toEqual({ kind: "failed", message: translate("en", "campaignSync.mediaPreparingTimeout") });

    const big = await makeMedia("geante.jpg", 2);
    const { job: j2 } = await createCampaign(b.ctx.a, { ...base, name: "Soir", mediaIds: [big.id] }, { data, now: NOW });
    await runAll();
    expect((await job(j2.id)).status).toBe("failed");
    expect((await job(j2.id)).error).toBe(CAMPAIGN_MESSAGES.mediaTooLarge);
  });
});

describe("T20 — publication d'un écran avec un média neuf", () => {
  it("attend sans rien écrire dans la liste de l'écran, puis publie dès que le média est prêt", async () => {
    const s1 = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    const fresh = await makeMedia("neuf.jpg", 0);
    await addScreenItem(b.ctx.a, s1.id, { mediaId: fresh.id }, data);
    const t0 = new Date();
    clockAt(t0);
    const { job: j } = await requestPublish(b.ctx.a, s1.id, data);
    const before = b.mock.requests().length;
    await runAll(1);
    const waiting = await job(j.id);
    expect(waiting.status).toBe("waiting");
    expect(waiting.error).toBe(PUBLISH_WAITING_MEDIA);
    // Aucune écriture dans la liste de l'écran pendant l'attente.
    expect(b.mock.requests().slice(before).filter((r) => r.method !== "GET" && r.path.startsWith("/api/playlist"))).toEqual([]);
    const state = await getPublicationState(b.ctx.a, s1.id, data);
    expect(state.status).toBe("in_progress");
    expect(state.messageRef).toEqual({ key: "publication.waitingMedia" });
    expect(translate("en", "publication.waitingMedia")).not.toMatch(JARGON);

    release(fresh.xiboMediaId);
    clockAt(new Date(t0.getTime() + MIN));
    for (let i = 0; i < 10 && (await job(j.id)).status !== "succeeded"; i++) await runNextJob(b.deps, JOB_HANDLERS);
    expect((await job(j.id)).status).toBe("succeeded");
    expect([...b.mock.state.widgets.values()].filter((w) => w.playlistId === s1.xiboPlaylistId).map((w) => w.mediaIds[0])).toEqual([
      fresh.xiboMediaId,
    ]);
  });

  it("média jamais prêt : refus clair qui nomme le média après 15 min ; trop grand : refus immédiat", async () => {
    const s1 = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    const fresh = await makeMedia("neuf.jpg", 0);
    await addScreenItem(b.ctx.a, s1.id, { mediaId: fresh.id }, data);
    const t0 = new Date();
    clockAt(t0);
    const { job: j } = await requestPublish(b.ctx.a, s1.id, data);
    await runAll(1);
    expect((await job(j.id)).status).toBe("waiting");
    clockAt(new Date(t0.getTime() + 15 * MIN));
    await runAll(1);
    expect((await job(j.id)).status).toBe("failed");
    expect((await job(j.id)).error).toBe(PUBLISH_MEDIA_PREPARING_TIMEOUT("neuf.jpg"));
    const state = await getPublicationState(b.ctx.a, s1.id, data);
    expect(state.messageRef).toEqual({ key: "publication.mediaPreparingTimeout", params: { name: "neuf.jpg" } });

    release(fresh.xiboMediaId, 2);
    const { job: j2 } = await requestPublish(b.ctx.a, s1.id, data);
    await runAll(1);
    expect((await job(j2.id)).status).toBe("failed");
    expect((await job(j2.id)).error).toBe(PUBLISH_MEDIA_TOO_LARGE("neuf.jpg"));
  });
});

describe("T20 — isolation entre clients", () => {
  it("l'attente d'un client n'est jamais visible d'un autre ; seul le média du client de la tâche est relu", async () => {
    const s1 = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    await prepare(b.ids.screen2, b.ids.B, "Comptoir");
    const mA = await makeMedia("promo-a.jpg", 0, b.ids.A);
    const mB = await makeMedia("promo-b.jpg", 0, b.ids.B);
    const now = new Date("2026-12-02T09:00:00Z");
    clockAt(now);
    const spy = vi.spyOn(b.deps.xibo, "listMedia");
    const { broadcast, job: j } = await createExpressBroadcast(
      b.ctx.a,
      { mediaId: mA.id, screenIds: [s1.id], endsAt: new Date(now.getTime() + HOUR) },
      { data, now },
    );
    await runAll();
    expect((await job(j.id)).status).toBe("waiting");
    expect(spy.mock.calls.map(([f]) => f?.mediaId)).toEqual([mA.xiboMediaId]);

    // Le client B ne voit ni la diffusion, ni son message d'attente.
    const overviewB = await expressOverview(b.ctx.b, { data, now });
    expect([...overviewB.current, ...overviewB.upcoming, ...overviewB.recent].map((v) => v.id)).not.toContain(broadcast.id);
    await expect(data.jobs.get(b.ctx.b, j.id)).rejects.toThrow();

    // Une tâche du client B qui vise la diffusion de A (payload falsifié) : rien n'est lu ni écrit.
    spy.mockClear();
    const [forged] = await b.handle.db
      .insert(jobs)
      .values({ type: "sync_express", clientId: b.ids.B, createdByRole: "client", payload: { broadcastId: broadcast.id, syncRequests: 0 } })
      .returning();
    await runAll();
    expect((await job(forged!.id)).status).toBe("succeeded");
    expect(spy.mock.calls.map(([f]) => f?.mediaId)).not.toContain(mA.xiboMediaId);
    expect(spy.mock.calls.map(([f]) => f?.mediaId)).not.toContain(mB.xiboMediaId);
    expect((await job(j.id)).payload[MEDIA_CONVERSION_KEY]).toEqual({ [String(mA.xiboMediaId)]: now.toISOString() });
    expect((await job(forged!.id)).payload[MEDIA_CONVERSION_KEY]).toBeUndefined();
  });
});
