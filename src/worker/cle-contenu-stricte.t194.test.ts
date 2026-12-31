// T194 (reprises T147) : `xiboMediaOfContentKey` (video-loop.ts) ne lit plus
// que les clés réellement fabriquées (`contentKey` de campaign.ts :
// `playlist:<id>,<id>…` ; avant T22 : numéros seuls `<id>,<id>…`), chaque
// identifiant en chiffres décimaux seuls, sans zéro en tête, entre 1 et
// 2 147 483 647 (colonne `xibo_media_id`, entier 32 bits). Parcours avec la
// base (Xibo simulé) : une clé changée à la main au-delà de 2^31 ne fait plus
// échouer le ménage des versions longues du client.
// Dates relatives à l'horloge du banc : passe avec TEST_AVANCE_JOURS.
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { nextId } from "../../mock-xibo/state";
import { createDataAccess, type DataAccess } from "@/server/auth";
import { addDays, parisDayOf } from "@/server/campaigns/calendar";
import { createCampaign, type CampaignFormInput } from "@/server/campaigns/service";
import { campaigns, jobs, media, screens } from "@/server/db/schema";
import { xiboLoopMediaName, xiboMediaName } from "@/server/media/paths";
import { addScreenItem, requestPublish } from "@/server/publish";
import { assignScreen } from "@/server/screens/assignment";
import { CONTENT_FORMAT, contentKey, createSyncCampaignHandler } from "./jobs/campaign";
import { createSyncExpressHandler } from "./jobs/express";
import { JOB_HANDLERS } from "./jobs/handlers";
import { createPublishHandler } from "./jobs/publish";
import { runNextJob, type JobHandlers } from "./jobs/runner";
import { xiboMediaOfContentKey, type VideoLoopLimits } from "./jobs/video-loop";
import { closeSharedDatabase, createBench, type Bench } from "./test-utils";

describe("T194 — xiboMediaOfContentKey : lecture stricte", () => {
  it.each<[string, number[]]>([
    [contentKey([42]), [42]],
    [contentKey([7, 1234, 7]), [7, 1234, 7]],
    [`${CONTENT_FORMAT}:5`, [5]],
    ["12", [12]],
    ["12,34", [12, 34]],
    [contentKey([2_147_483_647]), [2_147_483_647]],
    ["2147483647", [2_147_483_647]],
    [contentKey([1, 2_147_483_647]), [1, 2_147_483_647]],
  ])("clé valide %j → %j", (key, ids) => {
    expect(xiboMediaOfContentKey(key)).toEqual(ids);
  });

  const refused = [
    " 12",
    "12 ",
    "0x1F",
    "1e3",
    "+3",
    "-3",
    "012",
    "0",
    "1.0",
    "autre:12",
    "playlist :12",
    "2147483648",
    "9007199254740993",
    "",
    "playlist:",
    "playlist:1,,2",
    "playlist:3000000000",
  ];
  it.each(refused)("clé refusée %j → aucun média", (key) => {
    expect(xiboMediaOfContentKey(key)).toEqual([]);
  });
  it.each(refused.filter((k) => k !== "" && !k.includes(":")))("même identifiant refusé après le préfixe : playlist:%s → aucun média", (id) => {
    expect(xiboMediaOfContentKey(`${CONTENT_FORMAT}:${id}`)).toEqual([]);
    expect(xiboMediaOfContentKey(`${CONTENT_FORMAT}:12,${id}`)).toEqual([]);
  });
});

const LIMITS: VideoLoopLimits = { targetSeconds: 10, maxBytes: 50_000_000, maxSourceSeconds: 300 };

let b: Bench;
let data: DataAccess;

beforeEach(async () => {
  b = await createBench({ jobRetryBaseMs: 0, publishDownloadTimeoutMs: 2000, publishPollMs: 20, screenshotWaitMs: 1000 });
  data = createDataAccess(b.handle.db);
});
afterEach(async () => {
  await b?.close();
});
afterAll(closeSharedDatabase);

const handlers: () => JobHandlers = () => ({
  ...JOB_HANDLERS,
  publish: createPublishHandler({ limits: LIMITS }),
  sync_express: createSyncExpressHandler({ limits: LIMITS }),
  sync_campaign: createSyncCampaignHandler({ limits: LIMITS }),
});
const job = async (id: string) => (await b.handle.db.select().from(jobs).where(eq(jobs.id, id)))[0]!;
const mediaRowOf = async (id: string) => (await b.handle.db.select().from(media).where(eq(media.id, id)))[0]!;
const warnings = (from: number) => b.logs.slice(from).filter((l) => l.level === "warn").map((l) => l.message);

async function runQueues(maxRuns = 40) {
  const h = handlers();
  for (let i = 0; i < maxRuns; i++) {
    const general = await runNextJob(b.deps, h, { queue: "general" });
    const video = await runNextJob(b.deps, h, { queue: "video" });
    if (!general && !video) return;
  }
  throw new Error("Les files de tâches ne se vident pas.");
}

function mockMedia(xiboMediaId: number, name: string, type: "video" | "image") {
  b.mock.state.media.set(xiboMediaId, {
    mediaId: xiboMediaId,
    name,
    mediaType: type,
    storedAs: `${xiboMediaId}.${type === "video" ? "mp4" : "jpg"}`,
    fileName: `${name}.${type === "video" ? "mp4" : "jpg"}`,
    fileSize: type === "video" ? 12_000 : 10,
    duration: type === "video" ? 2 : 10,
    retired: 0,
    folderId: 1,
    tags: null,
    contentType: type === "video" ? "video/mp4" : "image/jpeg",
    bytes: new Uint8Array([1]),
    released: 1,
  });
}

async function makeImage(name: string) {
  const xiboMediaId = nextId(b.mock.state, "media");
  mockMedia(xiboMediaId, `tevee-media-image-${xiboMediaId}`, "image");
  const [row] = await b.handle.db
    .insert(media)
    .values({ clientId: b.ids.A, name, type: "image", sizeBytes: 10, mimeType: "image/jpeg", xiboMediaId })
    .returning();
  return row!;
}

/** Vidéo du client A déjà envoyée à Xibo, avec une version longue enregistrée (dans Xibo et en base). */
async function videoWithLoop(name: string) {
  const [row] = await b.handle.db
    .insert(media)
    .values({ clientId: b.ids.A, name, type: "video", sizeBytes: 12_000, mimeType: "video/mp4", durationMs: 2000 })
    .returning();
  const xiboMediaId = nextId(b.mock.state, "media");
  mockMedia(xiboMediaId, xiboMediaName(row!.id), "video");
  const loop = nextId(b.mock.state, "media");
  mockMedia(loop, xiboLoopMediaName(row!.id), "video");
  await b.handle.db.update(media).set({ xiboMediaId, loopXiboMediaId: loop }).where(eq(media.id, row!.id));
  return { id: row!.id, xiboMediaId, loop };
}

function form(name: string, mediaIds: string[], screenIds: string[]): CampaignFormInput {
  const today = parisDayOf(b.deps.now());
  return {
    name,
    frequency: "daily",
    allDay: true,
    startTime: null,
    endTime: null,
    startDate: today,
    endDate: addDays(today, 30),
    mode: "replace",
    mediaIds,
    screenIds,
  };
}

describe("T194 — ménage des versions longues avec une clé de contenu changée à la main", () => {
  it("campagne du client dont la clé vaut playlist:3000000000 → le ménage ne lève pas, retire la version inutile et garde celle qui sert", async () => {
    await b.handle.db.update(screens).set({ clientId: null }).where(eq(screens.id, b.ids.screen1));
    const assigned = await assignScreen(b.ctx.admin, b.ids.screen1, b.ids.A, "Vitrine", { data, storageDir: b.deps.config.storageDir });
    await runQueues();
    expect((await job(assigned.job.id)).status).toBe("succeeded");

    // Deux campagnes du client (une image chacune), contenus construits dans Xibo.
    const opts = { data, now: b.deps.now() };
    const first = await createCampaign(b.ctx.a, form("Promo", [(await makeImage("affiche-1")).id], [b.ids.screen1]), opts);
    const second = await createCampaign(b.ctx.a, form("Soldes", [(await makeImage("affiche-2")).id], [b.ids.screen1]), opts);
    await runQueues();
    expect((await job(first.job.id)).status).toBe("succeeded");
    expect((await job(second.job.id)).status).toBe("succeeded");

    const unused = await videoWithLoop("ancienne");
    const kept = await videoWithLoop("en-campagne");
    // Clés changées à la main : identifiant au-delà de l'entier 32 bits ; et contenu Xibo encore enregistré = la vidéo gardée.
    await b.handle.db.update(campaigns).set({ xiboContentKey: `${CONTENT_FORMAT}:3000000000` }).where(eq(campaigns.id, first.campaign.id));
    await b.handle.db
      .update(campaigns)
      .set({ xiboContentKey: contentKey([kept.xiboMediaId]) })
      .where(eq(campaigns.id, second.campaign.id));

    // Le ménage passe après la publication d'un écran du client.
    await addScreenItem(b.ctx.a, b.ids.screen1, { mediaId: (await makeImage("menu")).id }, data);
    const from = b.logs.length;
    const { job: j } = await requestPublish(b.ctx.a, b.ids.screen1, data);
    await runQueues();
    expect(["succeeded", "waiting"]).toContain((await job(j.id)).status);

    const lines = warnings(from);
    expect(lines.filter((l) => l.startsWith("Ménage des versions longues")), JSON.stringify(lines)).toEqual([]);
    expect(b.mock.state.media.has(unused.loop)).toBe(false);
    expect((await mediaRowOf(unused.id)).loopXiboMediaId).toBeNull();
    expect(b.logs.slice(from).map((l) => l.message)).toContain(
      `Média ${unused.id}\u00a0: version longue ${unused.loop} retirée de Xibo (plus utilisée).`,
    );
    expect(b.mock.state.media.has(kept.loop)).toBe(true);
    expect((await mediaRowOf(kept.id)).loopXiboMediaId).toBe(kept.loop);
    // La clé changée à la main n'est pas réécrite par le ménage.
    const [row] = await b.handle.db.select().from(campaigns).where(eq(campaigns.id, first.campaign.id));
    expect(row!.xiboContentKey).toBe(`${CONTENT_FORMAT}:3000000000`);
  });
});
