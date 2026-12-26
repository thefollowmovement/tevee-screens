// QA T10b1, tour 2 : écritures directes d'une diffusion express fermées à tout
// autre que l'admin global (suppression brute comprise), aucun détour par les
// tâches génériques, isolation A / B de l'arrêt et du message d'échec lu par
// la page, choix du message parmi plusieurs tentatives en échec.
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { expressBroadcasts, jobs } from "@/server/db/schema";
import { expressOverview } from "@/server/express/overview";
import { EXPRESS_MESSAGES } from "@/server/express/rules";
import { makeExpressReady } from "@/test-utils/express-ready";
import {
  AccessDeniedError,
  EXPRESS_AFTER_FAILURE_KEY,
  EXPRESS_RAW_WRITE_DENIED,
  NotFoundError,
  type AccessContext,
} from "./index";
import { snapshotCounts } from "./qa-helpers";
import { createFixture, type Fixture } from "./test-fixtures";

let f: Fixture;
beforeEach(async () => {
  f = await createFixture();
  await makeExpressReady(f.handle.db, { mediaIds: [f.ids.mediaA, f.ids.mediaB], screenIds: [f.ids.screenA, f.ids.screenB] });
}, 30_000);
afterEach(async () => {
  await f?.handle.close();
});

/** Pendant la diffusion `expressA` du jeu de test (20/11/2026, 11:00–12:00 à Paris). */
const during = new Date("2026-11-20T10:30:00Z");
const denied = new AccessDeniedError(EXPRESS_RAW_WRITE_DENIED);

function contexts() {
  const { ids, ctx } = f;
  const adminAsB: AccessContext = { userId: ids.admin, role: "admin", clientId: null, actingAsClientId: ids.B };
  // Contextes de lecture du worker (src/worker/deps.ts, jobAccessContext).
  const workerAsClient: AccessContext = { userId: "worker", role: "client", clientId: ids.A };
  const workerAsAdminInA: AccessContext = { userId: "worker", role: "admin", clientId: null, actingAsClientId: ids.A };
  return { own: [ctx.a, ctx.adminAsA, workerAsClient, workerAsAdminInA], other: [ctx.b, adminAsB] };
}

describe("QA T10b1 tour 2 — suppression brute", () => {
  it("dans tous les états (en attente, en cours, annulée, en échec, terminée) : refusée au client, à l'admin dans l'espace et aux contextes du worker ; rien n'est écrit, pas même l'audit", async () => {
    const { data, ids, ctx, handle } = f;
    const states = [
      { status: "active", xiboEventId: 77 },
      { status: "cancelled", xiboEventId: null },
      { status: "failed", xiboEventId: null },
      { status: "ended", xiboEventId: null },
    ] as const;
    const targets = [ids.expressA];
    for (const s of states) {
      const row = await data.expressBroadcasts.create(ctx.admin, {
        clientId: ids.A,
        mediaId: ids.mediaA,
        screenIds: [ids.screenA],
        startsAt: new Date("2026-11-20T10:00:00Z"),
        endsAt: new Date("2026-11-20T11:00:00Z"),
        ...s,
      });
      targets.push(row.id);
    }
    const before = await snapshotCounts(handle.db);
    const { own, other } = contexts();
    for (const id of targets) {
      for (const c of own) await expect(data.expressBroadcasts.delete(c, id)).rejects.toThrow(denied);
      // Chez un autre client : « introuvable », comme un identifiant inconnu (pas d'indice d'existence).
      for (const c of other) await expect(data.expressBroadcasts.delete(c, id)).rejects.toBeInstanceOf(NotFoundError);
    }
    for (const c of [...own, ...other]) {
      await expect(data.expressBroadcasts.delete(c, "00000000-0000-0000-0000-000000000000")).rejects.toBeInstanceOf(NotFoundError);
      await expect(data.expressBroadcasts.delete(c, "' OR '1'='1")).rejects.not.toBeInstanceOf(AccessDeniedError);
    }
    expect(await snapshotCounts(handle.db)).toEqual(before);
  });

  it("la diffusion de B reste « introuvable » pour A même quand B l'a supprimée (admin global), et inversement", async () => {
    const { data, ids, ctx } = f;
    await data.expressBroadcasts.delete(ctx.admin, ids.expressB);
    for (const c of [ctx.a, ctx.adminAsA]) {
      await expect(data.expressBroadcasts.delete(c, ids.expressB)).rejects.toBeInstanceOf(NotFoundError);
      await expect(data.expressBroadcasts.get(c, ids.expressB)).rejects.toBeInstanceOf(NotFoundError);
    }
    await expect(data.expressBroadcasts.delete(ctx.b, ids.expressA)).rejects.toBeInstanceOf(NotFoundError);
    expect((await data.expressBroadcasts.get(ctx.a, ids.expressA)).id).toBe(ids.expressA);
  });
});

describe("QA T10b1 tour 2 — pas de détour par les tâches génériques", () => {
  it("le client ne crée, ne modifie ni ne supprime une tâche de diffusion express (même la sienne) : le statut et le message affichés ne bougent pas", async () => {
    const { data, ids, ctx, handle } = f;
    const { job } = await data.expressBroadcasts.requestCancel(ctx.a, ids.expressA, during);
    await handle.db.update(jobs).set({ status: "failed", error: EXPRESS_MESSAGES.cancelFailed }).where(eq(jobs.id, job.id));
    const shownBefore = await expressOverview(ctx.a, { data, now: during });
    expect(shownBefore.recent.find((v) => v.id === ids.expressA)).toMatchObject({
      statusLabel: "Arrêt en cours",
      message: EXPRESS_MESSAGES.cancelFailed,
    });
    const before = await snapshotCounts(handle.db);
    // Créer une fausse tâche de retrait réussie, ou réécrire / supprimer la tâche en échec.
    await expect(
      data.jobs.create(ctx.a, {
        type: "sync_express",
        payload: { broadcastId: ids.expressA, [EXPRESS_AFTER_FAILURE_KEY]: true },
      }),
    ).rejects.toBeInstanceOf(AccessDeniedError);
    await expect(data.jobs.update(ctx.a, job.id, { status: "succeeded", error: null })).rejects.toBeInstanceOf(AccessDeniedError);
    await expect(data.jobs.delete(ctx.a, job.id)).rejects.toBeInstanceOf(AccessDeniedError);
    // B ne voit même pas la tâche de A.
    await expect(data.jobs.update(ctx.b, job.id, { status: "succeeded" })).rejects.toBeInstanceOf(NotFoundError);
    await expect(data.jobs.delete(ctx.b, job.id)).rejects.toBeInstanceOf(NotFoundError);
    expect(await snapshotCounts(handle.db)).toEqual(before);

    // Une tâche d'un autre type portant le même identifiant (créable par le client) n'est pas lue par la page.
    await data.jobs.create(ctx.a, {
      type: "publish",
      payload: { screenId: ids.screenA, broadcastId: ids.expressA, [EXPRESS_AFTER_FAILURE_KEY]: true },
    });
    expect(await expressOverview(ctx.a, { data, now: during })).toEqual(shownBefore);
  });
});

describe("QA T10b1 tour 2 — isolation de l'arrêt et du message lu", () => {
  it("B ne peut arrêter aucune diffusion de A, quel que soit son état : toujours « introuvable » (jamais « déjà terminée »), rien ne bouge chez A", async () => {
    const { data, ids, ctx, handle } = f;
    const adminAsB: AccessContext = { userId: ids.admin, role: "admin", clientId: null, actingAsClientId: ids.B };
    const mine = [ids.expressA];
    for (const s of [
      { status: "active", xiboEventId: 70 },
      { status: "cancelled", xiboEventId: 71 },
      { status: "cancelled", xiboEventId: null },
      { status: "failed", xiboEventId: null },
      { status: "ended", xiboEventId: null },
    ] as const) {
      const row = await data.expressBroadcasts.create(ctx.admin, {
        clientId: ids.A,
        mediaId: ids.mediaA,
        screenIds: [ids.screenA],
        startsAt: new Date("2026-11-20T10:00:00Z"),
        endsAt: new Date("2026-11-20T11:00:00Z"),
        ...s,
      });
      mine.push(row.id);
    }
    const before = await snapshotCounts(handle.db);
    const rowsBefore = await handle.db.select().from(expressBroadcasts).where(eq(expressBroadcasts.clientId, ids.A));
    for (const id of mine) {
      for (const when of [during, new Date("2026-11-20T11:00:00Z"), new Date("2026-11-21T00:00:00Z")]) {
        for (const c of [ctx.b, adminAsB]) {
          await expect(data.expressBroadcasts.requestCancel(c, id, when)).rejects.toBeInstanceOf(NotFoundError);
        }
      }
    }
    expect(await snapshotCounts(handle.db)).toEqual(before);
    expect(await handle.db.select().from(expressBroadcasts).where(eq(expressBroadcasts.clientId, ids.A))).toEqual(rowsBefore);
  });

  it("plusieurs tentatives en échec : message de la DERNIÈRE vraie tentative ; une tâche de B plus récente ou un retrait après échec n'y changent rien", async () => {
    const { data, ids, ctx, handle } = f;
    const failed = await data.expressBroadcasts.create(ctx.admin, {
      clientId: ids.A,
      mediaId: ids.mediaA,
      screenIds: [ids.screenA],
      startsAt: new Date("2026-11-20T10:00:00Z"),
      endsAt: new Date("2026-11-20T15:00:00Z"),
      status: "failed",
    });
    const job = (clientId: string, minute: number, status: "failed" | "succeeded", error: string | null, afterFailure = false) => ({
      clientId,
      type: "sync_express" as const,
      status,
      error,
      createdAt: new Date(`2026-11-20T10:${String(minute).padStart(2, "0")}:00Z`),
      payload: { broadcastId: failed.id, syncRequests: 0, ...(afterFailure ? { [EXPRESS_AFTER_FAILURE_KEY]: true } : {}) },
    });
    await handle.db.insert(jobs).values([
      job(ids.A, 1, "failed", EXPRESS_MESSAGES.mediaNotReady),
      job(ids.A, 2, "succeeded", null),
      job(ids.A, 3, "failed", EXPRESS_MESSAGES.screenNotReady),
      job(ids.A, 4, "failed", EXPRESS_MESSAGES.failed, true),
      job(ids.B, 9, "failed", EXPRESS_MESSAGES.mediaNotReady),
    ]);
    expect((await data.expressBroadcasts.latestSyncJobs(ctx.a, [failed.id])).get(failed.id)).toEqual({
      status: "failed",
      error: EXPRESS_MESSAGES.failed,
      requestStatus: "failed",
      failureError: EXPRESS_MESSAGES.screenNotReady,
    });
    for (const c of [ctx.a, ctx.adminAsA]) {
      const all = Object.values(await expressOverview(c, { data, now: during })).flat();
      expect(all.find((v) => v.id === failed.id)).toMatchObject({
        statusLabel: "N'a pas pu être lancée",
        message: EXPRESS_MESSAGES.screenNotReady,
        canCancel: false,
      });
    }
    // B : rien, ni par la lecture des tâches ni par la page.
    expect((await data.expressBroadcasts.latestSyncJobs(ctx.b, [failed.id])).size).toBe(0);
    expect(JSON.stringify(await expressOverview(ctx.b, { data, now: during }))).not.toContain(failed.id);
  });
});
