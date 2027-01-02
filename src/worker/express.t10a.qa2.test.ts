// Tests QA (T10a, tour 2) : retrait des diffusions « en échec » (une seule
// tâche, sans boucle, réponses Xibo perdues à chaque étape du retrait),
// annulation refusée après l'heure de fin (bornes exactes, horloge par défaut,
// admin, réessai d'un retrait déjà annulé), annulation pendant le lancement
// avec réponse perdue, fin automatique par le cycle du worker autour des
// changements d'heure, isolation entre clients pour le retrait après échec.
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { nextId } from "../../mock-xibo/state";
import {
  createDataAccess,
  EXPRESS_ALREADY_OVER,
  NotFoundError,
  type AccessContext,
  type DataAccess,
} from "@/server/auth";
import { alerts, auditLog, expressBroadcasts, jobs, media, screens } from "@/server/db/schema";
import { EXPRESS_MESSAGES, EXPRESS_PRIORITY, validateExpressEnd } from "@/server/express/rules";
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
const DAY = 24 * HOUR;
const JARGON = /xibo|widget|playlist|layout|http|\b[1-5]\d\d\b|token|displaygroup|schedule|campaignId|api\//i;

const job = async (id: string) => (await b.handle.db.select().from(jobs).where(eq(jobs.id, id)))[0]!;
const jobsOf = async (broadcastId: string) =>
  (await b.handle.db.select().from(jobs).where(eq(jobs.type, "sync_express"))).filter(
    (j) => j.payload.broadcastId === broadcastId,
  );
const row = async (id: string) => (await b.handle.db.select().from(expressBroadcasts).where(eq(expressBroadcasts.id, id)))[0]!;
const expressEvents = () => [...b.mock.state.events.values()].filter((e) => e.isPriority === EXPRESS_PRIORITY);
const layoutsOf = (id: string) => [...b.mock.state.layouts.values()].filter((l) => l.layout === expressLayoutName(id));
/**
 * Événements priorité 10 d'une diffusion : campagnes de ses layouts, mémorisées
 * dès qu'on les a vues (un événement resté après la suppression du layout
 * doit encore être compté).
 */
const seenCampaigns = new Map<string, Set<number>>();
const eventsOfBroadcast = (id: string) => {
  const campaigns = seenCampaigns.get(id) ?? new Set<number>();
  for (const l of layoutsOf(id)) campaigns.add(l.campaignId);
  seenCampaigns.set(id, campaigns);
  return expressEvents().filter((e) => e.campaignId !== null && campaigns.has(e.campaignId));
};
const cancelAudits = async (id: string) =>
  (await b.handle.db.select().from(auditLog).where(eq(auditLog.action, "express.cancel"))).filter((a) => a.targetId === id);

async function runAll(deps: WorkerDeps = b.deps, maxRuns = 30) {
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

/** Comme en production : les tâches de lancement datent du début de la diffusion (horloge de la base). */
async function backdateJobs(broadcastId: string, at: Date) {
  for (const j of await jobsOf(broadcastId)) {
    await b.handle.db.update(jobs).set({ createdAt: at }).where(eq(jobs.id, j.id));
  }
}

/** Client Xibo dont une méthode exécute `hook` juste avant l'appel réel (une fois, au n-ième appel). */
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

/** Le lancement échoue 3 fois ; au 3e essai, l'événement est créé dans Xibo mais la réponse se perd. */
function loseLastScheduleResponse(how: "status" | "network" = "status") {
  b.mock.control({ type: "http", path: "/api/schedule", method: "POST", status: 500, times: 2 });
  b.mock.control(
    how === "network"
      ? { type: "http", path: "/api/schedule", method: "POST", network: true, afterHandler: true, times: 1 }
      : { type: "http", path: "/api/schedule", method: "POST", status: 500, afterHandler: true, times: 1 },
  );
}

describe("diffusion express — QA tour 2", () => {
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

  /** Diffusion « en échec » avec un événement priorité 10 resté dans Xibo (réponse perdue au 3e essai). */
  async function failedWithLostEvent(how: "status" | "network" = "status") {
    loseLastScheduleResponse(how);
    const created = await launch();
    await runAll();
    expect((await job(created.job.id)).status).toBe("failed");
    expect(await row(created.broadcast.id)).toMatchObject({ status: "failed", xiboEventId: null });
    expect(eventsOfBroadcast(created.broadcast.id)).toHaveLength(1);
    expect(layoutsOf(created.broadcast.id)).toHaveLength(1);
    return created;
  }

  describe("demande 1 : diffusion en échec retirée une seule fois de Xibo", () => {
    it("connexion coupée après la création de l'événement au 3e essai : une seule tâche de retrait, plus rien dans Xibo", async () => {
      const { broadcast } = await failedWithLostEvent("network");
      expect(await scheduleExpressCleanups(b.deps)).toBe(1);
      await runAll();
      const cleanup = (await jobsOf(broadcast.id)).find((j) => j.createdByRole === "system")!;
      expect(cleanup.status).toBe("succeeded");
      expect(cleanup.payload[EXPRESS_AFTER_FAILURE_KEY]).toBe(true);
      expect(eventsOfBroadcast(broadcast.id)).toHaveLength(0);
      expect(layoutsOf(broadcast.id)).toHaveLength(0);
      expect(await row(broadcast.id)).toMatchObject({ status: "failed", xiboEventId: null });
    });

    const lostSteps = [
      // T23 : la recherche des layouts passe par le rapport d'utilisation du média (GET /layout les cache).
      { step: "recherche du layout (GET) en panne", fault: { path: "/api/library/usage/layouts/*", method: "GET", status: 503 } },
      { step: "recherche des événements (GET) en panne", fault: { path: "/api/schedule", method: "GET", status: 500 } },
      { step: "retrait de l'événement fait mais réponse perdue", fault: { path: "/api/schedule/*", method: "DELETE", status: 500, afterHandler: true } },
      { step: "retrait de l'événement, connexion coupée avant", fault: { path: "/api/schedule/*", method: "DELETE", network: true } },
      { step: "suppression du layout faite mais réponse perdue", fault: { path: "/api/layout/*", method: "DELETE", status: 500, afterHandler: true } },
      { step: "suppression du layout, délai puis connexion coupée", fault: { path: "/api/layout/*", method: "DELETE", delayMs: 50, network: true, afterHandler: true } },
    ] as const;

    for (const { step, fault } of lostSteps) {
      it(`retrait après échec, ${step} (une fois) : repris, rien ne reste, toujours une seule tâche de retrait`, async () => {
        const { broadcast } = await failedWithLostEvent();
        b.mock.control({ type: "http", times: 1, ...fault });
        expect(await workerCycles(5)).toBe(1);
        const all = await jobsOf(broadcast.id);
        expect(all).toHaveLength(2);
        const cleanup = all.find((j) => j.createdByRole === "system")!;
        expect(cleanup.status).toBe("succeeded");
        expect(cleanup.attempts).toBeLessThanOrEqual(2);
        expect(eventsOfBroadcast(broadcast.id)).toHaveLength(0);
        expect(layoutsOf(broadcast.id)).toHaveLength(0);
        expect(await row(broadcast.id)).toMatchObject({ status: "failed", xiboEventId: null });
      });
    }

    it("collectNow en panne pendant le retrait après échec : retrait réussi quand même", async () => {
      const { broadcast } = await failedWithLostEvent();
      b.mock.control({ type: "http", path: "/api/displaygroup/*", method: "POST", status: 500 });
      expect(await workerCycles(3)).toBe(1);
      expect(eventsOfBroadcast(broadcast.id)).toHaveLength(0);
      expect(layoutsOf(broadcast.id)).toHaveLength(0);
      expect((await row(broadcast.id)).status).toBe("failed");
    });

    it("boucle du worker répétée 10 fois après le retrait : plus aucune tâche ni aucun appel à Xibo pour cette diffusion", async () => {
      const { broadcast } = await failedWithLostEvent();
      expect(await workerCycles(1)).toBe(1);
      const before = b.mock.requests().length;
      expect(await workerCycles(10)).toBe(0);
      expect(b.mock.requests().length).toBe(before);
      expect(await jobsOf(broadcast.id)).toHaveLength(2);
    });

    it("le retrait après échec ne relance jamais la diffusion (fin encore loin) : aucun POST vers Xibo", async () => {
      const { broadcast } = await failedWithLostEvent();
      const before = b.mock.requests().length;
      await workerCycles(2);
      const posts = b.mock
        .requests()
        .slice(before)
        .filter((r) => r.method === "POST" && !r.path.includes("/action/") && !r.path.includes("access_token"));
      expect(posts).toEqual([]);
      expect((await row(broadcast.id)).status).toBe("failed");
    });

    it("retrait après échec lui-même en échec (Xibo en panne 3 fois) : pas recréé en boucle, alertes bornées, message sans jargon", async () => {
      const { broadcast } = await failedWithLostEvent();
      b.mock.control({ type: "http", path: "/api/schedule/*", method: "DELETE", status: 503 });
      expect(await workerCycles(6)).toBe(1);
      const cleanup = (await jobsOf(broadcast.id)).find((j) => j.createdByRole === "system")!;
      expect(cleanup.status).toBe("failed");
      expect(cleanup.error).not.toMatch(JARGON);
      expect(await jobsOf(broadcast.id)).toHaveLength(2);
      const alertCount = (await b.handle.db.select().from(alerts).where(eq(alerts.type, "job_failed"))).length;
      expect(alertCount).toBeLessThanOrEqual(2);
      expect(await workerCycles(3)).toBe(0);
      expect((await b.handle.db.select().from(alerts).where(eq(alerts.type, "job_failed"))).length).toBe(alertCount);
      expect((await row(broadcast.id)).status).toBe("failed");
      // Limite connue (décision T10a) : l'événement reste dans Xibo jusqu'à sa fin ; l'équipe Tevee est alertée.
      await expect(cancelExpressBroadcast(b.ctx.a, broadcast.id, { data })).rejects.toThrow(EXPRESS_ALREADY_OVER);
    });

    it("échec par refus (visuel plus prêt) : la tâche de retrait ne trouve rien, réussit, et n'est créée qu'une fois", async () => {
      const { broadcast, job: j } = await launch();
      await b.handle.db.update(media).set({ xiboMediaId: null }).where(eq(media.id, m1.id));
      await runAll();
      expect((await job(j.id)).error).toBe(EXPRESS_MESSAGES.mediaNotReady);
      expect((await row(broadcast.id)).status).toBe("failed");
      expect(await workerCycles(4)).toBe(1);
      const cleanup = (await jobsOf(broadcast.id)).find((x) => x.createdByRole === "system")!;
      expect(cleanup.status).toBe("succeeded");
      expect(expressEvents()).toHaveLength(0);
      expect(layoutsOf(broadcast.id)).toHaveLength(0);
    });

    it("deux clients en échec en même temps : une tâche de retrait chacun, du bon client, la diffusion saine de A intacte", async () => {
      const s2 = await prepare(b.ids.screen2, b.ids.B, "Comptoir B");
      const mB = await makeMedia("PromoB", b.ids.B);
      const a = await failedWithLostEvent();
      loseLastScheduleResponse();
      const bb = await launch({ ctx: b.ctx.b, mediaId: mB.id, screenIds: [s2.id] });
      await runAll();
      expect((await row(bb.broadcast.id)).status).toBe("failed");
      expect(eventsOfBroadcast(bb.broadcast.id)).toHaveLength(1);
      const healthy = await launch();
      await runAll();
      expect((await row(healthy.broadcast.id)).status).toBe("active");

      expect(await scheduleExpressCleanups(b.deps)).toBe(2);
      for (const x of [a, bb]) {
        const cleanup = (await jobsOf(x.broadcast.id)).find((j) => j.createdByRole === "system")!;
        expect(cleanup.clientId).toBe(x.broadcast.clientId);
      }
      await runAll();
      for (const x of [a, bb]) {
        expect(eventsOfBroadcast(x.broadcast.id)).toHaveLength(0);
        expect(layoutsOf(x.broadcast.id)).toHaveLength(0);
        expect((await row(x.broadcast.id)).status).toBe("failed");
      }
      expect(eventsOfBroadcast(healthy.broadcast.id)).toHaveLength(1);
      expect(expressEvents()).toHaveLength(1);
      expect(await row(healthy.broadcast.id)).toMatchObject({ status: "active" });
      expect((await row(healthy.broadcast.id)).xiboEventId).not.toBeNull();
      expect(await scheduleExpressCleanups(b.deps)).toBe(0);
    });

    it("le client B ne lit ni n'annule la diffusion en échec de A (avant et après le retrait)", async () => {
      const { broadcast } = await failedWithLostEvent();
      await expect(cancelExpressBroadcast(b.ctx.b, broadcast.id, { data })).rejects.toBeInstanceOf(NotFoundError);
      await expect(data.expressBroadcasts.get(b.ctx.b, broadcast.id)).rejects.toBeInstanceOf(NotFoundError);
      await workerCycles(2);
      await expect(cancelExpressBroadcast(b.ctx.b, broadcast.id, { data })).rejects.toBeInstanceOf(NotFoundError);
      await expect(data.expressBroadcasts.listScreens(b.ctx.b, broadcast.id)).rejects.toBeInstanceOf(NotFoundError);
    });
  });

  describe("demande 2 : annulation refusée après l'heure de fin", () => {
    it("bornes exactes : fin − 1 ms acceptée ; fin pile ou fin + 1 ms refusées, sans audit ni tâche", async () => {
      const now = new Date();
      const endsAt = new Date(now.getTime() + 10 * MIN);
      const late = await launch({ now, endsAt });
      await runAll();
      for (const at of [endsAt, new Date(endsAt.getTime() + 1)]) {
        await expect(cancelExpressBroadcast(b.ctx.a, late.broadcast.id, { data, now: at })).rejects.toThrow(EXPRESS_ALREADY_OVER);
      }
      expect(await cancelAudits(late.broadcast.id)).toHaveLength(0);
      expect(await jobsOf(late.broadcast.id)).toHaveLength(1);
      expect((await row(late.broadcast.id)).status).toBe("active");

      const ok = await launch({ now, endsAt });
      await runAll();
      const { broadcast } = await cancelExpressBroadcast(b.ctx.a, ok.broadcast.id, { data, now: new Date(endsAt.getTime() - 1) });
      expect(broadcast.status).toBe("cancelled");
    });

    it("horloge par défaut (sans `now`) : une diffusion dont la fin réelle est passée est refusée", async () => {
      const real = new Date();
      const { broadcast } = await launch({ now: new Date(real.getTime() - 10 * MIN), endsAt: new Date(real.getTime() - 1000) });
      b.shift(0);
      await expect(cancelExpressBroadcast(b.ctx.a, broadcast.id, { data })).rejects.toThrow(EXPRESS_ALREADY_OVER);
      expect((await row(broadcast.id)).status).toBe("pending");
    });

    it("admin global et admin « dans l'espace » du client : refusés aussi après la fin", async () => {
      const now = new Date();
      const endsAt = new Date(now.getTime() + 10 * MIN);
      const { broadcast } = await launch({ now, endsAt });
      await runAll();
      const after = new Date(endsAt.getTime() + MIN);
      const acting: AccessContext = { userId: b.ids.admin, role: "admin", clientId: null, actingAsClientId: b.ids.A };
      await expect(cancelExpressBroadcast(b.ctx.admin, broadcast.id, { data, now: after })).rejects.toThrow(EXPRESS_ALREADY_OVER);
      await expect(cancelExpressBroadcast(acting, broadcast.id, { data, now: after })).rejects.toThrow(EXPRESS_ALREADY_OVER);
      expect((await row(broadcast.id)).status).toBe("active");
    });

    it("le client B reçoit « introuvable » (pas « déjà terminée ») sur la diffusion finie de A", async () => {
      const now = new Date();
      const endsAt = new Date(now.getTime() + 10 * MIN);
      const { broadcast } = await launch({ now, endsAt });
      await runAll();
      await expect(
        cancelExpressBroadcast(b.ctx.b, broadcast.id, { data, now: new Date(endsAt.getTime() + MIN) }),
      ).rejects.toBeInstanceOf(NotFoundError);
    });

    it("réessai du retrait d'une diffusion déjà annulée (encore dans Xibo) après sa fin : accepté, retrait fait, reste « annulée »", async () => {
      const now = new Date();
      const endsAt = new Date(now.getTime() + 10 * MIN);
      const { broadcast } = await launch({ now, endsAt });
      await runAll();
      expect(eventsOfBroadcast(broadcast.id)).toHaveLength(1);
      b.mock.control({ type: "http", path: "/api/schedule/*", method: "DELETE", status: 503 });
      const first = await cancelExpressBroadcast(b.ctx.a, broadcast.id, { data, now: new Date(endsAt.getTime() - MIN) });
      await runAll();
      expect((await job(first.job.id)).status).toBe("failed");
      expect((await row(broadcast.id)).xiboEventId).not.toBeNull();
      b.mock.clearFaults();
      const retry = await cancelExpressBroadcast(b.ctx.a, broadcast.id, { data, now: new Date(endsAt.getTime() + HOUR) });
      expect(retry.job.id).not.toBe(first.job.id);
      await runAll();
      expect(await row(broadcast.id)).toMatchObject({ status: "cancelled", xiboEventId: null });
      expect(eventsOfBroadcast(broadcast.id)).toHaveLength(0);
      expect(expressEvents()).toHaveLength(0);
      expect(layoutsOf(broadcast.id)).toHaveLength(0);
      // Retrait fait : une nouvelle annulation est refusée.
      await expect(
        cancelExpressBroadcast(b.ctx.a, broadcast.id, { data, now: new Date(endsAt.getTime() + HOUR) }),
      ).rejects.toThrow(EXPRESS_ALREADY_OVER);
    });

    it("diffusion « en échec » ou « terminée » : jamais annulable, même avant l'heure de fin", async () => {
      const failed = await failedWithLostEvent();
      await expect(cancelExpressBroadcast(b.ctx.a, failed.broadcast.id, { data })).rejects.toThrow(EXPRESS_ALREADY_OVER);
      const ended = await launch();
      await runAll();
      await b.handle.db.update(expressBroadcasts).set({ status: "ended" }).where(eq(expressBroadcasts.id, ended.broadcast.id));
      await expect(cancelExpressBroadcast(b.ctx.a, ended.broadcast.id, { data })).rejects.toThrow(EXPRESS_ALREADY_OVER);
    });
  });

  describe("annulation pendant le lancement, réponse Xibo perdue", () => {
    // Cas trouvé en QA tour 2 (même famille que la demande 1, mais statut « annulée ») :
    // le commerçant annule pendant le 3e et dernier essai du lancement ; l'événement
    // priorité 10 est créé mais sa réponse se perd. La tâche échoue, la diffusion est
    // « annulée » avec `xibo_event_id` vide. Attendu (tour 3) : le cycle du worker crée
    // une tâche de retrait après échec (`afterFailure`) qui retire l'événement.
    it("annulation pendant le dernier essai, réponse du POST perdue : l'événement finit retiré de Xibo", async () => {
      loseLastScheduleResponse();
      const { broadcast, job: j } = await launch();
      await runNextJob(b.deps, JOB_HANDLERS);
      await runNextJob(b.deps, JOB_HANDLERS);
      expect((await job(j.id)).attempts).toBe(2);
      const deps = xiboHookBefore("createScheduleEvent", async () => {
        await cancelExpressBroadcast(b.ctx.a, broadcast.id, { data });
      });
      await runAll(deps);
      expect((await job(j.id)).status).toBe("failed");
      expect((await row(broadcast.id)).status).toBe("cancelled");
      await workerCycles(5);
      const stillThere = eventsOfBroadcast(broadcast.id).length;
      if (stillThere > 0) {
        // Au moins, le commerçant doit pouvoir redemander l'arrêt.
        await cancelExpressBroadcast(b.ctx.a, broadcast.id, { data });
        await runAll();
      }
      expect(eventsOfBroadcast(broadcast.id)).toHaveLength(0);
    });

    // Même cause, scénario plus probable : réponse du POST perdue au 1er essai, le commerçant
    // annule pendant l'attente du nouvel essai, puis Xibo reste indisponible pendant les deux
    // essais suivants (le retrait). Tâche « en échec », diffusion « annulée » sans événement
    // enregistré : une fois Xibo revenu, la tâche de retrait après échec le retire.
    it("réponse perdue au 1er essai, annulation, retrait en échec (Xibo indisponible 2 fois) : l'événement finit retiré", async () => {
      b.mock.control({ type: "http", path: "/api/schedule", method: "POST", status: 500, afterHandler: true, times: 1 });
      const { broadcast, job: j } = await launch();
      await runNextJob(b.deps, JOB_HANDLERS);
      expect(eventsOfBroadcast(broadcast.id)).toHaveLength(1);
      expect((await row(broadcast.id)).xiboEventId).toBeNull();
      await cancelExpressBroadcast(b.ctx.a, broadcast.id, { data });
      // T23 : la recherche des layouts passe par le rapport d'utilisation du média (GET /layout les cache).
      b.mock.control({ type: "http", path: "/api/library/usage/layouts/*", method: "GET", status: 503, times: 2 });
      await runAll();
      expect((await job(j.id)).status).toBe("failed");
      expect(await row(broadcast.id)).toMatchObject({ status: "cancelled", xiboEventId: null });
      // Xibo est revenu : le worker tourne encore plusieurs fois.
      await workerCycles(5);
      if (eventsOfBroadcast(broadcast.id).length > 0) {
        await cancelExpressBroadcast(b.ctx.a, broadcast.id, { data });
        await runAll();
      }
      expect(eventsOfBroadcast(broadcast.id)).toHaveLength(0);
    });

    /** Réponse du POST perdue au 1er essai, annulation, retrait en échec : « annulée », événement resté. */
    async function cancelledWithLostEvent() {
      b.mock.control({ type: "http", path: "/api/schedule", method: "POST", status: 500, afterHandler: true, times: 1 });
      const created = await launch();
      await runNextJob(b.deps, JOB_HANDLERS);
      await cancelExpressBroadcast(b.ctx.a, created.broadcast.id, { data });
      // T23 : la recherche des layouts passe par le rapport d'utilisation du média (GET /layout les cache).
      b.mock.control({ type: "http", path: "/api/library/usage/layouts/*", method: "GET", status: 503, times: 2 });
      await runAll();
      expect((await job(created.job.id)).status).toBe("failed");
      expect(await row(created.broadcast.id)).toMatchObject({ status: "cancelled", xiboEventId: null });
      expect(eventsOfBroadcast(created.broadcast.id)).toHaveLength(1);
      return created;
    }

    it("annulée après un lancement en échec : une seule tâche de retrait (système, client de la diffusion), puis plus rien sur plusieurs cycles", async () => {
      const { broadcast } = await cancelledWithLostEvent();
      expect(await scheduleExpressCleanups(b.deps)).toBe(1);
      await runAll();
      const cleanup = (await jobsOf(broadcast.id)).find((j) => j.createdByRole === "system")!;
      expect(cleanup.status).toBe("succeeded");
      expect(cleanup.clientId).toBe(broadcast.clientId);
      expect(cleanup.payload[EXPRESS_AFTER_FAILURE_KEY]).toBe(true);
      expect(eventsOfBroadcast(broadcast.id)).toHaveLength(0);
      expect(layoutsOf(broadcast.id)).toHaveLength(0);
      expect(await row(broadcast.id)).toMatchObject({ status: "cancelled", xiboEventId: null });
      expect(await workerCycles(5)).toBe(0);
      expect(await jobsOf(broadcast.id)).toHaveLength(2);
    });

    it("annulée après un lancement en échec, retrait après échec en échec lui aussi : pas de seconde tâche", async () => {
      const { broadcast } = await cancelledWithLostEvent();
      // T23 : la recherche des layouts passe par le rapport d'utilisation du média (GET /layout les cache).
      b.mock.control({ type: "http", path: "/api/library/usage/layouts/*", method: "GET", status: 503, times: 3 });
      expect(await workerCycles(5)).toBe(1);
      const cleanup = (await jobsOf(broadcast.id)).find((j) => j.createdByRole === "system")!;
      expect(cleanup.status).toBe("failed");
      expect(cleanup.payload[EXPRESS_AFTER_FAILURE_KEY]).toBe(true);
      expect(await workerCycles(3)).toBe(0);
      expect(await jobsOf(broadcast.id)).toHaveLength(2);
      expect((await row(broadcast.id)).status).toBe("cancelled");
    });

    it("annulée dont le retrait a réussi du premier coup : jamais reprise par le cycle", async () => {
      const { broadcast } = await launch();
      await runAll();
      await cancelExpressBroadcast(b.ctx.a, broadcast.id, { data });
      await runAll();
      expect(await row(broadcast.id)).toMatchObject({ status: "cancelled", xiboEventId: null });
      expect(await workerCycles(3)).toBe(0);
    });

    it("annulation pendant un essai intermédiaire (réponse perdue au 2e) : le 3e essai retire l'événement retrouvé", async () => {
      b.mock.control({ type: "http", path: "/api/schedule", method: "POST", status: 500, times: 1 });
      b.mock.control({ type: "http", path: "/api/schedule", method: "POST", status: 500, afterHandler: true, times: 1 });
      const { broadcast, job: j } = await launch();
      await runNextJob(b.deps, JOB_HANDLERS);
      const deps = xiboHookBefore("createScheduleEvent", async () => {
        await cancelExpressBroadcast(b.ctx.a, broadcast.id, { data });
      });
      await runNextJob(deps, JOB_HANDLERS);
      expect(eventsOfBroadcast(broadcast.id)).toHaveLength(1);
      await runAll();
      expect((await job(j.id)).status).toBe("succeeded");
      expect(await row(broadcast.id)).toMatchObject({ status: "cancelled", xiboEventId: null });
      expect(eventsOfBroadcast(broadcast.id)).toHaveLength(0);
      expect(layoutsOf(broadcast.id)).toHaveLength(0);
    });
  });

  describe("fin automatique par le cycle du worker, changements d'heure", () => {
    /** Lancée à `start`, tâche datée du début ; renvoie la diffusion « en cours ». */
    async function liveFrom(start: Date, endsAt: Date) {
      const created = await launch({ now: start, endsAt });
      await runAll();
      expect((await row(created.broadcast.id)).status).toBe("active");
      await backdateJobs(created.broadcast.id, start);
      return created.broadcast;
    }

    async function expectEndsExactlyAt(id: string, endsAt: Date) {
      clockAt(new Date(endsAt.getTime() - 1000));
      expect(await scheduleExpressCleanups(b.deps)).toBe(0);
      expect((await row(id)).status).toBe("active");
      clockAt(endsAt);
      expect(await scheduleExpressCleanups(b.deps)).toBe(1);
      await runAll();
      expect(await row(id)).toMatchObject({ status: "ended", xiboEventId: null });
      expect(eventsOfBroadcast(id)).toHaveLength(0);
      expect(layoutsOf(id)).toHaveLength(0);
      expect(await scheduleExpressCleanups(b.deps)).toBe(0);
    }

    it("29/03/2026 : de 01:50 (hiver) à 03:10 (été) = 20 min réelles ; fin par le cycle à l'instant exact", async () => {
      const start = new Date("2026-03-29T00:50:00Z");
      const endsAt = new Date("2026-03-29T01:10:00Z");
      const id = (await liveFrom(start, endsAt)).id;
      expect(eventsOfBroadcast(id)[0]).toMatchObject({ fromDt: "2026-03-29 01:50:00", toDt: "2026-03-29 03:10:00" });
      await expectEndsExactlyAt(id, endsAt);
    });

    it("25/10/2026 : de 02:40 (été) à 02:20 (hiver) = 40 min réelles ; début envoyé 2 h plus tôt, fin par le cycle à l'instant exact", async () => {
      const start = new Date("2026-10-25T00:40:00Z");
      const endsAt = new Date("2026-10-25T01:20:00Z");
      const id = (await liveFrom(start, endsAt)).id;
      expect(eventsOfBroadcast(id)[0]).toMatchObject({ fromDt: "2026-10-25 00:40:00", toDt: "2026-10-25 02:20:00" });
      await expectEndsExactlyAt(id, endsAt);
    });

    it("fin à minuit pile (heure de Paris) la veille du changement d'heure : envoyée « 00:00:00 » du lendemain", async () => {
      const start = new Date("2026-03-28T22:00:00Z"); // 23:00 d'hiver le 28/03
      const endsAt = new Date("2026-03-28T23:00:00Z"); // 00:00 le 29/03
      const id = (await liveFrom(start, endsAt)).id;
      expect(eventsOfBroadcast(id)[0]).toMatchObject({ fromDt: "2026-03-28 23:00:00", toDt: "2026-03-29 00:00:00" });
      await expectEndsExactlyAt(id, endsAt);
    });

    it("7 jours sur le changement d'heure d'octobre : la borne est une durée réelle (même heure murale + 7 j = 7 j + 1 h refusé)", () => {
      const now = new Date("2026-10-20T10:00:00Z"); // 12:00 d'été
      expect(validateExpressEnd(new Date(now.getTime() + 7 * DAY), now)).toBeNull(); // 27/10 11:00 d'hiver
      // 27/10 12:00 d'hiver (même heure murale) = 7 j + 1 h réels : refusé. L'interface (T10b) doit borner son sélecteur en conséquence.
      expect(validateExpressEnd(new Date("2026-10-27T11:00:00Z"), now)).not.toBeNull();
    });

    it("annulation pendant le changement d'heure d'octobre (heure répétée) : refusée seulement après l'instant réel de fin", async () => {
      const start = new Date("2026-10-25T00:10:00Z"); // 02:10 d'été
      const endsAt = new Date("2026-10-25T00:50:00Z"); // 02:50 d'été
      const id = (await liveFrom(start, endsAt)).id;
      // 02:30 d'hiver (après la fin réelle) : même heure murale que 02:30 d'été (avant la fin).
      await expect(cancelExpressBroadcast(b.ctx.a, id, { data, now: new Date("2026-10-25T01:30:00Z") })).rejects.toThrow(EXPRESS_ALREADY_OVER);
      const { broadcast } = await cancelExpressBroadcast(b.ctx.a, id, { data, now: new Date("2026-10-25T00:30:00Z") });
      expect(broadcast.status).toBe("cancelled");
      await runAll();
      expect(await row(id)).toMatchObject({ status: "cancelled", xiboEventId: null });
    });
  });
});
