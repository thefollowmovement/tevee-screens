// T133 (QA) : cas limites de la diffusion express remplacée qui reste à
// l'écran tant que la nouvelle n'est pas prête. Avec le vrai worker et le
// Xibo simulé (pannes injectées par `mock.control`). Horloge du banc décalée
// depuis la vraie date ; seule date fixe : le changement d'heure d'octobre,
// posé avec `b.shift` (règle T38).
import { and, eq, inArray } from "drizzle-orm";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { nextId } from "../../../mock-xibo/state";
import { translate } from "@/i18n";
import {
  createDataAccess,
  EXPRESS_REPLACED_BY_KEY,
  EXPRESS_WAITING_REPLACEMENT,
  wakeExpressJobsWaitingFor,
  type DataAccess,
} from "@/server/auth";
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

  /**
   * Lance toute la file une tâche à la fois et vérifie après chacune : jamais deux passages
   * express sur un même écran, sauf le court passage écrit dans docs/decisions.md (T133) :
   * la nouvelle vient de démarrer et la tâche de l'ancienne, réveillée, est due tout de suite ;
   * le chevauchement doit avoir disparu à la tâche suivante.
   */
  async function runChecked(maxRuns = 80) {
    const watched = [group(vitrine), group(caisse), group(comptoirB)];
    let overlap = new Set<number>();
    for (let i = 0; i < maxRuns; i++) {
      const ran = await runNextJob(b.deps, JOB_HANDLERS);
      const current = new Set<number>();
      for (const g of watched) {
        const evs = expressEventsOn(g);
        if (evs.length <= 1) continue;
        expect(evs.length, `groupe ${g} : ${evs.length} passages express`).toBe(2);
        expect(overlap.has(g), `groupe ${g} : deux passages express pendant plus d'une tâche`).toBe(false);
        const owners = await b.handle.db
          .select()
          .from(expressBroadcasts)
          .where(inArray(expressBroadcasts.xiboEventId, evs.map((e) => e.eventId)));
        const woken: string[] = [];
        for (const o of owners) {
          const j = await lastJobOf(o.id);
          const due = j.runAfter === null || j.runAfter.getTime() <= b.deps.now().getTime();
          if ((j.status === "waiting" || j.status === "pending") && due) woken.push(o.id);
        }
        expect(woken.length, `groupe ${g} : chevauchement sans tâche de retrait due`).toBe(1);
        current.add(g);
      }
      overlap = current;
      if (!ran) break;
    }
    expect([...overlap]).toEqual([]);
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

  it("B reprise par C (en préparation) avant de démarrer : A reste seule sur la Vitrine pendant la préparation de C, puis C seule dès qu'elle démarre ; aucune tâche bloquée, jamais deux passages express qui alternent", async () => {
    const { a, fresh: bb, aEventId } = await replacedWhilePreparing([vitrine.id], [vitrine.id]);
    advance(30 * SEC);
    const c = (await launch([vitrine.id], ete.id)).broadcast;
    // Tour 3 (docs/decisions.md, « Limites ») : C est ajoutée au `replacedBy` de A et A est
    // réveillée dans la transaction de C.
    const woken = await lastJobOf(a.id);
    expect(woken).toMatchObject({ status: "waiting", runAfter: null });
    expect(woken.payload[EXPRESS_REPLACED_BY_KEY]).toEqual([bb.id, c.id]);
    await runChecked();
    // B : annulée (remplacée), jamais à l'écran, rien à attendre pour elle.
    expect(await row(bb.id)).toMatchObject({ status: "cancelled", cancelReason: "replaced", xiboEventId: null });
    expect((await lastJobOf(bb.id)).status).toBe("succeeded");
    // A attend C : seule sur la Vitrine pendant la préparation de C (pas de retour au contenu habituel).
    expect(expressEventsOn(group(vitrine)).map((e) => e.eventId)).toEqual([aEventId]);
    expect(await lastJobOf(a.id)).toMatchObject({ status: "waiting", error: EXPRESS_WAITING_REPLACEMENT });
    expect(await row(c.id)).toMatchObject({ status: "pending", xiboEventId: null });
    expect(await lastJobOf(c.id)).toMatchObject({ status: "waiting", error: EXPRESS_MESSAGES.mediaPreparing });
    // Revérification pendant la préparation : toujours A seule.
    advance(b.deps.config.waitingRecheckMs + SEC);
    await runChecked();
    expect(expressEventsOn(group(vitrine)).map((e) => e.eventId)).toEqual([aEventId]);
    expect(await lastJobOf(a.id)).toMatchObject({ status: "waiting", error: EXPRESS_WAITING_REPLACEMENT });
    // Le visuel de C est prêt : C démarre, A est retirée (au plus le court passage, vérifié par runChecked).
    release(ete);
    advance(b.deps.config.mediaConversionRecheckMs + SEC);
    await runChecked();
    const cRow = await row(c.id);
    expect(cRow.status).toBe("active");
    expect(b.mock.state.events.has(aEventId)).toBe(false);
    expect(await row(a.id)).toMatchObject({ status: "cancelled", xiboEventId: null });
    expect((await lastJobOf(a.id)).status).toBe("succeeded");
    expect(expressEventsOn(group(vitrine)).map((e) => e.eventId)).toEqual([cRow.xiboEventId]);
    // Aucune tâche restée en attente.
    const stuck = await b.handle.db.select().from(jobs).where(and(eq(jobs.type, "sync_express"), eq(jobs.status, "waiting")));
    expect(stuck).toEqual([]);
  });

  it("deux remplacements en rafale (B sur la Caisse, C sur la Vitrine, en préparation) : A sur les deux écrans pendant la préparation, retirée de partout dès que B démarre, puis C seule sur la Vitrine ; jamais deux passages express qui alternent", async () => {
    const { a, eventId: aEventId } = await onAir([vitrine.id, caisse.id], promo.id);
    advance(MIN);
    const bb = (await launch([caisse.id], soldes.id)).broadcast;
    advance(10 * SEC);
    const c = (await launch([vitrine.id], ete.id)).broadcast;
    await runChecked();
    // Avant le démarrage de B : A sur les deux écrans, aucun passage de B ni de C.
    expect(await row(a.id)).toMatchObject({ status: "cancelled", cancelReason: "replaced", xiboEventId: aEventId });
    const job = await lastJobOf(a.id);
    expect(job).toMatchObject({ status: "waiting", error: EXPRESS_WAITING_REPLACEMENT });
    expect([...(job.payload[EXPRESS_REPLACED_BY_KEY] as string[])].sort()).toEqual([bb.id, c.id].sort());
    expect(expressEventsOn(group(vitrine)).map((e) => e.eventId)).toEqual([aEventId]);
    expect(expressEventsOn(group(caisse)).map((e) => e.eventId)).toEqual([aEventId]);
    expect(await row(bb.id)).toMatchObject({ status: "pending", xiboEventId: null });
    expect(await row(c.id)).toMatchObject({ status: "pending", xiboEventId: null });

    // Le visuel de B est prêt : B démarre sur la Caisse ; A est retirée de partout (règle arbitrée,
    // docs/decisions.md « deux reprises en rafale ») : la Vitrine revient au contenu habituel.
    release(soldes);
    advance(b.deps.config.mediaConversionRecheckMs + SEC);
    await runChecked();
    const bRow = await row(bb.id);
    expect(bRow.status).toBe("active");
    expect(expressEventsOn(group(caisse)).map((e) => e.eventId)).toEqual([bRow.xiboEventId]);
    expect(expressEventsOn(group(vitrine))).toEqual([]);
    expect(b.mock.state.events.has(aEventId)).toBe(false);
    expect(await row(a.id)).toMatchObject({ status: "cancelled", xiboEventId: null });
    expect((await lastJobOf(a.id)).status).toBe("succeeded");
    expect(await row(c.id)).toMatchObject({ status: "pending", xiboEventId: null });
    expect(await lastJobOf(c.id)).toMatchObject({ status: "waiting", error: EXPRESS_MESSAGES.mediaPreparing });

    // Le visuel de C est prêt : la Vitrine ne montre que C, la Caisse toujours B seule.
    release(ete);
    advance(b.deps.config.mediaConversionRecheckMs + SEC);
    await runChecked();
    const cRow = await row(c.id);
    expect(cRow.status).toBe("active");
    expect(expressEventsOn(group(vitrine)).map((e) => e.eventId)).toEqual([cRow.xiboEventId]);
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

  // ── Tour 2 : réveil à l'annulation ou à la reprise, transaction, isolation, panne du réveil ──

  it("tour 2 : B annulée pendant l'attente d'un remplacement partiel : A réduite à l'écran gardé tout de suite, sans avancer l'horloge", async () => {
    const { a, fresh, aEventId } = await replacedWhilePreparing([vitrine.id, caisse.id], [caisse.id]);
    expect(eventGroups(aEventId)).toEqual([group(vitrine), group(caisse)].sort());
    const frozen = offset;
    await cancelExpressBroadcast(b.ctx.a, fresh.id, { data, now: b.deps.now() });
    expect(await lastJobOf(a.id)).toMatchObject({ status: "waiting", runAfter: null });
    await runChecked();
    expect(offset).toBe(frozen);
    expect(await row(fresh.id)).toMatchObject({ status: "cancelled", xiboEventId: null });
    expect(await row(a.id)).toMatchObject({ status: "active", xiboEventId: aEventId });
    expect(eventGroups(aEventId)).toEqual([group(vitrine)]);
    expect(expressEventsOn(group(caisse))).toEqual([]);
    expect((await lastJobOf(a.id)).status).toBe("succeeded");
  });

  it("tour 2 : B (deux écrans) reprise sur un seul écran par C prête : A n'alterne jamais avec C", async () => {
    const { a, fresh, aEventId } = await replacedWhilePreparing([vitrine.id, caisse.id], [vitrine.id, caisse.id]);
    expect(await row(a.id)).toMatchObject({ status: "cancelled", cancelReason: "replaced", xiboEventId: aEventId });
    const ready = await makeMedia("pret.jpg", b.ids.A, 1);
    const c = (await launch([caisse.id], ready.id)).broadcast;
    await runChecked();
    const cRow = await row(c.id);
    expect(cRow.status).toBe("active");
    expect(expressEventsOn(group(caisse)).map((e) => e.eventId)).toEqual([cRow.xiboEventId]);
    // B garde la Vitrine et se prépare encore.
    expect(await row(fresh.id)).toMatchObject({ status: "pending", xiboEventId: null });
  });

  it("tour 2 : B reprise entièrement par C prête sur deux écrans : A retirée avant le passage de C, réveillée dans la transaction de C", async () => {
    const { a, fresh, aEventId } = await replacedWhilePreparing([vitrine.id, caisse.id], [vitrine.id, caisse.id]);
    const ready = await makeMedia("pret.jpg", b.ids.A, 1);
    const frozen = offset;
    const c = (await launch([vitrine.id, caisse.id], ready.id)).broadcast;
    expect(await lastJobOf(a.id)).toMatchObject({ status: "waiting", runAfter: null });
    const before = b.mock.requests().length;
    await runChecked();
    expect(offset).toBe(frozen);
    expect(await row(fresh.id)).toMatchObject({ status: "cancelled", cancelReason: "replaced", xiboEventId: null });
    const cRow = await row(c.id);
    expect(cRow.status).toBe("active");
    expect(b.mock.state.events.has(aEventId)).toBe(false);
    const requests = b.mock.requests().slice(before);
    const removed = requests.findIndex((r) => r.method === "DELETE" && r.path === `/api/schedule/${aEventId}`);
    const created = requests.findIndex((r) => r.method === "POST" && r.path === "/api/schedule");
    expect(removed).toBeGreaterThanOrEqual(0);
    expect(created).toBeGreaterThan(removed);
    expect(expressEventsOn(group(vitrine)).map((e) => e.eventId)).toEqual([cRow.xiboEventId]);
    expect(expressEventsOn(group(caisse)).map((e) => e.eventId)).toEqual([cRow.xiboEventId]);
  });

  it("tour 2 : annulation de B dans une transaction qui échoue ensuite : rien n'est réveillé, B toujours en attente", async () => {
    const { a, fresh, aEventId } = await replacedWhilePreparing([vitrine.id], [vitrine.id]);
    const aDue = (await lastJobOf(a.id)).runAfter;
    expect(aDue).not.toBeNull();
    await expect(
      b.handle.db.transaction(async (tx) => {
        const inTx = createDataAccess(tx as unknown as Parameters<typeof createDataAccess>[0]);
        await inTx.expressBroadcasts.requestCancel(b.ctx.a, fresh.id, b.deps.now());
        throw new Error("panne après l'annulation");
      }),
    ).rejects.toThrow("panne après l'annulation");
    await expect(
      b.handle.db.transaction(async (tx) => {
        await wakeExpressJobsWaitingFor(tx, b.ids.A, fresh.id);
        throw new Error("panne après le réveil");
      }),
    ).rejects.toThrow("panne après le réveil");
    expect((await lastJobOf(a.id)).runAfter).toEqual(aDue);
    expect((await row(fresh.id)).status).toBe("pending");
    await runAll();
    expect(eventGroups(aEventId)).toEqual([group(vitrine)]);
    expect(await lastJobOf(a.id)).toMatchObject({ status: "waiting", error: EXPRESS_WAITING_REPLACEMENT });
  });

  it("tour 2 : le réveil ne touche ni la tâche d'un autre client (identifiant glissé) ni une tâche en cours (son bail)", async () => {
    const { a, fresh } = await replacedWhilePreparing([vitrine.id], [vitrine.id]);
    // Client B : son ancienne diffusion attend sa nouvelle ; on glisse l'identifiant de B (client A) dans sa tâche.
    const { a: oldB } = await onAir([comptoirB.id], painB.id, { ctx: b.ctx.b });
    advance(MIN);
    await launch([comptoirB.id], croissantB.id, { ctx: b.ctx.b });
    await runAll();
    const otherJob = await lastJobOf(oldB.id);
    expect(otherJob).toMatchObject({ status: "waiting", error: EXPRESS_WAITING_REPLACEMENT });
    const forged = [...(otherJob.payload[EXPRESS_REPLACED_BY_KEY] as string[]), fresh.id];
    await b.handle.db
      .update(jobs)
      .set({ payload: { ...otherJob.payload, [EXPRESS_REPLACED_BY_KEY]: forged } })
      .where(eq(jobs.id, otherJob.id));
    // La tâche de A est « en cours » (bail posé dans run_after).
    const aJob = await lastJobOf(a.id);
    const lease = new Date(b.deps.now().getTime() + 5 * MIN);
    await b.handle.db.update(jobs).set({ status: "running", runAfter: lease }).where(eq(jobs.id, aJob.id));

    await cancelExpressBroadcast(b.ctx.a, fresh.id, { data, now: b.deps.now() });
    await wakeExpressJobsWaitingFor(b.handle.db, b.ids.A, fresh.id);
    const otherAfter = (await b.handle.db.select().from(jobs).where(eq(jobs.id, otherJob.id)))[0]!;
    expect(otherAfter.runAfter).toEqual(otherJob.runAfter);
    expect(otherAfter.status).toBe("waiting");
    const aAfter = (await b.handle.db.select().from(jobs).where(eq(jobs.id, aJob.id)))[0]!;
    expect(aAfter).toMatchObject({ status: "running", runAfter: lease });
    // Même réveil demandé au nom du client B : la tâche de A (client A) n'est pas touchée non plus.
    await b.handle.db.update(jobs).set({ status: "waiting", runAfter: lease }).where(eq(jobs.id, aJob.id));
    await wakeExpressJobsWaitingFor(b.handle.db, b.ids.B, fresh.id);
    expect((await b.handle.db.select().from(jobs).where(eq(jobs.id, aJob.id)))[0]!.runAfter).toEqual(lease);
  });

  it("tour 2 : le réveil lève à la fin de la tâche de B : avertissement, B reste réussie et à l'antenne, A part au délai suivant", async () => {
    const { a, fresh, aEventId } = await replacedWhilePreparing([vitrine.id], [vitrine.id]);
    const realDb = b.deps.db;
    const failing = new Proxy(realDb, {
      get(target, prop, receiver) {
        if (prop === "update") {
          return (table: Parameters<typeof realDb.update>[0]) => {
            const builder = target.update(table);
            return new Proxy(builder, {
              get(t, p) {
                if (p === "set") {
                  return (values: Record<string, unknown>) => {
                    if (Object.keys(values).length === 1 && values.runAfter === null) throw new Error("base indisponible");
                    return t.set(values as never);
                  };
                }
                const v = Reflect.get(t, p);
                return typeof v === "function" ? v.bind(t) : v;
              },
            });
          };
        }
        const v = Reflect.get(target, prop, receiver);
        return typeof v === "function" ? v.bind(target) : v;
      },
    });
    b.deps.db = failing;
    try {
      release(soldes);
      advance(b.deps.config.mediaConversionRecheckMs + SEC);
      await runAll();
    } finally {
      b.deps.db = realDb;
    }
    const freshJob = await lastJobOf(fresh.id);
    expect(freshJob.status).toBe("succeeded");
    expect((await row(fresh.id)).status).toBe("active");
    expect(b.logs.some((l) => l.level === "warn" && l.message.includes(freshJob.id) && l.message.includes("base indisponible"))).toBe(true);
    // Pas réveillée : A encore là jusqu'à sa revérification, puis retirée.
    expect(await lastJobOf(a.id)).toMatchObject({ status: "waiting", error: EXPRESS_WAITING_REPLACEMENT });
    expect(b.mock.state.events.has(aEventId)).toBe(true);
    advance(b.deps.config.waitingRecheckMs + SEC);
    await runAll();
    expect(b.mock.state.events.has(aEventId)).toBe(false);
    expect((await lastJobOf(a.id)).status).toBe("succeeded");
  });

  // ── Tour 3 : une diffusion C qui reprend des écrans à B (attendue par A) est attendue aussi ──

  const stuckJobs = () =>
    b.handle.db.select().from(jobs).where(and(eq(jobs.type, "sync_express"), eq(jobs.status, "waiting")));
  const findRequest = (requests: { method: string; path: string }[], method: string, path: string) =>
    requests.findIndex((r) => r.method === method && r.path === path);

  it("tour 3 : C prête reprend la Caisse à B (deux écrans, en préparation) que A attend : A retirée avant le passage de C, puis B démarre seule sur la Vitrine", async () => {
    const { a, fresh: bb, aEventId } = await replacedWhilePreparing([vitrine.id, caisse.id], [vitrine.id, caisse.id]);
    const ready = await makeMedia("pret.jpg", b.ids.A, 1);
    const frozen = offset;
    const before = b.mock.requests().length;
    const c = (await launch([caisse.id], ready.id)).broadcast;
    // B garde la Vitrine : toujours « en attente » ; A connaît C et est réveillée dans la même transaction.
    expect(await row(bb.id)).toMatchObject({ status: "pending", xiboEventId: null });
    const woken = await lastJobOf(a.id);
    expect(woken).toMatchObject({ status: "waiting", runAfter: null });
    expect(woken.payload[EXPRESS_REPLACED_BY_KEY]).toEqual([bb.id, c.id]);
    await runChecked();
    expect(offset).toBe(frozen);
    const cRow = await row(c.id);
    expect(cRow.status).toBe("active");
    expect(b.mock.state.events.has(aEventId)).toBe(false);
    expect(await row(a.id)).toMatchObject({ status: "cancelled", xiboEventId: null });
    expect((await lastJobOf(a.id)).status).toBe("succeeded");
    // Ordre des requêtes Xibo : retrait de A, puis création du passage de C.
    const requests = b.mock.requests().slice(before);
    const removed = findRequest(requests, "DELETE", `/api/schedule/${aEventId}`);
    const created = findRequest(requests, "POST", "/api/schedule");
    expect(removed).toBeGreaterThanOrEqual(0);
    expect(created).toBeGreaterThan(removed);
    expect(expressEventsOn(group(caisse)).map((e) => e.eventId)).toEqual([cRow.xiboEventId]);
    // Limite écrite : la Vitrine revient au contenu habituel jusqu'au démarrage de B.
    expect(expressEventsOn(group(vitrine))).toEqual([]);
    expect(await row(bb.id)).toMatchObject({ status: "pending", xiboEventId: null });

    release(soldes);
    advance(b.deps.config.mediaConversionRecheckMs + SEC);
    await runChecked();
    const bRow = await row(bb.id);
    expect(bRow.status).toBe("active");
    expect(expressEventsOn(group(vitrine)).map((e) => e.eventId)).toEqual([bRow.xiboEventId]);
    expect(expressEventsOn(group(caisse)).map((e) => e.eventId)).toEqual([cRow.xiboEventId]);
    expect(await stuckJobs()).toEqual([]);
  });

  it("tour 3 : C en préparation reprend la Caisse à B (en préparation) : A reste sur les deux écrans tant que B et C se préparent, part dès que C démarre (avant B), puis B démarre sur la Vitrine", async () => {
    const { a, fresh: bb, aEventId } = await replacedWhilePreparing([vitrine.id, caisse.id], [vitrine.id, caisse.id]);
    advance(10 * SEC);
    const c = (await launch([caisse.id], ete.id)).broadcast;
    await runChecked();
    const job = await lastJobOf(a.id);
    expect(job).toMatchObject({ status: "waiting", error: EXPRESS_WAITING_REPLACEMENT });
    expect(job.payload[EXPRESS_REPLACED_BY_KEY]).toEqual([bb.id, c.id]);
    expect(expressEventsOn(group(vitrine)).map((e) => e.eventId)).toEqual([aEventId]);
    expect(expressEventsOn(group(caisse)).map((e) => e.eventId)).toEqual([aEventId]);
    expect(await row(bb.id)).toMatchObject({ status: "pending", xiboEventId: null });
    expect(await row(c.id)).toMatchObject({ status: "pending", xiboEventId: null });

    // Le visuel de C est prêt avant celui de B : C démarre sur la Caisse, A est retirée de partout.
    release(ete);
    advance(b.deps.config.mediaConversionRecheckMs + SEC);
    await runChecked();
    const cRow = await row(c.id);
    expect(cRow.status).toBe("active");
    expect(b.mock.state.events.has(aEventId)).toBe(false);
    expect(await row(a.id)).toMatchObject({ status: "cancelled", xiboEventId: null });
    expect((await lastJobOf(a.id)).status).toBe("succeeded");
    expect(expressEventsOn(group(caisse)).map((e) => e.eventId)).toEqual([cRow.xiboEventId]);
    expect(expressEventsOn(group(vitrine))).toEqual([]);
    expect(await lastJobOf(bb.id)).toMatchObject({ status: "waiting", error: EXPRESS_MESSAGES.mediaPreparing });

    release(soldes);
    advance(b.deps.config.mediaConversionRecheckMs + SEC);
    await runChecked();
    const bRow = await row(bb.id);
    expect(bRow.status).toBe("active");
    expect(expressEventsOn(group(vitrine)).map((e) => e.eventId)).toEqual([bRow.xiboEventId]);
    expect(expressEventsOn(group(caisse)).map((e) => e.eventId)).toEqual([cRow.xiboEventId]);
    expect(await stuckJobs()).toEqual([]);
  });

  it("tour 3 : isolation — une reprise chez un autre client ne s'ajoute jamais au replacedBy de A, même si l'identifiant repris y a été glissé", async () => {
    const { a, fresh: bb, aEventId } = await replacedWhilePreparing([vitrine.id], [vitrine.id]);
    // Client B : son ancienne diffusion attend sa nouvelle (en préparation).
    const { a: oldB } = await onAir([comptoirB.id], painB.id, { ctx: b.ctx.b });
    advance(MIN);
    const newB = (await launch([comptoirB.id], croissantB.id, { ctx: b.ctx.b })).broadcast;
    await runAll();
    expect(await lastJobOf(oldB.id)).toMatchObject({ status: "waiting", error: EXPRESS_WAITING_REPLACEMENT });
    // L'identifiant de la nouvelle du client B est glissé dans la tâche de A (client A).
    const aJob = await lastJobOf(a.id);
    const forged = [...(aJob.payload[EXPRESS_REPLACED_BY_KEY] as string[]), newB.id];
    await b.handle.db
      .update(jobs)
      .set({ payload: { ...aJob.payload, [EXPRESS_REPLACED_BY_KEY]: forged } })
      .where(eq(jobs.id, aJob.id));
    const aDue = aJob.runAfter;
    expect(aDue).not.toBeNull();

    // Le client B reprend son écran à sa nouvelle avec une troisième diffusion, prête.
    const pret2 = await makeMedia("pain2.jpg", b.ids.B, 1);
    const thirdB = (await launch([comptoirB.id], pret2.id, { ctx: b.ctx.b })).broadcast;
    // Réveil direct au nom du client B, avec un identifiant de A : rien ne bouge chez A non plus.
    await wakeExpressJobsWaitingFor(b.handle.db, b.ids.B, bb.id, thirdB.id);
    const aAfter = (await b.handle.db.select().from(jobs).where(eq(jobs.id, aJob.id)))[0]!;
    expect(aAfter.payload[EXPRESS_REPLACED_BY_KEY]).toEqual(forged);
    expect(aAfter.runAfter).toEqual(aDue);
    // Chez le client B, la troisième est bien ajoutée à la tâche qui attend.
    expect((await lastJobOf(oldB.id)).payload[EXPRESS_REPLACED_BY_KEY]).toEqual([newB.id, thirdB.id]);

    await runAll();
    expect((await row(thirdB.id)).status).toBe("active");
    // A : jamais retirée par la diffusion du client B à l'antenne, elle attend toujours B (client A).
    expect(eventGroups(aEventId)).toEqual([group(vitrine)]);
    const aFinal = await lastJobOf(a.id);
    expect(aFinal).toMatchObject({ status: "waiting", error: EXPRESS_WAITING_REPLACEMENT });
    expect(aFinal.payload[EXPRESS_REPLACED_BY_KEY]).not.toContain(thirdB.id);
  });

  it("tour 3 : B puis C lancées coup sur coup, avant le premier passage de la tâche de A : A attend aussi C (pas de retour au contenu habituel)", async () => {
    const { a, eventId: aEventId } = await onAir([vitrine.id], promo.id);
    advance(MIN);
    const bb = (await launch([vitrine.id], soldes.id)).broadcast;
    advance(5 * SEC);
    const c = (await launch([vitrine.id], ete.id)).broadcast;
    await runChecked();
    expect(await row(bb.id)).toMatchObject({ status: "cancelled", cancelReason: "replaced", xiboEventId: null });
    expect(await row(c.id)).toMatchObject({ status: "pending", xiboEventId: null });
    expect(expressEventsOn(group(vitrine)).map((e) => e.eventId)).toEqual([aEventId]);
    expect(await lastJobOf(a.id)).toMatchObject({ status: "waiting", error: EXPRESS_WAITING_REPLACEMENT });
    release(ete);
    advance(b.deps.config.mediaConversionRecheckMs + SEC);
    await runChecked();
    const cRow = await row(c.id);
    expect(cRow.status).toBe("active");
    expect(b.mock.state.events.has(aEventId)).toBe(false);
    expect(expressEventsOn(group(vitrine)).map((e) => e.eventId)).toEqual([cRow.xiboEventId]);
    expect(await stuckJobs()).toEqual([]);
  });
});
