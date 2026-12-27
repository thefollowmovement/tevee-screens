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
import { and, eq } from "drizzle-orm";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { nextId } from "../../../mock-xibo/state";
import { translate } from "@/i18n";
import { setClientActive } from "@/server/admin/management";
import { createDataAccess, EXPRESS_REPLACED_BY_KEY, EXPRESS_WAITING_REPLACEMENT, type DataAccess } from "@/server/auth";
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
import { runNextJob } from "./runner";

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
});
