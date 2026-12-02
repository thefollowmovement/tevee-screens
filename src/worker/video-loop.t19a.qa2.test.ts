// T19a — tests QA, tour 2 : la version longue ne bloque jamais la publication.
// Contre le Xibo simulé, avec le vrai ffmpeg (FFMPEG_PATH / FFPROBE_PATH).
// Passage « pas prête » → « prête » sur deux écrans du même client, avec
// réconciliation à chaque étape ; image ajoutée pendant l'attente ; version
// longue refusée « trop grande » puis plus utilisée (ménage) ; panne durable de
// l'envoi puis Xibo rétabli ; réglage d'horloge du test QA du tour 1.
import { spawnSync } from "node:child_process";
import { copyFile, mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { eq } from "drizzle-orm";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
} from "vitest";
import { MOCK_XIBO_CLIENT_SECRET } from "../../mock-xibo/defaults";
import { nextId } from "../../mock-xibo/state";
import { createDataAccess, type DataAccess } from "@/server/auth";
import { jobs, media, screens } from "@/server/db/schema";
import {
  mediaFilePath,
  xiboLoopMediaName,
  xiboMediaName,
} from "@/server/media/paths";
import { HAS_FFMPEG, TEST_FFMPEG } from "@/server/media/test-samples";
import {
  addScreenItem,
  removeScreenItem,
  requestPublish,
} from "@/server/publish";
import { assignScreen } from "@/server/screens/assignment";
import { createXiboClient } from "@/server/xibo";
import { JOB_HANDLERS } from "./jobs/handlers";
import { createPublishHandler } from "./jobs/publish";
import { runNextJob, type JobHandlers } from "./jobs/runner";
import type { VideoLoopLimits } from "./jobs/video-loop";
import { reconcileScreens } from "./reconcile";
import { closeSharedDatabase, createBench, type Bench } from "./test-utils";

const LIMITS: VideoLoopLimits = {
  targetSeconds: 10,
  maxBytes: 50_000_000,
  maxSourceSeconds: 300,
};

let b: Bench;
let data: DataAccess;
let workDir: string;
let sample = "";
let frozen: Date | null = null;

beforeAll(async () => {
  workDir = await mkdtemp(path.join(tmpdir(), "tevee-t19a-qa2-"));
  sample = path.join(workDir, "promo.mp4");
  if (!HAS_FFMPEG) return;
  const r = spawnSync(
    TEST_FFMPEG,
    [
      ...[
        "-v",
        "error",
        "-y",
        "-f",
        "lavfi",
        "-i",
        "testsrc=size=64x48:rate=10",
        "-t",
        "2",
      ],
      ...[
        "-c:v",
        "libx264",
        "-pix_fmt",
        "yuv420p",
        "-movflags",
        "+faststart",
        sample,
      ],
    ],
    { stdio: ["ignore", "ignore", "pipe"] },
  );
  if (r.status !== 0)
    throw new Error(`ffmpeg (échantillon) : ${r.stderr?.toString()}`);
});
afterAll(async () => {
  await rm(workDir, { recursive: true, force: true });
  await closeSharedDatabase();
});

beforeEach(async () => {
  b = await createBench({
    jobRetryBaseMs: 0,
    publishDownloadTimeoutMs: 2000,
    publishPollMs: 20,
    screenshotWaitMs: 1000,
  });
  data = createDataAccess(b.handle.db);
  frozen = null;
  const realNow = b.deps.now;
  b.deps.now = () => frozen ?? realNow();
});
afterEach(async () => {
  await b?.close();
});

const handlers = (): JobHandlers => ({
  ...JOB_HANDLERS,
  publish: createPublishHandler({ limits: LIMITS }),
});
const job = async (id: string) =>
  (await b.handle.db.select().from(jobs).where(eq(jobs.id, id)))[0]!;
const mediaRowOf = async (id: string) =>
  (await b.handle.db.select().from(media).where(eq(media.id, id)))[0];
const screenRow = async (id: string) =>
  (await b.handle.db.select().from(screens).where(eq(screens.id, id)))[0]!;

async function runAll(maxRuns = 30) {
  for (let i = 0; i < maxRuns; i++)
    if (!(await runNextJob(b.deps, handlers()))) return;
}

async function prepare(screenId: string, clientId: string, name: string) {
  await b.handle.db
    .update(screens)
    .set({ clientId: null })
    .where(eq(screens.id, screenId));
  const { job: j } = await assignScreen(b.ctx.admin, screenId, clientId, name, {
    data,
    storageDir: b.deps.config.storageDir,
  });
  await runAll();
  expect((await job(j.id)).status).toBe("succeeded");
  return screenRow(screenId);
}

async function makeVideo(name: string, clientId = b.ids.A) {
  const [row] = await b.handle.db
    .insert(media)
    .values({
      clientId,
      name,
      type: "video",
      sizeBytes: 12_000,
      mimeType: "video/mp4",
      durationMs: 2000,
    })
    .returning();
  const file = path.join(b.deps.config.storageDir, mediaFilePath(row!)!);
  await mkdir(path.dirname(file), { recursive: true });
  await copyFile(sample, file);
  const s = b.mock.state;
  const xiboMediaId = nextId(s, "media");
  s.media.set(xiboMediaId, {
    mediaId: xiboMediaId,
    name: xiboMediaName(row!.id),
    mediaType: "video",
    storedAs: `${xiboMediaId}.mp4`,
    fileName: `${name}.mp4`,
    fileSize: 12_000,
    duration: 2,
    retired: 0,
    folderId: 1,
    tags: null,
    contentType: "video/mp4",
    bytes: new Uint8Array([1]),
    released: 1,
  });
  await b.handle.db
    .update(media)
    .set({ xiboMediaId })
    .where(eq(media.id, row!.id));
  return { ...row!, xiboMediaId };
}

async function makeImage(name: string, clientId = b.ids.A) {
  const s = b.mock.state;
  const xiboMediaId = nextId(s, "media");
  s.media.set(xiboMediaId, {
    mediaId: xiboMediaId,
    name: `tevee-media-image-${xiboMediaId}`,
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
    released: 1,
  });
  const [row] = await b.handle.db
    .insert(media)
    .values({
      clientId,
      name,
      type: "image",
      sizeBytes: 10,
      mimeType: "image/jpeg",
      xiboMediaId,
    })
    .returning();
  return row!;
}

/** Fait tourner la tâche jusqu'au bout ; si `pastLimit`, l'horloge passe la limite d'attente de T20 à chaque tour. */
async function finish(id: string, pastLimit = true) {
  for (let i = 0; i < 20; i++) {
    const s = (await job(id)).status;
    if (s === "succeeded" || s === "failed") break;
    if (frozen)
      frozen = new Date(
        frozen.getTime() +
          (pastLimit ? b.deps.config.mediaConversionWaitMs + 60_000 : 60_000),
      );
    await runNextJob(b.deps, handlers());
  }
  return job(id);
}

async function publish(screenId: string, ctx = b.ctx.a) {
  const { job: j } = await requestPublish(ctx, screenId, data);
  for (let i = 0; i < 15; i++) {
    const status = (await job(j.id)).status;
    if (status === "succeeded" || status === "failed" || status === "waiting")
      break;
    await runNextJob(b.deps, handlers());
  }
  return job(j.id);
}

const widgetMedia = (playlistId: number | null) =>
  [...b.mock.state.widgets.values()]
    .filter((w) => w.playlistId === playlistId)
    .sort((x, y) => x.displayOrder - y.displayOrder)
    .map((w) => w.mediaIds[0]);
const loopsInXibo = (mediaId: string) =>
  [...b.mock.state.media.values()].filter(
    (m) => m.name === xiboLoopMediaName(mediaId),
  );
const uploads = (from = 0) =>
  b.mock
    .requests()
    .slice(from)
    .filter((r) => r.method === "POST" && r.path === "/api/library");
const warnings = () =>
  b.logs.filter((l) => l.level === "warn").map((l) => l.message);
const INTERNAL_WORDS = /boucle|version longue|tevee-media|répét/i;
const visibleText = async (id: string) => {
  const j = await job(id);
  return JSON.stringify({
    error: j.error,
    steps: j.steps,
    currentStep: j.currentStep,
  });
};

async function noDrift(...screenIds: string[]) {
  const result = await reconcileScreens(b.deps, { screenIds });
  expect(result).toMatchObject({ checked: screenIds.length, drifts: 0 });
}

/** Les versions longues envoyées ensuite sont refusées « trop grandes » par Xibo (released = 2). */
function loopsTooLarge() {
  const xibo = b.deps.xibo;
  const upload = xibo.uploadMedia.bind(xibo);
  xibo.uploadMedia = async (input) => {
    const r = await upload(input);
    b.mock.state.media.get(r.mediaId)!.released = 2;
    return r;
  };
}

describe.skipIf(!HAS_FFMPEG)(
  "T19a QA tour 2 — version longue pas prête, puis prête",
  () => {
    it("deux écrans du même client : l'écran 1 attend puis publie l'original ; l'écran 2 publie l'original tout de suite ; réconciliation sans écart ; prête → chacun la prend à sa publication suivante", async () => {
      const s1 = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
      const s3 = await prepare(b.ids.screen3, b.ids.A, "Caisse");
      const v = await makeVideo("promo");
      await addScreenItem(b.ctx.a, s1.id, { mediaId: v.id }, data);
      await addScreenItem(b.ctx.a, s3.id, { mediaId: v.id }, data);
      b.mock.control({ type: "mediaConversion", ms: 365 * 24 * 3_600_000 });
      // Réglage du banc : horloge figée en avance sur l'heure du Xibo simulé (écrans « vus » à l'heure réelle).
      b.deps.config.offlineAfterMinutes = 3 * 24 * 60;
      frozen = new Date();

      // Écran 1 : envoi de la version longue, attente, limite dépassée → original.
      const first = await publish(s1.id);
      expect(first.status).toBe("waiting");
      expect(await visibleText(first.id)).not.toMatch(INTERNAL_WORDS);
      const done1 = await finish(first.id);
      expect(done1.status).toBe("succeeded");
      expect(await visibleText(done1.id)).not.toMatch(INTERNAL_WORDS);
      expect(widgetMedia(s1.xiboPlaylistId)).toEqual([v.xiboMediaId]);
      expect(loopsInXibo(v.id)).toHaveLength(1);
      const loop = loopsInXibo(v.id)[0]!.mediaId;
      await noDrift(s1.id);

      // Écran 2 (même client, même vidéo seule) : pas de nouvel envoi, pas d'attente, original.
      const before = b.mock.requests().length;
      const second = await publish(s3.id);
      expect(second.status).toBe("succeeded");
      expect(uploads(before)).toEqual([]);
      expect(widgetMedia(s3.xiboPlaylistId)).toEqual([v.xiboMediaId]);
      // Version longue gardée (le ménage ne la retire pas : elle servira) et toujours connue.
      expect(b.mock.state.media.has(loop)).toBe(true);
      expect((await mediaRowOf(v.id))!.loopXiboMediaId).toBe(loop);
      await noDrift(s1.id, s3.id);

      // Encore pas prête : republication de l'écran 1 → original tout de suite, pas d'écriture de liste.
      const again = await publish(s1.id);
      expect(again.status).toBe("succeeded");
      expect(widgetMedia(s1.xiboPlaylistId)).toEqual([v.xiboMediaId]);

      // Xibo finit : l'écran 2 la prend ; l'écran 1 garde l'original tant qu'il n'est pas republié ; aucun écart.
      b.mock.control({ type: "mediaReleased", mediaId: loop, released: 1 });
      expect((await publish(s3.id)).status).toBe("succeeded");
      expect(widgetMedia(s3.xiboPlaylistId)).toEqual([loop]);
      expect(widgetMedia(s1.xiboPlaylistId)).toEqual([v.xiboMediaId]);
      await noDrift(s1.id, s3.id);
      const before2 = b.mock.requests().length;
      expect((await publish(s1.id)).status).toBe("succeeded");
      expect(uploads(before2)).toEqual([]);
      expect(widgetMedia(s1.xiboPlaylistId)).toEqual([loop]);
      await noDrift(s1.id, s3.id);
      // Instantané publié = élément d'origine (le commerçant ne voit rien).
      expect((await screenRow(s1.id)).publishedItems).toEqual([
        expect.objectContaining({ mediaId: v.id }),
      ]);
    });

    it("isolation : l'autre client ne peut ni publier l'écran ni toucher la version longue en attente ; sa propre publication ne la retire pas", async () => {
      const s1 = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
      const s2 = await prepare(b.ids.screen2, b.ids.B, "Comptoir");
      const v = await makeVideo("promo");
      await addScreenItem(b.ctx.a, s1.id, { mediaId: v.id }, data);
      loopsTooLarge();
      expect((await publish(s1.id)).status).toBe("succeeded");
      const [loop] = loopsInXibo(v.id);
      expect(loop).toBeDefined();
      expect(widgetMedia(s1.xiboPlaylistId)).toEqual([v.xiboMediaId]);
      await expect(requestPublish(b.ctx.b, s1.id, data)).rejects.toThrow();
      await expect(
        addScreenItem(b.ctx.b, s2.id, { mediaId: v.id }, data),
      ).rejects.toThrow();
      const img = await makeImage("menu-b.jpg", b.ids.B);
      b.mock.control({ type: "displayOnline", displayId: 2 }); // écran 2 hors ligne au départ dans le simulé
      await addScreenItem(b.ctx.b, s2.id, { mediaId: img.id }, data);
      expect((await publish(s2.id, b.ctx.b)).status).toBe("succeeded");
      expect(b.mock.state.media.has(loop!.mediaId)).toBe(true);
      expect((await mediaRowOf(v.id))!.loopXiboMediaId).toBe(loop!.mediaId);
      await noDrift(s1.id, s2.id);
    });

    it("version longue refusée « trop grande », puis la vidéo n'est plus seule → original + image publiés, version longue retirée de Xibo et oubliée", async () => {
      const s1 = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
      const v = await makeVideo("promo");
      await addScreenItem(b.ctx.a, s1.id, { mediaId: v.id }, data);
      loopsTooLarge();
      expect((await publish(s1.id)).status).toBe("succeeded");
      const loop = loopsInXibo(v.id)[0]!.mediaId;
      await noDrift(s1.id);
      const img = await makeImage("menu.jpg");
      await addScreenItem(b.ctx.a, s1.id, { mediaId: img.id }, data);
      expect((await publish(s1.id)).status).toBe("succeeded");
      expect(widgetMedia(s1.xiboPlaylistId)).toEqual([
        v.xiboMediaId,
        img.xiboMediaId,
      ]);
      expect(b.mock.state.media.has(loop)).toBe(false);
      expect((await mediaRowOf(v.id))!.loopXiboMediaId).toBeNull();
      await noDrift(s1.id);
    });

    it("image ajoutée pendant l'attente de la version longue → la tâche publie vidéo d'origine + image, version longue retirée, aucun message interne", async () => {
      const s1 = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
      const v = await makeVideo("promo");
      await addScreenItem(b.ctx.a, s1.id, { mediaId: v.id }, data);
      b.mock.control({ type: "mediaConversion", ms: 365 * 24 * 3_600_000 });
      b.deps.config.offlineAfterMinutes = 3 * 24 * 60;
      frozen = new Date();
      const waiting = await publish(s1.id);
      expect(waiting.status).toBe("waiting");
      const loop = loopsInXibo(v.id)[0]!.mediaId;
      const img = await makeImage("menu.jpg");
      await addScreenItem(b.ctx.a, s1.id, { mediaId: img.id }, data);
      const { job: j } = await requestPublish(b.ctx.a, s1.id, data);
      // Dans la limite d'attente : la nouvelle liste n'a plus de vidéo seule, rien à attendre.
      const done = await finish(j.id, false);
      expect(done.status).toBe("succeeded");
      if (j.id !== waiting.id)
        expect((await finish(waiting.id, false)).status).toBe("succeeded");
      expect(widgetMedia(s1.xiboPlaylistId)).toEqual([
        v.xiboMediaId,
        img.xiboMediaId,
      ]);
      expect(b.mock.state.media.has(loop)).toBe(false);
      expect((await mediaRowOf(v.id))!.loopXiboMediaId).toBeNull();
      expect(await visibleText(done.id)).not.toMatch(INTERNAL_WORDS);
      await noDrift(s1.id);
    });

    it("vidéo retirée pendant l'attente de sa version longue (liste vide publiée) → rien n'attend, version longue retirée", async () => {
      const s1 = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
      const v = await makeVideo("promo");
      const item = await addScreenItem(b.ctx.a, s1.id, { mediaId: v.id }, data);
      b.mock.control({ type: "mediaConversion", ms: 365 * 24 * 3_600_000 });
      b.deps.config.offlineAfterMinutes = 3 * 24 * 60;
      frozen = new Date();
      const waiting = await publish(s1.id);
      expect(waiting.status).toBe("waiting");
      const loop = loopsInXibo(v.id)[0]!.mediaId;
      await removeScreenItem(b.ctx.a, item.id, data);
      const { job: j } = await requestPublish(b.ctx.a, s1.id, data);
      expect((await finish(j.id, false)).status).toBe("succeeded");
      expect(widgetMedia(s1.xiboPlaylistId)).toEqual([]);
      expect(b.mock.state.media.has(loop)).toBe(false);
    });
  },
);

describe.skipIf(!HAS_FFMPEG)(
  "T19a QA tour 2 — panne durable de l'envoi",
  () => {
    it("Xibo en 503 à chaque envoi → original au dernier essai (pas avant) ; Xibo rétabli → la publication suivante envoie et utilise la version longue, une seule", async () => {
      const s1 = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
      const v = await makeVideo("promo");
      await addScreenItem(b.ctx.a, s1.id, { mediaId: v.id }, data);
      b.mock.control({
        type: "http",
        path: "/api/library",
        method: "POST",
        status: 503,
      });
      const before = b.mock.requests().length;
      const done = await publish(s1.id);
      expect(done.status).toBe("succeeded");
      expect(widgetMedia(s1.xiboPlaylistId)).toEqual([v.xiboMediaId]);
      // Autant d'envois que d'essais de la tâche : le repli n'arrive qu'au dernier.
      expect(uploads(before).length).toBeGreaterThanOrEqual(
        b.deps.config.jobMaxAttempts,
      );
      expect(warnings().some((m) => m.includes("après plusieurs essais"))).toBe(
        true,
      );
      expect(await visibleText(done.id)).not.toMatch(INTERNAL_WORDS);
      expect(loopsInXibo(v.id)).toEqual([]);
      expect((await mediaRowOf(v.id))!.loopXiboMediaId).toBeNull();
      await noDrift(s1.id);

      b.mock.clearFaults();
      const next = await publish(s1.id);
      expect(next.status).toBe("succeeded");
      expect(loopsInXibo(v.id)).toHaveLength(1);
      expect(widgetMedia(s1.xiboPlaylistId)).toEqual([
        loopsInXibo(v.id)[0]!.mediaId,
      ]);
      await noDrift(s1.id);
    });

    it("Xibo lent à chaque envoi (réponse après le délai, fichier créé en retard) → original au dernier essai ; ensuite une seule version longue utilisée, copies en retard retirées avec l'original", async () => {
      const s1 = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
      const v = await makeVideo("promo");
      const item = await addScreenItem(b.ctx.a, s1.id, { mediaId: v.id }, data);
      b.deps.xibo = createXiboClient({
        url: b.mock.url,
        clientId: "exemple",
        clientSecret: MOCK_XIBO_CLIENT_SECRET,
        retries: 0,
        retryBaseDelayMs: 0,
        timeoutMs: 1000,
        uploadTimeoutMs: 150,
      });
      b.mock.control({
        type: "http",
        path: "/api/library",
        method: "POST",
        delayMs: 400,
      });
      const done = await publish(s1.id);
      expect(done.status).toBe("succeeded");
      // Original, ou une version longue arrivée en retard et retrouvée par son nom à un essai suivant.
      const first = widgetMedia(s1.xiboPlaylistId);
      expect(first).toHaveLength(1);
      expect([
        v.xiboMediaId,
        ...loopsInXibo(v.id).map((m) => m.mediaId),
      ]).toContain(first[0]);
      await new Promise((r) => setTimeout(r, 900));
      b.mock.clearFaults();
      const before = b.mock.requests().length;
      expect((await publish(s1.id)).status).toBe("succeeded");
      expect(uploads(before)).toEqual([]);
      const used = widgetMedia(s1.xiboPlaylistId);
      expect(loopsInXibo(v.id).map((m) => m.mediaId)).toContain(used[0]);
      await noDrift(s1.id);
      // Copies en trop : retirées par le ménage quand la vidéo n'est plus seule sur aucun écran.
      await removeScreenItem(b.ctx.a, item.id, data);
      expect((await publish(s1.id)).status).toBe("succeeded");
      expect(loopsInXibo(v.id)).toEqual([]);
      expect((await mediaRowOf(v.id))!.loopXiboMediaId).toBeNull();
    });
  },
);

describe.skipIf(!HAS_FFMPEG)(
  "T19a QA tour 2 — réglage d'horloge du test du tour 1",
  () => {
    it("horloge un jour en avance SANS seuil élargi : contenu (original) bien envoyé, attente uniquement due à l'écran vu « hors ligne » (comportement d'avant T19a)", async () => {
      const s1 = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
      const v = await makeVideo("promo");
      await addScreenItem(b.ctx.a, s1.id, { mediaId: v.id }, data);
      b.mock.control({ type: "mediaConversion", ms: 365 * 24 * 3_600_000 });
      frozen = new Date(Date.now() + 24 * 3_600_000);
      const first = await publish(s1.id);
      expect(first.status).toBe("waiting");
      await finish(first.id);
      const j = await job(first.id);
      // Le contenu est envoyé (original) ; la tâche n'est pas en échec.
      expect(widgetMedia(s1.xiboPlaylistId)).toEqual([v.xiboMediaId]);
      expect(j.status).not.toBe("failed");
      // Seuil élargi : la même tâche finit « réussie » sans autre changement.
      b.deps.config.offlineAfterMinutes = 3 * 24 * 60;
      expect((await finish(first.id)).status).toBe("succeeded");
    });
  },
);
