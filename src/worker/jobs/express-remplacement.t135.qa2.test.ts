// T135 (QA, tour 2) : cas limites de la lecture transitive (`expressReplacementChain`)
// et du réveil de proche en proche (`wakeExpressJobsWaitingForChain`). La tâche de A
// est « en cours » (en plein passage) quand C reprend B : elle n'est pas modifiée et
// ne connaît que B ; elle doit quand même voir C, sans jamais d'alternance (T74), dans
// le plafond d'attente, et seulement chez son client. Avec le vrai worker et le Xibo
// simulé. Horloge du banc décalée depuis la vraie date, aucune date fixe (règle T38).
import { spawnSync } from "node:child_process";
import { copyFile, mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { and, eq, inArray } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { nextId } from "../../../mock-xibo/state";
import { setClientActive } from "@/server/admin/management";
import {
  createDataAccess,
  EXPRESS_REPLACED_BY_KEY,
  EXPRESS_REPLACEMENT_CHAIN_MAX,
  EXPRESS_WAITING_REPLACEMENT,
  type DataAccess,
} from "@/server/auth";
import { expressBroadcasts, jobs, media, screens } from "@/server/db/schema";
import { EXPRESS_PRIORITY } from "@/server/express/rules";
import { cancelExpressBroadcast, createExpressBroadcast } from "@/server/express/service";
import { mediaFilePath, xiboMediaName } from "@/server/media/paths";
import { HAS_FFMPEG, TEST_FFMPEG } from "@/server/media/test-samples";
import { getMediaTools, type MediaTools } from "@/server/media/tools";
import { assignScreen } from "@/server/screens/assignment";
import { closeSharedDatabase, createBench, type Bench } from "../test-utils";
import { createSyncExpressHandler, EXPRESS_PREPARING_LOOP, replacementWaitLimitMs } from "./express";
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
/** Tâches encore « en attente » de la diffusion qui les remplace (une tâche qui attend son propre visuel n'en est pas). */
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

describe("T135 QA tour 2 — tâche de A en plein passage, lecture transitive et réveil de proche en proche", () => {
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

  const visual = (name: string, ready: boolean, clientId = b.ids.A) => makeMedia(name, clientId, ready ? 1 : 0);

  function launch(screenIds: string[], mediaId: string, opts: { ctx?: typeof b.ctx.a; endsAt?: Date } = {}) {
    const now = b.deps.now();
    return createExpressBroadcast(
      opts.ctx ?? b.ctx.a,
      { mediaId, screenIds, endsAt: opts.endsAt ?? new Date(now.getTime() + HOUR) },
      { data, now },
    );
  }

  /**
   * A (prête) à l'antenne sur la Vitrine ; une minute plus tard B (visuel en
   * préparation) la reprend sur `takenIds`. Après le passage du worker, la tâche
   * de A attend B ; son délai est rendu échu (celui du visuel de B, non).
   */
  async function aWaitingForB(takenIds: string[], opts: { endsAt?: Date } = {}) {
    const a = (await launch([vitrine.id], promo.id, opts)).broadcast;
    await runAll();
    const aEventId = (await row(a.id)).xiboEventId!;
    expect(aEventId).not.toBeNull();
    advance(MIN);
    const vb = await visual("b.jpg", false);
    const bb = (await launch(takenIds, vb.id)).broadcast;
    await runAll();
    const aJob = await lastJobOf(a.id);
    expect(aJob).toMatchObject({ status: "waiting", error: EXPRESS_WAITING_REPLACEMENT });
    expect(replacedByOf(aJob)).toEqual([bb.id]);
    await b.handle.db.update(jobs).set({ runAfter: null }).where(eq(jobs.id, aJob.id));
    advance(5 * SEC);
    return { a, bb, vb, aEventId, aJob };
  }

  /**
   * Handlers du worker : `during` est appelé une fois pendant le passage de la
   * tâche de `broadcastId`, au début (avant sa vérification) ou à la fin (après
   * sa décision, avant l'écriture du résultat). La tâche est « en cours » en base.
   * `ran` reçoit, dans l'ordre, la diffusion de chaque tâche `sync_express` passée.
   */
  function duringPassOf(
    broadcastId: string,
    at: "start" | "end",
    during: (run: JobRun) => Promise<void>,
    ran: string[] = [],
  ): JobHandlers {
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

  /** Handlers qui notent seulement la diffusion de chaque tâche `sync_express` passée. */
  function recording(ran: string[]): JobHandlers {
    const real = JOB_HANDLERS.sync_express!;
    return {
      ...JOB_HANDLERS,
      sync_express: {
        ...real,
        run: async (run) => {
          ran.push(String(run.job.payload.broadcastId));
          return real.run(run);
        },
      },
    };
  }

  /**
   * Fait tourner la file une tâche à la fois. Après chaque tâche, sur chaque écran :
   * au plus deux passages express ; deux, jamais pendant plus d'une tâche d'affilée
   * (courte superposition de T133) ; et rien de superposé à la fin. Renvoie, pour
   * chaque tâche passée, les passages express sur la Vitrine et la Caisse.
   * `always` : la Vitrine n'est jamais rendue au contenu habituel.
   */
  async function drain(handlers: JobHandlers = JOB_HANDLERS, opts: { always?: boolean; maxRuns?: number } = {}) {
    const watched = [group(vitrine), group(caisse), group(comptoirB)];
    const log: { vitrine: number[]; caisse: number[] }[] = [];
    let overlap = new Set<number>();
    for (let i = 0; i < (opts.maxRuns ?? 80); i++) {
      const ran = await runNextJob(b.deps, handlers);
      if (!ran) break;
      const current = new Set<number>();
      for (const g of watched) {
        const n = expressEventsOn(g).length;
        expect(n, `groupe ${g} : ${n} passages express`).toBeLessThanOrEqual(2);
        if (n === 2) {
          expect(overlap.has(g), `groupe ${g} : deux passages express pendant plus d'une tâche`).toBe(false);
          current.add(g);
        }
      }
      if (opts.always) expect(eventIdsOn(group(vitrine)).length, "Vitrine rendue au contenu habituel").toBeGreaterThanOrEqual(1);
      overlap = current;
      log.push({ vitrine: eventIdsOn(group(vitrine)), caisse: eventIdsOn(group(caisse)) });
      if (i === (opts.maxRuns ?? 80) - 1) throw new Error("file sans fin");
    }
    expect([...overlap]).toEqual([]);
    return log;
  }

  /** Avance l'horloge par pas de `stepMs` et vide la file à chaque pas, jusqu'à `until` (vrai) ou `maxMs`. */
  async function stepUntil(until: () => Promise<boolean>, maxMs: number, stepMs = b.deps.config.waitingRecheckMs, opts: { always?: boolean } = {}) {
    let elapsed = 0;
    while (!(await until())) {
      if (elapsed >= maxMs) return null;
      advance(stepMs);
      elapsed += stepMs;
      await drain(JOB_HANDLERS, opts);
    }
    return elapsed;
  }


  // ── Tâche de A en plein passage quand C reprend B ──

  it("B entièrement reprise par C (prête) pendant le passage de A (après sa vérification) : C démarre, A part au passage suivant, sans avancer l'horloge ; la tâche de A n'est jamais modifiée", async () => {
    const { a, bb, aEventId, aJob } = await aWaitingForB([vitrine.id]);
    const ready = await visual("c.jpg", true);
    let c = "";
    const ran: string[] = [];
    const handlers = duringPassOf(
      a.id,
      "end",
      async (run) => {
        const before = await jobById(run.job.id);
        c = (await launch([vitrine.id], ready.id)).broadcast.id;
        const after = await jobById(run.job.id);
        expect(after).toMatchObject({ status: "running", runAfter: before.runAfter, attempts: before.attempts });
        expect(after.payload).toEqual(before.payload);
      },
      ran,
    );
    const frozen = offset;
    const log = await drain(handlers);
    expect(offset).toBe(frozen);
    expect(await row(bb.id)).toMatchObject({ status: "cancelled", cancelReason: "replaced", xiboEventId: null });
    const cRow = await row(c);
    expect(cRow.status).toBe("active");
    // Passage de C (première fois que C est à l'écran), puis A retirée à la tâche suivante.
    const cSeen = log.findIndex((s) => s.vitrine.includes(cRow.xiboEventId!));
    const aGone = log.findIndex((s) => !s.vitrine.includes(aEventId));
    expect(ran[cSeen]).toBe(c);
    expect(aGone).toBe(cSeen + 1);
    expect(ran[aGone]).toBe(a.id);
    expect(eventIdsOn(group(vitrine))).toEqual([cRow.xiboEventId]);
    expect(await row(a.id)).toMatchObject({ status: "cancelled", xiboEventId: null });
    // La tâche de A (celle qui était en cours) a gardé son replacedBy d'origine.
    expect(replacedByOf(await jobById(aJob.id))).toEqual([bb.id]);
    expect(await stuckJobs()).toEqual([]);
  });

  it("B entièrement reprise par C (en préparation) pendant le passage de A : A seule sur la Vitrine pendant toute la préparation (jamais le contenu habituel), puis C seule, A partie au passage qui suit le démarrage de C", async () => {
    const { a, bb, aEventId } = await aWaitingForB([vitrine.id]);
    const vc = await visual("c.jpg", false);
    let c = "";
    await drain(duringPassOf(a.id, "end", async () => void (c = (await launch([vitrine.id], vc.id)).broadcast.id)), { always: true });
    expect(await row(bb.id)).toMatchObject({ status: "cancelled", cancelReason: "replaced" });
    // Plusieurs revérifications (10 min) : A reste seule ; la tâche revérifie au moins toutes les minutes.
    for (let i = 0; i < 10; i++) {
      advance(b.deps.config.waitingRecheckMs);
      await drain(JOB_HANDLERS, { always: true });
      const aJob = await lastJobOf(a.id);
      expect(aJob).toMatchObject({ status: "waiting", error: EXPRESS_WAITING_REPLACEMENT });
      expect(aJob.runAfter!.getTime() - b.deps.now().getTime()).toBeLessThanOrEqual(b.deps.config.waitingRecheckMs);
      expect(eventIdsOn(group(vitrine))).toEqual([aEventId]);
    }
    release(vc);
    advance(b.deps.config.mediaConversionRecheckMs + SEC);
    const ran: string[] = [];
    const log = await drain(recording(ran), { always: true });
    const cRow = await row(c);
    expect(cRow.status).toBe("active");
    const cSeen = log.findIndex((s) => s.vitrine.includes(cRow.xiboEventId!));
    const aGone = log.findIndex((s) => !s.vitrine.includes(aEventId));
    expect(ran[cSeen]).toBe(c);
    expect(aGone).toBe(cSeen + 1);
    expect(eventIdsOn(group(vitrine))).toEqual([cRow.xiboEventId]);
    expect(await stuckJobs()).toEqual([]);
  });

  it("C (prête) reprend à B la Caisse seulement (aucun écran de A) pendant le passage de A : règle par diffusion, A part au passage qui suit le démarrage de C et la Vitrine revient au contenu habituel jusqu'au démarrage de B (au plus l'attente du visuel de B)", async () => {
    const { a, bb, vb, aEventId } = await aWaitingForB([vitrine.id, caisse.id]);
    const ready = await visual("c.jpg", true);
    let c = "";
    const ran: string[] = [];
    const log = await drain(duringPassOf(a.id, "end", async () => void (c = (await launch([caisse.id], ready.id)).broadcast.id), ran));
    const cRow = await row(c);
    expect(cRow.status).toBe("active");
    expect(eventIdsOn(group(caisse))).toEqual([cRow.xiboEventId]);
    // Observation (docs/decisions.md, T135 : « une diffusion qui a repris à B des écrans que A n'avait pas
    // compte aussi ») : A est retirée de la Vitrine dès que C démarre sur la Caisse, alors que B se prépare.
    const aGone = log.findIndex((s) => !s.vitrine.includes(aEventId));
    expect(ran[aGone]).toBe(a.id);
    expect(b.mock.state.events.has(aEventId)).toBe(false);
    expect(eventIdsOn(group(vitrine))).toEqual([]);
    expect(await row(bb.id)).toMatchObject({ status: "pending", xiboEventId: null });
    release(vb);
    advance(b.deps.config.mediaConversionRecheckMs + SEC);
    await drain();
    const bRow = await row(bb.id);
    expect(bRow.status).toBe("active");
    expect(eventIdsOn(group(vitrine))).toEqual([bRow.xiboEventId]);
    expect(eventIdsOn(group(caisse))).toEqual([cRow.xiboEventId]);
  });

  it("C (en préparation) reprend à B la Caisse seulement pendant le passage de A, puis B échoue (visuel jamais prêt) : observation de l'attente de A pour C, qui ne concerne aucun de ses écrans (bornée au plafond de C)", async () => {
    const { a, bb, aEventId } = await aWaitingForB([vitrine.id, caisse.id]);
    const bStart = (await row(bb.id)).startsAt.getTime();
    // A revérifie pendant 9 minutes, puis C (en préparation) reprend la Caisse à B pendant un passage de A.
    for (let i = 0; i < 9; i++) {
      advance(b.deps.config.waitingRecheckMs);
      await drain(JOB_HANDLERS, { always: true });
    }
    await b.handle.db.update(jobs).set({ runAfter: null }).where(eq(jobs.id, (await lastJobOf(a.id)).id));
    const vc = await visual("c.jpg", false);
    let c = "";
    await drain(duringPassOf(a.id, "end", async () => void (c = (await launch([caisse.id], vc.id)).broadcast.id)), { always: true });
    const cStart = (await row(c)).startsAt.getTime();
    // B échoue à la fin de l'attente de son visuel (15 min après son début).
    const bFailed = await stepUntil(async () => (await row(bb.id)).status === "failed", 20 * MIN, MIN, { always: false });
    expect(bFailed).not.toBeNull();
    const failedAt = b.deps.now().getTime();
    expect(failedAt - bStart).toBeGreaterThanOrEqual(b.deps.config.mediaConversionWaitMs);
    // Après l'échec de B, A ne laisse sa place à rien sur la Vitrine ; elle attend C (Caisse), au plus son plafond.
    const aStillOn = b.mock.state.events.has(aEventId);
    const gone = await stepUntil(async () => !b.mock.state.events.has(aEventId), 30 * MIN, MIN);
    expect(gone).not.toBeNull();
    const goneAt = b.deps.now().getTime();
    // Jamais au-delà du plafond de C (+ un pas de revérification).
    expect(goneAt).toBeLessThanOrEqual(cStart + replacementWaitLimitMs(b.deps.config) + 2 * MIN);
    // Constat chiffré (voir compte rendu) : A est restée sur la Vitrine après l'échec de B.
    expect(aStillOn).toBe(true);
    expect(goneAt - failedAt).toBeGreaterThan(5 * MIN);
    expect(eventIdsOn(group(vitrine))).toEqual([]);
    expect(await stuckJobs()).toEqual([]);
  });

  it("fenêtre (2) documentée : C (en préparation) reprend la Vitrine à B (B garde la Caisse) pendant le passage de A, puis quelqu'un arrête B : A retirée, jamais d'alternance, Vitrine au contenu habituel au plus jusqu'au démarrage de C", async () => {
    const { a, bb, aEventId } = await aWaitingForB([vitrine.id, caisse.id]);
    const vc = await visual("c.jpg", false);
    let c = "";
    await drain(duringPassOf(a.id, "end", async () => void (c = (await launch([vitrine.id], vc.id)).broadcast.id)), { always: true });
    expect(await row(bb.id)).toMatchObject({ status: "pending" });
    advance(2 * MIN);
    await drain(JOB_HANDLERS, { always: true });
    expect(eventIdsOn(group(vitrine))).toEqual([aEventId]);
    await cancelExpressBroadcast(b.ctx.a, bb.id, { data, now: b.deps.now() });
    await drain();
    // Comportement décrit par docs/decisions.md (fenêtre 2) : A retirée sans avancer l'horloge.
    expect(b.mock.state.events.has(aEventId)).toBe(false);
    expect(eventIdsOn(group(vitrine))).toEqual([]);
    expect(await row(c)).toMatchObject({ status: "pending", xiboEventId: null });
    release(vc);
    advance(b.deps.config.mediaConversionRecheckMs + SEC);
    await drain();
    expect(eventIdsOn(group(vitrine))).toEqual([(await row(c)).xiboEventId]);
    expect(eventIdsOn(group(caisse))).toEqual([]);
    expect(await stuckJobs()).toEqual([]);
  });

  it("A partiellement reprise (Vitrine + Caisse, B en préparation sur la Vitrine) ; C (prête) reprend la Vitrine à B pendant le passage de A : C démarre, A réduite à la Caisse au passage suivant, jamais deux passages express sur la Vitrine plus d'une tâche", async () => {
    const a = (await launch([vitrine.id, caisse.id], promo.id)).broadcast;
    await runAll();
    const aEventId = (await row(a.id)).xiboEventId!;
    advance(MIN);
    const bb = (await launch([vitrine.id], (await visual("b.jpg", false)).id)).broadcast;
    await runAll();
    const aJob = await lastJobOf(a.id);
    expect(aJob).toMatchObject({ status: "waiting", error: EXPRESS_WAITING_REPLACEMENT });
    expect(replacedByOf(aJob)).toEqual([bb.id]);
    expect(await row(a.id)).toMatchObject({ status: "active" });
    await b.handle.db.update(jobs).set({ runAfter: null }).where(eq(jobs.id, aJob.id));
    advance(5 * SEC);
    const ready = await visual("c.jpg", true);
    let c = "";
    const ran: string[] = [];
    const frozen = offset;
    const log = await drain(duringPassOf(a.id, "end", async () => void (c = (await launch([vitrine.id], ready.id)).broadcast.id), ran));
    expect(offset).toBe(frozen);
    const cRow = await row(c);
    expect(cRow.status).toBe("active");
    const cSeen = log.findIndex((s) => s.vitrine.includes(cRow.xiboEventId!));
    const aOff = log.findIndex((s) => !s.vitrine.includes(aEventId));
    expect(ran[cSeen]).toBe(c);
    expect(aOff).toBe(cSeen + 1);
    expect(eventIdsOn(group(vitrine))).toEqual([cRow.xiboEventId]);
    expect(eventIdsOn(group(caisse))).toEqual([aEventId]);
    expect(await row(a.id)).toMatchObject({ status: "active", xiboEventId: aEventId });
    expect(await stuckJobs()).toEqual([]);
  });

  // ── Demande sur A pendant le passage de sa tâche (en attente de remplacement) ──
  //
  // DÉFAUT TROUVÉ PAR LA QA (rouges tant que non corrigés). Une demande sur A (arrêt « Réessayer
  // l'arrêt », désactivation du client) qui arrive pendant que la tâche de A est en plein passage
  // et décide d'attendre (« en attente » de remplacement) n'est pas vue : la demande change bien
  // le payload (compteur `syncRequests`, `replacedBy` retiré), mais le runner écrit ensuite
  // « en attente » avec run_after = maintenant + `waitingRecheckMs` (1 min). Pour une tâche qui
  // réussit, la même course fait repasser la tâche tout de suite (`onlyIfPayload`) ; l'issue
  // « en attente » n'a pas cet équivalent. Effet mesuré : arrêt demandé → A reste à l'écran
  // 60 s ; client désactivé → A reste jusqu'à la revérification du visuel de B (15 s ici, au plus
  // 20 s), au lieu d'être retirée tout de suite (docs/decisions.md, T133 : « si quelqu'un arrête A »
  // et « la désactivation la retire donc tout de suite » ; T32). Correction essayée puis retirée :
  // issue « en attente » avec une condition sur `syncRequests` (lue au début du passage) dans
  // l'écriture du runner : run_after = CASE WHEN compteur inchangé THEN plus tard ELSE maintenant END
  // (t133, t133.qa, t135.qa, ce fichier, t74 et t125 verts avec elle).

  it("« Réessayer l'arrêt » de A pendant le passage de sa tâche qui décide d'attendre B : A retirée tout de suite, sans avancer l'horloge", async () => {
    const { a, aEventId } = await aWaitingForB([vitrine.id]);
    const frozen = offset;
    await drain(duringPassOf(a.id, "end", async () => void (await cancelExpressBroadcast(b.ctx.a, a.id, { data, now: b.deps.now() }))));
    expect(offset).toBe(frozen);
    const aJob = await lastJobOf(a.id);
    expect(replacedByOf(aJob), "l'arrêt a bien retiré replacedBy").toBeUndefined();
    expect(b.mock.state.events.has(aEventId), "A encore à l'écran après l'arrêt demandé (tâche « en attente » 1 min)").toBe(false);
    expect(eventIdsOn(group(vitrine))).toEqual([]);
  });

  it("client désactivé pendant le passage de la tâche de A qui décide d'attendre B (sans autre reprise) : A retirée tout de suite (T32), sans avancer l'horloge", async () => {
    const { a, aEventId } = await aWaitingForB([vitrine.id]);
    const frozen = offset;
    await drain(duringPassOf(a.id, "end", async () => void (await setClientActive(b.ctx.admin, b.ids.A, false, { data, now: b.deps.now() }))));
    expect(offset).toBe(frozen);
    expect(b.mock.state.events.has(aEventId), "A encore à l'écran après la désactivation du client").toBe(false);
    expect(eventIdsOn(group(vitrine))).toEqual([]);
  });

  // ── Chaînes B → C → D ──

  it("chaîne B → C → D : A en plein passage quand C (prép.) reprend B, puis D (prête) reprend C pendant l'attente de A : D démarre, A part au passage suivant (réveil de proche en proche), sans avancer l'horloge", async () => {
    const { a, bb, aEventId } = await aWaitingForB([vitrine.id]);
    const vc = await visual("c.jpg", false);
    let c = "";
    await drain(duringPassOf(a.id, "end", async () => void (c = (await launch([vitrine.id], vc.id)).broadcast.id)), { always: true });
    advance(3 * MIN);
    await drain(JOB_HANDLERS, { always: true });
    const aJob = await lastJobOf(a.id);
    expect(aJob).toMatchObject({ status: "waiting", error: EXPRESS_WAITING_REPLACEMENT });
    // La tâche de A ne connaît toujours que B (elle était en cours lors de la reprise par C).
    expect(replacedByOf(aJob)).toEqual([bb.id]);
    const d = (await launch([vitrine.id], (await visual("d.jpg", true)).id)).broadcast.id;
    const frozen = offset;
    const ran: string[] = [];
    const log = await drain(recording(ran), { always: true });
    expect(offset).toBe(frozen);
    const dRow = await row(d);
    expect(dRow.status).toBe("active");
    expect(await row(c)).toMatchObject({ status: "cancelled", cancelReason: "replaced", xiboEventId: null });
    const aGone = log.findIndex((s) => !s.vitrine.includes(aEventId));
    const dSeen = log.findIndex((s) => s.vitrine.includes(dRow.xiboEventId!));
    // Au plus la courte superposition : A part avant ou juste après le passage de D.
    expect(aGone).toBeGreaterThanOrEqual(0);
    expect(aGone).toBeLessThanOrEqual(dSeen + 1);
    expect(eventIdsOn(group(vitrine))).toEqual([dRow.xiboEventId]);
    expect(await stuckJobs()).toEqual([]);
  });

  it("chaîne B → C → D : la tâche de A (qui connaît B et C) est en plein passage quand D (prête) reprend C : D démarre, A part au passage suivant", async () => {
    const { a, aEventId } = await aWaitingForB([vitrine.id]);
    const vc = await visual("c.jpg", false);
    const c = (await launch([vitrine.id], vc.id)).broadcast.id;
    await drain(JOB_HANDLERS, { always: true });
    const aJob = await lastJobOf(a.id);
    expect(replacedByOf(aJob)).toContain(c);
    await b.handle.db.update(jobs).set({ runAfter: null }).where(eq(jobs.id, aJob.id));
    advance(5 * SEC);
    const ready = await visual("d.jpg", true);
    let d = "";
    const ran: string[] = [];
    const frozen = offset;
    const log = await drain(duringPassOf(a.id, "end", async () => void (d = (await launch([vitrine.id], ready.id)).broadcast.id), ran), { always: true });
    expect(offset).toBe(frozen);
    const dRow = await row(d);
    expect(dRow.status).toBe("active");
    const dSeen = log.findIndex((s) => s.vitrine.includes(dRow.xiboEventId!));
    const aGone = log.findIndex((s) => !s.vitrine.includes(aEventId));
    expect(ran[dSeen]).toBe(d);
    expect(aGone).toBe(dSeen + 1);
    expect(eventIdsOn(group(vitrine))).toEqual([dRow.xiboEventId]);
    expect(await stuckJobs()).toEqual([]);
  });

  // ── Plafond toujours respecté avec la lecture transitive ──

  it("plafond : C (prép.) reprend B pendant le passage de A et ne devient jamais prête : A retirée au plus tard au plafond de C (jamais d'attente sans fin)", async () => {
    const { a, aEventId } = await aWaitingForB([vitrine.id]);
    const vc = await visual("c.jpg", false);
    let c = "";
    await drain(duringPassOf(a.id, "end", async () => void (c = (await launch([vitrine.id], vc.id)).broadcast.id)), { always: true });
    const cStart = (await row(c)).startsAt.getTime();
    const limit = replacementWaitLimitMs(b.deps.config);
    const gone = await stepUntil(async () => !b.mock.state.events.has(aEventId), 40 * MIN, MIN);
    expect(gone, "A jamais retirée").not.toBeNull();
    expect(b.deps.now().getTime()).toBeLessThanOrEqual(cStart + limit + MIN);
    expect((await lastJobOf(a.id)).status).toBe("succeeded");
    expect(await stuckJobs()).toEqual([]);
  });

  it("plafond : la chaîne grandit pendant l'attente (une reprise en préparation toutes les 10 min, A en plein passage à chaque fois) : chaque reprise repart de son plafond, mais A part au plus tard à sa propre fin", async () => {
    const endsAt = new Date(b.deps.now().getTime() + 45 * MIN);
    const { a, aEventId } = await aWaitingForB([vitrine.id], { endsAt });
    let goneAt = -1;
    const tick = async () => {
      advance(MIN);
      await drain();
      if (goneAt < 0 && !b.mock.state.events.has(aEventId)) goneAt = b.deps.now().getTime();
    };
    let reprises = 0;
    for (let i = 0; i < 6 && goneAt < 0; i++) {
      for (let k = 0; k < 9 && goneAt < 0; k++) await tick();
      if (goneAt >= 0) break;
      await b.handle.db.update(jobs).set({ runAfter: null }).where(eq(jobs.id, (await lastJobOf(a.id)).id));
      const v = await visual(`r${i}.jpg`, false);
      await drain(duringPassOf(a.id, "end", async () => void (await launch([vitrine.id], v.id, { endsAt: new Date(b.deps.now().getTime() + HOUR) }))));
      reprises++;
      await tick();
    }
    for (let k = 0; k < 60 && goneAt < 0; k++) await tick();
    // Plusieurs reprises en chaîne pendant l'attente, et A jamais retirée avant sa fin (chaque reprise est attendue)…
    expect(reprises).toBeGreaterThanOrEqual(4);
    expect(goneAt).toBeGreaterThanOrEqual(endsAt.getTime());
    // … mais au plus tard à sa propre fin (+ un pas), même si de nouvelles reprises en préparation arrivent.
    expect(goneAt).toBeLessThanOrEqual(endsAt.getTime() + MIN);
    expect(await stuckJobs()).toEqual([]);
  });

  // ── Chaîne posée en base : borne, cycle, isolation ──

  /** Diffusion du client donné posée en base (commencée), avec son visuel. */
  async function broadcastRow(clientId: string, status: "pending" | "active" | "cancelled", mediaId: string | null) {
    const now = b.deps.now();
    const [r] = await b.handle.db
      .insert(expressBroadcasts)
      .values({
        clientId,
        mediaId,
        status,
        ...(status === "cancelled" ? { cancelReason: "replaced" } : {}),
        startsAt: new Date(now.getTime() - SEC),
        endsAt: new Date(now.getTime() + HOUR),
      })
      .returning();
    return r!.id;
  }
  async function jobRow(clientId: string, broadcastId: string, replacedBy: unknown) {
    const [j] = await b.handle.db
      .insert(jobs)
      .values({
        type: "sync_express",
        clientId,
        createdByRole: "system",
        status: "succeeded",
        payload: { broadcastId, syncRequests: 0, [EXPRESS_REPLACED_BY_KEY]: replacedBy },
      })
      .returning();
    return j!;
  }
  /** B annulée (reprise) ; sa tâche active reçoit `next` dans son replacedBy. */
  async function bReplacedBy(bb: string, next: string[]) {
    await b.handle.db.update(expressBroadcasts).set({ status: "cancelled", cancelReason: "replaced" }).where(eq(expressBroadcasts.id, bb));
    const bJob = await lastJobOf(bb);
    await b.handle.db.update(jobs).set({ payload: { ...bJob.payload, [EXPRESS_REPLACED_BY_KEY]: next } }).where(eq(jobs.id, bJob.id));
  }

  it("chaîne de reprises plus longue que la borne : jusqu'à la borne, A attend la dernière (en préparation) ; au-delà, elle n'est plus vue et A est retirée ; ni plantage ni boucle", async () => {
    const { a, bb, aEventId } = await aWaitingForB([vitrine.id]);
    const preparing = await visual("x.jpg", false);
    // B → X1 → … → X(max) : la dernière (la max-ième ajoutée) est vivante, en préparation.
    const xs: string[] = [];
    for (let i = 0; i < EXPRESS_REPLACEMENT_CHAIN_MAX; i++) {
      xs.push(await broadcastRow(b.ids.A, i === EXPRESS_REPLACEMENT_CHAIN_MAX - 1 ? "pending" : "cancelled", preparing.id));
    }
    await bReplacedBy(bb.id, [xs[0]!]);
    for (let i = 0; i + 1 < xs.length; i++) await jobRow(b.ids.A, xs[i]!, [xs[i + 1]]);
    await drain(JOB_HANDLERS, { always: true });
    expect(await lastJobOf(a.id)).toMatchObject({ status: "waiting", error: EXPRESS_WAITING_REPLACEMENT });
    expect(eventIdsOn(group(vitrine))).toEqual([aEventId]);

    // Un maillon de plus : la diffusion vivante est la (max+1)-ième, hors borne.
    await b.handle.db.update(expressBroadcasts).set({ status: "cancelled", cancelReason: "replaced" }).where(eq(expressBroadcasts.id, xs.at(-1)!));
    const beyond = await broadcastRow(b.ids.A, "pending", preparing.id);
    await jobRow(b.ids.A, xs.at(-1)!, [beyond]);
    advance(b.deps.config.waitingRecheckMs + SEC);
    await drain();
    expect(b.mock.state.events.has(aEventId)).toBe(false);
    expect((await lastJobOf(a.id)).status).toBe("succeeded");
  });

  it("cycle artificiel B → C → B (C vivante en préparation, A elle-même dans la liste de C) : A attend C sans boucle, puis part au plafond", async () => {
    const { a, bb, aEventId } = await aWaitingForB([vitrine.id]);
    const preparing = await visual("x.jpg", false);
    const c = await broadcastRow(b.ids.A, "pending", preparing.id);
    await bReplacedBy(bb.id, [c, bb.id]);
    await jobRow(b.ids.A, c, [bb.id, a.id, c]);
    const aJob = await lastJobOf(a.id);
    await jobRow(b.ids.A, a.id, [bb.id, c]); // Une autre tâche (finie) de A elle-même.
    await drain(JOB_HANDLERS, { always: true });
    expect(await jobById(aJob.id)).toMatchObject({ status: "waiting", error: EXPRESS_WAITING_REPLACEMENT });
    expect(eventIdsOn(group(vitrine))).toEqual([aEventId]);
    const cStart = (await row(c)).startsAt.getTime();
    await stepUntil(async () => !b.mock.state.events.has(aEventId), 40 * MIN, MIN);
    expect(b.mock.state.events.has(aEventId)).toBe(false);
    expect(b.deps.now().getTime()).toBeLessThanOrEqual(cStart + replacementWaitLimitMs(b.deps.config) + MIN);
  });

  it("isolation : une diffusion à l'antenne d'un autre client glissée dans la chaîne, et une tâche de l'autre client qui nomme B, ne sont jamais lues : A attend toujours B (en préparation)", async () => {
    // Client B : Y à l'antenne (si elle était lue, A serait retirée tout de suite).
    const y = (await launch([comptoirB.id], (await visual("pain.jpg", true, b.ids.B)).id, { ctx: b.ctx.b })).broadcast;
    await runAll();
    expect((await row(y.id)).status).toBe("active");
    const { a, bb, aEventId } = await aWaitingForB([vitrine.id]);
    // La tâche (client A) de B nomme Y ; une tâche de l'autre client a pour diffusion B et nomme Y.
    const bJob = await lastJobOf(bb.id);
    await b.handle.db.update(jobs).set({ payload: { ...bJob.payload, [EXPRESS_REPLACED_BY_KEY]: [y.id] } }).where(eq(jobs.id, bJob.id));
    await jobRow(b.ids.B, bb.id, [y.id]);
    // Et une tâche (client A) dont la diffusion est Y (autre client) : jamais suivie non plus.
    const hidden = await broadcastRow(b.ids.A, "active", promo.id);
    await jobRow(b.ids.A, y.id, [hidden]);
    await drain(JOB_HANDLERS, { always: true });
    expect(await lastJobOf(a.id)).toMatchObject({ status: "waiting", error: EXPRESS_WAITING_REPLACEMENT });
    expect(eventIdsOn(group(vitrine))).toEqual([aEventId]);
    expect(eventIdsOn(group(comptoirB))).toEqual([(await row(y.id)).xiboEventId]);
    // Une nouvelle demande sur Y (client B) ne réveille pas la tâche de A.
    const aJob = await lastJobOf(a.id);
    const due = aJob.runAfter;
    await cancelExpressBroadcast(b.ctx.b, y.id, { data, now: b.deps.now() });
    await runAll();
    expect((await jobById(aJob.id)).runAfter).toEqual(due);
    expect(eventIdsOn(group(vitrine))).toEqual([aEventId]);
  });

  // ── Désactivation, annulation, échec dans la chaîne ──

  it("client désactivé pendant le passage de A, juste après la reprise de B par C (prép.) : A retirée sans avancer l'horloge (T32), ni B ni C à l'écran", async () => {
    const { a, bb, aEventId } = await aWaitingForB([vitrine.id]);
    const vc = await visual("c.jpg", false);
    let c = "";
    const frozen = offset;
    await drain(
      duringPassOf(a.id, "end", async () => {
        c = (await launch([vitrine.id], vc.id)).broadcast.id;
        await setClientActive(b.ctx.admin, b.ids.A, false, { data, now: b.deps.now() });
      }),
    );
    expect(offset).toBe(frozen);
    expect(b.mock.state.events.has(aEventId)).toBe(false);
    expect((await row(a.id)).xiboEventId).toBeNull();
    expect((await row(bb.id)).xiboEventId).toBeNull();
    expect((await row(c)).xiboEventId).toBeNull();
    expect(eventIdsOn(group(vitrine))).toEqual([]);
    expect(await stuckJobs()).toEqual([]);
  });

  it("client désactivé pendant l'attente de A qui ne connaît C que par la chaîne : A retirée sans avancer l'horloge", async () => {
    const { a, aEventId } = await aWaitingForB([vitrine.id]);
    const vc = await visual("c.jpg", false);
    await drain(duringPassOf(a.id, "end", async () => void (await launch([vitrine.id], vc.id))), { always: true });
    advance(2 * MIN);
    await drain(JOB_HANDLERS, { always: true });
    expect(await lastJobOf(a.id)).toMatchObject({ status: "waiting", error: EXPRESS_WAITING_REPLACEMENT });
    const frozen = offset;
    await setClientActive(b.ctx.admin, b.ids.A, false, { data, now: b.deps.now() });
    await drain();
    expect(offset).toBe(frozen);
    expect(b.mock.state.events.has(aEventId)).toBe(false);
    expect(eventIdsOn(group(vitrine))).toEqual([]);
  });

  it("C (prép.) reprend B pendant le passage de A, puis le commerçant annule C : A retirée au plus tard à la revérification du visuel de B ou C (20 s), avant son propre délai (1 min)", async () => {
    const { a, aEventId } = await aWaitingForB([vitrine.id]);
    const vc = await visual("c.jpg", false);
    let c = "";
    await drain(duringPassOf(a.id, "end", async () => void (c = (await launch([vitrine.id], vc.id)).broadcast.id)), { always: true });
    advance(10 * SEC);
    await drain(JOB_HANDLERS, { always: true });
    await cancelExpressBroadcast(b.ctx.a, c, { data, now: b.deps.now() });
    await drain();
    // Rien ne reste à attendre. Constat : l'annulation de C ne réveille pas A (réveil simple, A ne connaît que B) ;
    // A part quand la tâche de B ou de C revérifie son visuel (au plus mediaConversionRecheckMs, 20 s) et
    // réveille A de proche en proche. Seule à l'écran pendant ce temps, jamais d'alternance.
    const waitedMs = await stepUntil(async () => !b.mock.state.events.has(aEventId), 5 * MIN, 5 * SEC);
    expect(waitedMs, "A jamais retirée").not.toBeNull();
    expect(waitedMs!).toBeLessThanOrEqual(b.deps.config.mediaConversionRecheckMs);
    expect(eventIdsOn(group(vitrine))).toEqual([]);
    expect(await row(c)).toMatchObject({ status: "cancelled", xiboEventId: null });
    expect(await stuckJobs()).toEqual([]);
  });

  it("C (prép.) reprend B pendant le passage de A, puis C échoue (visuel jamais prêt) : A retirée au passage qui suit l'échec de C (réveil de proche en proche)", async () => {
    const { a, aEventId } = await aWaitingForB([vitrine.id]);
    const vc = await visual("c.jpg", false);
    let c = "";
    await drain(duringPassOf(a.id, "end", async () => void (c = (await launch([vitrine.id], vc.id)).broadcast.id)), { always: true });
    const cStart = (await row(c)).startsAt.getTime();
    while (b.deps.now().getTime() < cStart + b.deps.config.mediaConversionWaitMs - MIN) {
      advance(MIN);
      await drain(JOB_HANDLERS, { always: true });
    }
    // Pas de 5 s autour de l'échec de C : on voit la tâche qui fait partir A juste après.
    let failedAt = -1;
    let goneAt = -1;
    for (let i = 0; i < 10 * 12 && goneAt < 0; i++) {
      advance(5 * SEC);
      await drain(JOB_HANDLERS);
      if (failedAt < 0 && (await row(c)).status === "failed") failedAt = b.deps.now().getTime();
      if (!b.mock.state.events.has(aEventId)) goneAt = b.deps.now().getTime();
    }
    expect(failedAt).toBeGreaterThan(0);
    expect(goneAt).toBe(failedAt);
    expect(eventIdsOn(group(vitrine))).toEqual([]);
    expect(await stuckJobs()).toEqual([]);
  });

  it("toutes les tâches express passées ne visent que leur client : les reprises en chaîne chez A ne touchent ni le passage ni les tâches du client B", async () => {
    const y = (await launch([comptoirB.id], (await visual("pain.jpg", true, b.ids.B)).id, { ctx: b.ctx.b })).broadcast;
    await runAll();
    const yEvent = (await row(y.id)).xiboEventId!;
    const yJobsBefore = (await jobsOf(y.id)).map((j) => ({ id: j.id, payload: j.payload, runAfter: j.runAfter, status: j.status }));
    const { a } = await aWaitingForB([vitrine.id]);
    const vc = await visual("c.jpg", true);
    await drain(duringPassOf(a.id, "end", async () => void (await launch([vitrine.id], vc.id))));
    const yJobsAfter = (await jobsOf(y.id)).map((j) => ({ id: j.id, payload: j.payload, runAfter: j.runAfter, status: j.status }));
    expect(yJobsAfter).toEqual(yJobsBefore);
    expect(eventIdsOn(group(comptoirB))).toEqual([yEvent]);
    const ours = await b.handle.db.select().from(jobs).where(and(eq(jobs.type, "sync_express"), inArray(jobs.clientId, [b.ids.B])));
    for (const j of ours) expect(j.payload.broadcastId).toBe(y.id);
  });
});

// ── File vidéo et file générale en parallèle (fenêtre (1) de docs/decisions.md, T135) ──

describe.skipIf(!HAS_FFMPEG)("T135 QA tour 2 — tâche de A dans la file vidéo pendant la chaîne B → C (vrai ffmpeg)", () => {
  const LIMITS: VideoLoopLimits = { targetSeconds: 10, maxBytes: 50_000_000, maxSourceSeconds: 300 };
  let workDir: string;
  let sample: string;
  let duringBuild: (() => Promise<void>) | null = null;

  beforeAll(async () => {
    workDir = await mkdtemp(path.join(tmpdir(), "tevee-t135-qa2-"));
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

  function handlers(): JobHandlers {
    const tools = async (): Promise<MediaTools> => {
      const hook = duringBuild;
      duringBuild = null;
      if (hook) await hook();
      return getMediaTools();
    };
    return { ...JOB_HANDLERS, sync_express: createSyncExpressHandler({ limits: LIMITS, tools }) };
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

  it("A (vidéo) en fabrication dans la file vidéo quand B (prép.) puis C (prête) reprennent la Vitrine : A et C ensemble seulement pendant la fabrication, puis A retirée au premier passage de la file générale, sans avancer l'horloge", async () => {
    const h = handlers();
    const vitrine = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    const clip = await makeVideo("clip");
    const now = b.deps.now();
    const a = (await createExpressBroadcast(b.ctx.a, { mediaId: clip.id, screenIds: [vitrine.id], endsAt: new Date(now.getTime() + HOUR) }, { data, now })).broadcast;
    expect(await runNextJob(b.deps, h, { queue: "general" })).toBe(true);
    const aEventId = (await row(a.id)).xiboEventId!;
    expect(aEventId).not.toBeNull();
    const aJob = await lastJobOf(a.id);
    expect(aJob).toMatchObject({ status: "waiting", error: EXPRESS_PREPARING_LOOP });
    expect(aJob.payload[EXPRESS_VIDEO_KEY]).toMatchObject({ step: "build" });

    advance(MIN);
    let c = "";
    let generalRuns = 0;
    let overlapSeen = false;
    let frozen = -1;
    duringBuild = async () => {
      expect((await jobById(aJob.id)).status).toBe("running");
      const vb = await makeMedia("b.jpg", b.ids.A, 0);
      const t = b.deps.now();
      await createExpressBroadcast(b.ctx.a, { mediaId: vb.id, screenIds: [vitrine.id], endsAt: new Date(t.getTime() + HOUR) }, { data, now: t });
      advance(5 * SEC);
      const vc = await makeMedia("c.jpg", b.ids.A, 1);
      const t2 = b.deps.now();
      c = (await createExpressBroadcast(b.ctx.a, { mediaId: vc.id, screenIds: [vitrine.id], endsAt: new Date(t2.getTime() + HOUR) }, { data, now: t2 })).broadcast.id;
      frozen = offset;
      // La file générale tourne pendant la fabrication (deux boucles du worker en parallèle).
      while (await runNextJob(b.deps, h, { queue: "general" })) {
        generalRuns++;
        const n = expressEventsOn(group(vitrine)).length;
        expect(n).toBeLessThanOrEqual(2);
        if (n === 2) overlapSeen = true;
        if (generalRuns > 40) throw new Error("file sans fin");
      }
    };
    expect(await runNextJob(b.deps, h, { queue: "video" })).toBe(true);
    expect(c).not.toBe("");
    expect(generalRuns).toBeGreaterThan(0);
    const cRow = await row(c);
    expect(cRow.status).toBe("active");
    // Fenêtre documentée : A et C ensemble sur la Vitrine pendant la fabrication.
    expect(overlapSeen).toBe(true);
    // « puis A est retirée au passage de la file générale qui suit aussitôt » (la file vidéo rend la tâche sans délai).
    expect(await runNextJob(b.deps, h, { queue: "general" })).toBe(true);
    expect(offset).toBe(frozen);
    expect(b.mock.state.events.has(aEventId)).toBe(false);
    expect(eventIdsOn(group(vitrine))).toEqual([cRow.xiboEventId]);
    // Plus rien ne remet A à l'écran.
    for (let i = 0; i < 40; i++) {
      const g = await runNextJob(b.deps, h, { queue: "general" });
      const v = await runNextJob(b.deps, h, { queue: "video" });
      expect(eventIdsOn(group(vitrine))).toEqual([cRow.xiboEventId]);
      if (!g && !v) break;
    }
    expect(await stuckJobs()).toEqual([]);
  });
});
