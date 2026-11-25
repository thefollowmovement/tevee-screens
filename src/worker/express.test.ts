// T10a : diffusion express — service (validation, isolation) et tâche
// sync_express contre le Xibo simulé : lancement (événement prioritaire 10,
// dates de Paris, collectNow), annulation, fin naturelle, pannes (500, jeton
// expiré, réponse perdue sans doublon), changement d'heure du 25/10/2026.
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { nextId } from "../../mock-xibo/state";
import {
  AccessDeniedError,
  createDataAccess,
  EXPRESS_ALREADY_OVER,
  NotFoundError,
  ValidationError,
  type DataAccess,
} from "@/server/auth";
import { alerts, expressBroadcasts, jobs, media, screens } from "@/server/db/schema";
import { EXPRESS_MESSAGES, EXPRESS_PRIORITY } from "@/server/express/rules";
import {
  cancelExpressBroadcast,
  createExpressBroadcast,
  ExpressFormError,
  listExpressBroadcasts,
} from "@/server/express/service";
import { assignScreen } from "@/server/screens/assignment";
import { XIBO_EVENT_TYPE } from "@/server/xibo";
import { expressLayoutName, expressXiboWindow, scheduleExpressCleanups } from "./jobs/express";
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
const JARGON = /xibo|widget|playlist|layout|http|\b[1-5]\d\d\b|token|displaygroup/i;

const job = async (id: string) => (await b.handle.db.select().from(jobs).where(eq(jobs.id, id)))[0]!;
const row = async (id: string) => (await b.handle.db.select().from(expressBroadcasts).where(eq(expressBroadcasts.id, id)))[0]!;
const expressEvents = () => [...b.mock.state.events.values()].filter((e) => e.isPriority === EXPRESS_PRIORITY);
const layoutsOf = (id: string) => [...b.mock.state.layouts.values()].filter((l) => l.layout === expressLayoutName(id));
const collects = (from = 0) =>
  b.mock
    .requests()
    .slice(from)
    .filter((r) => r.method === "POST" && /\/action\/collectNow$/.test(r.path));

async function runAll(maxRuns = 30) {
  for (let i = 0; i < maxRuns; i++) if (!(await runNextJob(b.deps, JOB_HANDLERS))) return;
}

async function prepare(screenId: string, clientId: string, name: string) {
  await b.handle.db.update(screens).set({ clientId: null }).where(eq(screens.id, screenId));
  const { job: j } = await assignScreen(b.ctx.admin, screenId, clientId, name, { data, storageDir: b.deps.config.storageDir });
  await runAll();
  expect((await job(j.id)).status).toBe("succeeded");
  return (await b.handle.db.select().from(screens).where(eq(screens.id, screenId)))[0]!;
}

async function makeMedia(name: string, clientId = b.ids.A, uploaded = true) {
  let xiboMediaId: number | null = null;
  if (uploaded) {
    const s = b.mock.state;
    xiboMediaId = nextId(s, "media");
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
  }
  const [m] = await b.handle.db
    .insert(media)
    .values({ clientId, name, type: "image", sizeBytes: 10, mimeType: "image/png", xiboMediaId })
    .returning();
  return m!;
}

/** Horloge du worker réglée sur `at`. */
const clockAt = (at: Date) => b.shift(at.getTime() - Date.now());

describe("diffusion express", () => {
  let s1: typeof screens.$inferSelect;
  let m1: typeof media.$inferSelect;
  beforeEach(async () => {
    s1 = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    m1 = await makeMedia("Promo");
  });

  async function launch(now = new Date(), endsAt = new Date(now.getTime() + HOUR), screenIds = [s1.id]) {
    clockAt(now);
    const created = await createExpressBroadcast(b.ctx.a, { mediaId: m1.id, screenIds, endsAt }, { data, now });
    return created;
  }

  it("création : événement prioritaire 10 sur le groupe de l'écran, heures de Paris, collectNow, statut « en cours »", async () => {
    const now = new Date("2026-12-02T09:15:00Z");
    const endsAt = new Date("2026-12-02T11:15:00Z");
    const { broadcast, job: j } = await launch(now, endsAt);
    expect(broadcast.status).toBe("pending");
    expect(j.type).toBe("sync_express");
    const before = b.mock.requests().length;
    await runAll();
    expect((await job(j.id)).status).toBe("succeeded");
    const saved = await row(broadcast.id);
    expect(saved.status).toBe("active");
    const [event, ...others] = expressEvents();
    expect(others).toHaveLength(0);
    expect(event).toMatchObject({
      eventId: saved.xiboEventId,
      eventTypeId: XIBO_EVENT_TYPE.layout,
      isPriority: 10,
      displayGroupIds: [s1.xiboDisplayGroupId],
      fromDt: "2026-12-02 10:15:00",
      toDt: "2026-12-02 12:15:00",
      syncTimezone: 0,
    });
    const [layout] = layoutsOf(broadcast.id);
    expect(layout?.campaignId).toBe(event!.campaignId);
    expect(layout?.publishedStatusId).toBe(1);
    expect(collects(before).map((r) => r.path)).toEqual([`/api/displaygroup/${s1.xiboDisplayGroupId}/action/collectNow`]);
  });

  it("plusieurs écrans : un seul événement qui vise tous les groupes d'écrans", async () => {
    const s3 = await prepare(b.ids.screen3, b.ids.A, "Caisse");
    const { broadcast } = await launch(new Date(), undefined, [s1.id, s3.id]);
    await runAll();
    expect(expressEvents()).toHaveLength(1);
    expect(expressEvents()[0]!.displayGroupIds.sort()).toEqual([s1.xiboDisplayGroupId, s3.xiboDisplayGroupId].sort());
    expect((await row(broadcast.id)).status).toBe("active");
  });

  it("changement d'heure du 25/10/2026 : 01:30 (été) → 03:30 (hiver), 3 heures réelles", async () => {
    const now = new Date("2026-10-24T23:30:00Z");
    const endsAt = new Date("2026-10-25T02:30:00Z");
    await launch(now, endsAt);
    await runAll();
    expect(expressEvents()[0]).toMatchObject({ fromDt: "2026-10-25 01:30:00", toDt: "2026-10-25 03:30:00" });
  });

  it("début dans l'heure qui existe deux fois (02:30 d'été le 25/10/2026) : envoyé 2 h plus tôt, jamais en retard", async () => {
    expect(expressXiboWindow(new Date("2026-10-25T00:30:00Z"), new Date("2026-10-25T03:00:00Z"))).toEqual({
      fromDt: "2026-10-25 00:30:00",
      toDt: "2026-10-25 04:00:00",
    });
    // Seconde 02:30 (heure d'hiver) : aussi avancée, toujours dans le passé.
    expect(expressXiboWindow(new Date("2026-10-25T01:30:00Z"), new Date("2026-10-25T03:00:00Z")).fromDt).toBe(
      "2026-10-25 01:30:00",
    );
    // Passage à l'heure d'été du 28/03/2027 : 01:50 → 03:20 (30 min réelles).
    expect(expressXiboWindow(new Date("2027-03-28T00:50:00Z"), new Date("2027-03-28T01:20:00Z"))).toEqual({
      fromDt: "2027-03-28 01:50:00",
      toDt: "2027-03-28 03:20:00",
    });
  });

  it("annulation : événement retiré, collectNow, layout supprimé, statut « annulée » ; une seconde annulation est refusée", async () => {
    const { broadcast } = await launch();
    await runAll();
    const eventId = (await row(broadcast.id)).xiboEventId!;
    const { broadcast: cancelled, job: j } = await cancelExpressBroadcast(b.ctx.a, broadcast.id, { data });
    expect(cancelled.status).toBe("cancelled");
    const before = b.mock.requests().length;
    await runAll();
    expect((await job(j.id)).status).toBe("succeeded");
    expect(b.mock.state.events.has(eventId)).toBe(false);
    expect(layoutsOf(broadcast.id)).toHaveLength(0);
    expect(collects(before)).toHaveLength(1);
    expect(await row(broadcast.id)).toMatchObject({ status: "cancelled", xiboEventId: null });
    await expect(cancelExpressBroadcast(b.ctx.a, broadcast.id, { data })).rejects.toThrow(EXPRESS_ALREADY_OVER);
  });

  it("annulation avant le lancement : rien n'est créé dans Xibo", async () => {
    const { broadcast, job: j } = await launch();
    const again = await cancelExpressBroadcast(b.ctx.a, broadcast.id, { data });
    expect(again.job.id).toBe(j.id); // même tâche, compteur de demandes incrémenté
    await runAll();
    expect(expressEvents()).toHaveLength(0);
    expect(layoutsOf(broadcast.id)).toHaveLength(0);
    expect(await row(broadcast.id)).toMatchObject({ status: "cancelled", xiboEventId: null });
  });

  it("événement supprimé à la main dans Xibo (404 à l'annulation) : annulation réussie quand même", async () => {
    const { broadcast } = await launch();
    await runAll();
    b.mock.state.events.delete((await row(broadcast.id)).xiboEventId!);
    await cancelExpressBroadcast(b.ctx.a, broadcast.id, { data });
    await runAll();
    expect(await row(broadcast.id)).toMatchObject({ status: "cancelled", xiboEventId: null });
  });

  it("fin naturelle : le cycle du worker crée une tâche, statut « terminée », tout est retiré ; une seule tâche", async () => {
    const now = new Date();
    const { broadcast } = await launch(now, new Date(now.getTime() + 10 * MIN));
    await runAll();
    expect(await scheduleExpressCleanups(b.deps)).toBe(0); // pas encore fini
    clockAt(new Date(now.getTime() + 11 * MIN));
    expect(await scheduleExpressCleanups(b.deps)).toBe(1);
    expect(await scheduleExpressCleanups(b.deps)).toBe(0); // pas de doublon
    await runAll();
    expect(await row(broadcast.id)).toMatchObject({ status: "ended", xiboEventId: null });
    expect(expressEvents()).toHaveLength(0);
    expect(layoutsOf(broadcast.id)).toHaveLength(0);
    expect(await scheduleExpressCleanups(b.deps)).toBe(0);
    await expect(cancelExpressBroadcast(b.ctx.a, broadcast.id, { data })).rejects.toThrow(EXPRESS_ALREADY_OVER);
  });

  // T10b1 : seule l'équipe Tevee (admin global) peut encore écrire le statut en brut ; le client est refusé.
  it("annulation faite sans le service (garde brute, admin global) : le cycle du worker retire quand même l'événement", async () => {
    const { broadcast } = await launch();
    await runAll();
    await expect(data.expressBroadcasts.update(b.ctx.a, broadcast.id, { status: "cancelled" })).rejects.toThrow(AccessDeniedError);
    expect(await scheduleExpressCleanups(b.deps)).toBe(0);
    await data.expressBroadcasts.update(b.ctx.admin, broadcast.id, { status: "cancelled" });
    expect(await scheduleExpressCleanups(b.deps)).toBe(1);
    await runAll();
    expect(await row(broadcast.id)).toMatchObject({ status: "cancelled", xiboEventId: null });
    expect(expressEvents()).toHaveLength(0);
  });

  it("réponse perdue à la création de l'événement : repris, pas de doublon", async () => {
    b.mock.control({ type: "http", path: "/api/schedule", method: "POST", status: 500, afterHandler: true, times: 1 });
    const { broadcast, job: j } = await launch();
    await runAll();
    expect((await job(j.id)).status).toBe("succeeded");
    expect(expressEvents()).toHaveLength(1);
    expect(await row(broadcast.id)).toMatchObject({ status: "active", xiboEventId: expressEvents()[0]!.eventId });
    expect(layoutsOf(broadcast.id)).toHaveLength(1);
  });

  it("jeton expiré : renouvelé, la diffusion part", async () => {
    b.mock.control({ type: "expireTokens" });
    const { broadcast } = await launch();
    await runAll();
    expect((await row(broadcast.id)).status).toBe("active");
  });

  it("collectNow en panne : la diffusion est quand même « en cours » (l'écran la prendra à sa prochaine connexion)", async () => {
    b.mock.control({ type: "http", path: "/api/displaygroup/*", method: "POST", status: 500 });
    const { broadcast, job: j } = await launch();
    await runAll();
    expect((await job(j.id)).status).toBe("succeeded");
    expect((await row(broadcast.id)).status).toBe("active");
    expect(b.logs.some((l) => l.level === "warn" && /collectNow/.test(l.message))).toBe(true);
  });

  it("Xibo en panne (500) à chaque essai : statut « en échec », message sans jargon, alerte", async () => {
    b.mock.control({ type: "http", path: "/api/schedule", method: "POST", status: 500 });
    const { broadcast, job: j } = await launch();
    await runAll();
    const failed = await job(j.id);
    expect(failed.status).toBe("failed");
    expect(failed.error).toBe(EXPRESS_MESSAGES.failed);
    expect(failed.error).not.toMatch(JARGON);
    expect((await row(broadcast.id)).status).toBe("failed");
    const open = await b.handle.db.select().from(alerts).where(eq(alerts.type, "job_failed"));
    expect(open).toHaveLength(1);
    await expect(cancelExpressBroadcast(b.ctx.a, broadcast.id, { data })).rejects.toThrow(EXPRESS_ALREADY_OVER);
  });

  it("réponse perdue au 3e et dernier essai : « en échec », puis une seule tâche retire l'événement et le layout de Xibo", async () => {
    b.mock.control({ type: "http", path: "/api/schedule", method: "POST", status: 500, times: 2 });
    b.mock.control({ type: "http", path: "/api/schedule", method: "POST", status: 500, afterHandler: true, times: 1 });
    const { broadcast, job: j } = await launch();
    await runAll();
    expect((await job(j.id)).status).toBe("failed");
    expect((await row(broadcast.id)).status).toBe("failed");
    // L'événement priorité 10 a bien été créé (réponse perdue) : il ne doit pas rester jusqu'à la fin.
    expect(expressEvents()).toHaveLength(1);
    expect(layoutsOf(broadcast.id)).toHaveLength(1);
    expect(await scheduleExpressCleanups(b.deps)).toBe(1);
    expect(await scheduleExpressCleanups(b.deps)).toBe(0); // tâche déjà en file
    await runAll();
    const cleanup = (await b.handle.db.select().from(jobs)).find((x) => x.createdByRole === "system")!;
    expect(cleanup.status).toBe("succeeded");
    expect(expressEvents()).toHaveLength(0);
    expect(layoutsOf(broadcast.id)).toHaveLength(0);
    expect(await row(broadcast.id)).toMatchObject({ status: "failed", xiboEventId: null });
    for (let i = 0; i < 3; i++) expect(await scheduleExpressCleanups(b.deps)).toBe(0);
    await expect(cancelExpressBroadcast(b.ctx.a, broadcast.id, { data })).rejects.toThrow(EXPRESS_ALREADY_OVER);
  });

  it("événement refusé (4xx) après la publication du layout : « en échec », layout retiré de Xibo", async () => {
    b.mock.control({ type: "http", path: "/api/schedule", method: "POST", status: 422 });
    const { broadcast, job: j } = await launch();
    await runAll();
    expect((await job(j.id)).status).toBe("failed");
    expect((await row(broadcast.id)).status).toBe("failed");
    expect(layoutsOf(broadcast.id)).toHaveLength(1);
    expect(await scheduleExpressCleanups(b.deps)).toBe(1);
    await runAll();
    expect(layoutsOf(broadcast.id)).toHaveLength(0);
    expect(expressEvents()).toHaveLength(0);
    expect((await row(broadcast.id)).status).toBe("failed");
    expect(await scheduleExpressCleanups(b.deps)).toBe(0);
  });

  it("lancement échoué hors du handler (tâche interrompue trop souvent) : le cycle du worker la passe « en échec », un seul retrait, jamais « terminée »", async () => {
    const now = new Date();
    const { broadcast, job: j } = await launch(now, new Date(now.getTime() + 10 * MIN));
    await b.handle.db.update(jobs).set({ attempts: b.deps.config.jobMaxAttempts }).where(eq(jobs.id, j.id));
    await runAll();
    expect((await job(j.id)).status).toBe("failed");
    expect((await row(broadcast.id)).status).toBe("pending");
    // Cycle suivant : « en échec » + une tâche de retrait après échec (une seule fois).
    expect(await scheduleExpressCleanups(b.deps)).toBe(1);
    expect((await row(broadcast.id)).status).toBe("failed");
    await runAll();
    const all = await b.handle.db.select().from(jobs).where(eq(jobs.type, "sync_express"));
    expect(all.map((x) => [x.status, x.payload.afterFailure === true]).sort()).toEqual([
      ["failed", false],
      ["succeeded", true],
    ]);
    // Fin passée : toujours « en échec », aucune nouvelle tâche.
    clockAt(new Date(now.getTime() + 11 * MIN));
    for (let i = 0; i < 3; i++) expect(await scheduleExpressCleanups(b.deps)).toBe(0);
    expect(await row(broadcast.id)).toMatchObject({ status: "failed", xiboEventId: null });
    expect(expressEvents()).toHaveLength(0);
    expect(layoutsOf(broadcast.id)).toHaveLength(0);
  });

  it("une diffusion en attente dont la tâche de lancement est encore en file n'est pas passée « en échec »", async () => {
    const { broadcast } = await launch();
    expect(await scheduleExpressCleanups(b.deps)).toBe(0);
    expect((await row(broadcast.id)).status).toBe("pending");
  });

  it("annulation refusée une fois la fin passée (le cycle du worker la termine)", async () => {
    const now = new Date();
    const { broadcast } = await launch(now, new Date(now.getTime() + 10 * MIN));
    await runAll();
    const later = new Date(now.getTime() + 10 * MIN);
    await expect(cancelExpressBroadcast(b.ctx.a, broadcast.id, { data, now: later })).rejects.toThrow(EXPRESS_ALREADY_OVER);
    expect((await row(broadcast.id)).status).toBe("active");
  });

  describe("validation", () => {
    const now = () => new Date();
    const create = (input: Partial<{ mediaId: string; screenIds: string[]; endsAt: Date }>, at = now()) =>
      createExpressBroadcast(
        b.ctx.a,
        { mediaId: m1.id, screenIds: [s1.id], endsAt: new Date(at.getTime() + HOUR), ...input },
        { data, now: at },
      );
    const formErrors = async (p: Promise<unknown>) => {
      const error = await p.then(
        () => null,
        (e: unknown) => e,
      );
      expect(error).toBeInstanceOf(ExpressFormError);
      return (error as ExpressFormError).errors;
    };

    it("fin trop proche (< 5 min) ou trop lointaine (> 7 jours) refusée ; bornes exactes acceptées", async () => {
      const at = now();
      expect((await formErrors(create({ endsAt: new Date(at.getTime() + 4 * MIN) }, at))).endsAt).toMatch(/5 minutes/);
      expect((await formErrors(create({ endsAt: new Date(at.getTime() + 7 * 24 * HOUR + 1000) }, at))).endsAt).toMatch(/7 jours/);
      expect((await formErrors(create({ endsAt: new Date(Number.NaN) }, at))).endsAt).toBeDefined();
      await expect(create({ endsAt: new Date(at.getTime() + 5 * MIN) }, at)).resolves.toBeDefined();
      await expect(create({ endsAt: new Date(at.getTime() + 7 * 24 * HOUR) }, at)).resolves.toBeDefined();
    });

    it("aucun écran / aucun visuel : un message par champ", async () => {
      const errors = await formErrors(create({ screenIds: [], mediaId: "" }));
      expect(errors.screenIds).toBe("Choisissez au moins un écran.");
      expect(errors.mediaId).toBeDefined();
    });

    it("écran pas encore préparé, média pas encore envoyé : refus lisible sur le bon champ", async () => {
      expect((await formErrors(create({ screenIds: [b.ids.screen3] }))).screenIds).toMatch(/Caisse/);
      const notSent = await makeMedia("Pas envoyé", b.ids.A, false);
      expect((await formErrors(create({ mediaId: notSent.id }))).mediaId).toMatch(/pas encore prêt/);
      expect(await b.handle.db.select().from(expressBroadcasts)).toHaveLength(0);
    });

    it("média en cours de suppression refusé", async () => {
      await b.handle.db.update(media).set({ deletingAt: new Date() }).where(eq(media.id, m1.id));
      await expect(create({})).rejects.toBeInstanceOf(ValidationError);
    });
  });

  describe("isolation", () => {
    it("un client ne peut viser ni le média ni l'écran d'un autre (« introuvable »)", async () => {
      const mB = await makeMedia("Média B", b.ids.B);
      const at = new Date();
      const input = { mediaId: m1.id, screenIds: [s1.id], endsAt: new Date(at.getTime() + HOUR) };
      await expect(createExpressBroadcast(b.ctx.a, { ...input, mediaId: mB.id }, { data, now: at })).rejects.toBeInstanceOf(NotFoundError);
      await expect(
        createExpressBroadcast(b.ctx.a, { ...input, screenIds: [b.ids.screen2] }, { data, now: at }),
      ).rejects.toBeInstanceOf(NotFoundError);
      expect(await b.handle.db.select().from(expressBroadcasts)).toHaveLength(0);
    });

    it("un client ne voit ni n'annule la diffusion d'un autre", async () => {
      const { broadcast } = await launch();
      await runAll();
      const listB = await listExpressBroadcasts(b.ctx.b, { data });
      expect([...listB.current, ...listB.upcoming, ...listB.recent]).toHaveLength(0);
      await expect(cancelExpressBroadcast(b.ctx.b, broadcast.id, { data })).rejects.toBeInstanceOf(NotFoundError);
      expect((await row(broadcast.id)).status).toBe("active");
      const listA = await listExpressBroadcasts(b.ctx.a, { data });
      expect(listA.current.map((x) => [x.id, x.screenIds])).toEqual([[broadcast.id, [s1.id]]]);
    });

    it("une tâche d'un client qui vise la diffusion d'un autre ne fait rien", async () => {
      const { broadcast } = await launch();
      await runAll();
      const eventId = (await row(broadcast.id)).xiboEventId;
      await b.handle.db.update(expressBroadcasts).set({ status: "cancelled" }).where(eq(expressBroadcasts.id, broadcast.id));
      const [forged] = await b.handle.db
        .insert(jobs)
        .values({ type: "sync_express", clientId: b.ids.B, payload: { broadcastId: broadcast.id, syncRequests: 0 } })
        .returning();
      await runAll();
      expect((await job(forged!.id)).status).toBe("succeeded");
      expect(b.mock.state.events.has(eventId!)).toBe(true);
      expect((await row(broadcast.id)).xiboEventId).toBe(eventId);
    });

    it("jobs.create refuse une tâche sync_express à un client", async () => {
      await expect(
        data.jobs.create(b.ctx.a, { type: "sync_express", payload: { broadcastId: "x" } }),
      ).rejects.toBeInstanceOf(AccessDeniedError);
    });
  });

  it("liste : en cours, puis récentes (annulée, terminée)", async () => {
    const at = new Date();
    const first = await launch(at);
    await cancelExpressBroadcast(b.ctx.a, first.broadcast.id, { data });
    const second = await launch(at);
    const list = await listExpressBroadcasts(b.ctx.a, { data, now: at });
    expect(list.current.map((x) => x.id)).toEqual([second.broadcast.id]);
    expect(list.recent.map((x) => x.id)).toEqual([first.broadcast.id]);
    const later = await listExpressBroadcasts(b.ctx.a, { data, now: new Date(at.getTime() + 2 * HOUR) });
    expect(later.current).toHaveLength(0);
    expect(later.recent).toHaveLength(2);
  });
});
