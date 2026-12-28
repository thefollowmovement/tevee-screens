// T147 — QA : les deux lignes du journal du worker sur le ménage des versions
// longues (`cleanUnusedVideoLoops`, video-loop.ts) — retrait refusé, ménage du
// client impossible — provoquées par les TROIS chemins réels (publication,
// retrait d'une diffusion express, campagne : `video-loop-pass.ts`) contre le
// Xibo simulé, comparées au texte exact ; une fois la panne finie, la mise à
// jour suivante des écrans du client (par un AUTRE chemin) retire bien la
// version longue : le message dit vrai. Isolation : le ménage d'un client ne
// touche jamais aux versions longues d'un autre. `xiboMediaOfContentKey` sur
// des clés limites. Dates relatives à l'horloge du banc.
import { spawnSync } from "node:child_process";
import { copyFile, mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { nextId } from "../../mock-xibo/state";
import { createDataAccess, type AccessContext, type DataAccess } from "@/server/auth";
import { addDays, parisDayOf } from "@/server/campaigns/calendar";
import { createCampaign, deleteCampaign, pauseCampaign, type CampaignFormInput } from "@/server/campaigns/service";
import { jobs, media, screens } from "@/server/db/schema";
import { cancelExpressBroadcast, createExpressBroadcast } from "@/server/express/service";
import { mediaFilePath, xiboLoopMediaName, xiboMediaName } from "@/server/media/paths";
import { HAS_FFMPEG, TEST_FFMPEG } from "@/server/media/test-samples";
import { addScreenItem, requestPublish } from "@/server/publish";
import { assignScreen } from "@/server/screens/assignment";
import { CONTENT_FORMAT, contentKey, createSyncCampaignHandler } from "./jobs/campaign";
import { createSyncExpressHandler } from "./jobs/express";
import { JOB_HANDLERS } from "./jobs/handlers";
import { createPublishHandler } from "./jobs/publish";
import { runNextJob, type JobHandlers } from "./jobs/runner";
import { xiboMediaOfContentKey, type VideoLoopLimits } from "./jobs/video-loop";
import { closeSharedDatabase, createBench, type Bench } from "./test-utils";

const LIMITS: VideoLoopLimits = { targetSeconds: 10, maxBytes: 50_000_000, maxSourceSeconds: 300 };
const HOUR = 3_600_000;
const RETRY = "\u00a0; nouvel essai à la prochaine mise à jour des écrans du client.";
const DB_TRAP = "lecture impossible (QA T147)";

let b: Bench;
let data: DataAccess;
let workDir: string;
let sample: string;

beforeAll(async () => {
  workDir = await mkdtemp(path.join(tmpdir(), "tevee-t147-qa-"));
  sample = path.join(workDir, "court.mp4");
  if (HAS_FFMPEG) {
    const r = spawnSync(
      TEST_FFMPEG,
      [
        ...["-v", "error", "-y", "-f", "lavfi", "-i", "testsrc=size=64x48:rate=10"],
        ...["-f", "lavfi", "-i", "sine=frequency=440:sample_rate=8000", "-t", "2"],
        ...["-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-movflags", "+faststart", sample],
      ],
      { stdio: ["ignore", "ignore", "pipe"] },
    );
    if (r.status !== 0) throw new Error(`ffmpeg (échantillon) : ${r.stderr?.toString()}`);
  }
});
afterAll(async () => {
  await rm(workDir, { recursive: true, force: true });
  await closeSharedDatabase();
});
beforeEach(async () => {
  b = await createBench({ jobRetryBaseMs: 0, jobMaxAttempts: 3, publishDownloadTimeoutMs: 2000, publishPollMs: 20, screenshotWaitMs: 1000 });
  data = createDataAccess(b.handle.db);
});
afterEach(async () => {
  await b?.close();
});

function handlers(): JobHandlers {
  return {
    ...JOB_HANDLERS,
    publish: createPublishHandler({ limits: LIMITS }),
    sync_express: createSyncExpressHandler({ limits: LIMITS }),
    sync_campaign: createSyncCampaignHandler({ limits: LIMITS }),
  };
}

const job = async (id: string) => (await b.handle.db.select().from(jobs).where(eq(jobs.id, id)))[0]!;
const mediaRowOf = async (id: string) => (await b.handle.db.select().from(media).where(eq(media.id, id)))[0]!;

async function runQueues(maxRuns = 40) {
  const h = handlers();
  for (let i = 0; i < maxRuns; i++) {
    const general = await runNextJob(b.deps, h, { queue: "general" });
    const video = await runNextJob(b.deps, h, { queue: "video" });
    if (!general && !video) return;
  }
}

async function prepare(screenId: string, clientId: string, name: string) {
  await b.handle.db.update(screens).set({ clientId: null }).where(eq(screens.id, screenId));
  const { job: j } = await assignScreen(b.ctx.admin, screenId, clientId, name, { data, storageDir: b.deps.config.storageDir });
  await runQueues();
  expect((await job(j.id)).status).toBe("succeeded");
  return (await b.handle.db.select().from(screens).where(eq(screens.id, screenId)))[0]!;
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

/** Vidéo du client, déjà envoyée à Xibo (fichier d'origine sur disque si ffmpeg est là). */
async function makeVideo(name: string, clientId = b.ids.A) {
  const [row] = await b.handle.db
    .insert(media)
    .values({ clientId, name, type: "video", sizeBytes: 12_000, mimeType: "video/mp4", durationMs: 2000 })
    .returning();
  if (HAS_FFMPEG) {
    const file = path.join(b.deps.config.storageDir, mediaFilePath(row!)!);
    await mkdir(path.dirname(file), { recursive: true });
    await copyFile(sample, file);
  }
  const xiboMediaId = nextId(b.mock.state, "media");
  mockMedia(xiboMediaId, xiboMediaName(row!.id), "video");
  await b.handle.db.update(media).set({ xiboMediaId }).where(eq(media.id, row!.id));
  return { ...row!, xiboMediaId };
}

async function makeImage(name: string, clientId = b.ids.A) {
  const xiboMediaId = nextId(b.mock.state, "media");
  mockMedia(xiboMediaId, `tevee-media-image-${xiboMediaId}`, "image");
  const [row] = await b.handle.db
    .insert(media)
    .values({ clientId, name, type: "image", sizeBytes: 10, mimeType: "image/jpeg", xiboMediaId })
    .returning();
  return row!;
}

/**
 * Vidéo du client dont la version longue existe dans Xibo mais ne sert plus à
 * rien (aucun écran, aucune diffusion, aucune campagne) : le prochain ménage
 * du client doit la retirer.
 */
async function orphanLoop(name: string, clientId = b.ids.A) {
  const v = await makeVideo(name, clientId);
  const loop = nextId(b.mock.state, "media");
  mockMedia(loop, xiboLoopMediaName(v.id), "video");
  await b.handle.db.update(media).set({ loopXiboMediaId: loop }).where(eq(media.id, v.id));
  return { video: v, loop };
}

function form(mediaIds: string[], screenIds: string[]): CampaignFormInput {
  const today = parisDayOf(b.deps.now());
  return {
    name: "Promo",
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
const opts = () => ({ data, now: b.deps.now() });

const launchExpress = (ctx: AccessContext, mediaId: string, screenIds: string[]) =>
  createExpressBroadcast(ctx, { mediaId, screenIds, endsAt: new Date(b.deps.now().getTime() + HOUR) }, opts());

/** Base dont seule la lecture des versions longues du ménage (`{ id, clientId, loop }`) échoue. */
function failingLoopsRead(db: Bench["deps"]["db"]): Bench["deps"]["db"] {
  return new Proxy(db, {
    get(target, key) {
      if (key === "select") {
        return (fields?: Record<string, unknown>) => {
          if (fields && Object.keys(fields).sort().join(",") === "clientId,id,loop") throw new Error(DB_TRAP);
          return fields ? target.select(fields as never) : target.select();
        };
      }
      const value = Reflect.get(target, key) as unknown;
      return typeof value === "function" ? (value as (...args: unknown[]) => unknown).bind(target) : value;
    },
  });
}

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
/** Ligne exacte « retrait refusé », avec le nom de l'erreur Xibo et son message (sans retour à la ligne). */
const refusedLine = (mediaId: string, loop: number) =>
  new RegExp(`^Média ${escapeRe(mediaId)}\u00a0: version longue ${loop} pas encore retirée de Xibo \\(Xibo[A-Za-z]*Error: [^\\n]+\\)${escapeRe(RETRY)}$`);
const impossibleLine = (clientId: string) => `Ménage des versions longues du client ${clientId} impossible (Error: ${DB_TRAP})${RETRY}`;

/** Avertissements écrits depuis l'indice `from` du journal du banc. */
const warningsSince = (from: number) => b.logs.slice(from).filter((l) => l.level === "warn").map((l) => l.message);
const deletesOf = (xiboMediaId: number, from = 0) =>
  b.mock
    .requests()
    .slice(from)
    .filter((r) => r.method === "DELETE" && r.path === `/api/library/${xiboMediaId}`);

function expectNoOldWording(lines: string[]) {
  for (const line of lines) {
    expect(line).not.toContain("prochaine publication");
    // Jamais d'espace ordinaire (ni d'insécable fine) avant « ; » dans ces deux lignes.
    if (line.includes("nouvel essai")) expect(line).not.toMatch(/[ \u202f]; nouvel essai/);
  }
}

type Path = "publication" | "diffusion express" | "campagne";
const PATHS: Path[] = ["publication", "diffusion express", "campagne"];

/**
 * Mise en place propre à chaque chemin (hors ménage observé), puis
 * `trigger` : l'action qui déclenche le ménage des versions longues du client A.
 */
async function setupPath(p: Path, screenId: string): Promise<() => Promise<void>> {
  const img = await makeImage(`affiche-${p}`);
  if (p === "publication") {
    await addScreenItem(b.ctx.a, screenId, { mediaId: img.id }, data);
    return async () => {
      const { job: j } = await requestPublish(b.ctx.a, screenId, data);
      await runQueues();
      expect(["succeeded", "waiting"]).toContain((await job(j.id)).status);
    };
  }
  if (p === "diffusion express") {
    const { broadcast } = await launchExpress(b.ctx.a, img.id, [screenId]);
    await runQueues();
    return async () => {
      const { job: j } = await cancelExpressBroadcast(b.ctx.a, broadcast.id, opts());
      await runQueues();
      expect((await job(j.id)).status).toBe("succeeded");
    };
  }
  return async () => {
    const { job: j } = await createCampaign(b.ctx.a, form([img.id], [screenId]), opts());
    await runQueues();
    expect((await job(j.id)).status).toBe("succeeded");
  };
}

describe("T147 QA — « pas encore retirée de Xibo » par chacun des trois chemins, puis retrait à la mise à jour suivante", () => {
  for (const [i, p] of PATHS.entries()) {
    const recovery = PATHS[(i + 1) % PATHS.length]!;
    it(`${p} : Xibo en panne (500) au retrait → ligne exacte, tâche réussie, version gardée ; panne finie → retirée par « ${recovery} »`, async () => {
      const s1 = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
      const trigger = await setupPath(p, s1.id);
      const { video, loop } = await orphanLoop("ancienne");
      b.mock.control({ type: "http", path: `/api/library/${loop}`, method: "DELETE", status: 500 });
      const from = b.logs.length;
      const reqFrom = b.mock.requests().length;

      await trigger();
      const lines = warningsSince(from);
      const ours = lines.filter((l) => l.includes(`version longue ${loop}`));
      expect(ours, JSON.stringify(lines)).toHaveLength(1);
      expect(ours[0]).toMatch(refusedLine(video.id, loop));
      expect(ours[0]!.endsWith(RETRY)).toBe(true);
      expectNoOldWording(lines);
      expect(deletesOf(loop, reqFrom).length).toBeGreaterThan(0);
      expect(b.mock.state.media.has(loop)).toBe(true);
      expect((await mediaRowOf(video.id)).loopXiboMediaId).toBe(loop);

      // Le message dit vrai : la mise à jour suivante des écrans du client (autre chemin) la retire.
      b.mock.clearFaults();
      const next = await setupPath(recovery, s1.id);
      const from2 = b.logs.length;
      await next();
      expect(b.mock.state.media.has(loop)).toBe(false);
      expect((await mediaRowOf(video.id)).loopXiboMediaId).toBeNull();
      expect(b.mock.state.media.has(video.xiboMediaId)).toBe(true);
      expect(b.logs.slice(from2).map((l) => l.message)).toContain(
        `Média ${video.id}\u00a0: version longue ${loop} retirée de Xibo (plus utilisée).`,
      );
      expect(warningsSince(from2).filter((l) => l.includes(`version longue ${loop}`))).toEqual([]);
    });
  }

  it("retrait refusé par Xibo parce que la version longue sert encore ailleurs dans Xibo (422) → même ligne ; une fois libérée, retirée à la mise à jour suivante", async () => {
    const s1 = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    const trigger = await setupPath("campagne", s1.id);
    const { video, loop } = await orphanLoop("ancienne");
    // Widget posé à la main dans Xibo (hors de notre base) : Xibo refuse le retrait sans forcer.
    const widgetId = nextId(b.mock.state, "widget");
    b.mock.state.widgets.set(widgetId, {
      widgetId,
      playlistId: 987_654,
      type: "video",
      name: null,
      duration: 10,
      useDuration: 0,
      displayOrder: 1,
      fromDt: null,
      toDt: null,
      deleteOnExpiry: 0,
      mediaIds: [loop],
    });
    const from = b.logs.length;
    await trigger();
    const ours = warningsSince(from).filter((l) => l.includes(`version longue ${loop}`));
    expect(ours).toHaveLength(1);
    expect(ours[0]).toMatch(refusedLine(video.id, loop));
    expect(ours[0]).toContain("(XiboValidationError: ");
    expect(b.mock.state.media.has(loop)).toBe(true);

    b.mock.state.widgets.delete(widgetId);
    const next = await setupPath("publication", s1.id);
    await next();
    expect(b.mock.state.media.has(loop)).toBe(false);
    expect((await mediaRowOf(video.id)).loopXiboMediaId).toBeNull();
  });

  it.each([
    ["connexion coupée", { network: true }],
    ["délai dépassé", { delayMs: 1500, status: 504 }],
  ])("Xibo injoignable au retrait (%s) → même ligne, la tâche réussit quand même", async (_label, fault) => {
    const s1 = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    const trigger = await setupPath("diffusion express", s1.id);
    const { video, loop } = await orphanLoop("ancienne");
    b.mock.control({ type: "http", path: `/api/library/${loop}`, method: "DELETE", times: 1, ...fault });
    const from = b.logs.length;
    await trigger();
    const ours = warningsSince(from).filter((l) => l.includes(`version longue ${loop}`));
    expect(ours).toHaveLength(1);
    expect(ours[0]).toMatch(refusedLine(video.id, loop));
    expect(b.mock.state.media.has(loop)).toBe(true);
    expect((await mediaRowOf(video.id)).loopXiboMediaId).toBe(loop);
  });
});

describe("T147 QA — « ménage … impossible » par chacun des trois chemins, puis retrait à la mise à jour suivante", () => {
  for (const [i, p] of PATHS.entries()) {
    const recovery = PATHS[(i + 2) % PATHS.length]!;
    it(`${p} : lecture des versions longues en échec → ligne exacte, tâche réussie ; base rétablie → retirée par « ${recovery} »`, async () => {
      const s1 = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
      const trigger = await setupPath(p, s1.id);
      const { video, loop } = await orphanLoop("ancienne");
      const realDeps = b.deps;
      b.deps = { ...b.deps, db: failingLoopsRead(b.deps.db) };
      const from = b.logs.length;
      const reqFrom = b.mock.requests().length;

      await trigger();
      const lines = warningsSince(from);
      const ours = lines.filter((l) => l.startsWith("Ménage des versions longues du client "));
      expect(ours, JSON.stringify(lines)).toEqual([impossibleLine(b.ids.A)]);
      expectNoOldWording(lines);
      expect(deletesOf(loop, reqFrom)).toEqual([]);
      expect(b.mock.state.media.has(loop)).toBe(true);

      b.deps = realDeps;
      const next = await setupPath(recovery, s1.id);
      await next();
      expect(b.mock.state.media.has(loop)).toBe(false);
      expect((await mediaRowOf(video.id)).loopXiboMediaId).toBeNull();
    });
  }
});

describe("T147 QA — isolation : le ménage d'un client ne touche jamais aux versions longues d'un autre", () => {
  it("panne chez A sur ses trois chemins : version longue de B jamais demandée au retrait, aucune ligne sur B ; le ménage de B retire la sienne et pas celle de A", async () => {
    const sA = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    const sB = await prepare(b.ids.screen2, b.ids.B, "Vitrine");
    const a = await orphanLoop("ancienne", b.ids.A);
    const bb = await orphanLoop("ancienne", b.ids.B);
    b.mock.control({ type: "http", path: `/api/library/${a.loop}`, method: "DELETE", status: 500 });
    const from = b.logs.length;
    const reqFrom = b.mock.requests().length;

    for (const p of PATHS) await (await setupPath(p, sA.id))();
    expect(deletesOf(bb.loop, reqFrom)).toEqual([]);
    expect(b.mock.state.media.has(bb.loop)).toBe(true);
    expect((await mediaRowOf(bb.video.id)).loopXiboMediaId).toBe(bb.loop);
    const linesA = warningsSince(from);
    expect(linesA.filter((l) => l.includes(bb.video.id) || l.includes(`version longue ${bb.loop}`) || l.includes(b.ids.B))).toEqual([]);
    expect(linesA.filter((l) => l.includes(`version longue ${a.loop}`))).toHaveLength(3);

    // Le ménage de A, base en panne : la ligne ne nomme que A.
    b.deps = { ...b.deps, db: failingLoopsRead(b.deps.db) };
    const from2 = b.logs.length;
    await (await setupPath("publication", sA.id))();
    expect(warningsSince(from2).filter((l) => l.startsWith("Ménage des versions longues"))).toEqual([impossibleLine(b.ids.A)]);
    b.deps = { ...b.deps, db: b.handle.db };

    // B met à jour ses écrans (campagne) pendant que la panne de A dure : la sienne part, celle de A reste.
    const reqFrom3 = b.mock.requests().length;
    const imgB = await makeImage("affiche", b.ids.B);
    const { campaign, job: j } = await createCampaign(b.ctx.b, form([imgB.id], [sB.id]), opts());
    await runQueues();
    expect((await job(j.id)).status).toBe("succeeded");
    expect(b.mock.state.media.has(bb.loop)).toBe(false);
    expect((await mediaRowOf(bb.video.id)).loopXiboMediaId).toBeNull();
    expect(deletesOf(a.loop, reqFrom3)).toEqual([]);
    expect(b.mock.state.media.has(a.loop)).toBe(true);
    expect((await mediaRowOf(a.video.id)).loopXiboMediaId).toBe(a.loop);

    // Une pause de la campagne de B (encore un ménage de B) ne touche toujours pas A.
    await pauseCampaign(b.ctx.b, campaign.id, opts());
    await runQueues();
    expect(deletesOf(a.loop, reqFrom3)).toEqual([]);
    expect(b.mock.state.media.has(a.loop)).toBe(true);
  });
});

describe.skipIf(!HAS_FFMPEG)("T147 QA — vraie version longue (ffmpeg) d'une diffusion express", () => {
  it("arrêt de la diffusion, Xibo en panne au retrait → ligne exacte ; puis suppression d'une campagne du client → retirée", async () => {
    const s1 = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    const v = await makeVideo("promo");
    const img = await makeImage("affiche");
    const { campaign } = await createCampaign(b.ctx.a, form([img.id], [s1.id]), opts());
    await runQueues();
    const { broadcast } = await launchExpress(b.ctx.a, v.id, [s1.id]);
    await runQueues();
    const loop = (await mediaRowOf(v.id)).loopXiboMediaId!;
    expect(loop).not.toBeNull();
    expect(b.mock.state.media.has(loop)).toBe(true);

    b.mock.control({ type: "http", path: `/api/library/${loop}`, method: "DELETE", status: 503 });
    const from = b.logs.length;
    const { job: j } = await cancelExpressBroadcast(b.ctx.a, broadcast.id, opts());
    await runQueues();
    expect((await job(j.id)).status).toBe("succeeded");
    const ours = warningsSince(from).filter((l) => l.includes(`version longue ${loop}`));
    expect(ours).toHaveLength(1);
    expect(ours[0]).toMatch(refusedLine(v.id, loop));
    expect(b.mock.state.media.has(loop)).toBe(true);

    b.mock.clearFaults();
    const deleted = await deleteCampaign(b.ctx.a, campaign.id, opts());
    await runQueues();
    expect((await job(deleted.job.id)).status).toBe("succeeded");
    expect(b.mock.state.media.has(loop)).toBe(false);
    expect((await mediaRowOf(v.id)).loopXiboMediaId).toBeNull();
    expect(b.mock.state.media.has(v.xiboMediaId)).toBe(true);
  });
});

describe("T147 QA — xiboMediaOfContentKey : clés limites", () => {
  it("clés fabriquées par contentKey, y compris le plus grand numéro qu'accepte notre base (entier 32 bits)", () => {
    for (const ids of [[1], [2_147_483_647], [5, 5], [9, 8, 7, 6, 5, 4, 3, 2, 1]]) {
      expect(xiboMediaOfContentKey(contentKey(ids))).toEqual(ids);
    }
  });

  it("ancien format (numéros seuls, avant T22) : un ou plusieurs médias", () => {
    expect(xiboMediaOfContentKey("42")).toEqual([42]);
    expect(xiboMediaOfContentKey("1,2,3")).toEqual([1, 2, 3]);
  });

  it.each([
    "",
    " ",
    `${CONTENT_FORMAT}: `,
    `${CONTENT_FORMAT}:12,,34`,
    `${CONTENT_FORMAT}:12,`,
    `${CONTENT_FORMAT}:,12`,
    `${CONTENT_FORMAT}:a:12`,
    `${CONTENT_FORMAT}:${CONTENT_FORMAT}:12`,
    `${CONTENT_FORMAT}:12;34`,
    `${CONTENT_FORMAT}:-1`,
    `${CONTENT_FORMAT}:12,-1`,
    `${CONTENT_FORMAT}:NaN`,
    `${CONTENT_FORMAT}:Infinity`,
    `${CONTENT_FORMAT}:1e400`,
    `${CONTENT_FORMAT}:12.5`,
    ",",
  ])("clé illisible %j → aucun média (jamais une partie seulement)", (key) => {
    expect(xiboMediaOfContentKey(key)).toEqual([]);
  });
});
