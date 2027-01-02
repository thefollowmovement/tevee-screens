// T10b1b : « on diffuse la plus récente » (décision de Mehdi). Lancer une
// diffusion sur un écran qui en a déjà une en cours du même client reprend cet
// écran à l'ancienne (même transaction) ; la tâche de l'ancienne met son
// événement Xibo à jour ou le retire. Testé avec le vrai worker et le Xibo
// simulé, y compris pannes, isolation entre clients et changement d'heure.
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { nextId } from "../../mock-xibo/state";
import { AccessDeniedError, createDataAccess, NotFoundError, type DataAccess } from "@/server/auth";
import {
  auditLog,
  expressBroadcastScreens,
  expressBroadcasts,
  jobs,
  media,
  screens,
} from "@/server/db/schema";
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

const row = async (id: string) => (await b.handle.db.select().from(expressBroadcasts).where(eq(expressBroadcasts.id, id)))[0]!;
const jobsOf = async (broadcastId: string) =>
  (await b.handle.db.select().from(jobs).where(eq(jobs.type, "sync_express"))).filter(
    (j) => j.payload.broadcastId === broadcastId,
  );
const expressEvents = () => [...b.mock.state.events.values()].filter((e) => e.isPriority === EXPRESS_PRIORITY);
const eventOf = async (id: string) => b.mock.state.events.get((await row(id)).xiboEventId ?? -1);
const layoutsOf = (id: string) => [...b.mock.state.layouts.values()].filter((l) => l.layout === expressLayoutName(id));
const collects = (from = 0) =>
  b.mock
    .requests()
    .slice(from)
    .filter((r) => r.method === "POST" && /\/action\/collectNow$/.test(r.path))
    .map((r) => r.path);

async function runAll(maxRuns = 40) {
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
const collectPath = (s: typeof screens.$inferSelect) => `/api/displaygroup/${group(s)}/action/collectNow`;

describe("diffusion express : la plus récente remplace l'ancienne sur un même écran", () => {
  let vitrine: typeof screens.$inferSelect; // écran 1 (client A)
  let caisse: typeof screens.$inferSelect; // écran 2 (client A)
  let comptoirB: typeof screens.$inferSelect; // écran du client B
  let promo: typeof media.$inferSelect;
  let soldes: typeof media.$inferSelect;
  let pain: typeof media.$inferSelect; // média de B

  beforeEach(async () => {
    vitrine = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    caisse = await prepare(b.ids.screen3, b.ids.A, "Caisse");
    comptoirB = await prepare(b.ids.screen2, b.ids.B, "Comptoir");
    promo = await makeMedia("Promo", b.ids.A);
    soldes = await makeMedia("Soldes", b.ids.A);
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

  it("parcours : A sur écrans 1+2, B sur 2 → 2 n'est visé que par B, 1 toujours par A ; puis C sur 1 → A « Remplacée », plus rien de A dans Xibo", async () => {
    const t0 = new Date();
    const a = await launch([vitrine.id, caisse.id], { now: t0 });
    await runAll();
    expect((await eventOf(a.broadcast.id))?.displayGroupIds.sort()).toEqual([group(vitrine), group(caisse)].sort());
    const aEventId = (await row(a.broadcast.id)).xiboEventId!;

    const before = b.mock.requests().length;
    const second = await launch([caisse.id], { now: new Date(t0.getTime() + MIN), mediaId: soldes.id });
    // Même transaction : l'écran 2 est déjà repris à A, A garde l'écran 1.
    expect(await data.expressBroadcasts.listScreens(b.ctx.a, a.broadcast.id)).toEqual([vitrine.id]);
    expect((await row(a.broadcast.id)).status).toBe("active");
    expect((await jobsOf(a.broadcast.id)).filter((j) => j.status === "pending")).toHaveLength(1);
    await runAll();

    // Même événement Xibo pour A (mis à jour, pas recréé), qui ne vise plus que l'écran 1.
    expect(await row(a.broadcast.id)).toMatchObject({ status: "active", xiboEventId: aEventId, cancelReason: null });
    expect((await eventOf(a.broadcast.id))?.displayGroupIds).toEqual([group(vitrine)]);
    expect((await eventOf(second.broadcast.id))?.displayGroupIds).toEqual([group(caisse)]);
    expect(expressEvents().filter((e) => e.displayGroupIds.includes(group(caisse))).map((e) => e.eventId)).toEqual([
      (await row(second.broadcast.id)).xiboEventId,
    ]);
    // L'écran repris est prévenu (il arrête tout de suite l'ancienne).
    expect(collects(before)).toContain(collectPath(caisse));

    let overview = await expressOverview(b.ctx.a, { data, now: new Date(t0.getTime() + 2 * MIN) });
    const aView = overview.current.find((v) => v.id === a.broadcast.id)!;
    expect(aView).toMatchObject({ screenNames: ["Vitrine"], statusLabel: "En cours" });
    expect(overview.current.find((v) => v.id === second.broadcast.id)?.screenNames).toEqual(["Caisse"]);

    const third = await launch([vitrine.id], { now: new Date(t0.getTime() + 3 * MIN), mediaId: soldes.id });
    expect(await row(a.broadcast.id)).toMatchObject({ status: "cancelled", cancelReason: "replaced" });
    // Tant que Xibo ne l'a pas retirée : « Arrêt en cours », jamais « Remplacée ».
    overview = await expressOverview(b.ctx.a, { data, now: new Date(t0.getTime() + 3 * MIN) });
    expect(overview.recent.find((v) => v.id === a.broadcast.id)?.statusLabel).toBe("Arrêt en cours");

    await runAll();
    expect((await row(a.broadcast.id)).xiboEventId).toBeNull();
    expect(b.mock.state.events.has(aEventId)).toBe(false);
    expect(layoutsOf(a.broadcast.id)).toHaveLength(0);
    expect(expressEvents().map((e) => e.displayGroupIds)).toEqual(
      expect.arrayContaining([[group(caisse)], [group(vitrine)]]),
    );
    expect(expressEvents()).toHaveLength(2);
    expect((await eventOf(third.broadcast.id))?.displayGroupIds).toEqual([group(vitrine)]);

    overview = await expressOverview(b.ctx.a, { data, now: new Date(t0.getTime() + 4 * MIN) });
    const replaced = overview.recent.find((v) => v.id === a.broadcast.id)!;
    expect(replaced).toMatchObject({ status: "replaced", statusLabel: "Remplacée", canCancel: false });
    expect(replaced.screenNames).toEqual(["Caisse", "Vitrine"]);
    expect(overview.current.map((v) => v.id).sort()).toEqual([second.broadcast.id, third.broadcast.id].sort());

    // Rien n'est recréé ensuite par le cycle (pas de boucle).
    for (let i = 0; i < 3; i++) expect(await scheduleExpressCleanups(b.deps)).toBe(0);

    const audit = await b.handle.db.select().from(auditLog).where(eq(auditLog.action, "express.replace"));
    expect(audit.map((r) => r.details)).toEqual([
      { replacedBy: second.broadcast.id, screenIds: [caisse.id], fullyReplaced: false },
      { replacedBy: third.broadcast.id, screenIds: [vitrine.id], fullyReplaced: true },
    ]);
  });

  it("ancienne pas encore lancée (tâche en attente) : remplacée partout, rien d'elle n'arrive dans Xibo", async () => {
    const now = new Date();
    const old = await launch([vitrine.id], { now });
    const fresh = await launch([vitrine.id], { now: new Date(now.getTime() + 1000), mediaId: soldes.id });
    // La tâche active de l'ancienne est réutilisée (pas de seconde tâche).
    expect(await jobsOf(old.broadcast.id)).toHaveLength(1);
    await runAll();
    expect(await row(old.broadcast.id)).toMatchObject({ status: "cancelled", cancelReason: "replaced", xiboEventId: null });
    expect(layoutsOf(old.broadcast.id)).toHaveLength(0);
    expect(expressEvents().map((e) => e.eventId)).toEqual([(await row(fresh.broadcast.id)).xiboEventId]);
    const view = (await expressOverview(b.ctx.a, { data })).recent.find((v) => v.id === old.broadcast.id);
    expect(view?.statusLabel).toBe("Remplacée");
  });

  it("une diffusion finie, annulée ou en échec n'est pas touchée ; une annulation du commerçant reste « Annulée »", async () => {
    const now = new Date();
    const finished = await launch([vitrine.id], { now: new Date(now.getTime() - 2 * HOUR), endsAt: new Date(now.getTime() - HOUR) });
    const cancelled = await launch([caisse.id], { now: new Date(now.getTime() - 10 * MIN) });
    await cancelExpressBroadcast(b.ctx.a, cancelled.broadcast.id, { data, now: new Date(now.getTime() - 9 * MIN) });
    await b.handle.db.update(expressBroadcasts).set({ status: "failed" }).where(eq(expressBroadcasts.id, finished.broadcast.id));
    const before = await b.handle.db.select().from(expressBroadcasts);
    await launch([vitrine.id, caisse.id], { now });
    const after = await b.handle.db.select().from(expressBroadcasts);
    for (const id of [finished.broadcast.id, cancelled.broadcast.id]) {
      expect(after.find((r) => r.id === id)).toEqual(before.find((r) => r.id === id));
    }
    expect(await jobsOf(finished.broadcast.id)).toHaveLength(1);
    const links = await b.handle.db.select().from(expressBroadcastScreens);
    expect(links.filter((l) => l.releasedAt !== null)).toHaveLength(0);
    await runAll();
    const view = (await expressOverview(b.ctx.a, { data })).recent.find((v) => v.id === cancelled.broadcast.id);
    expect(view?.statusLabel).toBe("Annulée");
  });

  it("le retrait de l'ancienne échoue : la nouvelle est quand même lancée ; une seule tâche de retrait après échec, pas de boucle", async () => {
    const now = new Date();
    const old = await launch([vitrine.id], { now });
    await runAll();
    const oldEventId = (await row(old.broadcast.id)).xiboEventId!;
    // Toute suppression d'événement échoue (Xibo en panne pour ça).
    b.mock.control({ type: "http", path: `/api/schedule/${oldEventId}`, method: "DELETE", status: 500 });
    const fresh = await launch([vitrine.id], { now: new Date(now.getTime() + MIN), mediaId: soldes.id });
    await runAll();
    expect((await row(fresh.broadcast.id)).status).toBe("active");
    expect((await eventOf(fresh.broadcast.id))?.displayGroupIds).toEqual([group(vitrine)]);
    expect(await row(old.broadcast.id)).toMatchObject({ status: "cancelled", cancelReason: "replaced", xiboEventId: oldEventId });
    expect((await jobsOf(old.broadcast.id)).at(-1)?.status).toBe("failed");
    // « Arrêt en cours » avec un message clair, pas « Remplacée ».
    const view = (await expressOverview(b.ctx.a, { data })).recent.find((v) => v.id === old.broadcast.id)!;
    expect(view.statusLabel).toBe("Arrêt en cours");
    expect(view.message).not.toMatch(/xibo|http|500/i);
    // Règles existantes : une tâche de retrait après échec, une seule.
    let created = 0;
    for (let i = 0; i < 5; i++) {
      created += await scheduleExpressCleanups(b.deps);
      await runAll();
    }
    expect(created).toBe(1);
    // La panne levée, l'équipe relance (ré-annulation) : tout est retiré.
    b.mock.clearFaults();
    await cancelExpressBroadcast(b.ctx.a, old.broadcast.id, { data });
    await runAll();
    expect(b.mock.state.events.has(oldEventId)).toBe(false);
    expect((await expressOverview(b.ctx.a, { data })).recent.find((v) => v.id === old.broadcast.id)?.statusLabel).toBe(
      "Remplacée",
    );
  });

  it("mise à jour partielle qui échoue : la nouvelle est lancée, l'ancienne garde son écran restant après les réessais", async () => {
    const now = new Date();
    const old = await launch([vitrine.id, caisse.id], { now });
    await runAll();
    const oldEventId = (await row(old.broadcast.id)).xiboEventId!;
    b.mock.control({ type: "http", path: `/api/schedule/${oldEventId}`, method: "PUT", status: 500 });
    const fresh = await launch([caisse.id], { now: new Date(now.getTime() + MIN), mediaId: soldes.id });
    await runAll();
    expect((await row(fresh.broadcast.id)).status).toBe("active");
    expect(await row(old.broadcast.id)).toMatchObject({ status: "active", xiboEventId: oldEventId });
    expect((await jobsOf(old.broadcast.id)).at(-1)?.status).toBe("failed");
    expect(await data.expressBroadcasts.listScreens(b.ctx.a, old.broadcast.id)).toEqual([vitrine.id]);
    // Pas de tâche recréée en boucle pour une diffusion en cours.
    for (let i = 0; i < 3; i++) expect(await scheduleExpressCleanups(b.deps)).toBe(0);
  });

  describe("isolation entre clients", () => {
    it("service : la diffusion de B n'est jamais touchée, même liée par erreur à l'écran de A", async () => {
      const ofB = await launch([comptoirB.id], { ctx: b.ctx.b, mediaId: pain.id });
      await runAll();
      const bEvent = (await row(ofB.broadcast.id)).xiboEventId!;
      // Lien forgé : la diffusion de B vise aussi l'écran de A (base corrompue).
      await b.handle.db.insert(expressBroadcastScreens).values({ broadcastId: ofB.broadcast.id, screenId: vitrine.id });
      const before = await row(ofB.broadcast.id);
      await launch([vitrine.id]);
      expect(await row(ofB.broadcast.id)).toEqual(before);
      const links = await b.handle.db
        .select()
        .from(expressBroadcastScreens)
        .where(eq(expressBroadcastScreens.broadcastId, ofB.broadcast.id));
      expect(links.every((l) => l.releasedAt === null)).toBe(true);
      expect(await jobsOf(ofB.broadcast.id)).toHaveLength(1);
      await runAll();
      expect(b.mock.state.events.get(bEvent)?.displayGroupIds).toEqual([group(comptoirB)]);
      expect((await row(ofB.broadcast.id)).status).toBe("active");
    });

    it("identifiant d'écran de B glissé dans la sélection de A : « introuvable », rien n'est remplacé", async () => {
      const ofB = await launch([comptoirB.id], { ctx: b.ctx.b, mediaId: pain.id });
      const before = await row(ofB.broadcast.id);
      await expect(launch([vitrine.id, comptoirB.id])).rejects.toBeInstanceOf(NotFoundError);
      expect(await row(ofB.broadcast.id)).toEqual(before);
      expect(await jobsOf(ofB.broadcast.id)).toHaveLength(1);
    });

    it("worker : la tâche de A qui viserait la diffusion de B ne fait rien", async () => {
      const ofB = await launch([comptoirB.id], { ctx: b.ctx.b, mediaId: pain.id });
      await runAll();
      const bEvent = (await row(ofB.broadcast.id)).xiboEventId!;
      await b.handle.db.insert(jobs).values({
        type: "sync_express",
        clientId: b.ids.A,
        createdByRole: "system",
        payload: { broadcastId: ofB.broadcast.id, screenIds: [vitrine.id], syncRequests: 0 },
      });
      await launch([vitrine.id]);
      await runAll();
      expect(b.mock.state.events.get(bEvent)?.displayGroupIds).toEqual([group(comptoirB)]);
      expect(await row(ofB.broadcast.id)).toMatchObject({ status: "active", xiboEventId: bEvent, cancelReason: null });
    });

    it("lecture (aperçu) : seulement les diffusions et les écrans du client ; un autre client demandé est refusé", async () => {
      const ofB = await launch([comptoirB.id], { ctx: b.ctx.b, mediaId: pain.id });
      await b.handle.db.insert(expressBroadcastScreens).values({ broadcastId: ofB.broadcast.id, screenId: vitrine.id });
      expect(await expressReplacementPreview(b.ctx.a, [vitrine.id, comptoirB.id], { data })).toEqual([]);
      expect(await data.expressBroadcasts.replacementsFor(b.ctx.a, [comptoirB.id], new Date())).toEqual([]);
      await expect(
        data.expressBroadcasts.replacementsFor(b.ctx.a, [comptoirB.id], new Date(), b.ids.B),
      ).rejects.toBeInstanceOf(AccessDeniedError);
      // B voit bien la sienne (sur son écran seulement, jamais celui de A).
      // T150 : le lien vers l'écran de A est ignoré (pas un écran « restant ») : elle serait remplacée partout.
      expect(await expressReplacementPreview(b.ctx.b, [comptoirB.id, vitrine.id], { data })).toEqual([
        { id: ofB.broadcast.id, mediaName: "Pain", screenIds: [comptoirB.id], screenNames: ["Comptoir"], fullyReplaced: true },
      ]);
    });
  });

  it("aperçu pour le récapitulatif : quelles diffusions et quels écrans, sans rien écrire", async () => {
    const now = new Date();
    const old = await launch([vitrine.id, caisse.id], { now });
    const jobsBefore = (await b.handle.db.select().from(jobs)).length;
    expect(await expressReplacementPreview(b.ctx.a, [caisse.id], { data, now })).toEqual([
      { id: old.broadcast.id, mediaName: "Promo", screenIds: [caisse.id], screenNames: ["Caisse"], fullyReplaced: false },
    ]);
    const both = await expressReplacementPreview(b.ctx.a, [caisse.id, vitrine.id], { data, now });
    expect(both.map((r) => ({ ...r, screenIds: [...r.screenIds].sort() }))).toEqual([
      {
        id: old.broadcast.id,
        mediaName: "Promo",
        screenIds: [caisse.id, vitrine.id].sort(),
        screenNames: ["Caisse", "Vitrine"],
        fullyReplaced: true,
      },
    ]);
    // Admin global : client obligatoire ; admin « dans l'espace » : comme le client.
    await expect(data.expressBroadcasts.replacementsFor(b.ctx.admin, [caisse.id], now)).rejects.toThrow(/client/i);
    expect(
      (await expressReplacementPreview(b.ctx.admin, [caisse.id], { data, now, clientId: b.ids.A })).map((r) => r.id),
    ).toEqual([old.broadcast.id]);
    // Après la fin : plus rien à remplacer.
    expect(await expressReplacementPreview(b.ctx.a, [caisse.id], { data, now: new Date(now.getTime() + 2 * HOUR) })).toEqual([]);
    expect((await b.handle.db.select().from(jobs)).length).toBe(jobsBefore);
    expect((await data.expressBroadcasts.listScreens(b.ctx.a, old.broadcast.id)).sort()).toEqual([vitrine.id, caisse.id].sort());
  });

  it("changement d'heure (25/10/2026) : l'ancienne finit à 02:30 d'été ; à 02:20 d'hiver elle est finie et n'est pas remplacée", async () => {
    const start = new Date("2026-10-24T23:00:00Z"); // 01:00 d'été
    const endSummer = new Date("2026-10-25T00:30:00Z"); // 02:30 d'été
    const old = await launch([vitrine.id], { now: start, endsAt: endSummer });
    // 02:20 d'été (avant la fin) : remplacée.
    expect(
      (await expressReplacementPreview(b.ctx.a, [vitrine.id], { data, now: new Date("2026-10-25T00:20:00Z") })).map((r) => r.id),
    ).toEqual([old.broadcast.id]);
    // 02:20 d'hiver (même heure murale, une heure plus tard) : elle est finie.
    const winter = new Date("2026-10-25T01:20:00Z");
    expect(await expressReplacementPreview(b.ctx.a, [vitrine.id], { data, now: winter })).toEqual([]);
    await launch([vitrine.id], { now: winter, mediaId: soldes.id });
    expect((await row(old.broadcast.id)).cancelReason).toBeNull();
    expect(await data.expressBroadcasts.listScreens(b.ctx.a, old.broadcast.id)).toEqual([vitrine.id]);
  });
});
