// Tests QA (T10a, tour 3) : diffusion « annulée » pendant un lancement dont la
// réponse Xibo s'est perdue, puis retrait en échec. Vérifie la tâche unique de
// retrait après échec (`afterFailure`) pour les annulées : variantes du
// scénario (annulation pendant le 3e essai, connexion coupée, refus 4xx),
// Xibo qui revient après plusieurs cycles, pas de boucle ni de doublon
// (retrait qui échoue encore, boucle répétée, cycles simultanés), annulées
// réussies jamais reprises, deux clients en parallèle et isolation.
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { nextId } from "../../mock-xibo/state";
import {
  createDataAccess,
  EXPRESS_ALREADY_OVER,
  EXPRESS_SYNC_REQUESTS_KEY,
  NotFoundError,
  type AccessContext,
  type DataAccess,
} from "@/server/auth";
import { alerts, expressBroadcasts, jobs, media, screens } from "@/server/db/schema";
import { EXPRESS_PRIORITY } from "@/server/express/rules";
import { cancelExpressBroadcast, createExpressBroadcast } from "@/server/express/service";
import { assignScreen } from "@/server/screens/assignment";
import type { XiboClient } from "@/server/xibo";
import type { WorkerDeps } from "./deps";
import { EXPRESS_AFTER_FAILURE_KEY, expressLayoutName, scheduleExpressCleanups } from "./jobs/express";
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
const JARGON = /xibo|widget|playlist|layout|http|\b[1-5]\d\d\b|token|displaygroup|schedule|campaignId|api\//i;

const job = async (id: string) => (await b.handle.db.select().from(jobs).where(eq(jobs.id, id)))[0]!;
const jobsOf = async (broadcastId: string) =>
  (await b.handle.db.select().from(jobs).where(eq(jobs.type, "sync_express"))).filter(
    (j) => j.payload.broadcastId === broadcastId,
  );
const row = async (id: string) => (await b.handle.db.select().from(expressBroadcasts).where(eq(expressBroadcasts.id, id)))[0]!;
const expressEvents = () => [...b.mock.state.events.values()].filter((e) => e.isPriority === EXPRESS_PRIORITY);
const layoutsOf = (id: string) => [...b.mock.state.layouts.values()].filter((l) => l.layout === expressLayoutName(id));
const seenCampaigns = new Map<string, Set<number>>();
const eventsOfBroadcast = (id: string) => {
  const campaigns = seenCampaigns.get(id) ?? new Set<number>();
  for (const l of layoutsOf(id)) campaigns.add(l.campaignId);
  seenCampaigns.set(id, campaigns);
  return expressEvents().filter((e) => e.campaignId !== null && campaigns.has(e.campaignId));
};
const jobFailedAlerts = async () => (await b.handle.db.select().from(alerts).where(eq(alerts.type, "job_failed"))).length;

async function runAll(deps: WorkerDeps = b.deps, maxRuns = 40) {
  for (let i = 0; i < maxRuns; i++) if (!(await runNextJob(deps, JOB_HANDLERS))) return;
}

/** Comme la boucle du worker : cycle de nettoyage puis exécution des tâches, plusieurs fois. */
async function workerCycles(times: number): Promise<number> {
  let created = 0;
  for (let i = 0; i < times; i++) {
    created += await scheduleExpressCleanups(b.deps);
    await runAll();
  }
  return created;
}

async function prepare(screenId: string, clientId: string, name: string) {
  await b.handle.db.update(screens).set({ clientId: null }).where(eq(screens.id, screenId));
  const { job: j } = await assignScreen(b.ctx.admin, screenId, clientId, name, { data, storageDir: b.deps.config.storageDir });
  await runAll();
  expect((await job(j.id)).status).toBe("succeeded");
  return (await b.handle.db.select().from(screens).where(eq(screens.id, screenId)))[0]!;
}

async function makeMedia(name: string, clientId = b.ids.A) {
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

/** Client Xibo dont une méthode exécute `hook` juste avant l'appel réel (une seule fois). */
function xiboHookBefore(method: keyof XiboClient, hook: () => Promise<void>): WorkerDeps {
  let done = false;
  const real = b.deps.xibo;
  const proxy = new Proxy(real, {
    get(target, prop) {
      const value = Reflect.get(target, prop, target) as unknown;
      if (typeof value !== "function") return value;
      if (prop !== method) return (value as (...a: unknown[]) => unknown).bind(target);
      return async (...args: unknown[]) => {
        if (!done) {
          done = true;
          await hook();
        }
        return (value as (...a: unknown[]) => Promise<unknown>).apply(target, args);
      };
    },
  });
  return { ...b.deps, xibo: proxy };
}

describe("diffusion express — QA tour 3 (annulée pendant un lancement en échec)", () => {
  let s1: typeof screens.$inferSelect;
  let m1: typeof media.$inferSelect;
  beforeEach(async () => {
    s1 = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    m1 = await makeMedia("Promo");
  });

  async function launch(
    opts: { now?: Date; endsAt?: Date; screenIds?: string[]; mediaId?: string; ctx?: AccessContext } = {},
  ) {
    const now = opts.now ?? new Date();
    clockAt(now);
    return createExpressBroadcast(
      opts.ctx ?? b.ctx.a,
      {
        mediaId: opts.mediaId ?? m1.id,
        screenIds: opts.screenIds ?? [s1.id],
        endsAt: opts.endsAt ?? new Date(now.getTime() + HOUR),
      },
      { data, now },
    );
  }

  /**
   * Réponse du POST perdue au 1er essai, annulation pendant l'attente, retrait
   * impossible aux 2 essais restants : « annulée », `xibo_event_id` vide,
   * événement priorité 10 resté dans Xibo.
   */
  async function cancelledWithLostEvent(opts: { ctx?: AccessContext; mediaId?: string; screenIds?: string[] } = {}) {
    const ctx = opts.ctx ?? b.ctx.a;
    b.mock.control({ type: "http", path: "/api/schedule", method: "POST", status: 500, afterHandler: true, times: 1 });
    const created = await launch({ ctx, mediaId: opts.mediaId, screenIds: opts.screenIds });
    await runNextJob(b.deps, JOB_HANDLERS);
    await cancelExpressBroadcast(ctx, created.broadcast.id, { data });
    // T23 : la recherche des layouts passe par le rapport d'utilisation du média (GET /layout les cache).
    b.mock.control({ type: "http", path: "/api/library/usage/layouts/*", method: "GET", status: 503, times: 2 });
    await runAll();
    expect((await job(created.job.id)).status).toBe("failed");
    expect(await row(created.broadcast.id)).toMatchObject({ status: "cancelled", xiboEventId: null });
    expect(eventsOfBroadcast(created.broadcast.id)).toHaveLength(1);
    return created;
  }

  describe("variantes du scénario corrigé", () => {
    for (const how of ["status", "network"] as const) {
      it(`annulation pendant le 3e essai, réponse du POST perdue (${how === "status" ? "erreur 500" : "connexion coupée"}) : retiré par le cycle seul, une seule tâche de plus, statut « annulée »`, async () => {
        b.mock.control({ type: "http", path: "/api/schedule", method: "POST", status: 500, times: 2 });
        b.mock.control(
          how === "network"
            ? { type: "http", path: "/api/schedule", method: "POST", network: true, afterHandler: true, times: 1 }
            : { type: "http", path: "/api/schedule", method: "POST", status: 500, afterHandler: true, times: 1 },
        );
        const { broadcast, job: j } = await launch();
        await runNextJob(b.deps, JOB_HANDLERS);
        await runNextJob(b.deps, JOB_HANDLERS);
        expect((await job(j.id)).attempts).toBe(2);
        const deps = xiboHookBefore("createScheduleEvent", async () => {
          await cancelExpressBroadcast(b.ctx.a, broadcast.id, { data });
        });
        await runAll(deps);
        expect((await job(j.id)).status).toBe("failed");
        expect(await row(broadcast.id)).toMatchObject({ status: "cancelled", xiboEventId: null });
        expect(eventsOfBroadcast(broadcast.id)).toHaveLength(1);
        // Sans aucune action du commerçant : le cycle suffit.
        expect(await workerCycles(5)).toBe(1);
        expect(eventsOfBroadcast(broadcast.id)).toHaveLength(0);
        expect(expressEvents()).toHaveLength(0);
        expect(layoutsOf(broadcast.id)).toHaveLength(0);
        const all = await jobsOf(broadcast.id);
        expect(all).toHaveLength(2);
        const cleanup = all.find((x) => x.id !== j.id)!;
        expect(cleanup).toMatchObject({ status: "succeeded", createdByRole: "system", clientId: b.ids.A });
        expect(cleanup.payload[EXPRESS_AFTER_FAILURE_KEY]).toBe(true);
        expect(await row(broadcast.id)).toMatchObject({ status: "cancelled", xiboEventId: null });
        // Retrait fait : nouvelle annulation refusée, rien de plus aux cycles suivants.
        await expect(cancelExpressBroadcast(b.ctx.a, broadcast.id, { data })).rejects.toThrow(EXPRESS_ALREADY_OVER);
        expect(await workerCycles(5)).toBe(0);
      });
    }

    it("annulation juste avant un POST refusé (4xx, échec immédiat) : le layout resté dans Xibo est retiré par la tâche après échec", async () => {
      const { broadcast, job: j } = await launch();
      b.mock.control({ type: "http", path: "/api/schedule", method: "POST", status: 422, times: 1 });
      const deps = xiboHookBefore("createScheduleEvent", async () => {
        await cancelExpressBroadcast(b.ctx.a, broadcast.id, { data });
      });
      await runAll(deps);
      expect((await job(j.id)).status).toBe("failed");
      expect((await job(j.id)).error).not.toMatch(JARGON);
      expect(await row(broadcast.id)).toMatchObject({ status: "cancelled", xiboEventId: null });
      expect(layoutsOf(broadcast.id)).toHaveLength(1);
      expect(await workerCycles(4)).toBe(1);
      expect(layoutsOf(broadcast.id)).toHaveLength(0);
      expect(expressEvents()).toHaveLength(0);
      expect((await row(broadcast.id)).status).toBe("cancelled");
    });

    it("le retrait après échec d'une annulée ne relance jamais la diffusion : aucun POST de création vers Xibo", async () => {
      const { broadcast } = await cancelledWithLostEvent();
      const before = b.mock.requests().length;
      await workerCycles(3);
      const posts = b.mock
        .requests()
        .slice(before)
        .filter((r) => r.method === "POST" && !r.path.includes("/action/") && !r.path.includes("access_token"));
      expect(posts).toEqual([]);
      expect(eventsOfBroadcast(broadcast.id)).toHaveLength(0);
    });

    it("fin de la diffusion passée avant le retrait après échec : retirée quand même, reste « annulée » (pas « terminée »)", async () => {
      const { broadcast } = await cancelledWithLostEvent();
      clockAt(new Date(broadcast.endsAt.getTime() + 5 * MIN));
      expect(await workerCycles(3)).toBe(1);
      expect(eventsOfBroadcast(broadcast.id)).toHaveLength(0);
      expect(layoutsOf(broadcast.id)).toHaveLength(0);
      expect(await row(broadcast.id)).toMatchObject({ status: "cancelled", xiboEventId: null });
      expect(await workerCycles(3)).toBe(0);
    });

    it("jeton Xibo expiré au moment du retrait après échec : renouvelé, retrait fait", async () => {
      const { broadcast } = await cancelledWithLostEvent();
      b.mock.control({ type: "expireTokens" });
      expect(await workerCycles(2)).toBe(1);
      expect(eventsOfBroadcast(broadcast.id)).toHaveLength(0);
      expect(layoutsOf(broadcast.id)).toHaveLength(0);
    });
  });

  describe("Xibo qui revient, pas de boucle ni de doublon", () => {
    it("Xibo indisponible pendant 2 essais du retrait après échec, cycles entre deux : aucune tâche en double, retiré au 3e essai", async () => {
      const { broadcast } = await cancelledWithLostEvent();
      // T23 : la recherche des layouts passe par le rapport d'utilisation du média (GET /layout les cache).
      b.mock.control({ type: "http", path: "/api/library/usage/layouts/*", method: "GET", status: 503, times: 2 });
      expect(await scheduleExpressCleanups(b.deps)).toBe(1);
      for (let attempt = 1; attempt <= 2; attempt++) {
        expect(await runNextJob(b.deps, JOB_HANDLERS)).toBeTruthy();
        // La tâche attend son prochain essai : plusieurs cycles n'en créent pas d'autre.
        for (let i = 0; i < 3; i++) expect(await scheduleExpressCleanups(b.deps)).toBe(0);
        expect(eventsOfBroadcast(broadcast.id)).toHaveLength(1);
      }
      await runAll();
      const cleanup = (await jobsOf(broadcast.id)).find((x) => x.createdByRole === "system")!;
      // `attempts` compte les essais en échec : 2 échecs puis la réussite.
      expect(cleanup).toMatchObject({ status: "succeeded", attempts: 2 });
      expect(eventsOfBroadcast(broadcast.id)).toHaveLength(0);
      expect(layoutsOf(broadcast.id)).toHaveLength(0);
      expect(await jobsOf(broadcast.id)).toHaveLength(2);
      expect(await workerCycles(5)).toBe(0);
    });

    it("Xibo de retour seulement après plusieurs cycles : la tâche après échec est créée dès le premier cycle, et seulement une fois", async () => {
      const { broadcast } = await cancelledWithLostEvent();
      // Xibo en panne longtemps : la tâche de retrait échoue définitivement.
      const alertsBefore = await jobFailedAlerts();
      // T23 : la recherche des layouts passe par le rapport d'utilisation du média (GET /layout les cache).
      b.mock.control({ type: "http", path: "/api/library/usage/layouts/*", method: "GET", status: 503 });
      expect(await workerCycles(4)).toBe(1);
      const alertsAfter = await jobFailedAlerts();
      // L'équipe Tevee est alertée de l'échec du retrait.
      expect(alertsAfter).toBeGreaterThan(alertsBefore);
      b.mock.clearFaults();
      // Xibo revient : plus rien n'est recréé automatiquement (limite documentée : alerte, l'équipe relance).
      const before = b.mock.requests().length;
      expect(await workerCycles(10)).toBe(0);
      expect(b.mock.requests().length).toBe(before);
      expect(await jobsOf(broadcast.id)).toHaveLength(2);
      expect(await jobFailedAlerts()).toBe(alertsAfter);
      const cleanup = (await jobsOf(broadcast.id)).find((x) => x.createdByRole === "system")!;
      expect(cleanup.status).toBe("failed");
      expect(cleanup.error).not.toMatch(JARGON);
      expect((await row(broadcast.id)).status).toBe("cancelled");
    });

    it("deux cycles de nettoyage simultanés : une seule tâche de retrait après échec", async () => {
      const { broadcast } = await cancelledWithLostEvent();
      const counts = await Promise.all([scheduleExpressCleanups(b.deps), scheduleExpressCleanups(b.deps)]);
      expect(counts[0] + counts[1]).toBe(1);
      expect(await jobsOf(broadcast.id)).toHaveLength(2);
      await runAll();
      expect(eventsOfBroadcast(broadcast.id)).toHaveLength(0);
    });

    it("annulée encore enregistrée dans Xibo dont le retrait a échoué : une tâche de rattrapage, pas de boucle si elle échoue, ré-annulation possible", async () => {
      const { broadcast } = await launch();
      await runAll();
      expect((await row(broadcast.id)).xiboEventId).not.toBeNull();
      b.mock.control({ type: "http", path: "/api/schedule/*", method: "DELETE", status: 503 });
      const first = await cancelExpressBroadcast(b.ctx.a, broadcast.id, { data });
      await runAll();
      expect((await job(first.job.id)).status).toBe("failed");
      // Xibo toujours en panne : une seule tâche système, puis plus rien.
      expect(await workerCycles(3)).toBe(1);
      expect(await workerCycles(5)).toBe(0);
      expect(await jobsOf(broadcast.id)).toHaveLength(3);
      // L'événement est encore enregistré : le commerçant peut redemander l'arrêt.
      b.mock.clearFaults();
      expect((await row(broadcast.id)).xiboEventId).not.toBeNull();
      await cancelExpressBroadcast(b.ctx.a, broadcast.id, { data });
      await runAll();
      expect(await row(broadcast.id)).toMatchObject({ status: "cancelled", xiboEventId: null });
      expect(eventsOfBroadcast(broadcast.id)).toHaveLength(0);
      expect(await workerCycles(5)).toBe(0);
    });
  });

  describe("annulées réussies : jamais reprises", () => {
    it("annulation pendant un lancement qui réussit (sans perte) : une seule tâche en tout, rien aux cycles suivants", async () => {
      const { broadcast, job: j } = await launch();
      const deps = xiboHookBefore("createScheduleEvent", async () => {
        await cancelExpressBroadcast(b.ctx.a, broadcast.id, { data });
      });
      await runAll(deps);
      expect((await job(j.id)).status).toBe("succeeded");
      expect(await row(broadcast.id)).toMatchObject({ status: "cancelled", xiboEventId: null });
      expect(eventsOfBroadcast(broadcast.id)).toHaveLength(0);
      const before = b.mock.requests().length;
      expect(await workerCycles(5)).toBe(0);
      expect(b.mock.requests().length).toBe(before);
      expect(await jobsOf(broadcast.id)).toHaveLength(1);
    });

    it("annulation pendant l'attente entre deux essais (1er essai en panne), retrait réussi : aucune tâche de plus", async () => {
      b.mock.control({ type: "http", path: "/api/schedule", method: "POST", status: 503, times: 1 });
      const { broadcast, job: j } = await launch();
      await runNextJob(b.deps, JOB_HANDLERS);
      expect(await job(j.id)).toMatchObject({ status: "pending", attempts: 1 });
      await cancelExpressBroadcast(b.ctx.a, broadcast.id, { data });
      await runAll();
      expect((await job(j.id)).status).toBe("succeeded");
      expect(await row(broadcast.id)).toMatchObject({ status: "cancelled", xiboEventId: null });
      expect(layoutsOf(broadcast.id)).toHaveLength(0);
      expect(await workerCycles(5)).toBe(0);
      expect(await jobsOf(broadcast.id)).toHaveLength(1);
    });

    it("annulée dont le premier lancement a échoué mais dont la dernière tâche a réussi : jamais reprise", async () => {
      // Tâche ancienne en échec, puis tâche plus récente réussie : seule la dernière compte.
      const { broadcast, job: j } = await launch();
      await runAll();
      await cancelExpressBroadcast(b.ctx.a, broadcast.id, { data });
      await runAll();
      expect((await job(j.id)).status).toBe("succeeded");
      const [old] = await b.handle.db
        .insert(jobs)
        .values({
          type: "sync_express",
          clientId: b.ids.A,
          createdByRole: "client",
          status: "failed",
          payload: { broadcastId: broadcast.id, [EXPRESS_SYNC_REQUESTS_KEY]: 0 },
          createdAt: new Date(Date.now() - HOUR),
        })
        .returning();
      expect(old).toBeDefined();
      expect(await workerCycles(3)).toBe(0);
    });
  });

  describe("deux clients en parallèle, isolation", () => {
    it("A et B annulées pendant un lancement en échec : une tâche chacun, du bon client ; la diffusion saine de A intacte", async () => {
      const s2 = await prepare(b.ids.screen2, b.ids.B, "Comptoir B");
      const mB = await makeMedia("PromoB", b.ids.B);
      const a = await cancelledWithLostEvent();
      const bb = await cancelledWithLostEvent({ ctx: b.ctx.b, mediaId: mB.id, screenIds: [s2.id] });
      const healthy = await launch();
      await runAll();
      expect((await row(healthy.broadcast.id)).status).toBe("active");

      expect(await scheduleExpressCleanups(b.deps)).toBe(2);
      for (const x of [a, bb]) {
        const cleanups = (await jobsOf(x.broadcast.id)).filter((j) => j.createdByRole === "system");
        expect(cleanups).toHaveLength(1);
        expect(cleanups[0]!.clientId).toBe(x.broadcast.clientId);
        expect(cleanups[0]!.payload[EXPRESS_AFTER_FAILURE_KEY]).toBe(true);
      }
      await runAll();
      for (const x of [a, bb]) {
        expect(eventsOfBroadcast(x.broadcast.id)).toHaveLength(0);
        expect(layoutsOf(x.broadcast.id)).toHaveLength(0);
        expect(await row(x.broadcast.id)).toMatchObject({ status: "cancelled", xiboEventId: null });
      }
      expect(eventsOfBroadcast(healthy.broadcast.id)).toHaveLength(1);
      expect(expressEvents()).toHaveLength(1);
      expect(await row(healthy.broadcast.id)).toMatchObject({ status: "active" });
      expect(await workerCycles(4)).toBe(0);
      // B ne voit ni n'annule la diffusion annulée de A (et inversement).
      await expect(data.expressBroadcasts.get(b.ctx.b, a.broadcast.id)).rejects.toBeInstanceOf(NotFoundError);
      await expect(cancelExpressBroadcast(b.ctx.b, a.broadcast.id, { data })).rejects.toBeInstanceOf(NotFoundError);
      await expect(cancelExpressBroadcast(b.ctx.a, bb.broadcast.id, { data })).rejects.toBeInstanceOf(NotFoundError);
    });

    it("tâche en échec d'un autre client visant la diffusion annulée de A : ne déclenche aucun retrait (ni pour A ni pour B)", async () => {
      const { broadcast } = await launch();
      await runAll();
      await cancelExpressBroadcast(b.ctx.a, broadcast.id, { data });
      await runAll();
      expect(await row(broadcast.id)).toMatchObject({ status: "cancelled", xiboEventId: null });
      // Tâche (forgée) du client B, plus récente, en échec, qui vise la diffusion de A.
      await b.handle.db.insert(jobs).values({
        type: "sync_express",
        clientId: b.ids.B,
        createdByRole: "client",
        status: "failed",
        payload: { broadcastId: broadcast.id, [EXPRESS_SYNC_REQUESTS_KEY]: 0 },
        createdAt: new Date(Date.now() + MIN),
      });
      expect(await scheduleExpressCleanups(b.deps)).toBe(0);
    });

    it("tâche après échec forgée pour le client B sur la diffusion de A : n'empêche pas le retrait de A et ne touche à rien", async () => {
      const a = await cancelledWithLostEvent();
      // Une tâche `afterFailure` d'un autre client ne doit pas compter comme « déjà faite » pour A.
      await b.handle.db.insert(jobs).values({
        type: "sync_express",
        clientId: b.ids.B,
        createdByRole: "system",
        status: "succeeded",
        payload: { broadcastId: a.broadcast.id, [EXPRESS_SYNC_REQUESTS_KEY]: 0, [EXPRESS_AFTER_FAILURE_KEY]: true },
      });
      expect(await scheduleExpressCleanups(b.deps)).toBe(1);
      const cleanup = (await jobsOf(a.broadcast.id)).find((j) => j.clientId === b.ids.A && j.createdByRole === "system")!;
      expect(cleanup.payload[EXPRESS_AFTER_FAILURE_KEY]).toBe(true);
      await runAll();
      expect(eventsOfBroadcast(a.broadcast.id)).toHaveLength(0);
      expect(await workerCycles(3)).toBe(0);
    });
  });
});
