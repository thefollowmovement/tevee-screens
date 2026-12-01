// QA T10b1b (tour 1) : on essaie de casser « la plus récente remplace
// l'ancienne » avec le vrai worker et le Xibo simulé : ancienne pas encore
// lancée ou en plein lancement, rafales, lancements simultanés, pannes Xibo
// (500, délai, réponse perdue), fin naturelle, annulation, isolation A/B,
// changement d'heure.
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { nextId } from "../../mock-xibo/state";
import { createDataAccess, NotFoundError, ValidationError, type DataAccess } from "@/server/auth";
import { expressBroadcastScreens, expressBroadcasts, jobs, media, screens } from "@/server/db/schema";
import { EXPRESS_PRIORITY } from "@/server/express/rules";
import { expressOverview, expressReplacementPreview } from "@/server/express/overview";
import { cancelExpressBroadcast, createExpressBroadcast } from "@/server/express/service";
import { assignScreen } from "@/server/screens/assignment";
import { expressLayoutName, scheduleExpressCleanups } from "./jobs/express";
import { JOB_HANDLERS } from "./jobs/handlers";
import { runNextJob } from "./jobs/runner";
import { closeSharedDatabase, createBench, type Bench } from "./test-utils";

let b: Bench;
let data: DataAccess;
beforeEach(async () => {
  b = await createBench({ jobRetryBaseMs: 0 });
  data = createDataAccess(b.handle.db);
});
afterEach(async () => {
  await b?.close();
});
afterAll(closeSharedDatabase);

const MIN = 60_000;
const HOUR = 60 * MIN;

const row = async (id: string) =>
  (await b.handle.db.select().from(expressBroadcasts).where(eq(expressBroadcasts.id, id)))[0]!;
const jobsOf = async (broadcastId: string) =>
  (await b.handle.db.select().from(jobs).where(eq(jobs.type, "sync_express"))).filter(
    (j) => j.payload.broadcastId === broadcastId,
  );
const expressEvents = () => [...b.mock.state.events.values()].filter((e) => e.isPriority === EXPRESS_PRIORITY);
const eventOf = async (id: string) => b.mock.state.events.get((await row(id)).xiboEventId ?? -1);
const layoutsOf = (id: string) => [...b.mock.state.layouts.values()].filter((l) => l.layout === expressLayoutName(id));
const eventsOn = (groupId: number) => expressEvents().filter((e) => e.displayGroupIds.includes(groupId));

async function runAll(maxRuns = 40) {
  for (let i = 0; i < maxRuns; i++) if (!(await runNextJob(b.deps, JOB_HANDLERS))) return;
}

async function prepare(screenId: string, clientId: string, name: string) {
  await b.handle.db.update(screens).set({ clientId: null }).where(eq(screens.id, screenId));
  await assignScreen(b.ctx.admin, screenId, clientId, name, { data, storageDir: b.deps.config.storageDir });
  await runAll();
  return (await b.handle.db.select().from(screens).where(eq(screens.id, screenId)))[0]!;
}

async function makeMedia(name: string, clientId: string) {
  const s = b.mock.state;
  const xiboMediaId = nextId(s, "media");
  s.media.set(xiboMediaId, {
    mediaId: xiboMediaId,
    name: `tevee-media-${name}`,
    mediaType: "image",
    storedAs: `${xiboMediaId}.bin`,
    fileName: name,
    fileSize: 10,
    duration: 10,
    retired: 0,
    folderId: 1,
    tags: null,
    contentType: "image/png",
    bytes: new Uint8Array([1]),
  });
  const [m] = await b.handle.db
    .insert(media)
    .values({ clientId, name, type: "image", sizeBytes: 10, mimeType: "image/png", xiboMediaId })
    .returning();
  return m!;
}

const clockAt = (at: Date) => b.shift(at.getTime() - Date.now());
const group = (s: typeof screens.$inferSelect) => s.xiboDisplayGroupId!;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe("QA T10b1b : la plus récente remplace l'ancienne", () => {
  let vitrine: typeof screens.$inferSelect;
  let caisse: typeof screens.$inferSelect;
  let comptoirB: typeof screens.$inferSelect;
  let promo: typeof media.$inferSelect;
  let soldes: typeof media.$inferSelect;
  let flash: typeof media.$inferSelect;
  let pain: typeof media.$inferSelect;

  beforeEach(async () => {
    vitrine = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    caisse = await prepare(b.ids.screen3, b.ids.A, "Caisse");
    comptoirB = await prepare(b.ids.screen2, b.ids.B, "Comptoir");
    promo = await makeMedia("Promo", b.ids.A);
    soldes = await makeMedia("Soldes", b.ids.A);
    flash = await makeMedia("Flash", b.ids.A);
    pain = await makeMedia("Pain", b.ids.B);
  });

  async function launch(
    screenIds: string[],
    opts: { now?: Date; mediaId?: string; endsAt?: Date; ctx?: typeof b.ctx.a } = {},
  ) {
    const now = opts.now ?? new Date();
    clockAt(now);
    return createExpressBroadcast(
      opts.ctx ?? b.ctx.a,
      { mediaId: opts.mediaId ?? promo.id, screenIds, endsAt: opts.endsAt ?? new Date(now.getTime() + HOUR) },
      { data, now },
    );
  }

  /** Invariant : chaque écran est visé par au plus UNE diffusion express dans Xibo. */
  function expectOneExpressPerScreen() {
    for (const s of [vitrine, caisse, comptoirB]) expect(eventsOn(group(s)).length).toBeLessThanOrEqual(1);
  }

  it("rafale A→B→C sur le même écran avant que le worker tourne : A et B « Remplacée », seul C dans Xibo", async () => {
    const t0 = new Date();
    const a = await launch([vitrine.id], { now: t0 });
    const bb = await launch([vitrine.id], { now: new Date(t0.getTime() + 1000), mediaId: soldes.id });
    const c = await launch([vitrine.id], { now: new Date(t0.getTime() + 2000), mediaId: flash.id });
    expect(await row(a.broadcast.id)).toMatchObject({ status: "cancelled", cancelReason: "replaced" });
    expect(await row(bb.broadcast.id)).toMatchObject({ status: "cancelled", cancelReason: "replaced" });
    expect((await row(c.broadcast.id)).status).toBe("pending");
    await runAll();
    expect(expressEvents().map((e) => e.eventId)).toEqual([(await row(c.broadcast.id)).xiboEventId]);
    expect(layoutsOf(a.broadcast.id)).toHaveLength(0);
    expect(layoutsOf(bb.broadcast.id)).toHaveLength(0);
    const ov = await expressOverview(b.ctx.a, { data, now: new Date(t0.getTime() + 3000) });
    expect(ov.current.map((v) => v.id)).toEqual([c.broadcast.id]);
    for (const id of [a.broadcast.id, bb.broadcast.id]) {
      expect(ov.recent.find((v) => v.id === id)).toMatchObject({ statusLabel: "Remplacée", canCancel: false });
    }
    for (let i = 0; i < 3; i++) expect(await scheduleExpressCleanups(b.deps)).toBe(0);
  });

  it("rafale croisée A(1+2) → B(2) → C(1) avant le worker : A remplacée, B sur 2, C sur 1, un seul événement par écran", async () => {
    const t0 = new Date();
    const a = await launch([vitrine.id, caisse.id], { now: t0 });
    const bb = await launch([caisse.id], { now: new Date(t0.getTime() + 1000), mediaId: soldes.id });
    const c = await launch([vitrine.id], { now: new Date(t0.getTime() + 2000), mediaId: flash.id });
    await runAll();
    expect(await row(a.broadcast.id)).toMatchObject({ status: "cancelled", cancelReason: "replaced", xiboEventId: null });
    expect((await eventOf(bb.broadcast.id))?.displayGroupIds).toEqual([group(caisse)]);
    expect((await eventOf(c.broadcast.id))?.displayGroupIds).toEqual([group(vitrine)]);
    expect(expressEvents()).toHaveLength(2);
    expectOneExpressPerScreen();
  });

  it("deux lancements simultanés sur le même écran : un seul reste à l'antenne", async () => {
    const now = new Date();
    clockAt(now);
    const [x, y] = await Promise.all([
      createExpressBroadcast(b.ctx.a, { mediaId: promo.id, screenIds: [vitrine.id], endsAt: new Date(now.getTime() + HOUR) }, { data, now }),
      createExpressBroadcast(b.ctx.a, { mediaId: soldes.id, screenIds: [vitrine.id], endsAt: new Date(now.getTime() + HOUR) }, { data, now }),
    ]);
    const rows = [await row(x.broadcast.id), await row(y.broadcast.id)];
    expect(rows.filter((r) => r.status === "pending")).toHaveLength(1);
    expect(rows.filter((r) => r.status === "cancelled" && r.cancelReason === "replaced")).toHaveLength(1);
    await runAll();
    expect(eventsOn(group(vitrine))).toHaveLength(1);
    expect((await data.expressBroadcasts.replacementsFor(b.ctx.a, [vitrine.id], now)).length).toBe(1);
  });

  it("ancienne en plein lancement (tâche en cours) remplacée partout : la tâche recommence et retire tout", async () => {
    const t0 = new Date();
    const a = await launch([vitrine.id], { now: t0 });
    // La création de l'événement de A traîne : on lance B pendant ce temps.
    b.mock.control({ type: "http", path: "/api/schedule", method: "POST", delayMs: 400, afterHandler: true, times: 1 });
    const posts = () => b.mock.requests().filter((r) => r.method === "POST" && r.path === "/api/schedule").length;
    const before = posts();
    const running = runNextJob(b.deps, JOB_HANDLERS);
    for (let i = 0; i < 200 && posts() === before; i++) await sleep(5);
    // A est en train de créer son événement (requête partie, réponse pas encore revenue).
    expect(posts()).toBe(before + 1);
    const fresh = await launch([vitrine.id], { now: new Date(t0.getTime() + 1000), mediaId: soldes.id });
    await running;
    // L'événement de A a bien été créé dans Xibo pendant le remplacement…
    expect(expressEvents()).toHaveLength(1);
    await runAll();
    // … puis retiré par la tâche relancée.
    expect(b.mock.requests().some((r) => r.method === "DELETE" && /^\/api\/schedule\/\d+$/.test(r.path))).toBe(true);
    expect(await row(a.broadcast.id)).toMatchObject({ status: "cancelled", cancelReason: "replaced", xiboEventId: null });
    expect(layoutsOf(a.broadcast.id)).toHaveLength(0);
    expect(expressEvents().map((e) => e.eventId)).toEqual([(await row(fresh.broadcast.id)).xiboEventId]);
    const view = (await expressOverview(b.ctx.a, { data })).recent.find((v) => v.id === a.broadcast.id);
    expect(view?.statusLabel).toBe("Remplacée");
  });

  it("ancienne dont la création d'événement a perdu sa réponse, puis remplacée : l'événement orphelin est retrouvé et retiré", async () => {
    const t0 = new Date();
    const a = await launch([vitrine.id], { now: t0 });
    b.mock.control({ type: "http", path: "/api/schedule", method: "POST", afterHandler: true, network: true, times: 1 });
    await runNextJob(b.deps, JOB_HANDLERS); // échoue, réessai prévu
    expect(expressEvents()).toHaveLength(1); // créé dans Xibo, pas enregistré chez nous
    expect((await row(a.broadcast.id)).xiboEventId).toBeNull();
    const fresh = await launch([vitrine.id], { now: new Date(t0.getTime() + 1000), mediaId: soldes.id });
    await runAll();
    expect(await row(a.broadcast.id)).toMatchObject({ status: "cancelled", cancelReason: "replaced", xiboEventId: null });
    expect(layoutsOf(a.broadcast.id)).toHaveLength(0);
    expect(expressEvents().map((e) => e.eventId)).toEqual([(await row(fresh.broadcast.id)).xiboEventId]);
  });

  it("remplacement pendant un arrêt en cours : l'ancienne arrêtée n'est pas touchée et reste « Annulée »", async () => {
    const t0 = new Date();
    const a = await launch([vitrine.id], { now: t0 });
    await runAll();
    await cancelExpressBroadcast(b.ctx.a, a.broadcast.id, { data, now: new Date(t0.getTime() + 1000) });
    const fresh = await launch([vitrine.id], { now: new Date(t0.getTime() + 2000), mediaId: soldes.id });
    expect((await row(a.broadcast.id)).cancelReason).toBeNull();
    const links = await b.handle.db
      .select()
      .from(expressBroadcastScreens)
      .where(eq(expressBroadcastScreens.broadcastId, a.broadcast.id));
    expect(links.every((l) => l.releasedAt === null)).toBe(true);
    await runAll();
    expect(expressEvents().map((e) => e.eventId)).toEqual([(await row(fresh.broadcast.id)).xiboEventId]);
    const view = (await expressOverview(b.ctx.a, { data })).recent.find((v) => v.id === a.broadcast.id);
    expect(view?.statusLabel).toBe("Annulée");
  });

  it("mise à jour partielle de l'ancienne : réponse perdue puis réessai → l'écran repris n'est visé que par la nouvelle", async () => {
    const t0 = new Date();
    const a = await launch([vitrine.id, caisse.id], { now: t0 });
    await runAll();
    const aEvent = (await row(a.broadcast.id)).xiboEventId!;
    b.mock.control({ type: "http", path: `/api/schedule/${aEvent}`, method: "PUT", afterHandler: true, network: true, times: 1 });
    const fresh = await launch([caisse.id], { now: new Date(t0.getTime() + MIN), mediaId: soldes.id });
    await runAll();
    expect(await row(a.broadcast.id)).toMatchObject({ status: "active", xiboEventId: aEvent });
    expect(b.mock.state.events.get(aEvent)?.displayGroupIds).toEqual([group(vitrine)]);
    expect((await eventOf(fresh.broadcast.id))?.displayGroupIds).toEqual([group(caisse)]);
    expect((await jobsOf(a.broadcast.id)).at(-1)?.status).toBe("succeeded");
    expectOneExpressPerScreen();
  });

  it("mise à jour partielle : Xibo trop lent (délai) une fois → réessai réussi", async () => {
    const t0 = new Date();
    const a = await launch([vitrine.id, caisse.id], { now: t0 });
    await runAll();
    const aEvent = (await row(a.broadcast.id)).xiboEventId!;
    b.mock.control({ type: "http", path: `/api/schedule/${aEvent}`, method: "PUT", delayMs: 1500, status: 504, times: 1 });
    await launch([caisse.id], { now: new Date(t0.getTime() + MIN), mediaId: soldes.id });
    await runAll();
    expect(b.mock.state.events.get(aEvent)?.displayGroupIds).toEqual([group(vitrine)]);
    expectOneExpressPerScreen();
  });

  it("mise à jour partielle en échec définitif (500) : le commerçant peut encore arrêter l'ancienne, qui disparaît de Xibo", async () => {
    const t0 = new Date();
    const a = await launch([vitrine.id, caisse.id], { now: t0 });
    await runAll();
    const aEvent = (await row(a.broadcast.id)).xiboEventId!;
    b.mock.control({ type: "http", path: `/api/schedule/${aEvent}`, method: "PUT", status: 500 });
    const fresh = await launch([caisse.id], { now: new Date(t0.getTime() + MIN), mediaId: soldes.id });
    await runAll();
    expect((await row(fresh.broadcast.id)).status).toBe("active");
    expect((await jobsOf(a.broadcast.id)).at(-1)?.status).toBe("failed");
    // Toujours un bouton « Arrêter » pour l'ancienne (elle peut encore passer sur la caisse).
    const view = (await expressOverview(b.ctx.a, { data, now: new Date(t0.getTime() + 2 * MIN) })).current.find(
      (v) => v.id === a.broadcast.id,
    )!;
    expect(view.canCancel).toBe(true);
    clockAt(new Date(t0.getTime() + 2 * MIN));
    await cancelExpressBroadcast(b.ctx.a, a.broadcast.id, { data, now: new Date(t0.getTime() + 2 * MIN) });
    await runAll();
    expect(b.mock.state.events.has(aEvent)).toBe(false);
    expect(layoutsOf(a.broadcast.id)).toHaveLength(0);
    expect(eventsOn(group(caisse)).map((e) => e.eventId)).toEqual([(await row(fresh.broadcast.id)).xiboEventId]);
    // Pas de boucle de tâches.
    for (let i = 0; i < 3; i++) expect(await scheduleExpressCleanups(b.deps)).toBe(0);
  });

  it("ancienne partiellement remplacée qui finit naturellement : le retrait ne touche pas l'événement de la nouvelle", async () => {
    const t0 = new Date();
    const a = await launch([vitrine.id, caisse.id], { now: t0, endsAt: new Date(t0.getTime() + 10 * MIN) });
    await runAll();
    const fresh = await launch([caisse.id], { now: new Date(t0.getTime() + MIN), mediaId: soldes.id });
    await runAll();
    const freshEvent = (await row(fresh.broadcast.id)).xiboEventId!;
    clockAt(new Date(t0.getTime() + 11 * MIN));
    expect(await scheduleExpressCleanups(b.deps)).toBe(1);
    await runAll();
    expect(await row(a.broadcast.id)).toMatchObject({ status: "ended", xiboEventId: null, cancelReason: null });
    expect(b.mock.state.events.get(freshEvent)?.displayGroupIds).toEqual([group(caisse)]);
    expect((await row(fresh.broadcast.id)).status).toBe("active");
    const ov = await expressOverview(b.ctx.a, { data, now: new Date(t0.getTime() + 11 * MIN) });
    expect(ov.recent.find((v) => v.id === a.broadcast.id)).toMatchObject({ statusLabel: "Terminée", screenNames: ["Vitrine"] });
  });

  it("remplacée partout puis fin naturelle passée : reste « Remplacée », aucune tâche de fin", async () => {
    const t0 = new Date();
    const a = await launch([vitrine.id], { now: t0, endsAt: new Date(t0.getTime() + 10 * MIN) });
    await runAll();
    await launch([vitrine.id], { now: new Date(t0.getTime() + MIN), mediaId: soldes.id });
    await runAll();
    const later = new Date(t0.getTime() + 30 * MIN);
    clockAt(later);
    expect(await scheduleExpressCleanups(b.deps)).toBe(0);
    await runAll();
    expect(await row(a.broadcast.id)).toMatchObject({ status: "cancelled", cancelReason: "replaced" });
    const view = (await expressOverview(b.ctx.a, { data, now: later })).recent.find((v) => v.id === a.broadcast.id);
    expect(view).toMatchObject({ statusLabel: "Remplacée", canCancel: false });
  });

  it("annuler la nouvelle après le remplacement : l'ancienne ne revient pas, aucun état incohérent", async () => {
    const t0 = new Date();
    const a = await launch([vitrine.id, caisse.id], { now: t0 });
    await runAll();
    const fresh = await launch([caisse.id], { now: new Date(t0.getTime() + MIN), mediaId: soldes.id });
    await runAll();
    await cancelExpressBroadcast(b.ctx.a, fresh.broadcast.id, { data, now: new Date(t0.getTime() + 2 * MIN) });
    await runAll();
    expect(eventsOn(group(caisse))).toHaveLength(0);
    expect((await eventOf(a.broadcast.id))?.displayGroupIds).toEqual([group(vitrine)]);
    expect(await data.expressBroadcasts.listScreens(b.ctx.a, a.broadcast.id)).toEqual([vitrine.id]);
    const ov = await expressOverview(b.ctx.a, { data, now: new Date(t0.getTime() + 3 * MIN) });
    expect(ov.current.map((v) => v.id)).toEqual([a.broadcast.id]);
    expect(ov.recent.find((v) => v.id === fresh.broadcast.id)?.statusLabel).toBe("Annulée");
    // Plus rien à remplacer sur la caisse ; la vitrine, oui (A).
    expect(await expressReplacementPreview(b.ctx.a, [caisse.id], { data, now: new Date(t0.getTime() + 3 * MIN) })).toEqual([]);
    // Relancer sur la caisse ne réveille pas A (son lien est repris).
    await launch([caisse.id], { now: new Date(t0.getTime() + 4 * MIN), mediaId: flash.id });
    expect((await row(a.broadcast.id)).status).toBe("active");
    await runAll();
    expectOneExpressPerScreen();
  });

  it("nouvelle qui reprend un écran puis le rend avec un écran en plus (A sur 1+2, B sur 2, C sur 1+2) : A et B remplacées", async () => {
    const t0 = new Date();
    const a = await launch([vitrine.id, caisse.id], { now: t0 });
    await runAll();
    const bb = await launch([caisse.id], { now: new Date(t0.getTime() + MIN), mediaId: soldes.id });
    await runAll();
    const c = await launch([vitrine.id, caisse.id], { now: new Date(t0.getTime() + 2 * MIN), mediaId: flash.id });
    await runAll();
    expect(await row(a.broadcast.id)).toMatchObject({ status: "cancelled", cancelReason: "replaced", xiboEventId: null });
    expect(await row(bb.broadcast.id)).toMatchObject({ status: "cancelled", cancelReason: "replaced", xiboEventId: null });
    expect(expressEvents().map((e) => e.eventId)).toEqual([(await row(c.broadcast.id)).xiboEventId]);
    expectOneExpressPerScreen();
  });

  describe("isolation entre clients", () => {
    it("B lance sur l'identifiant forgé de l'écran de A : refusé, la diffusion de A intacte (base et Xibo)", async () => {
      const a = await launch([vitrine.id]);
      await runAll();
      const before = await row(a.broadcast.id);
      const eventBefore = structuredClone(await eventOf(a.broadcast.id));
      await expect(launch([vitrine.id], { ctx: b.ctx.b, mediaId: pain.id })).rejects.toBeInstanceOf(NotFoundError);
      await expect(launch([comptoirB.id, vitrine.id], { ctx: b.ctx.b, mediaId: pain.id })).rejects.toBeInstanceOf(
        NotFoundError,
      );
      expect(await row(a.broadcast.id)).toEqual(before);
      await runAll();
      expect(await eventOf(a.broadcast.id)).toEqual(eventBefore);
    });

    it("lancement de B sur son écran pendant que A diffuse : rien chez A n'est touché, aucune tâche pour A", async () => {
      const a = await launch([vitrine.id, caisse.id]);
      await runAll();
      const jobsBefore = (await jobsOf(a.broadcast.id)).length;
      await launch([comptoirB.id], { ctx: b.ctx.b, mediaId: pain.id });
      expect((await jobsOf(a.broadcast.id)).length).toBe(jobsBefore);
      expect((await data.expressBroadcasts.listScreens(b.ctx.a, a.broadcast.id)).sort()).toEqual(
        [vitrine.id, caisse.id].sort(),
      );
    });

    it("aperçu : B ne voit rien de A même en forgeant les identifiants ; saisie invalide refusée", async () => {
      await launch([vitrine.id, caisse.id]);
      expect(await expressReplacementPreview(b.ctx.b, [vitrine.id, caisse.id], { data })).toEqual([]);
      expect(await data.expressBroadcasts.replacementsFor(b.ctx.b, [vitrine.id], new Date())).toEqual([]);
      // B en se faisant passer pour A via clientId : refusé.
      await expect(
        data.expressBroadcasts.replacementsFor(b.ctx.b, [vitrine.id], new Date(), b.ids.A),
      ).rejects.toThrow();
      expect(await expressReplacementPreview(b.ctx.a, [], { data })).toEqual([]);
      // Identifiant vide : refusé (« introuvable », convention de la garde).
      await expect(expressReplacementPreview(b.ctx.a, [""], { data })).rejects.toBeInstanceOf(NotFoundError);
      await expect(
        expressReplacementPreview(b.ctx.a, "x' OR 1=1" as unknown as string[], { data }),
      ).rejects.toBeInstanceOf(ValidationError);
      // Admin « dans l'espace » de B : ne voit que B (aucune diffusion).
      const adminInB = { ...b.ctx.admin, actingAsClientId: b.ids.B };
      expect(await expressReplacementPreview(adminInB, [vitrine.id], { data })).toEqual([]);
    });
  });

  describe("changement d'heure", () => {
    it("partielle sur un début ambigu (25/10/2026 02:10 d'été) : le PUT garde exactement les dates du POST", async () => {
      const start = new Date("2026-10-25T00:10:00Z"); // 02:10 d'été
      const end = new Date("2026-10-25T02:30:00Z"); // 03:30 d'hiver
      const a = await launch([vitrine.id, caisse.id], { now: start, endsAt: end });
      await runAll();
      const ev = structuredClone(await eventOf(a.broadcast.id))!;
      await launch([caisse.id], { now: new Date("2026-10-25T01:15:00Z"), mediaId: soldes.id }); // 02:15 d'hiver
      await runAll();
      const after = (await eventOf(a.broadcast.id))!;
      expect(after.eventId).toBe(ev.eventId);
      expect({ fromDt: after.fromDt, toDt: after.toDt }).toEqual({ fromDt: ev.fromDt, toDt: ev.toDt });
      expect(after.displayGroupIds).toEqual([group(vitrine)]);
    });

    it("fin à cheval sur le passage à l'heure d'été (29/03/2026) : remplacée avant la fin réelle, pas après", async () => {
      const start = new Date("2026-03-29T00:30:00Z"); // 01:30 d'hiver
      const end = new Date("2026-03-29T01:30:00Z"); // 03:30 d'été (une heure réelle plus tard)
      const a = await launch([vitrine.id], { now: start, endsAt: end });
      // 03:20 d'été = 01:20Z : encore à l'antenne.
      expect(
        (await expressReplacementPreview(b.ctx.a, [vitrine.id], { data, now: new Date("2026-03-29T01:20:00Z") })).map(
          (r) => r.id,
        ),
      ).toEqual([a.broadcast.id]);
      // 03:31 d'été : finie, pas remplacée.
      expect(await expressReplacementPreview(b.ctx.a, [vitrine.id], { data, now: new Date("2026-03-29T01:31:00Z") })).toEqual([]);
      await launch([vitrine.id], { now: new Date("2026-03-29T01:20:00Z"), mediaId: soldes.id });
      expect(await row(a.broadcast.id)).toMatchObject({ status: "cancelled", cancelReason: "replaced" });
    });
  });
});
