// T135 (QA, tour 3) : cas limites de la garde du runner `recheckNowIfPayloadChanged`
// (une demande arrivée pendant le passage d'une tâche `sync_express` qui finit « en
// attente » la fait repasser tout de suite). Arrêt, désactivation du client, nouvelle
// reprise ; attente de remplacement, du visuel de A, de la version longue (file vidéo) ;
// demande après le passage ; deux demandes ; autres types sans garde ; pas de boucle ;
// bail perdu (T125). Avec le vrai worker et le Xibo simulé. Horloge du banc décalée
// depuis la vraie date, aucune date fixe (règle T38).
import { spawnSync } from "node:child_process";
import { copyFile, mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { and, eq, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { nextId } from "../../../mock-xibo/state";
import { setClientActive } from "@/server/admin/management";
import { createDataAccess, EXPRESS_REPLACED_BY_KEY, EXPRESS_WAITING_REPLACEMENT, type DataAccess } from "@/server/auth";
import { expressBroadcasts, jobs, media, screens } from "@/server/db/schema";
import { EXPRESS_MESSAGES, EXPRESS_PRIORITY } from "@/server/express/rules";
import { cancelExpressBroadcast, createExpressBroadcast } from "@/server/express/service";
import { mediaFilePath, xiboMediaName } from "@/server/media/paths";
import { HAS_FFMPEG, TEST_FFMPEG } from "@/server/media/test-samples";
import { getMediaTools, type MediaTools } from "@/server/media/tools";
import { assignScreen } from "@/server/screens/assignment";
import { closeSharedDatabase, createBench, type Bench } from "../test-utils";
import { createSyncExpressHandler, EXPRESS_PREPARING_LOOP } from "./express";
import { JOB_HANDLERS } from "./handlers";
import { EXPRESS_VIDEO_KEY } from "./queues";
import { runNextJob, type JobHandlers, type JobRun } from "./runner";
import type { VideoLoopLimits } from "./video-loop";

let b: Bench;
let data: DataAccess;
let offset = 0;
beforeEach(async () => {
  b = await createBench({ jobRetryBaseMs: 0 });
  data = createDataAccess(b.handle.db);
  offset = 0;
});
afterEach(async () => {
  await b?.close();
});
afterAll(closeSharedDatabase);

const SEC = 1000;
const MIN = 60 * SEC;
const HOUR = 60 * MIN;

const advance = (ms: number) => {
  offset += ms;
  b.shift(offset);
};

type ScreenRow = typeof screens.$inferSelect;
type MediaRow = typeof media.$inferSelect;
type JobRow = typeof jobs.$inferSelect;

const row = async (id: string) => (await b.handle.db.select().from(expressBroadcasts).where(eq(expressBroadcasts.id, id)))[0]!;
const jobById = async (id: string) => (await b.handle.db.select().from(jobs).where(eq(jobs.id, id)))[0]!;
const jobsOf = async (broadcastId: string) =>
  (await b.handle.db.select().from(jobs).where(eq(jobs.type, "sync_express")).orderBy(jobs.createdAt, jobs.id)).filter(
    (j) => j.payload.broadcastId === broadcastId,
  );
const lastJobOf = async (broadcastId: string) => (await jobsOf(broadcastId)).at(-1)!;
const replacedByOf = (j: JobRow) => j.payload[EXPRESS_REPLACED_BY_KEY];
const expressEventsOn = (groupId: number) =>
  [...b.mock.state.events.values()].filter((e) => e.isPriority === EXPRESS_PRIORITY && e.displayGroupIds.includes(groupId));
const eventIdsOn = (groupId: number) => expressEventsOn(groupId).map((e) => e.eventId);
const group = (s: ScreenRow) => s.xiboDisplayGroupId!;
/** Horloge du banc = vraie horloge décalée : un délai mesuré après coup a quelques ms de moins. */
const expectDelay = (actual: number, expected: number) => {
  expect(actual).toBeGreaterThan(expected - 3 * SEC);
  expect(actual).toBeLessThanOrEqual(expected);
};
const stuckJobs = () =>
  b.handle.db
    .select()
    .from(jobs)
    .where(and(eq(jobs.type, "sync_express"), eq(jobs.status, "waiting"), eq(jobs.error, EXPRESS_WAITING_REPLACEMENT)));

async function runAll(maxRuns = 80) {
  for (let i = 0; i < maxRuns; i++) if (!(await runNextJob(b.deps, JOB_HANDLERS))) return;
}

async function prepare(screenId: string, clientId: string, name: string) {
  await b.handle.db.update(screens).set({ clientId: null }).where(eq(screens.id, screenId));
  await assignScreen(b.ctx.admin, screenId, clientId, name, { data, storageDir: b.deps.config.storageDir });
  await runAll();
  const s = (await b.handle.db.select().from(screens).where(eq(screens.id, screenId)))[0]!;
  expect(s.xiboDisplayGroupId).not.toBeNull();
  return s;
}

/** Média déjà dans Xibo ; `released` 0 = encore en préparation dans Xibo, 1 = prêt. */
async function makeMedia(name: string, clientId: string, released: number) {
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

const release = (m: MediaRow) => b.mock.control({ type: "mediaReleased", mediaId: m.xiboMediaId!, released: 1 });

function launch(screenIds: string[], mediaId: string, opts: { endsAt?: Date } = {}) {
  const now = b.deps.now();
  return createExpressBroadcast(b.ctx.a, { mediaId, screenIds, endsAt: opts.endsAt ?? new Date(now.getTime() + HOUR) }, { data, now });
}
const stop = (id: string) => cancelExpressBroadcast(b.ctx.a, id, { data, now: b.deps.now() });
const disableA = () => setClientActive(b.ctx.admin, b.ids.A, false, { data, now: b.deps.now() });

/**
 * Handlers du worker : `during` est appelé une fois pendant le passage de la
 * tâche de `broadcastId`, au début (avant sa vérification) ou à la fin (après
 * sa décision, avant l'écriture du résultat). `ran` : diffusion de chaque passage.
 */
function duringPassOf(broadcastId: string, at: "start" | "end", during: (run: JobRun) => Promise<void>, ran: string[] = []): JobHandlers {
  const real = JOB_HANDLERS.sync_express!;
  let done = false;
  return {
    ...JOB_HANDLERS,
    sync_express: {
      ...real,
      run: async (run) => {
        ran.push(String(run.job.payload.broadcastId));
        const mine = !done && run.job.payload.broadcastId === broadcastId;
        if (mine) done = true;
        if (mine) expect((await jobById(run.job.id)).status).toBe("running");
        if (mine && at === "start") await during(run);
        const outcome = await real.run(run);
        if (mine && at === "end") await during(run);
        return outcome;
      },
    },
  };
}

function recording(ran: string[]): JobHandlers {
  const real = JOB_HANDLERS.sync_express!;
  return { ...JOB_HANDLERS, sync_express: { ...real, run: async (run) => (ran.push(String(run.job.payload.broadcastId)), real.run(run)) } };
}

describe("T135 QA tour 3 — garde du runner sur les attentes de sync_express (file générale)", () => {
  let vitrine: ScreenRow; // client A
  let caisse: ScreenRow; // client A
  let comptoirB: ScreenRow; // client B
  let promo: MediaRow; // A, prêt

  beforeEach(async () => {
    vitrine = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    caisse = await prepare(b.ids.screen3, b.ids.A, "Caisse");
    comptoirB = await prepare(b.ids.screen2, b.ids.B, "Comptoir");
    promo = await makeMedia("promo.jpg", b.ids.A, 1);
  });

  const visual = (name: string, ready: boolean) => makeMedia(name, b.ids.A, ready ? 1 : 0);

  /**
   * File une tâche à la fois ; après chaque tâche, sur chaque écran : au plus deux
   * passages express, deux jamais pendant plus d'une tâche d'affilée (courte
   * superposition T133), rien de superposé à la fin. `maxRuns` atteint = boucle.
   */
  async function drain(handlers: JobHandlers = JOB_HANDLERS, maxRuns = 60) {
    const watched = [group(vitrine), group(caisse), group(comptoirB)];
    const log: { vitrine: number[]; caisse: number[] }[] = [];
    let overlap = new Set<number>();
    for (let i = 0; ; i++) {
      if (i >= maxRuns) throw new Error("file sans fin");
      if (!(await runNextJob(b.deps, handlers))) break;
      const current = new Set<number>();
      for (const g of watched) {
        const n = expressEventsOn(g).length;
        expect(n, `groupe ${g} : ${n} passages express`).toBeLessThanOrEqual(2);
        if (n === 2) {
          expect(overlap.has(g), `groupe ${g} : deux passages express pendant plus d'une tâche`).toBe(false);
          current.add(g);
        }
      }
      overlap = current;
      log.push({ vitrine: eventIdsOn(group(vitrine)), caisse: eventIdsOn(group(caisse)) });
    }
    expect([...overlap]).toEqual([]);
    return log;
  }

  /** A (prête) sur `aScreens` ; une minute plus tard B (en préparation) reprend la Vitrine ; tâche de A « en attente » de B, délai rendu échu. */
  async function aWaitingForB(aScreens: string[] = [vitrine.id]) {
    const a = (await launch(aScreens, promo.id)).broadcast;
    await runAll();
    const aEventId = (await row(a.id)).xiboEventId!;
    expect(aEventId).not.toBeNull();
    advance(MIN);
    const vb = await visual("b.jpg", false);
    const bb = (await launch([vitrine.id], vb.id)).broadcast;
    await runAll();
    const aJob = await lastJobOf(a.id);
    expect(aJob).toMatchObject({ status: "waiting", error: EXPRESS_WAITING_REPLACEMENT });
    expect(replacedByOf(aJob)).toEqual([bb.id]);
    await b.handle.db.update(jobs).set({ runAfter: null }).where(eq(jobs.id, aJob.id));
    advance(5 * SEC);
    return { a, bb, vb, aEventId, aJob };
  }

  // ── Attente de remplacement ──

  it("arrêt de A demandé au DÉBUT du passage (avant la vérification) qui attend B : A retirée sans avancer l'horloge", async () => {
    const { a, aEventId } = await aWaitingForB();
    const frozen = offset;
    await drain(duringPassOf(a.id, "start", async () => void (await stop(a.id))));
    expect(offset).toBe(frozen);
    expect(b.mock.state.events.has(aEventId)).toBe(false);
    expect(eventIdsOn(group(vitrine))).toEqual([]);
    expect(await stuckJobs()).toEqual([]);
  });

  it("deux demandes pendant le même passage (nouvelle reprise C en préparation de la Caisse, puis arrêt de A) : A retirée partout sans avancer l'horloge, C démarre seule quand son visuel est prêt", async () => {
    const { a, aEventId } = await aWaitingForB([vitrine.id, caisse.id]);
    const vc = await visual("c.jpg", false);
    let c = "";
    const frozen = offset;
    await drain(
      duringPassOf(a.id, "end", async (run) => {
        const before = Number((await jobById(run.job.id)).payload.syncRequests);
        c = (await launch([caisse.id], vc.id)).broadcast.id;
        await stop(a.id);
        expect(Number((await jobById(run.job.id)).payload.syncRequests)).toBeGreaterThanOrEqual(before + 1);
      }),
    );
    expect(offset).toBe(frozen);
    expect(b.mock.state.events.has(aEventId), "A encore à l'écran après l'arrêt demandé").toBe(false);
    expect(eventIdsOn(group(vitrine))).toEqual([]);
    expect(eventIdsOn(group(caisse))).toEqual([]);
    release(vc);
    advance(b.deps.config.mediaConversionRecheckMs + SEC);
    await drain();
    const cRow = await row(c);
    expect(cRow.status).toBe("active");
    expect(eventIdsOn(group(caisse))).toEqual([cRow.xiboEventId]);
    expect(await stuckJobs()).toEqual([]);
  });

  it("nouvelle reprise pendant le passage : A (Vitrine + Caisse) attend B sur la Vitrine ; C (prête) reprend la Caisse à A pendant ce passage : A quitte la Caisse au plus une tâche après le démarrage de C, sans avancer l'horloge", async () => {
    const { a, aEventId } = await aWaitingForB([vitrine.id, caisse.id]);
    const ready = await visual("c.jpg", true);
    let c = "";
    const ran: string[] = [];
    const frozen = offset;
    const log = await drain(duringPassOf(a.id, "end", async () => void (c = (await launch([caisse.id], ready.id)).broadcast.id), ran));
    expect(offset).toBe(frozen);
    const cRow = await row(c);
    expect(cRow.status).toBe("active");
    const cSeen = log.findIndex((s) => s.caisse.includes(cRow.xiboEventId!));
    expect(cSeen).toBeGreaterThanOrEqual(0);
    const aOffCaisse = log.findIndex((s, i) => i >= cSeen && !s.caisse.includes(aEventId));
    expect(aOffCaisse).toBeGreaterThanOrEqual(0);
    expect(aOffCaisse).toBeLessThanOrEqual(cSeen + 1);
    expect(eventIdsOn(group(caisse))).toEqual([cRow.xiboEventId]);
  });

  it("demande APRÈS la fin du passage (arrêt de A pendant son attente de B) : rien de spécial, la tâche est réveillée par la demande (T133) et A retirée sans avancer l'horloge", async () => {
    const { a, aEventId, aJob } = await aWaitingForB();
    await drain();
    const waiting = await jobById(aJob.id);
    expect(waiting).toMatchObject({ status: "waiting", error: EXPRESS_WAITING_REPLACEMENT });
    // Pas de nouvelle garde déclenchée : le délai ordinaire (1 min) est posé.
    expectDelay(waiting.runAfter!.getTime() - b.deps.now().getTime(), b.deps.config.waitingRecheckMs);
    const frozen = offset;
    await stop(a.id);
    await drain();
    expect(offset).toBe(frozen);
    expect(b.mock.state.events.has(aEventId)).toBe(false);
    expect(await stuckJobs()).toEqual([]);
  });

  it("pas de boucle : rien ne change pendant l'attente de B → un seul passage de A, puis le délai ordinaire ; après une demande pendant le passage → exactement un passage de plus, puis le délai ordinaire", async () => {
    const { a, aJob } = await aWaitingForB([vitrine.id, caisse.id]);
    const ran: string[] = [];
    await drain(recording(ran));
    expect(ran.filter((x) => x === a.id)).toHaveLength(1);
    expectDelay((await jobById(aJob.id)).runAfter!.getTime() - b.deps.now().getTime(), b.deps.config.waitingRecheckMs);

    // Demande qui ne change rien à la décision (nouvelle reprise en préparation de la Caisse, déjà attendue sur la Vitrine).
    await b.handle.db.update(jobs).set({ runAfter: null }).where(eq(jobs.id, aJob.id));
    const ran2: string[] = [];
    const vc = await visual("c.jpg", false);
    await drain(duringPassOf(a.id, "end", async () => void (await launch([caisse.id], vc.id)), ran2));
    const aPasses = ran2.filter((x) => x === a.id).length;
    expect(aPasses).toBeGreaterThanOrEqual(2);
    expect(aPasses).toBeLessThanOrEqual(3);
    const after = await lastJobOf(a.id);
    if (after.status === "waiting") {
      expect(after.runAfter!.getTime()).toBeGreaterThan(b.deps.now().getTime());
    }
    // Une file de plus sans avancer l'horloge : rien ne repasse.
    const ran3: string[] = [];
    await drain(recording(ran3));
    expect(ran3).toEqual([]);
  });

  it("client désactivé au DÉBUT du passage de A qui attend B : A retirée sans avancer l'horloge (T32)", async () => {
    const { a, aEventId } = await aWaitingForB();
    const frozen = offset;
    await drain(duringPassOf(a.id, "start", async () => void (await disableA())));
    expect(offset).toBe(frozen);
    expect(b.mock.state.events.has(aEventId)).toBe(false);
    expect(eventIdsOn(group(vitrine))).toEqual([]);
  });

  // ── Attente du visuel de A (waitForMedia) ──

  it("A attend son propre visuel (en préparation dans Xibo) ; arrêt pendant ce passage : la tâche repasse tout de suite (pas 20 s) et A n'est jamais diffusée, même quand le visuel devient prêt", async () => {
    const va = await visual("a.jpg", false);
    const a = (await launch([vitrine.id], va.id)).broadcast;
    let jobId = "";
    const ran: string[] = [];
    const frozen = offset;
    await drain(
      duringPassOf(
        a.id,
        "end",
        async (run) => {
          jobId = run.job.id;
          await stop(a.id);
        },
        ran,
      ),
    );
    expect(offset).toBe(frozen);
    expect(ran.filter((x) => x === a.id).length, "la tâche n'a pas repassé après l'arrêt").toBeGreaterThanOrEqual(2);
    const j = await jobById(jobId);
    expect(j.status === "waiting" && j.error === EXPRESS_MESSAGES.mediaPreparing, "tâche toujours « visuel en préparation »").toBe(false);
    release(va);
    advance(b.deps.config.mediaConversionRecheckMs + SEC);
    await drain();
    expect(eventIdsOn(group(vitrine))).toEqual([]);
    expect((await row(a.id)).xiboEventId).toBeNull();
  });

  it("A attend son propre visuel ; client désactivé pendant ce passage : la tâche repasse tout de suite et A n'est jamais diffusée", async () => {
    const va = await visual("a.jpg", false);
    const a = (await launch([vitrine.id], va.id)).broadcast;
    const ran: string[] = [];
    const frozen = offset;
    await drain(duringPassOf(a.id, "end", async () => void (await disableA()), ran));
    expect(offset).toBe(frozen);
    expect(ran.filter((x) => x === a.id).length).toBeGreaterThanOrEqual(2);
    release(va);
    advance(b.deps.config.mediaConversionRecheckMs + SEC);
    await drain();
    expect(eventIdsOn(group(vitrine))).toEqual([]);
  });

  it("A attend son propre visuel, rien ne change : délai ordinaire (revérification du visuel), un seul passage, pas de boucle", async () => {
    const va = await visual("a.jpg", false);
    const a = (await launch([vitrine.id], va.id)).broadcast;
    const ran: string[] = [];
    await drain(recording(ran));
    expect(ran.filter((x) => x === a.id)).toHaveLength(1);
    const j = await lastJobOf(a.id);
    expect(j).toMatchObject({ status: "waiting", error: EXPRESS_MESSAGES.mediaPreparing });
    expectDelay(j.runAfter!.getTime() - b.deps.now().getTime(), b.deps.config.mediaConversionRecheckMs);
  });

  // ── Bail perdu (T125) ──

  it("bail expiré : la tâche de A est reprise par un autre passage (qui attend B et pose son délai) pendant qu'une demande arrive ; l'ancien passage finit « en attente » avec la garde et n'écrit rien", async () => {
    const { a, aJob, aEventId } = await aWaitingForB();
    let secondRunAfter: Date | null = null;
    let secondAttempts = -1;
    await drain(
      duringPassOf(a.id, "end", async () => {
        // Le bail du premier passage expire ; un autre worker reprend la tâche et fait son passage complet.
        advance(b.deps.config.jobLeaseMs + SEC);
        expect(await runNextJob(b.deps, JOB_HANDLERS)).toBe(true);
        const second = await jobById(aJob.id);
        expect(second).toMatchObject({ status: "waiting", error: EXPRESS_WAITING_REPLACEMENT });
        secondRunAfter = second.runAfter;
        secondAttempts = second.attempts;
        // Une demande arrive ensuite (compteur changé par rapport à celui lu par le premier passage).
        await b.handle.db
          .update(jobs)
          .set({ payload: sql`${jobs.payload} || jsonb_build_object('syncRequests', 99)` })
          .where(eq(jobs.id, aJob.id));
      }),
      1,
    ).catch((e: unknown) => {
      // `drain` borné à une tâche : seule l'erreur « file sans fin » est attendue ici.
      if (!(e instanceof Error) || e.message !== "file sans fin") throw e;
    });
    const after = await jobById(aJob.id);
    expect(after.status).toBe("waiting");
    expect(after.attempts).toBe(secondAttempts);
    expect(after.runAfter!.getTime(), "l'ancien passage a écrit run_after malgré le bail perdu").toBe(secondRunAfter!.getTime());
    // A toujours à l'écran (attente de B) : rien n'a été retiré par l'ancien passage.
    expect(eventIdsOn(group(vitrine))).toEqual([aEventId]);
  });
});

// ── Autres types de tâches et cas du runner (garde générique) ──

describe("T135 QA tour 3 — runner : garde seulement là où elle est fournie", () => {
  const DELAY = 7 * MIN;

  async function passOnce(
    type: "sync_campaign" | "publish" | "sync_express",
    payload: Record<string, unknown>,
    during: (id: string) => Promise<void>,
    guard?: { key: string; value: unknown },
  ) {
    const [j] = await b.handle.db.insert(jobs).values({ type, clientId: b.ids.A, createdByRole: "system", payload }).returning();
    const handler = {
      async run(run: JobRun) {
        await during(run.job.id);
        return { status: "waiting" as const, message: "En attente.", retryInMs: DELAY, ...(guard && { recheckNowIfPayloadChanged: guard }) };
      },
    };
    const before = b.deps.now().getTime();
    expect(await runNextJob(b.deps, { [type]: handler } as JobHandlers)).toBe(true);
    const r = await jobById(j!.id);
    await b.handle.db.delete(jobs).where(eq(jobs.id, j!.id));
    expect(r.status).toBe("waiting");
    return r.runAfter!.getTime() - before;
  }
  /** Délai écrit : tout de suite (0) ou `DELAY`, à la durée du passage près (vraie horloge). */
  const now0 = (d: number) => expect(d >= 0 && d < 3 * SEC, `délai ${d} ms au lieu de « tout de suite »`).toBe(true);
  const later = (d: number) => expect(d >= DELAY && d < DELAY + 3 * SEC, `délai ${d} ms au lieu de ${DELAY}`).toBe(true);
  const bump = (key: string, value: unknown) => async (id: string) =>
    void (await b.handle.db
      .update(jobs)
      .set({ payload: sql`${jobs.payload} || jsonb_build_object(${key}::text, ${JSON.stringify(value)}::jsonb)` })
      .where(eq(jobs.id, id)));
  const nothing = async () => {};

  it("campagne et publication sans garde : une demande pendant le passage ne change pas le délai (comportement d'avant)", async () => {
    later(await passOnce("sync_campaign", { syncRequests: 1 }, bump("syncRequests", 2)));
    later(await passOnce("publish", { publishRequests: 1 }, bump("publishRequests", 2)));
  });

  it("garde générique : compteur absent puis posé → tout de suite ; absent et resté absent → délai ; objet égal à l'ordre des clés près → délai ; deux hausses → tout de suite", async () => {
    now0(await passOnce("sync_express", {}, bump("syncRequests", 1), { key: "syncRequests", value: undefined }));
    later(await passOnce("sync_express", {}, nothing, { key: "syncRequests", value: undefined }));
    later(await passOnce("sync_express", { k: { a: 1, b: 2 } }, bump("k", { b: 2, a: 1 }), { key: "k", value: { a: 1, b: 2 } }));
    const twice = async (id: string) => {
      await bump("syncRequests", 6)(id);
      await bump("syncRequests", 7)(id);
    };
    now0(await passOnce("sync_express", { syncRequests: 5 }, twice, { key: "syncRequests", value: 5 }));
  });
});

// ── File vidéo (attente de la version longue) ──

describe.skipIf(!HAS_FFMPEG)("T135 QA tour 3 — garde et file vidéo (vrai ffmpeg)", () => {
  const LIMITS: VideoLoopLimits = { targetSeconds: 10, maxBytes: 50_000_000, maxSourceSeconds: 300 };
  let workDir: string;
  let sample: string;
  let duringBuild: (() => Promise<void>) | null = null;

  beforeAll(async () => {
    workDir = await mkdtemp(path.join(tmpdir(), "tevee-t135-qa3-"));
    sample = path.join(workDir, "court.mp4");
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
  });
  afterAll(async () => {
    await rm(workDir, { recursive: true, force: true });
  });
  beforeEach(() => {
    duringBuild = null;
  });

  function handlers(hookGeneral?: (run: JobRun) => Promise<void>): JobHandlers {
    const tools = async (): Promise<MediaTools> => {
      const hook = duringBuild;
      duringBuild = null;
      if (hook) await hook();
      return getMediaTools();
    };
    const real = createSyncExpressHandler({ limits: LIMITS, tools });
    let used = false;
    return {
      ...JOB_HANDLERS,
      sync_express: {
        ...real,
        run: async (run) => {
          const outcome = await real.run(run);
          if (hookGeneral && !used && run.queue === "general") {
            used = true;
            await hookGeneral(run);
          }
          return outcome;
        },
      },
    };
  }

  async function makeVideo(name: string) {
    const [m] = await b.handle.db
      .insert(media)
      .values({ clientId: b.ids.A, name, type: "video", sizeBytes: 12_000, mimeType: "video/mp4", durationMs: 2000 })
      .returning();
    const file = path.join(b.deps.config.storageDir, mediaFilePath(m!)!);
    await mkdir(path.dirname(file), { recursive: true });
    await copyFile(sample, file);
    const s = b.mock.state;
    const xiboMediaId = nextId(s, "media");
    s.media.set(xiboMediaId, {
      mediaId: xiboMediaId,
      name: xiboMediaName(m!.id),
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
    await b.handle.db.update(media).set({ xiboMediaId }).where(eq(media.id, m!.id));
    return { ...m!, xiboMediaId };
  }

  it("arrêt de A pendant le passage de la file générale qui l'envoie dans la file vidéo : la file vidéo ne la prend pas, la file générale la reprend tout de suite et retire A, sans avancer l'horloge", async () => {
    const vitrine = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    const clip = await makeVideo("clip");
    const now = b.deps.now();
    const a = (await createExpressBroadcast(b.ctx.a, { mediaId: clip.id, screenIds: [vitrine.id], endsAt: new Date(now.getTime() + HOUR) }, { data, now })).broadcast;
    let built = false;
    duringBuild = async () => void (built = true);
    const h = handlers(async () => void (await stop(a.id)));
    const frozen = offset;
    expect(await runNextJob(b.deps, h, { queue: "general" })).toBe(true);
    const aJob = await lastJobOf(a.id);
    expect(aJob.status).toBe("waiting");
    expect(aJob.runAfter!.getTime()).toBeLessThanOrEqual(b.deps.now().getTime());
    expect(await runNextJob(b.deps, h, { queue: "video" })).toBe(false);
    for (let i = 0; i < 20 && (await runNextJob(b.deps, h, { queue: "general" })); i++);
    expect(offset).toBe(frozen);
    expect(built).toBe(false);
    expect(eventIdsOn(vitrine.xiboDisplayGroupId!)).toEqual([]);
    expect((await row(a.id)).xiboEventId).toBeNull();
  });

  it("arrêt de A pendant la fabrication de sa version longue (file vidéo) : retour immédiat dans la file générale et A retirée, sans avancer l'horloge ; puis plus rien ne tourne", async () => {
    const vitrine = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    const clip = await makeVideo("clip");
    const now = b.deps.now();
    const a = (await createExpressBroadcast(b.ctx.a, { mediaId: clip.id, screenIds: [vitrine.id], endsAt: new Date(now.getTime() + HOUR) }, { data, now })).broadcast;
    const h = handlers();
    expect(await runNextJob(b.deps, h, { queue: "general" })).toBe(true);
    const aEventId = (await row(a.id)).xiboEventId!;
    const aJob = await lastJobOf(a.id);
    expect(aJob).toMatchObject({ status: "waiting", error: EXPRESS_PREPARING_LOOP });
    expect(aJob.payload[EXPRESS_VIDEO_KEY]).toMatchObject({ step: "build" });
    duringBuild = async () => void (await stop(a.id));
    const frozen = offset;
    expect(await runNextJob(b.deps, h, { queue: "video" })).toBe(true);
    expect(await runNextJob(b.deps, h, { queue: "general" })).toBe(true);
    expect(offset).toBe(frozen);
    expect(b.mock.state.events.has(aEventId)).toBe(false);
    let passes = 0;
    while ((await runNextJob(b.deps, h, { queue: "general" })) || (await runNextJob(b.deps, h, { queue: "video" }))) {
      if (++passes > 20) throw new Error("file sans fin");
    }
    expect(eventIdsOn(vitrine.xiboDisplayGroupId!)).toEqual([]);
  });
});
