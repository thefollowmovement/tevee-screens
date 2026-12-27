// T133 : une diffusion express reprise par une plus récente reste sur les
// écrans repris tant que la nouvelle n'est pas à l'antenne (visuel encore en
// préparation dans Xibo). La tâche de l'ancienne attend sans bloquer la file
// (« en attente », revérifiée), est réveillée dès que la tâche de la nouvelle
// finit, et ne l'attend plus si la nouvelle échoue, est annulée, si le client
// est désactivé, si l'ancienne est finie, si quelqu'un l'arrête, ou après le
// plafond. Visuel de la nouvelle déjà prêt : pas d'attente, l'ancienne est
// retirée d'abord comme avant (T74). Testé avec le vrai worker et le Xibo simulé. Horloge du banc
// décalée depuis la vraie date (aucune date fixe, sauf le changement d'heure,
// posé avec `b.shift` : règle T38).
import { and, eq, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { nextId } from "../../../mock-xibo/state";
import { translate } from "@/i18n";
import { setClientActive } from "@/server/admin/management";
import {
  createDataAccess,
  EXPRESS_REPLACED_BY_KEY,
  EXPRESS_REPLACEMENT_CHAIN_MAX,
  EXPRESS_WAITING_REPLACEMENT,
  expressReplacementChain,
  wakeExpressJobsWaitingForChain,
  type DataAccess,
} from "@/server/auth";
import { expressBroadcasts, jobs, media, screens } from "@/server/db/schema";
import { expressOverview } from "@/server/express/overview";
import { EXPRESS_MESSAGES, EXPRESS_PRIORITY } from "@/server/express/rules";
import { cancelExpressBroadcast, createExpressBroadcast } from "@/server/express/service";
import { assignScreen } from "@/server/screens/assignment";
import { findClientJargon } from "@/test-utils/jargon";
import { closeSharedDatabase, createBench, type Bench } from "../test-utils";
import {
  EXPRESS_PREPARING_LOOP,
  EXPRESS_REPLACEMENT_MARGIN_MS,
  EXPRESS_REPLACEMENT_STEP,
  expressLayoutName,
  replacementWaitLimitMs,
} from "./express";
import { JOB_HANDLERS } from "./handlers";
import { runNextJob, type JobHandlers, type JobRun } from "./runner";

let b: Bench;
let data: DataAccess;
/** Décalage de l'horloge du banc (worker et base), en ms. */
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
const clockAt = (at: Date) => {
  offset = at.getTime() - Date.now();
  b.shift(offset);
};

const row = async (id: string) => (await b.handle.db.select().from(expressBroadcasts).where(eq(expressBroadcasts.id, id)))[0]!;
const lastJobOf = async (broadcastId: string) =>
  (await b.handle.db.select().from(jobs).where(eq(jobs.type, "sync_express")).orderBy(jobs.createdAt, jobs.id))
    .filter((j) => j.payload.broadcastId === broadcastId)
    .at(-1)!;
const eventGroups = (eventId: number) => b.mock.state.events.get(eventId)?.displayGroupIds.slice().sort();
const expressEventsOn = (groupId: number) =>
  [...b.mock.state.events.values()].filter((e) => e.isPriority === EXPRESS_PRIORITY && e.displayGroupIds.includes(groupId));
const layoutsOf = (id: string) => [...b.mock.state.layouts.values()].filter((l) => l.layout === expressLayoutName(id));

async function runAll(maxRuns = 60) {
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

/** Média envoyé à Xibo ; `released` 0 = encore en préparation dans Xibo, 1 = prêt. */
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

const release = (m: typeof media.$inferSelect) => b.mock.control({ type: "mediaReleased", mediaId: m.xiboMediaId!, released: 1 });
const group = (s: typeof screens.$inferSelect) => s.xiboDisplayGroupId!;

describe("T133 — l'ancienne diffusion reste à l'écran tant que la nouvelle n'est pas prête", () => {
  let vitrine: typeof screens.$inferSelect; // client A
  let caisse: typeof screens.$inferSelect; // client A
  let comptoirB: typeof screens.$inferSelect; // client B
  let promo: typeof media.$inferSelect; // A, prêt
  let soldes: typeof media.$inferSelect; // A, en préparation dans Xibo
  let painB: typeof media.$inferSelect; // B, prêt
  let croissantB: typeof media.$inferSelect; // B, en préparation dans Xibo

  beforeEach(async () => {
    vitrine = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    caisse = await prepare(b.ids.screen3, b.ids.A, "Caisse");
    comptoirB = await prepare(b.ids.screen2, b.ids.B, "Comptoir");
    promo = await makeMedia("promo.jpg", b.ids.A, 1);
    soldes = await makeMedia("soldes.jpg", b.ids.A, 0);
    painB = await makeMedia("pain.jpg", b.ids.B, 1);
    croissantB = await makeMedia("croissant.jpg", b.ids.B, 0);
  });

  function launch(screenIds: string[], mediaId: string, opts: { ctx?: typeof b.ctx.a; endsAt?: Date } = {}) {
    const now = b.deps.now();
    return createExpressBroadcast(
      opts.ctx ?? b.ctx.a,
      { mediaId, screenIds, endsAt: opts.endsAt ?? new Date(now.getTime() + HOUR) },
      { data, now },
    );
  }

  /** A sur `screenIds` (visuel prêt), à l'antenne ; puis, une minute plus tard, B (visuel en préparation) sur `takenIds`. */
  async function replacedWhilePreparing(screenIds: string[], takenIds: string[], endsAt?: Date) {
    const a = await launch(screenIds, promo.id, { endsAt });
    await runAll();
    const aEventId = (await row(a.broadcast.id)).xiboEventId!;
    expect(aEventId).not.toBeNull();
    advance(MIN);
    const fresh = await launch(takenIds, soldes.id);
    await runAll();
    expect((await row(fresh.broadcast.id)).status).toBe("pending");
    expect((await lastJobOf(fresh.broadcast.id)).error).toBe(EXPRESS_MESSAGES.mediaPreparing);
    return { a: a.broadcast, fresh: fresh.broadcast, aEventId };
  }

  it("visuel de la nouvelle en préparation : l'événement de l'ancienne reste sur l'écran, la tâche attend (sans échec, message clair FR/EN)", async () => {
    const { a, fresh, aEventId } = await replacedWhilePreparing([vitrine.id], [vitrine.id]);
    expect(await row(a.id)).toMatchObject({ status: "cancelled", cancelReason: "replaced", xiboEventId: aEventId });
    expect(eventGroups(aEventId)).toEqual([group(vitrine)]);
    expect(layoutsOf(a.id)).toHaveLength(1);

    const job = await lastJobOf(a.id);
    expect(job.status).toBe("waiting");
    expect(job.error).toBe(EXPRESS_WAITING_REPLACEMENT);
    expect(job.error).toBe(EXPRESS_MESSAGES.waitingReplacement);
    expect(job.attempts).toBe(0);
    expect(job.payload[EXPRESS_REPLACED_BY_KEY]).toEqual([fresh.id]);
    expect(job.currentStep).toBe("replacement");
    expect(job.steps[0]).toEqual({ key: "replacement", label: EXPRESS_REPLACEMENT_STEP, status: "waiting" });
    expect(EXPRESS_REPLACEMENT_STEP).toBe("En attente de la nouvelle diffusion");
    // Revérifiée plus tard (jamais d'attente sur place).
    expect(job.runAfter!.getTime()).toBeGreaterThan(b.deps.now().getTime());
    expect(job.runAfter!.getTime()).toBeLessThanOrEqual(b.deps.now().getTime() + b.deps.config.waitingRecheckMs + SEC);

    for (const locale of ["fr", "en"] as const) {
      const view = (await expressOverview(b.ctx.a, { data, now: b.deps.now(), locale })).recent.find((v) => v.id === a.id)!;
      expect(view.status).toBe("stopping");
      expect(view.message).toBe(translate(locale, "expressSync.waitingReplacement"));
      expect(findClientJargon(view.message!)).toBeNull();
      expect(findClientJargon(translate(locale, "expressSync.waitingReplacementStep"))).toBeNull();
    }

    // Revérifications successives : toujours là tant que le visuel n'est pas prêt.
    for (let i = 0; i < 5; i++) {
      advance(MIN + 5 * SEC);
      await runAll();
      expect(eventGroups(aEventId)).toEqual([group(vitrine)]);
      expect((await lastJobOf(a.id)).status).toBe("waiting");
    }
    expect((await row(fresh.id)).status).toBe("pending");
  });

  it("visuel prêt : la nouvelle est créée, puis l'ancienne retirée dans la foulée (réveillée tout de suite, pas au prochain délai)", async () => {
    const { a, fresh, aEventId } = await replacedWhilePreparing([vitrine.id], [vitrine.id]);
    const aWaitUntil = (await lastJobOf(a.id)).runAfter!.getTime();
    release(soldes);
    // Juste assez pour la revérification du visuel (20 s), pas pour celle de l'ancienne (60 s).
    advance(b.deps.config.mediaConversionRecheckMs + SEC);
    expect(b.deps.now().getTime()).toBeLessThan(aWaitUntil);
    const before = b.mock.requests().length;
    await runAll();

    const freshRow = await row(fresh.id);
    expect(freshRow.status).toBe("active");
    expect(eventGroups(freshRow.xiboEventId!)).toEqual([group(vitrine)]);
    expect(await row(a.id)).toMatchObject({ status: "cancelled", cancelReason: "replaced", xiboEventId: null });
    expect(b.mock.state.events.has(aEventId)).toBe(false);
    expect(layoutsOf(a.id)).toHaveLength(0);
    expect((await lastJobOf(a.id)).status).toBe("succeeded");

    // Ordre : création de la nouvelle avant le retrait de l'ancienne.
    const requests = b.mock.requests().slice(before);
    const created = requests.findIndex((r) => r.method === "POST" && r.path === "/api/schedule");
    const removed = requests.findIndex((r) => r.method === "DELETE" && r.path === `/api/schedule/${aEventId}`);
    expect(created).toBeGreaterThanOrEqual(0);
    expect(removed).toBeGreaterThan(created);

    const view = (await expressOverview(b.ctx.a, { data, now: b.deps.now() })).recent.find((v) => v.id === a.id)!;
    expect(view.statusLabel).toBe("Remplacée");
  });

  it("visuel déjà prêt dans Xibo : pas d'attente, l'ancienne est retirée d'abord comme avant (T74), puis la nouvelle lancée", async () => {
    const a = await launch([vitrine.id], promo.id);
    await runAll();
    const aEventId = (await row(a.broadcast.id)).xiboEventId!;
    advance(MIN);
    const ready = await makeMedia("pret.jpg", b.ids.A, 1);
    const before = b.mock.requests().length;
    const fresh = await launch([vitrine.id], ready.id);
    await runAll();
    expect((await row(fresh.broadcast.id)).status).toBe("active");
    expect(b.mock.state.events.has(aEventId)).toBe(false);
    const job = await lastJobOf(a.broadcast.id);
    expect(job.status).toBe("succeeded");
    expect(job.steps.map((s) => s.key)).toEqual(["remove"]);
    const requests = b.mock.requests().slice(before);
    const removed = requests.findIndex((r) => r.method === "DELETE" && r.path === `/api/schedule/${aEventId}`);
    const created = requests.findIndex((r) => r.method === "POST" && r.path === "/api/schedule");
    expect(removed).toBeGreaterThanOrEqual(0);
    expect(created).toBeGreaterThan(removed);
  });

  it("la nouvelle échoue après l'attente de son visuel : l'ancienne est retirée", async () => {
    const { a, fresh, aEventId } = await replacedWhilePreparing([vitrine.id], [vitrine.id]);
    advance(b.deps.config.mediaConversionWaitMs - 2 * MIN);
    await runAll();
    expect(eventGroups(aEventId)).toEqual([group(vitrine)]);
    // Après les 15 min d'attente du visuel (avant le plafond de l'ancienne).
    advance(3 * MIN);
    await runAll();
    expect((await row(fresh.id)).status).toBe("failed");
    expect((await lastJobOf(fresh.id)).error).toBe(EXPRESS_MESSAGES.mediaPreparingTimeout);
    expect(b.mock.state.events.has(aEventId)).toBe(false);
    expect(await row(a.id)).toMatchObject({ status: "cancelled", xiboEventId: null });
  });

  it("la nouvelle est annulée pendant l'attente : l'ancienne est retirée", async () => {
    const { a, fresh, aEventId } = await replacedWhilePreparing([vitrine.id], [vitrine.id]);
    await cancelExpressBroadcast(b.ctx.a, fresh.id, { data, now: b.deps.now() });
    // Réveillée dans la transaction de l'annulation : même horloge, sans attendre la tâche de la nouvelle.
    expect((await lastJobOf(a.id)).runAfter).toBeNull();
    await runAll();
    expect((await row(fresh.id)).status).toBe("cancelled");
    expect(b.mock.state.events.has(aEventId)).toBe(false);
    expect((await row(a.id)).xiboEventId).toBeNull();
    // Plus aucune diffusion express sur l'écran : le contenu habituel revient.
    expect([...b.mock.state.events.values()].filter((e) => e.isPriority === 10)).toEqual([]);
  });

  it("la nouvelle est reprise par une troisième, prête, avant de démarrer : l'ancienne est retirée avant le passage de la troisième", async () => {
    const { a, fresh, aEventId } = await replacedWhilePreparing([vitrine.id], [vitrine.id]);
    const ready = await makeMedia("pret.jpg", b.ids.A, 1);
    const third = await launch([vitrine.id], ready.id);
    expect((await lastJobOf(a.id)).runAfter).toBeNull();
    const before = b.mock.requests().length;
    await runAll();
    expect(await row(fresh.id)).toMatchObject({ status: "cancelled", cancelReason: "replaced", xiboEventId: null });
    const thirdRow = await row(third.broadcast.id);
    expect(thirdRow.status).toBe("active");
    expect(b.mock.state.events.has(aEventId)).toBe(false);
    expect((await lastJobOf(a.id)).status).toBe("succeeded");
    const requests = b.mock.requests().slice(before);
    const removed = requests.findIndex((r) => r.method === "DELETE" && r.path === `/api/schedule/${aEventId}`);
    const created = requests.findIndex((r) => r.method === "POST" && r.path === "/api/schedule");
    expect(removed).toBeGreaterThanOrEqual(0);
    expect(created).toBeGreaterThan(removed);
    expect(expressEventsOn(group(vitrine)).map((e) => e.eventId)).toEqual([thirdRow.xiboEventId]);
  });

  it("la nouvelle (en préparation, deux écrans) reprise sur un seul écran par une troisième prête : l'ancienne part avant son passage, jamais deux passages express", async () => {
    const a = await launch([vitrine.id], promo.id);
    await runAll();
    const aEventId = (await row(a.broadcast.id)).xiboEventId!;
    advance(MIN);
    const fresh = (await launch([vitrine.id, caisse.id], soldes.id)).broadcast;
    await runAll();
    expect((await lastJobOf(a.broadcast.id))).toMatchObject({ status: "waiting", error: EXPRESS_WAITING_REPLACEMENT });
    const ready = await makeMedia("pret.jpg", b.ids.A, 1);
    const before = b.mock.requests().length;
    const third = (await launch([vitrine.id], ready.id)).broadcast;
    // La nouvelle garde la caisse (toujours « en attente ») ; l'ancienne connaît aussi la troisième.
    expect((await row(fresh.id)).status).toBe("pending");
    const waiting = await lastJobOf(a.broadcast.id);
    expect(waiting.payload[EXPRESS_REPLACED_BY_KEY]).toEqual([fresh.id, third.id]);
    expect(waiting.runAfter).toBeNull();
    while (await runNextJob(b.deps, JOB_HANDLERS)) {
      expect(expressEventsOn(group(vitrine)).length).toBeLessThanOrEqual(1);
    }
    const thirdRow = await row(third.id);
    expect(thirdRow.status).toBe("active");
    expect(expressEventsOn(group(vitrine)).map((e) => e.eventId)).toEqual([thirdRow.xiboEventId]);
    expect(b.mock.state.events.has(aEventId)).toBe(false);
    const requests = b.mock.requests().slice(before);
    const removed = requests.findIndex((r) => r.method === "DELETE" && r.path === `/api/schedule/${aEventId}`);
    const created = requests.findIndex((r) => r.method === "POST" && r.path === "/api/schedule");
    expect(removed).toBeGreaterThanOrEqual(0);
    expect(created).toBeGreaterThan(removed);
  });

  it("une nouvelle en préparation sur un écran, puis une autre prête sur l'autre : l'ancienne part avant, jamais deux passages express sur cet écran", async () => {
    const { a, fresh, aEventId } = await replacedWhilePreparing([vitrine.id, caisse.id], [caisse.id]);
    expect((await lastJobOf(a.id)).status).toBe("waiting");
    const ready = await makeMedia("pret.jpg", b.ids.A, 1);
    const before = b.mock.requests().length;
    const d = await launch([vitrine.id], ready.id);
    expect((await lastJobOf(a.id)).payload[EXPRESS_REPLACED_BY_KEY]).toEqual([fresh.id, d.broadcast.id]);
    while (await runNextJob(b.deps, JOB_HANDLERS)) {
      expect(expressEventsOn(group(vitrine)).length).toBeLessThanOrEqual(1);
    }
    const dRow = await row(d.broadcast.id);
    expect(dRow.status).toBe("active");
    expect(expressEventsOn(group(vitrine)).map((e) => e.eventId)).toEqual([dRow.xiboEventId]);
    expect(b.mock.state.events.has(aEventId)).toBe(false);
    expect(await row(a.id)).toMatchObject({ status: "cancelled", cancelReason: "replaced", xiboEventId: null });
    const requests = b.mock.requests().slice(before);
    const removed = requests.findIndex((r) => r.method === "DELETE" && r.path === `/api/schedule/${aEventId}`);
    const created = requests.findIndex((r) => r.method === "POST" && r.path === "/api/schedule");
    expect(removed).toBeGreaterThanOrEqual(0);
    expect(created).toBeGreaterThan(removed);
    // La nouvelle en préparation attend toujours son visuel, puis démarre seule sur la caisse.
    expect((await row(fresh.id)).status).toBe("pending");
    release(soldes);
    advance(b.deps.config.mediaConversionRecheckMs + SEC);
    await runAll();
    const freshRow = await row(fresh.id);
    expect(freshRow.status).toBe("active");
    expect(expressEventsOn(group(caisse)).map((e) => e.eventId)).toEqual([freshRow.xiboEventId]);
  });

  it("client désactivé pendant l'attente : l'ancienne est retirée sans attendre (même horloge)", async () => {
    const { a, aEventId } = await replacedWhilePreparing([vitrine.id], [vitrine.id]);
    expect((await lastJobOf(a.id)).runAfter!.getTime()).toBeGreaterThan(b.deps.now().getTime());
    await setClientActive(b.ctx.admin, b.ids.A, false, { data, now: b.deps.now() });
    // Réveillée par la demande : plus de date de reprise.
    expect((await lastJobOf(a.id)).runAfter).toBeNull();
    await runAll();
    expect(b.mock.state.events.has(aEventId)).toBe(false);
    expect(await row(a.id)).toMatchObject({ status: "cancelled", xiboEventId: null });
    expect((await lastJobOf(a.id)).status).toBe("succeeded");
  });

  it("client désactivé avant que l'attente commence : jamais d'attente", async () => {
    const a = await launch([vitrine.id], promo.id);
    await runAll();
    const aEventId = (await row(a.broadcast.id)).xiboEventId!;
    advance(MIN);
    await launch([vitrine.id], soldes.id);
    await setClientActive(b.ctx.admin, b.ids.A, false, { data, now: b.deps.now() });
    await runAll();
    expect(b.mock.state.events.has(aEventId)).toBe(false);
    expect((await lastJobOf(a.broadcast.id)).status).toBe("succeeded");
  });

  it("arrêt demandé pendant l'attente (« Réessayer l'arrêt ») : retirée tout de suite, plus d'attente", async () => {
    const { a, aEventId } = await replacedWhilePreparing([vitrine.id], [vitrine.id]);
    await cancelExpressBroadcast(b.ctx.a, a.id, { data, now: b.deps.now() });
    const job = await lastJobOf(a.id);
    expect(job.runAfter).toBeNull();
    expect(job.payload[EXPRESS_REPLACED_BY_KEY]).toBeUndefined();
    await runAll();
    expect(b.mock.state.events.has(aEventId)).toBe(false);
    expect((await row(a.id)).xiboEventId).toBeNull();
  });

  it("remplacement partiel : l'écran repris reste dans l'événement de l'ancienne jusqu'au démarrage de la nouvelle", async () => {
    const { a, fresh, aEventId } = await replacedWhilePreparing([vitrine.id, caisse.id], [caisse.id]);
    expect(await row(a.id)).toMatchObject({ status: "active", xiboEventId: aEventId });
    expect(await data.expressBroadcasts.listScreens(b.ctx.a, a.id)).toEqual([vitrine.id]);
    expect(eventGroups(aEventId)).toEqual([group(vitrine), group(caisse)].sort());
    const job = await lastJobOf(a.id);
    expect(job).toMatchObject({ status: "waiting", error: EXPRESS_WAITING_REPLACEMENT, currentStep: "replacement" });
    // « En cours » pour le commerçant, sans avertissement.
    const view = (await expressOverview(b.ctx.a, { data, now: b.deps.now() })).current.find((v) => v.id === a.id)!;
    expect(view).toMatchObject({ statusLabel: "En cours", warning: null });

    release(soldes);
    advance(b.deps.config.mediaConversionRecheckMs + SEC);
    await runAll();
    const freshRow = await row(fresh.id);
    expect(freshRow.status).toBe("active");
    expect(eventGroups(freshRow.xiboEventId!)).toEqual([group(caisse)]);
    // Même événement pour l'ancienne, qui ne vise plus que l'écran gardé.
    expect(await row(a.id)).toMatchObject({ status: "active", xiboEventId: aEventId });
    expect(eventGroups(aEventId)).toEqual([group(vitrine)]);
    expect((await lastJobOf(a.id)).status).toBe("succeeded");
  });

  it("remplacement partiel puis arrêt demandé pendant l'attente : tout est retiré sans attendre", async () => {
    const { a, aEventId } = await replacedWhilePreparing([vitrine.id, caisse.id], [caisse.id]);
    await cancelExpressBroadcast(b.ctx.a, a.id, { data, now: b.deps.now() });
    await runAll();
    expect(b.mock.state.events.has(aEventId)).toBe(false);
    expect(await row(a.id)).toMatchObject({ status: "cancelled", cancelReason: null, xiboEventId: null });
  });

  it("plafond atteint (tâche de la nouvelle bloquée) : l'ancienne n'attend plus", async () => {
    expect(EXPRESS_REPLACEMENT_MARGIN_MS).toBe(5 * MIN);
    expect(replacementWaitLimitMs(b.deps.config)).toBe(b.deps.config.mediaConversionWaitMs + EXPRESS_REPLACEMENT_MARGIN_MS);
    expect(replacementWaitLimitMs(b.deps.config)).toBe(20 * MIN);
    const { a, fresh, aEventId } = await replacedWhilePreparing([vitrine.id], [vitrine.id]);
    // La tâche de la nouvelle ne repasse plus (file occupée, worker en panne…) : elle reste « en attente ».
    await b.handle.db
      .update(jobs)
      .set({ runAfter: new Date(b.deps.now().getTime() + 2 * HOUR) })
      .where(eq(jobs.id, (await lastJobOf(fresh.id)).id));
    const limit = replacementWaitLimitMs(b.deps.config);
    // Une minute avant le plafond (compté depuis le début de la nouvelle) : toujours là.
    advance(limit - 2 * MIN);
    await runAll();
    expect(eventGroups(aEventId)).toEqual([group(vitrine)]);
    expect((await lastJobOf(a.id)).status).toBe("waiting");
    // La revérification tombe au plafond, pas après.
    const due = (await lastJobOf(a.id)).runAfter!.getTime();
    expect(due).toBeLessThanOrEqual(fresh.startsAt.getTime() + limit + SEC);
    advance(2 * MIN);
    await runAll();
    expect(b.mock.state.events.has(aEventId)).toBe(false);
    expect((await row(a.id)).xiboEventId).toBeNull();
    expect((await row(fresh.id)).status).toBe("pending");
  });

  it("fin de l'ancienne passée pendant l'attente : retirée", async () => {
    const endsAt = new Date(b.deps.now().getTime() + 10 * MIN);
    const { a, aEventId } = await replacedWhilePreparing([vitrine.id], [vitrine.id], endsAt);
    advance(10 * MIN);
    await runAll();
    expect(b.mock.state.events.has(aEventId)).toBe(false);
    expect((await row(a.id)).xiboEventId).toBeNull();
  });

  it("isolation : une diffusion d'un autre client (identifiant glissé dans la tâche) n'est ni lue ni attendue", async () => {
    // Diffusion de B, commencée, visuel en préparation : elle serait « attendue » si elle était au client A.
    const ofB = await launch([comptoirB.id], croissantB.id, { ctx: b.ctx.b });
    await runAll();
    expect((await row(ofB.broadcast.id)).status).toBe("pending");
    const a = await launch([vitrine.id], promo.id);
    await runAll();
    const aEventId = (await row(a.broadcast.id)).xiboEventId!;
    // Base abîmée : A « remplacée » par la diffusion de B.
    await b.handle.db
      .update(expressBroadcasts)
      .set({ status: "cancelled", cancelReason: "replaced" })
      .where(eq(expressBroadcasts.id, a.broadcast.id));
    await b.handle.db.insert(jobs).values({
      type: "sync_express",
      clientId: b.ids.A,
      createdByRole: "system",
      payload: { broadcastId: a.broadcast.id, syncRequests: 0, [EXPRESS_REPLACED_BY_KEY]: [ofB.broadcast.id] },
    });
    const bBefore = await row(ofB.broadcast.id);
    await runAll();
    expect(b.mock.state.events.has(aEventId)).toBe(false);
    expect((await lastJobOf(a.broadcast.id)).status).toBe("succeeded");
    expect(await row(ofB.broadcast.id)).toEqual(bBefore);

    // Et la réussite de la diffusion de B ne réveille jamais une tâche de A.
    await b.handle.db.insert(jobs).values({
      type: "sync_express",
      clientId: b.ids.A,
      createdByRole: "system",
      status: "waiting",
      error: EXPRESS_WAITING_REPLACEMENT,
      runAfter: new Date(b.deps.now().getTime() + HOUR),
      payload: { broadcastId: a.broadcast.id, syncRequests: 0, [EXPRESS_REPLACED_BY_KEY]: [ofB.broadcast.id] },
    });
    release(croissantB);
    advance(b.deps.config.mediaConversionRecheckMs + SEC);
    await runAll();
    expect((await row(ofB.broadcast.id)).status).toBe("active");
    const forged = await b.handle.db
      .select()
      .from(jobs)
      .where(and(eq(jobs.clientId, b.ids.A), eq(jobs.status, "waiting")));
    expect(forged).toHaveLength(1);
    expect(forged[0]!.runAfter).not.toBeNull();
  });

  it("la file générale avance pendant l'attente : une diffusion d'un autre client passe", async () => {
    const { a, aEventId } = await replacedWhilePreparing([vitrine.id], [vitrine.id]);
    const ofB = await launch([comptoirB.id], painB.id, { ctx: b.ctx.b });
    await runAll();
    const bRow = await row(ofB.broadcast.id);
    expect(bRow.status).toBe("active");
    expect(eventGroups(bRow.xiboEventId!)).toEqual([group(comptoirB)]);
    // L'ancienne attend toujours, sans avoir bloqué l'autre tâche.
    expect((await lastJobOf(a.id)).status).toBe("waiting");
    expect(eventGroups(aEventId)).toEqual([group(vitrine)]);
  });

  it("changement d'heure (28/03/2027, 02:00 → 03:00) : le plafond se compte en vraies minutes", async () => {
    clockAt(new Date("2027-03-28T00:50:00Z")); // 01:50, heure d'hiver
    const { a, fresh, aEventId } = await replacedWhilePreparing([vitrine.id], [vitrine.id]);
    await b.handle.db
      .update(jobs)
      .set({ runAfter: new Date(b.deps.now().getTime() + 2 * HOUR) })
      .where(eq(jobs.id, (await lastJobOf(fresh.id)).id));
    // 03:09 d'été = 18 min après le début de la nouvelle (01:51) : toujours là.
    clockAt(new Date(fresh.startsAt.getTime() + 18 * MIN));
    await runAll();
    expect(eventGroups(aEventId)).toEqual([group(vitrine)]);
    clockAt(new Date(fresh.startsAt.getTime() + replacementWaitLimitMs(b.deps.config) + SEC));
    await runAll();
    expect(b.mock.state.events.has(aEventId)).toBe(false);
    expect((await row(a.id)).xiboEventId).toBeNull();
  });

  // ── T135 : la reprise de B par C atteint aussi la tâche de A pas encore passée (« à faire ») ──

  /** A à l'antenne sur la Vitrine ; une minute plus tard, B (visuel en préparation) sur la Vitrine et la Caisse, sans passage du worker. */
  async function replacedNotYetRun() {
    const a = (await launch([vitrine.id], promo.id)).broadcast;
    await runAll();
    const aEventId = (await row(a.id)).xiboEventId!;
    expect(aEventId).not.toBeNull();
    advance(MIN);
    const bb = (await launch([vitrine.id, caisse.id], soldes.id)).broadcast;
    const aJob = await lastJobOf(a.id);
    expect(aJob.status).toBe("pending");
    expect(aJob.payload[EXPRESS_REPLACED_BY_KEY]).toEqual([bb.id]);
    return { a, bb, aEventId, aJob };
  }

  it("T135 : B (en préparation, deux écrans) puis C (prête) sur la Vitrine coup sur coup, sans passage du worker : A retirée avant le passage de C, jamais deux passages express sur la Vitrine", async () => {
    const { a, bb, aEventId } = await replacedNotYetRun();
    const ready = await makeMedia("pret.jpg", b.ids.A, 1);
    const before = b.mock.requests().length;
    advance(5 * SEC); // Tâches créées à des instants distincts (ordre de la file).
    const c = (await launch([vitrine.id], ready.id)).broadcast;
    // La tâche de A, pas encore passée, connaît C ; son run_after n'est pas touché.
    const aJob = await lastJobOf(a.id);
    expect(aJob.status).toBe("pending");
    expect(aJob.payload[EXPRESS_REPLACED_BY_KEY]).toEqual([bb.id, c.id]);
    expect(aJob.runAfter).toBeNull();
    while (await runNextJob(b.deps, JOB_HANDLERS)) {
      expect(expressEventsOn(group(vitrine)).length).toBeLessThanOrEqual(1);
    }
    const cRow = await row(c.id);
    expect(cRow.status).toBe("active");
    expect(b.mock.state.events.has(aEventId)).toBe(false);
    expect(await row(a.id)).toMatchObject({ status: "cancelled", xiboEventId: null });
    expect((await lastJobOf(a.id)).status).toBe("succeeded");
    expect(expressEventsOn(group(vitrine)).map((e) => e.eventId)).toEqual([cRow.xiboEventId]);
    const requests = b.mock.requests().slice(before);
    const removed = requests.findIndex((r) => r.method === "DELETE" && r.path === `/api/schedule/${aEventId}`);
    const created = requests.findIndex((r) => r.method === "POST" && r.path === "/api/schedule");
    expect(removed).toBeGreaterThanOrEqual(0);
    expect(created).toBeGreaterThan(removed);
    // B garde la Caisse et se prépare encore.
    expect(await row(bb.id)).toMatchObject({ status: "pending", xiboEventId: null });
  });

  it("T135 : B puis C (en préparation) sur la Vitrine coup sur coup : A reste sur la Vitrine pendant l'attente, puis C seule dès qu'elle démarre", async () => {
    const { a, bb, aEventId } = await replacedNotYetRun();
    const ete = await makeMedia("ete.jpg", b.ids.A, 0);
    advance(5 * SEC);
    const c = (await launch([vitrine.id], ete.id)).broadcast;
    expect((await lastJobOf(a.id)).payload[EXPRESS_REPLACED_BY_KEY]).toEqual([bb.id, c.id]);
    await runAll();
    // A n'est pas retirée tout de suite : elle attend C (et B, qui garde la Caisse).
    expect(await lastJobOf(a.id)).toMatchObject({ status: "waiting", error: EXPRESS_WAITING_REPLACEMENT });
    expect(expressEventsOn(group(vitrine)).map((e) => e.eventId)).toEqual([aEventId]);
    expect(await row(c.id)).toMatchObject({ status: "pending", xiboEventId: null });

    release(ete);
    advance(b.deps.config.mediaConversionRecheckMs + SEC);
    // Au démarrage de C, les deux passages se superposent le temps d'un passage du worker (choisi par T133).
    let overlaps = 0;
    while (await runNextJob(b.deps, JOB_HANDLERS)) {
      const onVitrine = expressEventsOn(group(vitrine)).length;
      expect(onVitrine).toBeLessThanOrEqual(2);
      overlaps = onVitrine === 2 ? overlaps + 1 : 0;
      expect(overlaps).toBeLessThanOrEqual(1);
    }
    const cRow = await row(c.id);
    expect(cRow.status).toBe("active");
    expect(b.mock.state.events.has(aEventId)).toBe(false);
    expect(expressEventsOn(group(vitrine)).map((e) => e.eventId)).toEqual([cRow.xiboEventId]);
    expect((await lastJobOf(a.id)).status).toBe("succeeded");
  });

  it("T135 : une tâche de A en cours pendant la reprise de B par C n'est pas modifiée (ni run_after, son bail, ni payload)", async () => {
    const { bb, aJob } = await replacedNotYetRun();
    const lease = new Date(b.deps.now().getTime() + 5 * MIN);
    await b.handle.db.update(jobs).set({ status: "running", runAfter: lease }).where(eq(jobs.id, aJob.id));
    const ready = await makeMedia("pret.jpg", b.ids.A, 1);
    const c = (await launch([vitrine.id], ready.id)).broadcast;
    const after = (await b.handle.db.select().from(jobs).where(eq(jobs.id, aJob.id)))[0]!;
    expect(after).toMatchObject({ status: "running", runAfter: lease });
    expect(after.payload).toEqual(aJob.payload);
    // La reprise elle-même a bien eu lieu : la tâche de B connaît C.
    expect((await lastJobOf(bb.id)).payload[EXPRESS_REPLACED_BY_KEY]).toEqual([c.id]);
  });

  it("T135 : tâche « à faire » de A en délai de nouvel essai pendant la reprise de B par C : C ajoutée, délai gardé", async () => {
    const { bb, aJob } = await replacedNotYetRun();
    const retryAt = new Date(b.deps.now().getTime() + 2 * MIN);
    await b.handle.db.update(jobs).set({ runAfter: retryAt }).where(eq(jobs.id, aJob.id));
    const ready = await makeMedia("pret.jpg", b.ids.A, 1);
    advance(5 * SEC);
    const c = (await launch([vitrine.id], ready.id)).broadcast;
    const after = (await b.handle.db.select().from(jobs).where(eq(jobs.id, aJob.id)))[0]!;
    expect(after).toMatchObject({ status: "pending", runAfter: retryAt });
    expect(after.payload[EXPRESS_REPLACED_BY_KEY]).toEqual([bb.id, c.id]);
  });

  it("T135 : tâche de A « en attente » pour la version longue pendant la reprise de B par C : C ajoutée, run_after et texte gardés", async () => {
    const { bb, aJob } = await replacedNotYetRun();
    const backAt = new Date(b.deps.now().getTime() + 2 * MIN);
    await b.handle.db
      .update(jobs)
      .set({ status: "waiting", error: EXPRESS_PREPARING_LOOP, runAfter: backAt })
      .where(eq(jobs.id, aJob.id));
    const ready = await makeMedia("pret.jpg", b.ids.A, 1);
    advance(5 * SEC);
    const c = (await launch([vitrine.id], ready.id)).broadcast;
    const after = (await b.handle.db.select().from(jobs).where(eq(jobs.id, aJob.id)))[0]!;
    expect(after).toMatchObject({ status: "waiting", error: EXPRESS_PREPARING_LOOP, runAfter: backAt });
    expect(after.payload[EXPRESS_REPLACED_BY_KEY]).toEqual([bb.id, c.id]);
  });

  it("T135 : isolation — une tâche « à faire » d'un autre client dont le replacedBy contient B n'est pas touchée", async () => {
    const oldB = (await launch([comptoirB.id], painB.id, { ctx: b.ctx.b })).broadcast;
    await runAll();
    const { a, bb } = await replacedNotYetRun();
    const due = new Date(b.deps.now().getTime() + HOUR);
    const forgedPayload = { broadcastId: oldB.id, syncRequests: 0, [EXPRESS_REPLACED_BY_KEY]: [bb.id] };
    const [forged] = await b.handle.db
      .insert(jobs)
      .values({ type: "sync_express", clientId: b.ids.B, createdByRole: "system", runAfter: due, payload: forgedPayload })
      .returning();
    const ready = await makeMedia("pret.jpg", b.ids.A, 1);
    const c = (await launch([vitrine.id], ready.id)).broadcast;
    const after = (await b.handle.db.select().from(jobs).where(eq(jobs.id, forged!.id)))[0]!;
    expect(after).toMatchObject({ status: "pending", runAfter: due });
    expect(after.payload).toEqual(forgedPayload);
    // Chez le client A, la tâche de A connaît bien C.
    expect((await lastJobOf(a.id)).payload[EXPRESS_REPLACED_BY_KEY]).toEqual([bb.id, c.id]);
  });

  it("T135 : C reprend à la fois A et B : C n'apparaît qu'une fois dans le replacedBy de A", async () => {
    const { a, fresh: bb } = await replacedWhilePreparing([vitrine.id, caisse.id], [vitrine.id]);
    expect(await lastJobOf(a.id)).toMatchObject({ status: "waiting", error: EXPRESS_WAITING_REPLACEMENT });
    const ready = await makeMedia("pret.jpg", b.ids.A, 1);
    const c = (await launch([vitrine.id, caisse.id], ready.id)).broadcast;
    const aJob = await lastJobOf(a.id);
    expect(aJob.payload[EXPRESS_REPLACED_BY_KEY]).toEqual([bb.id, c.id]);
    expect(aJob.runAfter).toBeNull();
  });

  // ── T135 (tour 2) : tâche de A en plein passage quand C reprend B : lecture transitive et réveil ──

  /**
   * Handlers du worker où `during` est appelé une fois pendant le passage de la
   * tâche de `broadcastId` : au début (avant sa vérification) ou à la fin (après
   * sa décision, avant que le résultat soit écrit). La tâche est « en cours » en
   * base pendant ce temps (bail posé dans run_after).
   */
  function duringPassOf(
    broadcastId: string,
    at: "start" | "end",
    during: (run: JobRun) => Promise<void>,
    order: string[] = [],
  ): JobHandlers {
    const real = JOB_HANDLERS.sync_express!;
    let done = false;
    return {
      ...JOB_HANDLERS,
      sync_express: {
        ...real,
        run: async (run) => {
          order.push(String(run.job.payload.broadcastId));
          const mine = !done && run.job.payload.broadcastId === broadcastId;
          if (mine) done = true;
          if (mine && at === "start") await during(run);
          const outcome = await real.run(run);
          if (mine && at === "end") await during(run);
          return outcome;
        },
      },
    };
  }

  /** Pendant le passage : lance C sur la Vitrine ; la tâche de A, en cours, n'est pas modifiée. */
  const launchCDuring = (aJobId: string, mediaId: string, out: { c?: string }) => async () => {
    const before = (await b.handle.db.select().from(jobs).where(eq(jobs.id, aJobId)))[0]!;
    expect(before.status).toBe("running");
    out.c = (await launch([vitrine.id], mediaId)).broadcast.id;
    const after = (await b.handle.db.select().from(jobs).where(eq(jobs.id, aJobId)))[0]!;
    expect(after).toMatchObject({ status: "running", runAfter: before.runAfter });
    expect(after.payload).toEqual(before.payload);
  };

  /**
   * A à l'antenne sur la Vitrine ; B (visuel en préparation) la reprend avec la
   * Caisse ; la tâche de A attend B et son délai de revérification est échu
   * (celui du visuel de B, non).
   */
  async function aWaitingForBDue() {
    const { a, fresh: bb, aEventId } = await replacedWhilePreparing([vitrine.id], [vitrine.id, caisse.id]);
    const aJob = await lastJobOf(a.id);
    expect(aJob).toMatchObject({ status: "waiting", error: EXPRESS_WAITING_REPLACEMENT });
    expect(aJob.payload[EXPRESS_REPLACED_BY_KEY]).toEqual([bb.id]);
    await b.handle.db.update(jobs).set({ runAfter: null }).where(eq(jobs.id, aJob.id));
    return { a, bb, aEventId, aJob };
  }

  /**
   * Passe toute la file. Après chaque tâche : au plus deux passages express sur
   * la Vitrine, deux jamais plus d'une tâche d'affilée, et, une fois celui de A
   * retiré, plus jamais deux. `always` : jamais de retour au contenu habituel.
   */
  async function drainWatchingVitrine(handlers: JobHandlers, aEventId: number, opts: { always?: boolean } = {}) {
    let overlaps = 0;
    let runs = 0;
    while (await runNextJob(b.deps, handlers)) {
      runs++;
      const onVitrine = expressEventsOn(group(vitrine)).length;
      expect(onVitrine).toBeLessThanOrEqual(2);
      overlaps = onVitrine === 2 ? overlaps + 1 : 0;
      expect(overlaps).toBeLessThanOrEqual(1);
      if (!b.mock.state.events.has(aEventId)) expect(onVitrine).toBeLessThanOrEqual(1);
      if (opts.always) expect(onVitrine).toBeGreaterThanOrEqual(1);
      if (runs > 80) throw new Error("file sans fin");
    }
  }

  it("T135 : tâche de A en plein passage (après sa vérification) quand C, prête, reprend la Vitrine à B qui garde la Caisse : A part au passage qui suit le démarrage de C, puis B démarre seule sur la Caisse", async () => {
    const { a, bb, aEventId, aJob } = await aWaitingForBDue();
    const ready = await makeMedia("pret.jpg", b.ids.A, 1);
    const out: { c?: string } = {};
    // Ordre des tâches, et état de la Vitrine après chacune.
    const order: string[] = [];
    const handlers = duringPassOf(a.id, "end", launchCDuring(aJob.id, ready.id, out), order);
    let cSeen = -1;
    let aGone = -1;
    while (await runNextJob(b.deps, handlers)) {
      const onVitrine = expressEventsOn(group(vitrine));
      if (cSeen < 0 && onVitrine.some((e) => e.eventId !== aEventId)) cSeen = order.length;
      if (aGone < 0 && !b.mock.state.events.has(aEventId)) aGone = order.length;
      if (aGone >= 0) expect(onVitrine.length).toBeLessThanOrEqual(1);
      if (order.length > 80) throw new Error("file sans fin");
    }
    const c = out.c!;
    // La tâche de A a fini son passage en n'attendant que B ; C a démarré ; A est partie au passage suivant.
    expect(order[0]).toBe(a.id);
    expect(cSeen).toBeGreaterThan(0);
    expect(order[cSeen - 1]).toBe(c);
    expect(aGone).toBe(cSeen + 1);
    expect(order[aGone - 1]).toBe(a.id);
    const cRow = await row(c);
    expect(cRow.status).toBe("active");
    expect(expressEventsOn(group(vitrine)).map((e) => e.eventId)).toEqual([cRow.xiboEventId]);
    expect(await row(a.id)).toMatchObject({ status: "cancelled", xiboEventId: null });
    expect((await lastJobOf(a.id)).status).toBe("succeeded");
    // La tâche de A n'a jamais reçu C : elle l'a vue par B (lecture transitive).
    expect((await lastJobOf(a.id)).payload[EXPRESS_REPLACED_BY_KEY]).toEqual([bb.id]);

    // B garde la Caisse, se prépare encore, puis démarre seule sur la Caisse.
    expect(await row(bb.id)).toMatchObject({ status: "pending", xiboEventId: null });
    release(soldes);
    advance(b.deps.config.mediaConversionRecheckMs + SEC);
    await drainWatchingVitrine(JOB_HANDLERS, aEventId);
    const bRow = await row(bb.id);
    expect(bRow.status).toBe("active");
    expect(expressEventsOn(group(caisse)).map((e) => e.eventId)).toEqual([bRow.xiboEventId]);
    expect(expressEventsOn(group(vitrine)).map((e) => e.eventId)).toEqual([cRow.xiboEventId]);
  });

  it("T135 : même cas, C lancée au début du passage de A (avant sa vérification) : A retirée avant le passage de C (T74)", async () => {
    const { a, aEventId, aJob } = await aWaitingForBDue();
    const ready = await makeMedia("pret.jpg", b.ids.A, 1);
    const out: { c?: string } = {};
    const before = b.mock.requests().length;
    await drainWatchingVitrine(duringPassOf(a.id, "start", launchCDuring(aJob.id, ready.id, out)), aEventId);
    const cRow = await row(out.c!);
    expect(cRow.status).toBe("active");
    expect(b.mock.state.events.has(aEventId)).toBe(false);
    expect(expressEventsOn(group(vitrine)).map((e) => e.eventId)).toEqual([cRow.xiboEventId]);
    const requests = b.mock.requests().slice(before);
    const removed = requests.findIndex((r) => r.method === "DELETE" && r.path === `/api/schedule/${aEventId}`);
    const created = requests.findIndex((r) => r.method === "POST" && r.path === "/api/schedule");
    expect(removed).toBeGreaterThanOrEqual(0);
    expect(created).toBeGreaterThan(removed);
  });

  it("T135 : tâche de A en plein passage quand C, en préparation, reprend la Vitrine à B : A reste sur la Vitrine (jamais le contenu habituel) jusqu'au démarrage de C", async () => {
    const { a, bb, aEventId, aJob } = await aWaitingForBDue();
    const ete = await makeMedia("ete.jpg", b.ids.A, 0);
    const out: { c?: string } = {};
    await drainWatchingVitrine(duringPassOf(a.id, "end", launchCDuring(aJob.id, ete.id, out)), aEventId, { always: true });
    const c = out.c!;
    expect(await row(c)).toMatchObject({ status: "pending", xiboEventId: null });
    expect((await lastJobOf(c)).error).toBe(EXPRESS_MESSAGES.mediaPreparing);
    // Revérifications : A attend B et, par B, C ; elle reste seule sur la Vitrine.
    for (let i = 0; i < 3; i++) {
      advance(b.deps.config.waitingRecheckMs + SEC);
      await drainWatchingVitrine(JOB_HANDLERS, aEventId, { always: true });
      expect(await lastJobOf(a.id)).toMatchObject({ status: "waiting", error: EXPRESS_WAITING_REPLACEMENT });
      expect((await lastJobOf(a.id)).payload[EXPRESS_REPLACED_BY_KEY]).toEqual([bb.id]);
      expect(expressEventsOn(group(vitrine)).map((e) => e.eventId)).toEqual([aEventId]);
    }
    // C démarre : A part juste après (même superposition courte que T133).
    release(ete);
    advance(b.deps.config.mediaConversionRecheckMs + SEC);
    await drainWatchingVitrine(JOB_HANDLERS, aEventId, { always: true });
    const cRow = await row(c);
    expect(cRow.status).toBe("active");
    expect(b.mock.state.events.has(aEventId)).toBe(false);
    expect(expressEventsOn(group(vitrine)).map((e) => e.eventId)).toEqual([cRow.xiboEventId]);
    expect((await lastJobOf(a.id)).status).toBe("succeeded");
    expect(await row(bb.id)).toMatchObject({ status: "pending", xiboEventId: null });
  });

  it("T135 : chaîne B → C → D (A en plein passage à chaque reprise, ne connaît que B) : A part au démarrage de D, jamais d'alternance", async () => {
    const { a, bb, aEventId, aJob } = await aWaitingForBDue();
    const ete = await makeMedia("ete.jpg", b.ids.A, 0);
    const ready = await makeMedia("pret.jpg", b.ids.A, 1);
    const out: { c?: string; d?: string } = {};
    const handlers = duringPassOf(a.id, "end", async (run) => {
      await launchCDuring(aJob.id, ete.id, out)();
      // D, prête, reprend la Vitrine à C (encore en préparation) pendant le même passage de A.
      out.d = (await launch([vitrine.id], ready.id)).broadcast.id;
      expect((await b.handle.db.select().from(jobs).where(eq(jobs.id, run.job.id)))[0]!.payload).toEqual(run.job.payload);
    });
    await drainWatchingVitrine(handlers, aEventId);
    const dRow = await row(out.d!);
    expect(dRow.status).toBe("active");
    expect(await row(out.c!)).toMatchObject({ status: "cancelled", cancelReason: "replaced" });
    expect(b.mock.state.events.has(aEventId)).toBe(false);
    expect(expressEventsOn(group(vitrine)).map((e) => e.eventId)).toEqual([dRow.xiboEventId]);
    expect((await lastJobOf(a.id)).payload[EXPRESS_REPLACED_BY_KEY]).toEqual([bb.id]);
    expect(await row(bb.id)).toMatchObject({ status: "pending", xiboEventId: null });
  });

  describe("T135 : lecture transitive et réveil de proche en proche (données posées en base)", () => {
    /** Diffusion « en attente », commencée, du client donné (sans visuel ni passage). */
    async function broadcastOf(clientId: string) {
      const now = b.deps.now();
      const [r] = await b.handle.db
        .insert(expressBroadcasts)
        .values({ clientId, startsAt: new Date(now.getTime() - MIN), endsAt: new Date(now.getTime() + HOUR) })
        .returning();
      return r!.id;
    }
    async function jobOf(clientId: string, broadcastId: string, replacedBy: unknown, extra: Partial<typeof jobs.$inferInsert> = {}) {
      const [j] = await b.handle.db
        .insert(jobs)
        .values({
          type: "sync_express",
          clientId,
          createdByRole: "system",
          status: "succeeded",
          payload: { broadcastId, syncRequests: 0, [EXPRESS_REPLACED_BY_KEY]: replacedBy },
          ...extra,
        })
        .returning();
      return j!;
    }
    const jobRow = async (id: string) => (await b.handle.db.select().from(jobs).where(eq(jobs.id, id)))[0]!;

    it("de proche en proche B → C → D (toutes les tâches de chaque diffusion, quel qu'en soit le statut), sans doublon ni la diffusion de la tâche", async () => {
      const [aId, bId, cId, dId, eId] = [await broadcastOf(b.ids.A), await broadcastOf(b.ids.A), await broadcastOf(b.ids.A), await broadcastOf(b.ids.A), await broadcastOf(b.ids.A)];
      await jobOf(b.ids.A, bId, [cId], { status: "succeeded" });
      await jobOf(b.ids.A, bId, [eId, cId], { status: "pending" }); // Plusieurs tâches de B : toutes lues.
      await jobOf(b.ids.A, cId, [dId, aId], { status: "waiting" }); // A elle-même : jamais rendue.
      const chain = await expressReplacementChain(b.handle.db, b.ids.A, aId, [bId]);
      expect(chain[0]).toBe(bId);
      expect(chain.slice().sort()).toEqual([bId, cId, dId, eId].sort());
      expect(chain.indexOf(dId)).toBeGreaterThan(chain.indexOf(cId));
      // Sans liste de départ : rien.
      expect(await expressReplacementChain(b.handle.db, b.ids.A, aId, [])).toEqual([]);
    });

    it("cycle et données abîmées : ni plantage ni boucle ; borne sur le nombre de diffusions suivies", async () => {
      const aId = await broadcastOf(b.ids.A);
      const bId = await broadcastOf(b.ids.A);
      const cId = await broadcastOf(b.ids.A);
      await jobOf(b.ids.A, bId, [cId]);
      await jobOf(b.ids.A, cId, [bId, aId, cId]); // Cycle (impossible en pratique).
      await jobOf(b.ids.A, bId, { [cId]: true }); // Pas un tableau.
      await jobOf(b.ids.A, bId, cId);
      await jobOf(b.ids.A, bId, null);
      await jobOf(b.ids.A, bId, [42, null, { id: cId }, ""]);
      const chain = await expressReplacementChain(b.handle.db, b.ids.A, aId, [bId]);
      expect(chain.filter((id) => id !== "").slice().sort()).toEqual([bId, cId].sort());
      expect(chain).not.toContain(aId);

      // Chaîne plus longue que la borne : s'arrête, au plus EXPRESS_REPLACEMENT_CHAIN_MAX diffusions ajoutées.
      const ids: string[] = [];
      for (let i = 0; i < EXPRESS_REPLACEMENT_CHAIN_MAX + 5; i++) ids.push(await broadcastOf(b.ids.A));
      for (let i = 0; i + 1 < ids.length; i++) await jobOf(b.ids.A, ids[i]!, [ids[i + 1]]);
      const long = await expressReplacementChain(b.handle.db, b.ids.A, aId, [ids[0]!]);
      expect(long).toEqual(ids.slice(0, EXPRESS_REPLACEMENT_CHAIN_MAX + 1));

      // Réveil sur les mêmes données abîmées : ni plantage ni boucle.
      const waiting = await jobOf(b.ids.A, aId, [bId], {
        status: "waiting",
        error: EXPRESS_WAITING_REPLACEMENT,
        runAfter: new Date(b.deps.now().getTime() + HOUR),
      });
      await wakeExpressJobsWaitingForChain(b.handle.db, b.ids.A, cId);
      expect((await jobRow(waiting.id)).runAfter).toBeNull();
    });

    it("isolation : une diffusion d'un autre client dans un replacedBy n'est jamais suivie, ses tâches jamais lues, et le réveil ne touche que le client", async () => {
      const aId = await broadcastOf(b.ids.A);
      const bId = await broadcastOf(b.ids.A);
      const otherId = await broadcastOf(b.ids.B); // Diffusion de l'autre client.
      const hidden = await broadcastOf(b.ids.B);
      const cId = await broadcastOf(b.ids.A);
      await jobOf(b.ids.A, bId, [otherId]);
      // Les tâches de l'autre client sur sa diffusion (et sur l'identifiant de B) ne sont jamais lues.
      await jobOf(b.ids.B, otherId, [hidden, cId]);
      await jobOf(b.ids.B, bId, [hidden, cId]);
      // Tâche du client A qui nomme la diffusion de l'autre client : jamais suivie non plus.
      await jobOf(b.ids.A, otherId, [cId]);
      const chain = await expressReplacementChain(b.handle.db, b.ids.A, aId, [bId]);
      expect(chain).toEqual([bId, otherId]);
      expect(chain).not.toContain(hidden);
      expect(chain).not.toContain(cId);
      // Et la diffusion de l'autre client est ensuite relue via la garde : introuvable pour A.
      await expect(data.expressBroadcasts.get(b.ctx.a, otherId)).rejects.toThrow();

      // Réveil : jamais une tâche de l'autre client, jamais une tâche en cours.
      const due = new Date(b.deps.now().getTime() + HOUR);
      const waitingA = await jobOf(b.ids.A, aId, [bId], { status: "waiting", error: EXPRESS_WAITING_REPLACEMENT, runAfter: due });
      const waitingOther = await jobOf(b.ids.B, hidden, [bId], { status: "waiting", error: EXPRESS_WAITING_REPLACEMENT, runAfter: due });
      const running = await jobOf(b.ids.A, cId, [bId], { status: "running", runAfter: due });
      const pending = await jobOf(b.ids.A, await broadcastOf(b.ids.A), [bId], { status: "pending", runAfter: due });
      await jobOf(b.ids.A, bId, [otherId, cId]); // B reprise par C.
      await wakeExpressJobsWaitingForChain(b.handle.db, b.ids.A, cId);
      expect((await jobRow(waitingA.id)).runAfter).toBeNull();
      expect(await jobRow(waitingOther.id)).toMatchObject({ status: "waiting", runAfter: due });
      expect(await jobRow(running.id)).toMatchObject({ status: "running", runAfter: due, payload: running.payload });
      expect(await jobRow(pending.id)).toMatchObject({ status: "pending", runAfter: due });
      // Réveil d'une diffusion de l'autre client vu du client A : rien.
      await b.handle.db.update(jobs).set({ runAfter: due }).where(eq(jobs.id, waitingA.id));
      await wakeExpressJobsWaitingForChain(b.handle.db, b.ids.A, hidden);
      expect((await jobRow(waitingA.id)).runAfter).toEqual(due);
    });

    it("garde du runner (tour 3) : une demande arrivée pendant le passage fait repasser une tâche « en attente » tout de suite ; sinon, et sans garde, le délai est gardé", async () => {
      const DELAY = 10 * MIN;
      /** Tâche « à faire » dont le passage rend « en attente » ; `bump` : une demande arrive pendant le passage. */
      async function passOnce(type: "sync_express" | "publish", opts: { bump: boolean; guard: boolean }) {
        const [j] = await b.handle.db
          .insert(jobs)
          .values({ type, clientId: b.ids.A, createdByRole: "system", payload: { syncRequests: 3 } })
          .returning();
        const handler = {
          async run(run: JobRun) {
            if (opts.bump) {
              await b.handle.db
                .update(jobs)
                .set({ payload: sql`${jobs.payload} || jsonb_build_object('syncRequests', 4)` })
                .where(eq(jobs.id, run.job.id));
            }
            return {
              status: "waiting" as const,
              message: "En attente.",
              retryInMs: DELAY,
              ...(opts.guard && { recheckNowIfPayloadChanged: { key: "syncRequests", value: run.job.payload.syncRequests } }),
            };
          },
        };
        const before = b.deps.now().getTime();
        expect(await runNextJob(b.deps, { [type]: handler } as JobHandlers)).toBe(true);
        const after = b.deps.now().getTime();
        const r = (await b.handle.db.select().from(jobs).where(eq(jobs.id, j!.id)))[0]!;
        await b.handle.db.delete(jobs).where(eq(jobs.id, j!.id));
        expect(r.status).toBe("waiting");
        return { at: r.runAfter!.getTime(), before, after };
      }

      // Compteur changé pendant le passage : repasse tout de suite.
      const changed = await passOnce("sync_express", { bump: true, guard: true });
      expect(changed.at).toBeGreaterThanOrEqual(changed.before);
      expect(changed.at).toBeLessThanOrEqual(changed.after);
      // Compteur inchangé : délai gardé.
      const same = await passOnce("sync_express", { bump: false, guard: true });
      expect(same.at).toBeGreaterThanOrEqual(same.before + DELAY);
      expect(same.at).toBeLessThanOrEqual(same.after + DELAY);
      // Autre type de tâche, sans garde : délai gardé même si le payload change (comportement d'avant).
      const other = await passOnce("publish", { bump: true, guard: false });
      expect(other.at).toBeGreaterThanOrEqual(other.before + DELAY);
      expect(other.at).toBeLessThanOrEqual(other.after + DELAY);
    });
  });
});
