// T133 (QA) : cas limites de la diffusion express remplacée qui reste à
// l'écran tant que la nouvelle n'est pas prête. Avec le vrai worker et le
// Xibo simulé (pannes injectées par `mock.control`). Horloge du banc décalée
// depuis la vraie date ; seule date fixe : le changement d'heure d'octobre,
// posé avec `b.shift` (règle T38).
import { and, eq } from "drizzle-orm";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { nextId } from "../../../mock-xibo/state";
import { translate } from "@/i18n";
import { createDataAccess, EXPRESS_REPLACED_BY_KEY, EXPRESS_WAITING_REPLACEMENT, type DataAccess } from "@/server/auth";
import { expressBroadcasts, jobs, media, screens } from "@/server/db/schema";
import { expressStatusLabel } from "@/server/express/display";
import { expressOverview } from "@/server/express/overview";
import { EXPRESS_MESSAGES } from "@/server/express/rules";
import { cancelExpressBroadcast, createExpressBroadcast } from "@/server/express/service";
import { assignScreen, unassignScreen } from "@/server/screens/assignment";
import { findClientJargon } from "@/test-utils/jargon";
import { closeSharedDatabase, createBench, type Bench } from "../test-utils";
import { replacementWaitLimitMs } from "./express";
import { JOB_HANDLERS } from "./handlers";
import { runNextJob } from "./runner";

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
/** Groupes de l'écran qui reçoivent un passage express (priorité 10). */
const expressEventsOn = (groupId: number) =>
  [...b.mock.state.events.values()].filter((e) => e.isPriority === 10 && e.displayGroupIds.includes(groupId));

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

type MediaRow = typeof media.$inferSelect;
const release = (m: MediaRow) => b.mock.control({ type: "mediaReleased", mediaId: m.xiboMediaId!, released: 1 });
const group = (s: typeof screens.$inferSelect) => s.xiboDisplayGroupId!;
/** La tâche de la diffusion ne repasse plus d'elle-même (file occupée) : seul un réveil la relance. */
const parkJobOf = async (broadcastId: string) =>
  b.handle.db
    .update(jobs)
    .set({ runAfter: new Date(b.deps.now().getTime() + 3 * HOUR) })
    .where(eq(jobs.id, (await lastJobOf(broadcastId)).id));

describe("T133 QA — cas limites du remplacement d'une diffusion express", () => {
  let vitrine: typeof screens.$inferSelect; // client A
  let caisse: typeof screens.$inferSelect; // client A
  let comptoirB: typeof screens.$inferSelect; // client B
  let promo: MediaRow; // A, prêt
  let soldes: MediaRow; // A, en préparation
  let ete: MediaRow; // A, en préparation
  let painB: MediaRow; // B, prêt
  let croissantB: MediaRow; // B, en préparation

  beforeEach(async () => {
    vitrine = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    caisse = await prepare(b.ids.screen3, b.ids.A, "Caisse");
    comptoirB = await prepare(b.ids.screen2, b.ids.B, "Comptoir");
    promo = await makeMedia("promo.jpg", b.ids.A, 1);
    soldes = await makeMedia("soldes.jpg", b.ids.A, 0);
    ete = await makeMedia("ete.jpg", b.ids.A, 0);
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

  async function onAir(screenIds: string[], mediaId: string, opts: { ctx?: typeof b.ctx.a; endsAt?: Date } = {}) {
    const a = await launch(screenIds, mediaId, opts);
    await runAll();
    const eventId = (await row(a.broadcast.id)).xiboEventId!;
    expect(eventId).not.toBeNull();
    return { a: a.broadcast, eventId };
  }

  async function replacedWhilePreparing(screenIds: string[], takenIds: string[], endsAt?: Date) {
    const { a, eventId } = await onAir(screenIds, promo.id, { endsAt });
    advance(MIN);
    const fresh = await launch(takenIds, soldes.id);
    await runAll();
    expect((await row(fresh.broadcast.id)).status).toBe("pending");
    expect((await lastJobOf(a.id))).toMatchObject({ status: "waiting", error: EXPRESS_WAITING_REPLACEMENT });
    return { a, fresh: fresh.broadcast, aEventId: eventId };
  }

  it("B reprise par C avant de démarrer : rien ne reste bloqué, A et B sont retirées, C démarre quand son visuel est prêt", async () => {
    const { a, fresh: bb, aEventId } = await replacedWhilePreparing([vitrine.id], [vitrine.id]);
    advance(30 * SEC);
    const c = (await launch([vitrine.id], ete.id)).broadcast;
    await runAll();
    // B : annulée (remplacée), jamais à l'écran, rien à attendre pour elle.
    expect(await row(bb.id)).toMatchObject({ status: "cancelled", cancelReason: "replaced", xiboEventId: null });
    expect((await lastJobOf(bb.id)).status).toBe("succeeded");
    // Limite écrite dans docs/decisions.md : A n'attend pas C (elle ne connaît que B).
    // La tâche de B a fini : A est réveillée tout de suite et retirée (pas au prochain délai).
    expect(b.mock.state.events.has(aEventId)).toBe(false);
    expect((await lastJobOf(a.id)).status).toBe("succeeded");
    expect((await lastJobOf(c.id))).toMatchObject({ status: "waiting", error: EXPRESS_MESSAGES.mediaPreparing });
    release(ete);
    advance(b.deps.config.mediaConversionRecheckMs + SEC);
    await runAll();
    const cRow = await row(c.id);
    expect(cRow.status).toBe("active");
    expect(expressEventsOn(group(vitrine)).map((e) => e.eventId)).toEqual([cRow.xiboEventId]);
    // Aucune tâche restée en attente.
    const stuck = await b.handle.db.select().from(jobs).where(and(eq(jobs.type, "sync_express"), eq(jobs.status, "waiting")));
    expect(stuck).toEqual([]);
  });

  it("deux remplacements en rafale sur deux écrans : chaque écran garde A seulement tant que SA nouvelle diffusion n'est pas à l'antenne", async () => {
    const { a, eventId: aEventId } = await onAir([vitrine.id, caisse.id], promo.id);
    advance(MIN);
    const bb = (await launch([caisse.id], soldes.id)).broadcast;
    advance(10 * SEC);
    const c = (await launch([vitrine.id], ete.id)).broadcast;
    await runAll();
    expect(await row(a.id)).toMatchObject({ status: "cancelled", cancelReason: "replaced", xiboEventId: aEventId });
    const job = await lastJobOf(a.id);
    expect(job).toMatchObject({ status: "waiting", error: EXPRESS_WAITING_REPLACEMENT });
    expect([...(job.payload[EXPRESS_REPLACED_BY_KEY] as string[])].sort()).toEqual([bb.id, c.id].sort());
    expect(eventGroups(aEventId)).toEqual([group(vitrine), group(caisse)].sort());

    // Le visuel de B (caisse) est prêt : B passe sur la caisse.
    release(soldes);
    advance(b.deps.config.mediaConversionRecheckMs + SEC);
    await runAll();
    const bRow = await row(bb.id);
    expect(bRow.status).toBe("active");
    expect(eventGroups(bRow.xiboEventId!)).toEqual([group(caisse)]);
    // La vitrine garde A (C pas encore prête)…
    expect(expressEventsOn(group(vitrine)).length).toBeGreaterThan(0);
    // … mais la caisse ne doit plus montrer A en alternance avec B (règle T74, ticket point 3 : écran par écran).
    expect(expressEventsOn(group(caisse)).map((e) => e.eventId)).toEqual([bRow.xiboEventId]);
  });

  it("deux remplacements en rafale, puis les deux visuels prêts : plus rien de A, B et C chacune sur son écran", async () => {
    const { a, eventId: aEventId } = await onAir([vitrine.id, caisse.id], promo.id);
    advance(MIN);
    const bb = (await launch([caisse.id], soldes.id)).broadcast;
    advance(10 * SEC);
    const c = (await launch([vitrine.id], ete.id)).broadcast;
    await runAll();
    release(soldes);
    release(ete);
    advance(b.deps.config.mediaConversionRecheckMs + SEC);
    await runAll();
    expect(b.mock.state.events.has(aEventId)).toBe(false);
    expect(await row(a.id)).toMatchObject({ status: "cancelled", xiboEventId: null });
    expect((await row(bb.id)).status).toBe("active");
    expect((await row(c.id)).status).toBe("active");
    expect(expressEventsOn(group(caisse)).map((e) => e.eventId)).toEqual([(await row(bb.id)).xiboEventId]);
    expect(expressEventsOn(group(vitrine)).map((e) => e.eventId)).toEqual([(await row(c.id)).xiboEventId]);
  });

  it("A arrêtée à la main pendant l'attente : retirée tout de suite, B continue d'attendre son visuel puis démarre", async () => {
    const { a, fresh, aEventId } = await replacedWhilePreparing([vitrine.id], [vitrine.id]);
    await cancelExpressBroadcast(b.ctx.a, a.id, { data, now: b.deps.now() });
    await runAll();
    expect(b.mock.state.events.has(aEventId)).toBe(false);
    expect((await row(fresh.id)).status).toBe("pending");
    expect((await lastJobOf(fresh.id))).toMatchObject({ status: "waiting", error: EXPRESS_MESSAGES.mediaPreparing });
    release(soldes);
    advance(b.deps.config.mediaConversionRecheckMs + SEC);
    await runAll();
    expect((await row(fresh.id)).status).toBe("active");
    // Une nouvelle demande d'arrêt après coup ne remet pas d'attente.
    expect((await lastJobOf(a.id)).payload[EXPRESS_REPLACED_BY_KEY]).toBeUndefined();
  });

  it("isolation : le client B ne peut ni arrêter ni voir la diffusion de A qui attend", async () => {
    const { a, aEventId } = await replacedWhilePreparing([vitrine.id], [vitrine.id]);
    await expect(cancelExpressBroadcast(b.ctx.b, a.id, { data, now: b.deps.now() })).rejects.toThrow();
    const viewB = await expressOverview(b.ctx.b, { data, now: b.deps.now() });
    expect([...viewB.current, ...viewB.upcoming, ...viewB.recent].map((v) => v.id)).not.toContain(a.id);
    const job = await lastJobOf(a.id);
    expect(job).toMatchObject({ status: "waiting", error: EXPRESS_WAITING_REPLACEMENT });
    expect(job.runAfter).not.toBeNull();
    expect(eventGroups(aEventId)).toEqual([group(vitrine)]);
  });

  it("réattribution de l'écran pendant l'attente : refusée (diffusions encore vivantes), rien ne bouge dans Xibo", async () => {
    const { a, aEventId } = await replacedWhilePreparing([vitrine.id], [vitrine.id]);
    await expect(
      assignScreen(b.ctx.admin, vitrine.id, b.ids.B, "Vitrine B", { data, storageDir: b.deps.config.storageDir }),
    ).rejects.toThrow();
    await expect(unassignScreen(b.ctx.admin, vitrine.id, { data, storageDir: b.deps.config.storageDir })).rejects.toThrow();
    await runAll();
    expect((await b.handle.db.select().from(screens).where(eq(screens.id, vitrine.id)))[0]!.clientId).toBe(b.ids.A);
    expect(eventGroups(aEventId)).toEqual([group(vitrine)]);
    expect((await lastJobOf(a.id)).status).toBe("waiting");
  });

  it("Xibo renvoie 500 à la relecture du visuel de B : A est retirée sans planter (comme avant T133)", async () => {
    const { a, fresh, aEventId } = await replacedWhilePreparing([vitrine.id], [vitrine.id]);
    await parkJobOf(fresh.id);
    advance(b.deps.config.waitingRecheckMs + SEC);
    b.mock.control({ type: "http", method: "GET", path: "/api/library", status: 500, times: 1 });
    await runAll();
    expect(b.mock.state.events.has(aEventId)).toBe(false);
    expect((await lastJobOf(a.id)).status).toBe("succeeded");
    expect(b.logs.some((l) => l.level === "warn" && l.message.includes(fresh.id))).toBe(true);
  });

  it("Xibo trop lent (délai dépassé) à la relecture du visuel : A est retirée, la tâche ne reste pas bloquée", async () => {
    const { a, fresh, aEventId } = await replacedWhilePreparing([vitrine.id], [vitrine.id]);
    await parkJobOf(fresh.id);
    advance(b.deps.config.waitingRecheckMs + SEC);
    b.mock.control({ type: "http", method: "GET", path: "/api/library", delayMs: 1500, times: 1 });
    await runAll();
    expect(b.mock.state.events.has(aEventId)).toBe(false);
    expect((await lastJobOf(a.id)).status).toBe("succeeded");
  });

  it("jeton Xibo expiré à la relecture : nouveau jeton, A reste à l'écran et attend toujours", async () => {
    const { a, fresh, aEventId } = await replacedWhilePreparing([vitrine.id], [vitrine.id]);
    await parkJobOf(fresh.id);
    advance(b.deps.config.waitingRecheckMs + SEC);
    b.mock.control({ type: "expireTokens" });
    await runAll();
    expect(eventGroups(aEventId)).toEqual([group(vitrine)]);
    expect((await lastJobOf(a.id))).toMatchObject({ status: "waiting", error: EXPRESS_WAITING_REPLACEMENT });
  });

  it("B échoue définitivement (Xibo refuse son passage à chaque essai) : A est réveillée et retirée sans attendre le délai", async () => {
    const { a, fresh, aEventId } = await replacedWhilePreparing([vitrine.id], [vitrine.id]);
    const aDue = (await lastJobOf(a.id)).runAfter!.getTime();
    release(soldes);
    b.mock.control({ type: "http", method: "POST", path: "/api/schedule", status: 500, times: b.deps.config.jobMaxAttempts });
    advance(b.deps.config.mediaConversionRecheckMs + SEC);
    expect(b.deps.now().getTime()).toBeLessThan(aDue);
    await runAll();
    expect((await row(fresh.id)).status).toBe("failed");
    expect(b.mock.state.events.has(aEventId)).toBe(false);
    expect(await row(a.id)).toMatchObject({ status: "cancelled", xiboEventId: null });
    expect((await lastJobOf(a.id)).status).toBe("succeeded");
  });

  it("B en panne Xibo passagère (un seul 500) : A n'est pas retirée pour autant, puis part quand B démarre", async () => {
    const { a, fresh, aEventId } = await replacedWhilePreparing([vitrine.id], [vitrine.id]);
    release(soldes);
    b.mock.control({ type: "http", method: "POST", path: "/api/schedule", status: 500, times: 1 });
    advance(b.deps.config.mediaConversionRecheckMs + SEC);
    await runAll();
    const freshRow = await row(fresh.id);
    expect(freshRow.status).toBe("active");
    expect(b.mock.state.events.has(aEventId)).toBe(false);
    expect(expressEventsOn(group(vitrine)).map((e) => e.eventId)).toEqual([freshRow.xiboEventId]);
    expect((await lastJobOf(a.id)).status).toBe("succeeded");
  });

  it("deux clients en parallèle : chacun attend sa propre nouvelle diffusion, aucun réveil croisé", async () => {
    const { a, fresh, aEventId } = await replacedWhilePreparing([vitrine.id], [vitrine.id]);
    const { a: oldB, eventId: oldBEvent } = await onAir([comptoirB.id], painB.id, { ctx: b.ctx.b });
    advance(MIN);
    const newB = (await launch([comptoirB.id], croissantB.id, { ctx: b.ctx.b })).broadcast;
    await runAll();
    expect((await lastJobOf(oldB.id))).toMatchObject({ status: "waiting", error: EXPRESS_WAITING_REPLACEMENT });
    const aDue = (await lastJobOf(a.id)).runAfter;
    expect(aDue).not.toBeNull();

    // Le visuel du client B est prêt : seule l'ancienne de B part ; celle de A n'est pas réveillée.
    release(croissantB);
    advance(b.deps.config.mediaConversionRecheckMs + SEC);
    await runAll();
    expect((await row(newB.id)).status).toBe("active");
    expect(b.mock.state.events.has(oldBEvent)).toBe(false);
    expect(eventGroups(aEventId)).toEqual([group(vitrine)]);
    const aJob = await lastJobOf(a.id);
    expect(aJob).toMatchObject({ status: "waiting", error: EXPRESS_WAITING_REPLACEMENT });
    expect(aJob.runAfter).not.toBeNull();
    expect((await row(fresh.id)).status).toBe("pending");

    release(soldes);
    advance(b.deps.config.mediaConversionRecheckMs + SEC);
    await runAll();
    expect((await row(fresh.id)).status).toBe("active");
    expect(b.mock.state.events.has(aEventId)).toBe(false);
  });

  it("changement d'heure (31/10/2027, 03:00 → 02:00) : le plafond se compte en vraies minutes", async () => {
    clockAt(new Date("2027-10-31T00:45:00Z")); // 02:45, heure d'été
    const { a, fresh, aEventId } = await replacedWhilePreparing([vitrine.id], [vitrine.id]);
    await parkJobOf(fresh.id);
    const limit = replacementWaitLimitMs(b.deps.config);
    // 02:04 « deuxième fois » (heure d'hiver) = 18 min après le début de B (02:46 d'été) : toujours là.
    clockAt(new Date(fresh.startsAt.getTime() + 18 * MIN));
    await runAll();
    expect(eventGroups(aEventId)).toEqual([group(vitrine)]);
    expect((await lastJobOf(a.id)).status).toBe("waiting");
    // Jamais une heure de plus (02:xx vu deux fois) : retirée juste après le plafond réel.
    clockAt(new Date(fresh.startsAt.getTime() + limit + SEC));
    await runAll();
    expect(b.mock.state.events.has(aEventId)).toBe(false);
    expect((await row(a.id)).xiboEventId).toBeNull();
  });

  it("changement d'heure d'octobre : fin de A à 02:10 heure d'hiver (après 02:xx d'été) : A attend jusque-là, pas plus", async () => {
    clockAt(new Date("2027-10-31T00:55:00Z")); // 02:55 d'été
    // 02:10 d'hiver : « avant » 02:55 à l'horloge murale, 15 min plus tard en vrai (plafond pas atteint).
    const endsAt = new Date("2027-10-31T01:10:00Z");
    const { a, aEventId } = await replacedWhilePreparing([vitrine.id], [vitrine.id], endsAt);
    // 02:05 d'hiver : avant la fin réelle, encore à l'écran.
    clockAt(new Date("2027-10-31T01:05:00Z"));
    await runAll();
    expect(eventGroups(aEventId)).toEqual([group(vitrine)]);
    // La revérification ne tombe pas après la fin.
    const due = (await lastJobOf(a.id)).runAfter!.getTime();
    expect(due).toBeLessThanOrEqual(endsAt.getTime() + SEC);
    clockAt(new Date(endsAt.getTime() + SEC));
    await runAll();
    expect(b.mock.state.events.has(aEventId)).toBe(false);
  });

  it("revérification espacée (10 min) : elle tombe à la fin de A, pas après", async () => {
    b.deps.config.waitingRecheckMs = 10 * MIN;
    const endsAt = new Date(b.deps.now().getTime() + 6 * MIN);
    const { a, aEventId } = await replacedWhilePreparing([vitrine.id], [vitrine.id], endsAt);
    expect((await lastJobOf(a.id)).runAfter!.getTime()).toBeLessThanOrEqual(endsAt.getTime() + SEC);
    clockAt(new Date(endsAt.getTime() + SEC));
    await runAll();
    expect(b.mock.state.events.has(aEventId)).toBe(false);
  });

  it("revérification espacée (10 min) : elle tombe au plafond, pas après", async () => {
    b.deps.config.waitingRecheckMs = 10 * MIN;
    const { a, fresh, aEventId } = await replacedWhilePreparing([vitrine.id], [vitrine.id]);
    await parkJobOf(fresh.id);
    const limit = replacementWaitLimitMs(b.deps.config);
    clockAt(new Date(fresh.startsAt.getTime() + limit - 3 * MIN));
    await runAll();
    expect(eventGroups(aEventId)).toEqual([group(vitrine)]);
    expect((await lastJobOf(a.id)).runAfter!.getTime()).toBeLessThanOrEqual(fresh.startsAt.getTime() + limit + SEC);
  });

  it("affichage FR/EN : « Arrêt en cours » + « Reste à l'écran… » pendant l'attente, puis « Remplacée » sans message", async () => {
    const { a } = await replacedWhilePreparing([vitrine.id], [vitrine.id]);
    for (const locale of ["fr", "en"] as const) {
      const view = (await expressOverview(b.ctx.a, { data, now: b.deps.now(), locale })).recent.find((v) => v.id === a.id)!;
      expect(view.statusLabel).toBe(expressStatusLabel("stopping", locale));
      expect(view.message).toBe(translate(locale, "expressSync.waitingReplacement"));
      expect(findClientJargon(view.message!)).toBeNull();
      expect(view.warning ?? null).toBeNull();
    }
    expect(translate("en", "expressSync.waitingReplacement")).not.toBe(translate("fr", "expressSync.waitingReplacement"));

    release(soldes);
    advance(b.deps.config.mediaConversionRecheckMs + SEC);
    await runAll();
    for (const locale of ["fr", "en"] as const) {
      const view = (await expressOverview(b.ctx.a, { data, now: b.deps.now(), locale })).recent.find((v) => v.id === a.id)!;
      expect(view.statusLabel).toBe(expressStatusLabel("replaced", locale));
      expect(view.message).toBeNull();
    }
  });

  it("affichage FR/EN : un retrait en échec après l'attente montre l'échec d'arrêt, jamais « Reste à l'écran… »", async () => {
    const { a, fresh, aEventId } = await replacedWhilePreparing([vitrine.id], [vitrine.id]);
    await cancelExpressBroadcast(b.ctx.a, fresh.id, { data, now: b.deps.now() });
    b.mock.control({ type: "http", method: "DELETE", path: `/api/schedule/${aEventId}`, status: 500 });
    advance(b.deps.config.mediaConversionRecheckMs + SEC);
    await runAll();
    const job = await lastJobOf(a.id);
    expect(job.status).toBe("failed");
    for (const locale of ["fr", "en"] as const) {
      const view = (await expressOverview(b.ctx.a, { data, now: b.deps.now(), locale })).recent.find((v) => v.id === a.id)!;
      expect(view.statusLabel).toBe(expressStatusLabel("stopping", locale));
      expect(view.message).not.toBe(translate(locale, "expressSync.waitingReplacement"));
    }
  });
});
