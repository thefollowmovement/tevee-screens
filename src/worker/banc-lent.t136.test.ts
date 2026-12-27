// T136 : banc du worker et Xibo simulé lent. Quatre réponses lentes (1,5 s)
// d'affilée : avec un délai long du client Xibo, la campagne arrive à l'écran ;
// avec le délai par défaut du banc (1 s, inchangé), les essais de la tâche de
// campagne s'épuisent et l'aide `campaignEventId` le dit clairement (statut et
// erreur de la tâche) au lieu d'un `undefined`.
import { eq } from "drizzle-orm";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import { nextId } from "../../mock-xibo/state";
import { createDataAccess, type DataAccess } from "@/server/auth";
import { createCampaign } from "@/server/campaigns/service";
import { media, screens } from "@/server/db/schema";
import { XiboError } from "@/server/xibo";
import { assignScreen } from "@/server/screens/assignment";
import { campaignEventId } from "@/test-utils/campaign-on-screen";
import { expressWorkerHelpers } from "@/test-utils/express-worker";
import { BENCH_XIBO_TIMEOUT_MS, closeSharedDatabase, createBench, type Bench } from "./test-utils";

const DAY = 24 * 60 * 60_000;
const SLOW_MS = 1500;
const SLOW_RESPONSES = 4;

let b: Bench | undefined;
let data: DataAccess;
const { runAll } = expressWorkerHelpers(() => b!, () => data);

afterEach(async () => {
  await b?.close();
  b = undefined;
});
afterAll(closeSharedDatabase);

/** Banc avec l'écran 1 préparé pour le client A et une image déjà dans Xibo. */
async function setup(xiboTimeoutMs?: number) {
  b = await createBench({ jobRetryBaseMs: 0 }, { collectDelayMs: 0, ...(xiboTimeoutMs === undefined ? {} : { xiboTimeoutMs }) });
  const db = b.handle.db;
  data = createDataAccess(db);
  await db.update(screens).set({ clientId: null }).where(eq(screens.id, b.ids.screen1));
  await assignScreen(b.ctx.admin, b.ids.screen1, b.ids.A, "Vitrine", { data, storageDir: b.deps.config.storageDir });
  await runAll();
  const id = nextId(b.mock.state, "media");
  b.mock.state.media.set(id, {
    mediaId: id, name: "tevee-media-A", mediaType: "image", storedAs: `${id}.bin`, fileName: "promo.png", fileSize: 10,
    duration: 10, retired: 0, folderId: 1, tags: null, contentType: "image/png", bytes: new Uint8Array([1]),
  });
  const [row] = await db
    .insert(media)
    .values({ clientId: b.ids.A, name: "Promo", type: "image", sizeBytes: 10, mimeType: "image/png", xiboMediaId: id })
    .returning();
  return row!.id;
}

/** Crée une campagne, rend les 4 réponses suivantes du Xibo simulé lentes, lance les tâches. */
async function campaignWithSlowXibo(mediaId: string) {
  const day = (d: number) => new Date(b!.deps.now().getTime() + d * DAY).toISOString().slice(0, 10);
  const { campaign } = await createCampaign(
    b!.ctx.a,
    {
      name: "Midi", frequency: "daily", allDay: true, startTime: null, endTime: null,
      startDate: day(-1), endDate: day(30), mode: "replace", mediaIds: [mediaId], screenIds: [b!.ids.screen1],
    },
    { data, now: b!.deps.now() },
  );
  const before = b!.mock.requests().length;
  b!.mock.control({ type: "http", path: "/api/*", delayMs: SLOW_MS, times: SLOW_RESPONSES });
  const started = Date.now();
  await runAll();
  return { id: campaign.id, elapsed: Date.now() - started, requests: b!.mock.requests().length - before };
}

describe("T136 : banc du worker et Xibo simulé lent", () => {
  it("délai long (10 s) : malgré 4 réponses lentes d'affilée, la campagne arrive à l'écran", async () => {
    const mediaId = await setup(10_000);
    const c = await campaignWithSlowXibo(mediaId);
    // Les 4 réponses lentes ont bien été attendues.
    expect(c.requests).toBeGreaterThanOrEqual(SLOW_RESPONSES);
    expect(c.elapsed).toBeGreaterThanOrEqual(SLOW_RESPONSES * SLOW_MS - 100);
    const eventId = await campaignEventId(b!.handle.db, c.id);
    const event = b!.mock.state.events.get(eventId);
    expect(event).toBeDefined();
    const [screen] = await b!.handle.db.select().from(screens).where(eq(screens.id, b!.ids.screen1));
    expect(event!.displayGroupIds).toContain(screen!.xiboDisplayGroupId);
  }, 30_000);

  it("délai par défaut (1 s) : les essais s'épuisent et l'aide échoue avec le statut et l'erreur de la tâche, pas `undefined`", async () => {
    const mediaId = await setup();
    const c = await campaignWithSlowXibo(mediaId);
    const error = await campaignEventId(b!.handle.db, c.id).then(
      () => undefined,
      (e: unknown) => e,
    );
    expect(error).toBeInstanceOf(Error);
    const message = (error as Error).message;
    expect(message).toContain(c.id);
    expect(message).toMatch(/sync_campaign au statut « failed » après 3 essai\(s\), erreur : \S/);
    expect(message).not.toMatch(/erreur : aucune/);
    expect(message).not.toMatch(/undefined|null/);
  }, 30_000);

  it("le délai par défaut du client Xibo du banc reste 1 s", async () => {
    expect(BENCH_XIBO_TIMEOUT_MS).toBe(1000);
    await setup();
    // Une réponse à 1,5 s : coupée par le client, pas avant 1 s.
    b!.mock.control({ type: "http", path: "/api/display", delayMs: SLOW_MS, times: 1 });
    const started = Date.now();
    await expect(b!.xibo.listDisplays()).rejects.toBeInstanceOf(XiboError);
    const elapsed = Date.now() - started;
    expect(elapsed).toBeGreaterThanOrEqual(BENCH_XIBO_TIMEOUT_MS - 50);
    expect(elapsed).toBeLessThan(SLOW_MS);
    // Réponse normale : passe.
    await expect(b!.xibo.listDisplays()).resolves.toBeInstanceOf(Array);
  });
});
