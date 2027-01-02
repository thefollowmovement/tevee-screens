// QA T14k — « Rafraîchir la capture » face à une vieille demande active
// (worker arrêté plus de 7 jours). Cas limites non couverts par le
// développeur : bornes exactes, changement d'heure, bail nul / attente datée,
// autres types de tâches, autres clients, ancien client après réattribution,
// admin dans l'espace (audit), clics simultanés, worker et clic qui
// abandonnent en même temps, worker qui reprend la vieille tâche au même
// moment ; puis parcours complet contre le Xibo simulé.
import { and, eq } from "drizzle-orm";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { createDataAccess, NotFoundError, type AccessContext, type DataAccess } from "@/server/auth";
import { auditLog, jobs, screens } from "@/server/db/schema";
import { CAPTURE_TOO_OLD, CAPTURE_TOO_OLD_REPLACED } from "@/server/screens/capture-errors";
import { loadScreensOverview } from "@/server/screens/overview";
import { requestScreenshotOnce } from "@/server/screens/screenshot";
import { maintainScreenshotJobs } from "./alerts";
import { JOB_HANDLERS } from "./jobs/handlers";
import { claimNextJob, runNextJob } from "./jobs/runner";
import { syncScreens } from "./sync";
import { closeSharedDatabase, createBench, type Bench } from "./test-utils";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const ACTIVE = ["pending", "running", "waiting"];

let b: Bench;
let data: DataAccess;
let now: Date;
beforeEach(async () => {
  b = await createBench();
  data = createDataAccess(b.handle.db);
  now = new Date();
});
afterEach(async () => {
  await b?.close();
});
afterAll(closeSharedDatabase);

const insertJob = (values: Partial<typeof jobs.$inferInsert>) =>
  b.handle.db
    .insert(jobs)
    .values({ type: "screenshot", clientId: b.ids.A, createdByRole: "client", payload: { screenId: b.ids.screen1 }, ...values })
    .returning()
    .then((r) => r[0]!);
const jobById = async (id: string) => (await b.handle.db.select().from(jobs).where(eq(jobs.id, id)))[0]!;
const activeCaptures = async (screenId = b.ids.screen1) =>
  (await b.handle.db.select().from(jobs).where(eq(jobs.type, "screenshot"))).filter(
    (j) => ACTIVE.includes(j.status) && j.payload.screenId === screenId,
  );
const auditFor = (jobId: string) =>
  b.handle.db
    .select()
    .from(auditLog)
    .where(and(eq(auditLog.action, "job.update"), eq(auditLog.targetId, jobId)));
const silentLogger = { info: () => undefined, warn: () => undefined, error: () => undefined };

describe("QA T14k — bornes et horloge", () => {
  it("créée il y a exactement 7 jours : bloque encore ; 7 jours + 1 ms : remplacée", async () => {
    const exact = await insertJob({ status: "pending", createdAt: new Date(now.getTime() - 7 * DAY) });
    const r1 = await requestScreenshotOnce(b.ctx.a, b.ids.screen1, data, now);
    expect(r1).toMatchObject({ created: false });
    expect(r1.job.id).toBe(exact.id);
    expect((await jobById(exact.id)).status).toBe("pending");
    // La méthode de garde appliquée seule suit la même borne (stricte, comme l'entretien du worker).
    expect(await data.jobs.abandonStaleScreenshot(b.ctx.a, b.ids.screen1, now)).toBe(0);
    expect((await jobById(exact.id)).status).toBe("pending");

    const r2 = await requestScreenshotOnce(b.ctx.a, b.ids.screen1, data, new Date(now.getTime() + 1));
    expect(r2.created).toBe(true);
    expect(await jobById(exact.id)).toMatchObject({ status: "failed", error: CAPTURE_TOO_OLD_REPLACED });
  });

  it("clic et entretien du worker sont d'accord sur la limite, y compris autour du passage à l'heure d'été (29 mars 2026)", async () => {
    // Demande créée le mercredi 25 mars 2026 à 12:00 (Paris, heure d'hiver = 11:00 UTC).
    const createdAt = new Date("2026-03-25T11:00:00Z");
    // 1er avril 12:00 Paris (heure d'été = 10:00 UTC) : 7 jours « au calendrier » mais 167 h seulement.
    const offsets = [-HOUR, -1, 0, 1, HOUR];
    for (const offset of offsets) {
      await b.handle.db.delete(jobs);
      const at = new Date(createdAt.getTime() + 7 * DAY + offset);
      const viaClick = await insertJob({ status: "pending", createdAt });
      const clicked = await requestScreenshotOnce(b.ctx.a, b.ids.screen1, data, at);
      const clickReplaced = (await jobById(viaClick.id)).status === "failed";
      expect(clicked.created, String(offset)).toBe(clickReplaced);

      await b.handle.db.delete(jobs);
      const viaWorker = await insertJob({ status: "pending", createdAt });
      await maintainScreenshotJobs({ db: b.handle.db, logger: silentLogger, now: () => at });
      const workerExpired = (await jobById(viaWorker.id)).status === "failed";
      expect(clickReplaced, `même règle pour le clic et le worker (décalage ${offset} ms)`).toBe(workerExpired);
      expect(clickReplaced, String(offset)).toBe(offset > 0);
    }
    // Le 1er avril à 12:00 Paris, la demande du 25 mars 12:00 n'a que 167 h : toujours active (7 × 24 h exactes, pas 7 jours calendaires).
    await b.handle.db.delete(jobs);
    await insertJob({ status: "pending", createdAt });
    const parisNoon = new Date("2026-04-01T10:00:00Z");
    expect((await requestScreenshotOnce(b.ctx.a, b.ids.screen1, data, parisNoon)).created).toBe(false);
  });
});

describe("QA T14k — quelles tâches sont abandonnées", () => {
  it("vieille tâche « running » sans bail (runAfter vide) : abandonnée, nouvelle demande", async () => {
    const orphan = await insertJob({ status: "running", runAfter: null, createdAt: new Date(now.getTime() - 9 * DAY) });
    const r = await requestScreenshotOnce(b.ctx.a, b.ids.screen1, data, now);
    expect(r.created).toBe(true);
    expect(await jobById(orphan.id)).toMatchObject({ status: "failed", error: CAPTURE_TOO_OLD_REPLACED });
  });

  it("vieille tâche « waiting » avec revérification prévue plus tard : abandonnée quand même (ce n'est pas un bail)", async () => {
    const waiting = await insertJob({
      status: "waiting",
      runAfter: new Date(now.getTime() + HOUR),
      createdAt: new Date(now.getTime() - 8 * DAY),
    });
    const r = await requestScreenshotOnce(b.ctx.a, b.ids.screen1, data, now);
    expect(r.created).toBe(true);
    expect(await jobById(waiting.id)).toMatchObject({ status: "failed", runAfter: null, finishedAt: now });
  });

  it("vieille tâche « running » dont le bail expire pile maintenant : abandonnée (bail échu)", async () => {
    const leased = await insertJob({ status: "running", runAfter: new Date(now.getTime() - 1), createdAt: new Date(now.getTime() - 8 * DAY) });
    expect((await requestScreenshotOnce(b.ctx.a, b.ids.screen1, data, now)).created).toBe(true);
    expect((await jobById(leased.id)).status).toBe("failed");
  });

  it("vieille tâche « running » au bail encore valide : ni abandonnée, ni doublée, ni auditée", async () => {
    const leased = await insertJob({ status: "running", runAfter: new Date(now.getTime() + 30_000), createdAt: new Date(now.getTime() - 30 * DAY) });
    const r = await requestScreenshotOnce(b.ctx.a, b.ids.screen1, data, now);
    expect(r).toMatchObject({ created: false });
    expect(r.job.id).toBe(leased.id);
    expect(await activeCaptures()).toHaveLength(1);
    expect(await auditFor(leased.id)).toHaveLength(0);
    expect(await data.jobs.abandonStaleScreenshot(b.ctx.a, b.ids.screen1, now)).toBe(0);
  });

  it("le worker reprend la vieille tâche juste avant le clic (bail frais) : le clic ne la casse pas", async () => {
    const stale = await insertJob({ status: "pending", createdAt: new Date(now.getTime() - 8 * DAY) });
    const claimed = await claimNextJob(b.deps);
    expect(claimed?.id).toBe(stale.id);
    const r = await requestScreenshotOnce(b.ctx.a, b.ids.screen1, data, now);
    expect(r).toMatchObject({ created: false });
    expect((await jobById(stale.id)).status).toBe("running");
  });

  it("autres types de tâches actives et anciennes visant le même écran : jamais touchées", async () => {
    const publish = await insertJob({ type: "publish", status: "pending", createdAt: new Date(now.getTime() - 8 * DAY) });
    const stale = await insertJob({ status: "pending", createdAt: new Date(now.getTime() - 8 * DAY) });
    expect(await data.jobs.abandonStaleScreenshot(b.ctx.a, b.ids.screen1, now)).toBe(1);
    expect((await jobById(publish.id)).status).toBe("pending");
    expect((await jobById(stale.id)).status).toBe("failed");
  });

  it("vieille tâche déjà terminée (réussie ou en échec) : pas réécrite, pas d'audit", async () => {
    const done = await insertJob({ status: "succeeded", createdAt: new Date(now.getTime() - 8 * DAY), finishedAt: new Date(now.getTime() - 8 * DAY) });
    const failed = await insertJob({ status: "failed", error: "boum", createdAt: new Date(now.getTime() - 8 * DAY), finishedAt: new Date(now.getTime() - 8 * DAY) });
    expect(await data.jobs.abandonStaleScreenshot(b.ctx.a, b.ids.screen1, now)).toBe(0);
    expect(await jobById(done.id)).toMatchObject({ status: "succeeded" });
    expect(await jobById(failed.id)).toMatchObject({ status: "failed", error: "boum" });
    expect(await auditFor(failed.id)).toHaveLength(0);
  });
});

describe("QA T14k — isolation des clients", () => {
  it("vieille demande d'un autre client sur SON écran : pas touchée quand A rafraîchit le sien", async () => {
    const theirs = await insertJob({
      status: "pending",
      clientId: b.ids.B,
      payload: { screenId: b.ids.screen2 },
      createdAt: new Date(now.getTime() - 8 * DAY),
    });
    expect((await requestScreenshotOnce(b.ctx.a, b.ids.screen1, data, now)).created).toBe(true);
    expect((await jobById(theirs.id)).status).toBe("pending");
    expect(await auditFor(theirs.id)).toHaveLength(0);
  });

  it("client B ne peut pas viser l'écran de A même en connaissant l'identifiant (garde) ; rien d'audité", async () => {
    const stale = await insertJob({ status: "pending", createdAt: new Date(now.getTime() - 8 * DAY) });
    await expect(requestScreenshotOnce(b.ctx.b, b.ids.screen1, data, now)).rejects.toBeInstanceOf(NotFoundError);
    await expect(data.jobs.abandonStaleScreenshot(b.ctx.b, b.ids.screen1, now)).rejects.toBeInstanceOf(NotFoundError);
    expect((await jobById(stale.id)).status).toBe("pending");
    expect(await auditFor(stale.id)).toHaveLength(0);
  });

  it("écran réattribué de A à B : la vieille demande de A reste (B ne la voit pas), B obtient sa propre demande ; A n'accède plus", async () => {
    const oldA = await insertJob({ status: "pending", createdAt: new Date(now.getTime() - 8 * DAY) });
    await b.handle.db.update(screens).set({ clientId: b.ids.B }).where(eq(screens.id, b.ids.screen1));
    const r = await requestScreenshotOnce(b.ctx.b, b.ids.screen1, data, now);
    expect(r.created).toBe(true);
    expect(r.job.clientId).toBe(b.ids.B);
    expect((await jobById(oldA.id)).status).toBe("pending");
    await expect(requestScreenshotOnce(b.ctx.a, b.ids.screen1, data, now)).rejects.toBeInstanceOf(NotFoundError);
    await expect(data.jobs.abandonStaleScreenshot(b.ctx.a, b.ids.screen1, now)).rejects.toBeInstanceOf(NotFoundError);
    expect((await jobById(oldA.id)).status).toBe("pending");
  });

  it("admin dans l'espace de A : vieille demande remplacée ; audit au nom de l'admin, espace A noté ; tâche au nom de A", async () => {
    const stale = await insertJob({ status: "pending", createdAt: new Date(now.getTime() - 8 * DAY) });
    const adminInA: AccessContext = { ...b.ctx.admin, actingAsClientId: b.ids.A };
    const r = await requestScreenshotOnce(adminInA, b.ids.screen1, data, now);
    expect(r.created).toBe(true);
    expect(r.job).toMatchObject({ clientId: b.ids.A, createdByRole: "admin" });
    const rows = await auditFor(stale.id);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ actorUserId: b.ids.admin, actingAsClientId: b.ids.A, clientId: b.ids.A });
  });

  it("admin hors espace (voit tout) : seule la vieille demande du client ACTUEL de l'écran est abandonnée, jamais celle d'un ancien client", async () => {
    const formerB = await insertJob({ status: "pending", clientId: b.ids.B, createdAt: new Date(now.getTime() - 9 * DAY) });
    const currentA = await insertJob({ status: "pending", createdAt: new Date(now.getTime() - 8 * DAY) });
    expect(await data.jobs.abandonStaleScreenshot(b.ctx.admin, b.ids.screen1, now)).toBe(1);
    expect((await jobById(formerB.id)).status).toBe("pending");
    expect((await jobById(currentA.id)).status).toBe("failed");
    expect(await auditFor(formerB.id)).toHaveLength(0);
  });

  it("admin dans l'espace de B : écran de A introuvable, rien n'est modifié", async () => {
    const stale = await insertJob({ status: "pending", createdAt: new Date(now.getTime() - 8 * DAY) });
    const adminInB: AccessContext = { ...b.ctx.admin, actingAsClientId: b.ids.B };
    await expect(requestScreenshotOnce(adminInB, b.ids.screen1, data, now)).rejects.toBeInstanceOf(NotFoundError);
    expect((await jobById(stale.id)).status).toBe("pending");
  });
});

describe("QA T14k — concurrence", () => {
  it("5 clics simultanés après une vieille demande : une seule nouvelle demande active, un seul « créée », un seul audit", async () => {
    for (let round = 0; round < 3; round++) {
      await b.handle.db.delete(jobs);
      await b.handle.db.delete(auditLog);
      const stale = await insertJob({ status: "pending", createdAt: new Date(now.getTime() - 8 * DAY) });
      const results = await Promise.all(Array.from({ length: 5 }, () => requestScreenshotOnce(b.ctx.a, b.ids.screen1, data, now)));
      const active = await activeCaptures();
      expect(active, `tour ${round}`).toHaveLength(1);
      expect(results.filter((r) => r.created), `tour ${round}`).toHaveLength(1);
      expect(new Set(results.map((r) => r.job.id)), `tour ${round}`).toEqual(new Set([active[0]!.id]));
      expect(await jobById(stale.id)).toMatchObject({ status: "failed", error: CAPTURE_TOO_OLD_REPLACED });
      expect(await auditFor(stale.id), `tour ${round}`).toHaveLength(1);
    }
  });

  it("entretien du worker et clic en même temps : la vieille demande échoue une seule fois, une seule nouvelle demande, jamais abandonnée", async () => {
    for (let round = 0; round < 4; round++) {
      await b.handle.db.delete(jobs);
      const stale = await insertJob({ status: "pending", createdAt: new Date(now.getTime() - 8 * DAY) });
      const maintenance = maintainScreenshotJobs({ db: b.handle.db, logger: silentLogger, now: () => now });
      const click = requestScreenshotOnce(b.ctx.a, b.ids.screen1, data, now);
      const [m, r] = round % 2 === 0 ? await Promise.all([maintenance, click]) : (await Promise.all([click, maintenance])).reverse() as [Awaited<typeof maintenance>, Awaited<typeof click>];
      const old = await jobById(stale.id);
      expect(old.status).toBe("failed");
      expect([CAPTURE_TOO_OLD, CAPTURE_TOO_OLD_REPLACED]).toContain(old.error);
      expect(m.expired).toBeLessThanOrEqual(1);
      expect(r.created, `tour ${round}`).toBe(true);
      const active = await activeCaptures();
      expect(active.map((j) => j.id)).toEqual([r.job.id]);
      expect(active[0]!.status).toBe("pending");
    }
  });
});

describe("QA T14k — parcours complet contre le Xibo simulé", () => {
  it("worker arrêté 8 jours, clic : nouvelle demande, seul le worker la traite, capture enregistrée, carte sans échec", async () => {
    await syncScreens(b.deps);
    const stale = await insertJob({ status: "pending", createdAt: new Date(Date.now() - 8 * DAY) });
    const before = (await loadScreensOverview(b.ctx.a, new Date(), { data, offlineAfterMinutes: 10 })).screens.find(
      (s) => s.id === b.ids.screen1,
    )!;
    // Avant le clic : la carte montre une capture « en cours » (la vieille demande).
    expect(before.capture?.kind === "running" || before.capture?.kind === "waiting").toBe(true);

    const r = await requestScreenshotOnce(b.ctx.a, b.ids.screen1, data);
    expect(r.created).toBe(true);
    // Le worker redémarre : il ne reprend PAS la vieille demande (en échec), il traite la nouvelle.
    expect(await runNextJob(b.deps, JOB_HANDLERS)).toBe(true);
    expect(await jobById(r.job.id)).toMatchObject({ status: "succeeded" });
    expect(await jobById(stale.id)).toMatchObject({ status: "failed", error: CAPTURE_TOO_OLD_REPLACED });
    expect(await runNextJob(b.deps, JOB_HANDLERS)).toBe(false);
    const requested = b.mock.requests().filter((q) => q.path === "/api/display/requestscreenshot/1");
    expect(requested).toHaveLength(1);

    const card = (await loadScreensOverview(b.ctx.a, new Date(), { data, offlineAfterMinutes: 10 })).screens.find(
      (s) => s.id === b.ids.screen1,
    )!;
    expect(card.screenshot).not.toBeNull();
    expect(card.capture).toBeNull();
    expect(card.captureFailureId).toBeNull();
    // Un client B ne voit rien de tout ça.
    const cardsB = (await loadScreensOverview(b.ctx.b, new Date(), { data, offlineAfterMinutes: 10 })).screens;
    expect(cardsB.some((s) => s.id === b.ids.screen1)).toBe(false);
  });

  it("lecture de l'image refusée une fois en 401 avec un corps énorme : token renouvelé, capture enregistrée", async () => {
    await syncScreens(b.deps);
    const r = await requestScreenshotOnce(b.ctx.a, b.ids.screen1, data);
    const big = 12 * 1024 * 1024; // plus que la limite des captures (10 Mo)
    b.mock.control({ type: "http", path: "/api/display/screenshot/1", status: 401, body: "x".repeat(big), headers: { "Content-Length": String(big) }, times: 1 });
    const tokensBefore = b.mock.requests().filter((q) => q.path === "/api/authorize/access_token").length;
    await runNextJob(b.deps, JOB_HANDLERS);
    expect(await jobById(r.job.id)).toMatchObject({ status: "succeeded", error: null });
    expect(b.mock.requests().filter((q) => q.path === "/api/authorize/access_token").length).toBe(tokensBefore + 1);
  });

  it("lecture de l'image en 404 avec un corps énorme envoyé par morceaux : jamais « capture trop lourde », texte commerçant sans jargon", async () => {
    await syncScreens(b.deps);
    const r = await requestScreenshotOnce(b.ctx.a, b.ids.screen1, data);
    b.mock.control({ type: "http", path: "/api/display/screenshot/1", status: 404, body: "x".repeat(12 * 1024 * 1024) });
    for (let i = 0; i < 6; i++) await runNextJob(b.deps, JOB_HANDLERS);
    const job = await jobById(r.job.id);
    expect(job.error ?? "").not.toMatch(/trop lourde/);
    if (job.status === "failed") {
      const card = (await loadScreensOverview(b.ctx.a, new Date(), { data, offlineAfterMinutes: 10 })).screens.find(
        (s) => s.id === b.ids.screen1,
      )!;
      expect(card.capture?.kind).toBe("failed");
      expect(card.capture && "note" in card.capture ? card.capture.note : "").not.toMatch(/xibo|http|\b4\d\d\b|api|trop long/i);
    }
  });

  it("vieille demande remplacée, nouvelle demande qui échoue (Xibo en panne) : la carte affiche l'échec de la NOUVELLE demande", async () => {
    await syncScreens(b.deps);
    await insertJob({ status: "pending", createdAt: new Date(Date.now() - 8 * DAY) });
    const r = await requestScreenshotOnce(b.ctx.a, b.ids.screen1, data);
    b.mock.control({ type: "http", path: "/api/display/requestscreenshot/*", status: 500 });
    for (let i = 0; i < 6; i++) await runNextJob(b.deps, JOB_HANDLERS);
    expect((await jobById(r.job.id)).status).toBe("failed");
    const card = (await loadScreensOverview(b.ctx.a, new Date(), { data, offlineAfterMinutes: 10 })).screens.find(
      (s) => s.id === b.ids.screen1,
    )!;
    expect(card.capture?.kind).toBe("failed");
    expect(card.captureFailureId).toBe(r.job.id);
    // Texte commerçant : ni jargon Xibo, ni code HTTP.
    expect(card.capture && "note" in card.capture ? card.capture.note : "").not.toMatch(/xibo|http|\b5\d\d\b|api/i);
  });
});
