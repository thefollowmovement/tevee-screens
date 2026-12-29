// T167 (QA) : cas limites de `clearLoopMark` sous bail et de `isFinal` (express).
// - deux workers, vraie fabrication (ffmpeg) : l'ancien, reparti après la
//   reprise, n'efface pas la marque « à fabriquer » toute fraîche du nouveau,
//   n'écrit rien dans Xibo ; une seule fabrication, version longue diffusée ;
// - le second worker finit la tâche avant que l'ancien ne reparte (images) :
//   tâche réussie, une seule écriture du contenu dans Xibo, rien de l'ancien ;
// - bail perdu sur une campagne au dernier essai, puis reprise à l'expiration :
//   le worker qui tient le bail conclut (réussite, ou échec si Xibo est en panne) ;
// - diffusion express dont le bail est perdu à CHAQUE essai : jamais « échouée »
//   à cause du bail, essais plafonnés, puis le worker qui tient le bail conclut
//   (réussite, ou échec définitif avec la diffusion « en échec ») ;
// - isolation : le bail perdu sur la tâche de A ne touche jamais celle de B ;
// - passage ordinaire (aucune marque) : aucune écriture de marque, mêmes appels
//   Xibo qu'un passage avec marque périmée effacée sous bail.
// Vrai worker (`runNextJob`, files comme en service), Xibo simulé, aucune date
// fixe (dates relatives au banc : passe avec TEST_AVANCE_JOURS).
import { spawnSync } from "node:child_process";
import { copyFile, mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { eq, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { nextId } from "../../mock-xibo/state";
import { createDataAccess, type AccessContext, type DataAccess } from "@/server/auth";
import { addDays, parisDayOf } from "@/server/campaigns/calendar";
import { createCampaign } from "@/server/campaigns/service";
import { campaigns, expressBroadcasts, jobs, media, screens } from "@/server/db/schema";
import { createExpressBroadcast } from "@/server/express/service";
import { mediaFilePath, xiboLoopMediaName, xiboMediaName } from "@/server/media/paths";
import { HAS_FFMPEG, TEST_FFMPEG } from "@/server/media/test-samples";
import { assignScreen } from "@/server/screens/assignment";
import { createSyncCampaignHandler } from "./jobs/campaign";
import { createSyncExpressHandler, scheduleExpressCleanups } from "./jobs/express";
import { JOB_HANDLERS } from "./jobs/handlers";
import { CAMPAIGN_VIDEO_KEY, EXPRESS_VIDEO_KEY } from "./jobs/queues";
import { runNextJob, type JobHandler, type JobHandlers, type JobRun, type JobWriteDb } from "./jobs/runner";
import type { VideoLoopLimits } from "./jobs/video-loop";
import { closeSharedDatabase, createBench, type Bench } from "./test-utils";

const HOUR = 3_600_000;
/** Limites réduites : vidéo de 2 s → version longue de 10 s. */
const LIMITS: VideoLoopLimits = { targetSeconds: 10, maxBytes: 50_000_000, maxSourceSeconds: 300 };
const H: JobHandlers = {
  ...JOB_HANDLERS,
  sync_express: createSyncExpressHandler({ limits: LIMITS }),
  sync_campaign: createSyncCampaignHandler({ limits: LIMITS }),
};
type SyncType = "sync_express" | "sync_campaign";

let b: Bench;
let data: DataAccess;
let workDir: string;
let sample: string;

beforeAll(async () => {
  workDir = await mkdtemp(path.join(tmpdir(), "tevee-t167qa-"));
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

/** Fait tourner les deux files comme la boucle du worker (générale puis vidéo), jusqu'à ce qu'elles soient vides. */
async function runQueues(h: JobHandlers = H, maxRuns = 40) {
  for (let i = 0; i < maxRuns; i++) {
    const general = await runNextJob(b.deps, h, { queue: "general" });
    const video = await runNextJob(b.deps, h, { queue: "video" });
    if (!general && !video) return;
  }
}

beforeEach(async () => {
  b = await createBench({ publishPollMs: 10, publishRecheckMs: 10, offlineAfterMinutes: 7 * 24 * 60 });
  data = createDataAccess(b.handle.db);
  await b.handle.db.update(screens).set({ clientId: null });
  const opts = { data, storageDir: b.deps.config.storageDir };
  await assignScreen(b.ctx.admin, b.ids.screen1, b.ids.A, "Vitrine", opts);
  await assignScreen(b.ctx.admin, b.ids.screen2, b.ids.B, "Comptoir", opts);
  await runQueues();
  b.mock.control({ type: "displayOnline", displayId: 1 });
  b.mock.control({ type: "displayOnline", displayId: 2 });
  b.logs.length = 0;
});
let hookErrors: unknown[] = [];
afterEach(async () => {
  await b?.close();
  const errors = hookErrors;
  hookErrors = [];
  expect(errors).toEqual([]);
});

const row = async (id: string) => (await b.handle.db.select().from(jobs).where(eq(jobs.id, id)))[0]!;
const broadcastOf = async (id: string) =>
  (await b.handle.db.select().from(expressBroadcasts).where(eq(expressBroadcasts.id, id)))[0]!;
const campaignOf = async (id: string) => (await b.handle.db.select().from(campaigns).where(eq(campaigns.id, id)))[0]!;
const linesOf = (id: string) => b.logs.map((l) => l.message).filter((m) => m.startsWith(`Tâche ${id}`));
const errorLines = () => b.logs.map((l) => l.message).filter((m) => m.includes("en erreur"));
/** Appels Xibo qui modifient quelque chose (hors jeton) depuis `since`. */
const xiboWrites = (since = 0) =>
  b.mock
    .requests()
    .slice(since)
    .filter((r) => r.method !== "GET" && !r.path.startsWith("/api/authorize"));
/** Même suite d'appels, identifiants effacés (pour comparer deux passages). */
const shape = (since = 0) =>
  b.mock
    .requests()
    .slice(since)
    .filter((r) => !r.path.startsWith("/api/authorize"))
    .map((r) => `${r.method} ${r.path.replace(/\d+/g, "#")}`);
const loopUploads = (mediaId: string) => [...b.mock.state.media.values()].filter((m) => m.name === xiboLoopMediaName(mediaId));
/** Fin de bail dépassée : le worker qui tenait la tâche est « arrêté », un autre peut la prendre. */
const expireLease = (id: string) =>
  b.handle.db.update(jobs).set({ runAfter: new Date(b.deps.now().getTime() - 1000) }).where(eq(jobs.id, id));
/** Un autre worker vient de prendre la tâche (nouvelle fin de bail en base). */
const steal = (id: string) =>
  b.handle.db.update(jobs).set({ runAfter: new Date(b.deps.now().getTime() + HOUR) }).where(eq(jobs.id, id));
const leaseLine = (id: string, key: string, why: string) => `Tâche ${id}\u00a0: ${why}, marque « ${key} » non écrite.`;

function xiboImage(name: string) {
  const s = b.mock.state;
  const xiboMediaId = nextId(s, "media");
  s.media.set(xiboMediaId, {
    mediaId: xiboMediaId,
    name,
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
  return xiboMediaId;
}

async function makeImage(name: string, clientId = b.ids.A) {
  const xiboMediaId = xiboImage(`tevee-media-image-${name}-${clientId}`);
  const [m] = await b.handle.db
    .insert(media)
    .values({ clientId, name, type: "image", sizeBytes: 10, mimeType: "image/jpeg", xiboMediaId })
    .returning();
  return m!;
}

/** Vidéo du client, déjà envoyée à Xibo (fichier d'origine sur disque). */
async function makeVideo(name: string, clientId = b.ids.A) {
  const [r] = await b.handle.db
    .insert(media)
    .values({ clientId, name, type: "video", sizeBytes: 12_000, mimeType: "video/mp4", durationMs: 2000 })
    .returning();
  const file = path.join(b.deps.config.storageDir, mediaFilePath(r!)!);
  await mkdir(path.dirname(file), { recursive: true });
  await copyFile(sample, file);
  const s = b.mock.state;
  const xiboMediaId = nextId(s, "media");
  s.media.set(xiboMediaId, {
    mediaId: xiboMediaId,
    name: xiboMediaName(r!.id),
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
  await b.handle.db.update(media).set({ xiboMediaId }).where(eq(media.id, r!.id));
  return { ...r!, xiboMediaId };
}

async function launchExpress(ctx: AccessContext, mediaId: string, screenId: string) {
  const now = b.deps.now();
  const { broadcast, job } = await createExpressBroadcast(
    ctx,
    { mediaId, screenIds: [screenId], endsAt: new Date(now.getTime() + HOUR) },
    { data, now },
  );
  return { id: job.id, ownerId: broadcast.id };
}

async function launchCampaign(ctx: AccessContext, mediaId: string, screenId: string) {
  const today = parisDayOf(b.deps.now());
  const { campaign, job } = await createCampaign(
    ctx,
    {
      name: "Promo",
      frequency: "daily",
      allDay: true,
      startTime: null,
      endTime: null,
      startDate: today,
      endDate: addDays(today, 30),
      mode: "replace",
      mediaIds: [mediaId],
      screenIds: [screenId],
    },
    { data, now: b.deps.now() },
  );
  return { id: job.id, ownerId: campaign.id };
}

/** Marque « à fabriquer » PÉRIMÉE (ses demandes ne sont plus celles de la tâche) : la tâche est dans la file générale. */
async function markStale(id: string, key: string, mediaId: string) {
  const mark = { step: "build", mediaId, requests: -1 };
  await b.handle.db
    .update(jobs)
    .set({ payload: sql`${jobs.payload} || jsonb_build_object(${key}::text, ${JSON.stringify(mark)}::jsonb)` })
    .where(eq(jobs.id, id));
  return (await row(id)).payload;
}

/** Une demande arrive (compteur `syncRequests` + 1, comme la garde). */
async function bumpRequests(id: string) {
  const counter = sql`(${jobs.payload} -> 'syncRequests')`;
  await b.handle.db
    .update(jobs)
    .set({
      payload: sql`${jobs.payload} || jsonb_build_object('syncRequests', (CASE WHEN jsonb_typeof(${counter}) = 'number' THEN (${counter})::text::numeric ELSE 0 END) + 1)`,
    })
    .where(eq(jobs.id, id));
}

/**
 * Gestionnaires où la PREMIÈRE exécution de `type` (l'ancien worker) appelle
 * `before` avant de faire son passage normal ; les suivantes sont normales.
 */
function firstRunHook(type: SyncType, before: (run: JobRun) => Promise<void>, base: JobHandlers = H): JobHandlers {
  const handler = base[type]!;
  let fired = false;
  const wrapped: JobHandler = {
    verifyUncertain: handler.verifyUncertain,
    run: async (run) => {
      if (!fired) {
        fired = true;
        // Une attente ratée ici serait avalée par le runner (erreur du gestionnaire) : gardée pour afterEach.
        await before(run).catch((error: unknown) => hookErrors.push(error));
      }
      return handler.run(run);
    },
  };
  return { ...base, [type]: wrapped };
}

/**
 * Un tour de la boucle du worker sur les deux files (générale, sinon vidéo) :
 * une tâche « running » à marque « à fabriquer » dont le bail a expiré est
 * reprise par la file vidéo (clause `running` de queues.ts, limite T118).
 */
async function runEither(h: JobHandlers = H): Promise<boolean> {
  return (await runNextJob(b.deps, h, { queue: "general" })) || (await runNextJob(b.deps, h, { queue: "video" }));
}

/** Gestionnaires où CHAQUE exécution de `type` perd son bail (un autre worker reprend la tâche) dès le début. */
function alwaysStolen(type: SyncType): JobHandlers {
  const handler = H[type]!;
  return {
    ...H,
    [type]: {
      verifyUncertain: handler.verifyUncertain,
      run: async (run: JobRun) => {
        await steal(run.job.id);
        return handler.run(run);
      },
    } satisfies JobHandler,
  };
}

const CASES = [
  {
    label: "diffusion express",
    type: "sync_express" as const,
    key: EXPRESS_VIDEO_KEY,
    launch: launchExpress,
    ownerStatus: async (id: string) => (await broadcastOf(id)).status as string,
  },
  {
    label: "campagne",
    type: "sync_campaign" as const,
    key: CAMPAIGN_VIDEO_KEY,
    launch: launchCampaign,
    ownerStatus: async (id: string) => (await campaignOf(id)).status as string,
  },
];

describe.each(CASES)("T167 QA — deux workers, vraie fabrication ($label)", ({ type, key, launch }) => {
  it.skipIf(!HAS_FFMPEG)(
    "l'ancien worker reparti après la reprise n'efface pas la marque fraîche du nouveau : une seule fabrication, version longue diffusée",
    async () => {
      const v = await makeVideo("film");
      const { id } = await launch(b.ctx.a, v.id, b.ids.screen1);
      // Premier passage : contenu avec l'original, marque « à fabriquer » → file vidéo.
      expect(await runNextJob(b.deps, H, { queue: "general" })).toBe(true);
      expect((await row(id)).payload[key]).toMatchObject({ step: "build", mediaId: v.id });
      // Une demande arrive pendant l'attente : la marque est périmée, la tâche revient dans la file générale.
      await bumpRequests(id);

      let resumedAt = -1;
      let freshMark: unknown;
      const h = firstRunHook(type, async (run) => {
        // L'ancien worker « s'endort » : bail expiré, le second prend la tâche et fait tout son passage.
        // (Tâche « running » à marque « à fabriquer » : c'est la file vidéo qui la reprend.)
        await expireLease(run.job.id);
        expect(await runEither()).toBe(true);
        freshMark = (await row(run.job.id)).payload[key];
        expect(freshMark).toMatchObject({ mediaId: v.id });
        resumedAt = b.mock.requests().length;
      });
      expect(await runNextJob(b.deps, h, { queue: "general" })).toBe(true);

      // L'ancien worker est reparti : rien demandé à Xibo, la marque fraîche du second est intacte.
      expect(b.mock.requests().length).toBe(resumedAt);
      const after = await row(id);
      expect(after.payload[key]).toEqual(freshMark);
      expect(linesOf(id)).toContain(leaseLine(id, key, "reprise par un autre worker"));
      expect(errorLines()).toEqual([]);

      // La suite : la file vidéo fabrique UNE fois, puis la version longue est diffusée.
      await runQueues();
      const done = await row(id);
      expect(done.status).toBe("succeeded");
      expect(done.payload[key]).toMatchObject({ step: "done", mediaId: v.id });
      expect(loopUploads(v.id)).toHaveLength(1);
      const loopId = loopUploads(v.id)[0]!.mediaId;
      expect([...b.mock.state.widgets.values()].some((w) => w.mediaIds.includes(loopId))).toBe(true);
      expect(errorLines()).toEqual([]);
    },
  );
});

describe.each(CASES)("T167 QA — le second worker finit la tâche avant l'ancien ($label)", ({ type, key, launch }) => {
  it("tâche réussie une fois, contenu écrit une seule fois dans Xibo, l'ancien worker n'écrit rien", async () => {
    const img = await makeImage("affiche");
    const { id } = await launch(b.ctx.a, img.id, b.ids.screen1);
    await markStale(id, key, img.id);
    const start = b.mock.requests().length;
    let resumedAt = -1;
    let finishedAt: Date | null = null;
    const h = firstRunHook(type, async (run) => {
      await expireLease(run.job.id);
      await runQueues();
      const done = await row(run.job.id);
      expect(done.status).toBe("succeeded");
      finishedAt = done.finishedAt;
      resumedAt = b.mock.requests().length;
    });
    expect(await runNextJob(b.deps, h, { queue: "general" })).toBe(true);

    expect(b.mock.requests().length).toBe(resumedAt);
    const done = await row(id);
    expect(done.status).toBe("succeeded");
    expect(done.finishedAt).toEqual(finishedAt);
    expect(done.payload[key]).not.toMatchObject({ step: "build" });
    expect(linesOf(id)).toContain(leaseLine(id, key, "déjà close entre-temps"));
    expect(errorLines()).toEqual([]);
    // Une seule mise en place : un seul événement planifié pour ce contenu.
    expect(xiboWrites(start).filter((r) => r.method === "POST" && r.path === "/api/schedule")).toHaveLength(1);
    expect(xiboWrites(start).filter((r) => r.method === "POST" && r.path === "/api/library")).toHaveLength(0);
    // Rien ne reste à faire.
    await runQueues();
    expect(xiboWrites(resumedAt).filter((r) => r.path === "/api/schedule")).toHaveLength(0);
  });
});

describe.each(CASES)("T167 QA — bail perdu au dernier essai ($label)", ({ type, key, launch, ownerStatus }) => {
  it("le worker qui reprend la tâche la clôt (essais épuisés) ; l'ancien, reparti, ne marque rien et n'écrit rien", async () => {
    const img = await makeImage("affiche");
    const { id, ownerId } = await launch(b.ctx.a, img.id, b.ids.screen1);
    await markStale(id, key, img.id);
    const max = b.deps.config.jobMaxAttempts;
    await b.handle.db.update(jobs).set({ attempts: max - 1 }).where(eq(jobs.id, id));
    const ownerBefore = await ownerStatus(ownerId);
    let resumedAt = -1;
    const h = firstRunHook(type, async (run) => {
      // Dernier essai : l'ancien worker « s'endort », un autre reprend la tâche (essai compté).
      await expireLease(run.job.id);
      expect(await runEither()).toBe(true);
      expect((await row(run.job.id)).status).toBe("failed");
      resumedAt = b.mock.requests().length;
    });
    expect(await runNextJob(b.deps, h, { queue: "general" })).toBe(true);

    const j = await row(id);
    expect(j.status).toBe("failed");
    expect(j.attempts).toBe(max);
    expect(b.mock.requests().length).toBe(resumedAt);
    expect(linesOf(id)).toContain(leaseLine(id, key, "déjà close entre-temps"));
    expect(errorLines()).toEqual([]);
    // L'ancien worker n'a rien conclu lui-même : ni « en échec » posé par lui, ni campagne changée.
    expect(await ownerStatus(ownerId)).toBe(ownerBefore);
    if (type === "sync_express") {
      // La boucle du worker conclut la diffusion dont la tâche a échoué sans passer par le handler.
      await scheduleExpressCleanups(b.deps);
      expect(await ownerStatus(ownerId)).toBe("failed");
    }
    // Plus rien ne tourne pour cette tâche.
    await runQueues();
    expect((await row(id)).status).toBe("failed");
  });
});

describe("T167 QA — diffusion express dont le bail est perdu à CHAQUE essai", () => {
  async function setup() {
    const img = await makeImage("promo");
    const { id, ownerId } = await launchExpress(b.ctx.a, img.id, b.ids.screen1);
    const before = await markStale(id, EXPRESS_VIDEO_KEY, img.id);
    return { id, ownerId, before, max: b.deps.config.jobMaxAttempts, calls: b.mock.requests().length };
  }

  /** `rounds` prises dont le bail est volé dès le début ; entre deux, le voleur s'arrête (bail expiré). */
  async function stolenRounds(id: string, ownerId: string, rounds: number) {
    const stolen = alwaysStolen("sync_express");
    for (let round = 0; round < rounds; round++) {
      expect(await runEither(stolen)).toBe(true);
      const j = await row(id);
      // Le bail perdu ne fait jamais échouer la tâche, ni la diffusion.
      expect(j.status).toBe("running");
      expect(j.attempts).toBe(round);
      expect((await broadcastOf(ownerId)).status).toBe("pending");
      // Tant que l'autre worker tient le bail, personne ne reprend la tâche.
      expect(await runEither()).toBe(false);
      await expireLease(id);
    }
  }

  it("personne ne garde jamais le bail : la tâche est close après le nombre maximal d'essais, la diffusion passe « en échec »", async () => {
    const { id, ownerId, before, max, calls } = await setup();
    await stolenRounds(id, ownerId, max);
    // Première prise (file générale) arrêtée sur `clearLoopMark` : marque intacte.
    expect((await row(id)).payload[EXPRESS_VIDEO_KEY]).toEqual(before[EXPRESS_VIDEO_KEY]);
    expect(xiboWrites(calls).filter((r) => r.path.startsWith("/api/schedule"))).toEqual([]);
    // Prise suivante : essais épuisés, close sans relance (pas de boucle sans fin).
    expect(await runEither()).toBe(true);
    const j = await row(id);
    expect(j.status).toBe("failed");
    expect(j.attempts).toBe(max);
    expect(await runEither()).toBe(false);
    await scheduleExpressCleanups(b.deps);
    expect((await broadcastOf(ownerId)).status).toBe("failed");
    expect(errorLines()).toEqual([]);
  });

  it.each(["xibo ok", "xibo en panne"] as const)(
    "bail perdu à chaque essai sauf le dernier : le worker qui tient le bail conclut (%s)",
    async (mode) => {
      const { id, ownerId, before, max, calls } = await setup();
      await stolenRounds(id, ownerId, max - 1);
      expect((await row(id)).payload[EXPRESS_VIDEO_KEY]).toEqual(before[EXPRESS_VIDEO_KEY]);
      expect(xiboWrites(calls).filter((r) => r.path.startsWith("/api/schedule"))).toEqual([]);
      expect(errorLines()).toEqual([]);

      if (mode === "xibo en panne") b.mock.control({ type: "http", path: "/api/*", status: 500 });
      await runQueues();
      b.mock.clearFaults();
      const j = await row(id);
      expect(j.attempts).toBeLessThanOrEqual(max);
      if (mode === "xibo ok") {
        expect(j.status).toBe("succeeded");
        expect((await broadcastOf(ownerId)).status).toBe("active");
      } else {
        // Échec définitif au dernier essai : marqué par le handler, sans attendre la boucle du worker.
        expect(j.status).toBe("failed");
        expect((await broadcastOf(ownerId)).status).toBe("failed");
      }
      expect(j.payload[EXPRESS_VIDEO_KEY]).not.toMatchObject({ step: "build" });
    },
  );
});

describe.each(CASES)("T167 QA — isolation entre deux clients ($label)", ({ type, key, launch }) => {
  it("le bail perdu sur la tâche de A ne touche pas celle de B ; B efface sa propre marque, A garde la sienne", async () => {
    const imgA = await makeImage("a", b.ids.A);
    const imgB = await makeImage("b", b.ids.B);
    const a = await launch(b.ctx.a, imgA.id, b.ids.screen1);
    const beforeA = await markStale(a.id, key, imgA.id);
    // B, demandée après A (ordre de prise certain).
    await b.handle.db.update(jobs).set({ createdAt: new Date(b.deps.now().getTime() - 2000) }).where(eq(jobs.id, a.id));
    const bb = await launch(b.ctx.b, imgB.id, b.ids.screen2);
    const beforeB = await markStale(bb.id, key, imgB.id);
    const calls = b.mock.requests().length;

    // Le worker de A perd son bail : rien d'écrit, ni chez A ni chez B.
    const h: JobHandlers = {
      ...H,
      [type]: {
        verifyUncertain: H[type]!.verifyUncertain,
        run: async (run: JobRun) => {
          if (run.job.clientId === b.ids.A) await steal(run.job.id);
          return H[type]!.run(run);
        },
      } satisfies JobHandler,
    };
    expect(await runNextJob(b.deps, h, { queue: "general" })).toBe(true);
    expect((await row(a.id)).payload).toEqual(beforeA);
    expect((await row(bb.id)).payload).toEqual(beforeB);
    expect(b.mock.requests()).toHaveLength(calls);

    // Le worker de B tient son bail : il efface SA marque, finit ; A reste à l'autre worker.
    expect(await runNextJob(b.deps, h, { queue: "general" })).toBe(true);
    const doneB = await row(bb.id);
    expect(doneB.status).toBe("succeeded");
    expect(doneB.payload).not.toHaveProperty(key);
    const stillA = await row(a.id);
    expect(stillA.status).toBe("running");
    expect(stillA.payload).toEqual(beforeA);
    // Aucun appel Xibo de cette période ne vise l'écran (display 1) de A.
    expect(b.mock.requests().slice(calls).some((r) => /\/display\/1\b|displayId=1\b/.test(r.path))).toBe(false);
    expect(linesOf(a.id)).toEqual([leaseLine(a.id, key, "reprise par un autre worker")]);
    expect(linesOf(bb.id).some((l) => l.includes("non écrite"))).toBe(false);
  });
});

describe.each(CASES)("T167 QA — passage ordinaire strictement inchangé ($label)", ({ type, key, launch }) => {
  it("aucune marque : aucune écriture de marque ; marque périmée effacée sous bail : mêmes appels Xibo", async () => {
    const recorded: { key: string; value: unknown }[] = [];
    const spy = (base: JobHandler): JobHandler => ({
      verifyUncertain: base.verifyUncertain,
      run: (run) =>
        base.run({
          ...run,
          async writePayloadKey(k: string, value: unknown, tx?: JobWriteDb) {
            recorded.push({ key: k, value });
            await run.writePayloadKey(k, value, tx);
          },
        } satisfies JobRun),
    });
    const h: JobHandlers = { ...H, [type]: spy(H[type]!) };

    // 1. Passage ordinaire (aucune marque) sur l'écran de A.
    const img = await makeImage("ordinaire");
    const plain = await launch(b.ctx.a, img.id, b.ids.screen1);
    const s1 = b.mock.requests().length;
    expect(await runNextJob(b.deps, h, { queue: "general" })).toBe(true);
    const plainShape = shape(s1);
    const p = await row(plain.id);
    expect(p.status).toBe("succeeded");
    expect(p.payload).not.toHaveProperty(key);
    expect(recorded.filter((r) => r.key === key)).toEqual([]);
    expect(linesOf(plain.id).filter((l) => l.includes("marque"))).toEqual([]);

    // 2. Même chose sur l'écran de B, avec une marque périmée : effacée par le runner, puis même passage.
    const imgB = await makeImage("ordinaire", b.ids.B);
    const marked = await launch(b.ctx.b, imgB.id, b.ids.screen2);
    await markStale(marked.id, key, imgB.id);
    const s2 = b.mock.requests().length;
    expect(await runNextJob(b.deps, h, { queue: "general" })).toBe(true);
    const m = await row(marked.id);
    expect(m.status).toBe("succeeded");
    expect(m.payload).not.toHaveProperty(key);
    expect(recorded.filter((r) => r.key === key)).toEqual([{ key, value: undefined }]);
    expect(shape(s2)).toEqual(plainShape);
    expect(errorLines()).toEqual([]);
  });
});
