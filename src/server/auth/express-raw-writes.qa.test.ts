// QA T10b1 : écritures brutes des diffusions express — cas limites.
// Refus AVANT toute lecture (pas d'indice d'existence), quel que soit le
// contenu (patch vide, identifiant piégé, diffusion d'un autre client,
// contexte du worker « client » ou « admin dans l'espace ») ; l'admin global
// reste soumis aux règles de propriété ; le service marche pour A sans rien
// toucher chez B.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { makeExpressReady } from "@/test-utils/express-ready";
import { AccessDeniedError, EXPRESS_RAW_WRITE_DENIED, NotFoundError, type AccessContext } from "./index";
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

const period = { startsAt: new Date("2026-12-01T10:00:00Z"), endsAt: new Date("2026-12-01T11:00:00Z") };
const denied = new AccessDeniedError(EXPRESS_RAW_WRITE_DENIED);

describe("QA T10b1 — écritures brutes refusées sans révéler l'existence", () => {
  it("client, admin dans l'espace de A ou de B, contextes du worker : create / update refusés avec le même message, partout", async () => {
    const { data, ids, ctx, handle } = f;
    const adminAsB: AccessContext = { userId: ids.admin, role: "admin", clientId: null, actingAsClientId: ids.B };
    // Contextes de lecture du worker (src/worker/deps.ts, jobAccessContext) : jamais d'écriture brute.
    const workerAsClient: AccessContext = { userId: "worker", role: "client", clientId: ids.A };
    const workerAsAdminInA: AccessContext = { userId: "worker", role: "admin", clientId: null, actingAsClientId: ids.A };
    const before = await snapshotCounts(handle.db);
    const targets = [ids.expressA, ids.expressB, "00000000-0000-0000-0000-000000000000", "' OR '1'='1", "", "x".repeat(5000)];
    for (const c of [ctx.a, ctx.b, ctx.adminAsA, adminAsB, workerAsClient, workerAsAdminInA]) {
      for (const id of targets) {
        for (const patch of [{}, { status: "cancelled" as const }, { endsAt: period.endsAt }, { xiboEventId: 1 }]) {
          await expect(data.expressBroadcasts.update(c, id, patch)).rejects.toThrow(denied);
        }
      }
      for (const input of [
        { ...period, mediaId: ids.mediaA, screenIds: [ids.screenA] },
        { ...period, mediaId: ids.mediaB, screenIds: [ids.screenB], clientId: ids.B },
        { ...period, mediaId: ids.mediaA, screenIds: [ids.screenA], status: "pending" as const },
        { ...period, mediaId: "inconnu", screenIds: [] },
      ]) {
        await expect(data.expressBroadcasts.create(c, input)).rejects.toThrow(denied);
      }
    }
    expect(await snapshotCounts(handle.db)).toEqual(before);
  });

  it("admin global : toujours soumis aux règles de propriété (visuel de B pour A refusé, diffusion inconnue introuvable)", async () => {
    const { data, ids, ctx } = f;
    await expect(
      data.expressBroadcasts.create(ctx.admin, { ...period, clientId: ids.A, mediaId: ids.mediaB, screenIds: [ids.screenA] }),
    ).rejects.toBeInstanceOf(AccessDeniedError);
    await expect(
      data.expressBroadcasts.update(ctx.admin, "00000000-0000-0000-0000-000000000000", { status: "ended" }),
    ).rejects.toBeInstanceOf(NotFoundError);
  });

  it("service en contexte client A puis admin dans l'espace de A : marche ; B intact ; A ne peut pas viser B par le service", async () => {
    const { data, ids, ctx } = f;
    const bBefore = await data.expressBroadcasts.get(ctx.admin, ids.expressB);
    for (const c of [ctx.a, ctx.adminAsA]) {
      const { broadcast, job } = await data.expressBroadcasts.createWithSyncJob(c, {
        ...period,
        mediaId: ids.mediaA,
        screenIds: [ids.screenA],
        clientId: ids.B, // ignoré ou refusé, jamais une diffusion chez B
      }).catch((e: unknown) => ({ broadcast: null, job: null, error: e }) as never);
      if (broadcast) {
        expect(broadcast.clientId).toBe(ids.A);
        expect(job.clientId).toBe(ids.A);
      }
      await expect(data.expressBroadcasts.requestCancel(c, ids.expressB, new Date("2026-11-20T10:30:00Z"))).rejects.toBeInstanceOf(
        NotFoundError,
      );
    }
    expect(await data.expressBroadcasts.get(ctx.admin, ids.expressB)).toEqual(bBefore);
    expect((await data.expressBroadcasts.list(ctx.b)).map((b) => b.id)).toEqual([ids.expressB]);
  });
});
