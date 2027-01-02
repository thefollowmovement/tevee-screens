// T10b1 : les écritures brutes des diffusions express (`create` / `update` de
// la garde) sont réservées à l'admin global. Un client, ou l'admin « dans
// l'espace » d'un client, passe par le service (`createWithSyncJob` /
// `requestCancel`), qui crée la tâche Xibo dans la même transaction.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { makeExpressReady } from "@/test-utils/express-ready";
import {
  AccessDeniedError,
  EXPRESS_DELETE_SCHEDULED,
  EXPRESS_RAW_WRITE_DENIED,
  NotFoundError,
  ValidationError,
} from "./index";
import { snapshotCounts } from "./qa-helpers";
import { createFixture, type Fixture } from "./test-fixtures";

let f: Fixture;

beforeEach(async () => {
  f = await createFixture();
  await makeExpressReady(f.handle.db, {
    mediaIds: [f.ids.mediaA, f.ids.mediaB],
    screenIds: [f.ids.screenA, f.ids.screenB],
  });
}, 30_000);

afterEach(async () => {
  await f?.handle.close();
});

const period = { startsAt: new Date("2026-12-01T10:00:00Z"), endsAt: new Date("2026-12-01T11:00:00Z") };
/** Pendant la diffusion `expressA` du jeu de test (20/11/2026, 10:00–11:00 UTC). */
const duringFixture = new Date("2026-11-20T10:30:00Z");

describe("T10b1 — écritures brutes des diffusions express", () => {
  it("client : create et update refusés avec le message de la page, rien n'est écrit", async () => {
    const { data, ids, ctx, handle } = f;
    const before = await snapshotCounts(handle.db);
    await expect(
      data.expressBroadcasts.create(ctx.a, { ...period, mediaId: ids.mediaA, screenIds: [ids.screenA] }),
    ).rejects.toThrow(new AccessDeniedError(EXPRESS_RAW_WRITE_DENIED));
    await expect(data.expressBroadcasts.update(ctx.a, ids.expressA, { status: "cancelled" })).rejects.toThrow(
      new AccessDeniedError(EXPRESS_RAW_WRITE_DENIED),
    );
    await expect(data.expressBroadcasts.update(ctx.a, ids.expressA, { endsAt: period.endsAt })).rejects.toBeInstanceOf(
      AccessDeniedError,
    );
    expect(await snapshotCounts(handle.db)).toEqual(before);
    expect((await data.expressBroadcasts.get(ctx.a, ids.expressA)).status).toBe("pending");
  });

  it("delete : refusé au client et à l'admin dans l'espace (rien supprimé), introuvable chez l'autre client, accepté pour l'admin global", async () => {
    const { data, ids, ctx, handle } = f;
    const before = await snapshotCounts(handle.db);
    for (const c of [ctx.a, ctx.adminAsA]) {
      await expect(data.expressBroadcasts.delete(c, ids.expressA)).rejects.toThrow(
        new AccessDeniedError(EXPRESS_RAW_WRITE_DENIED),
      );
      // La diffusion d'un autre client reste « introuvable » (pas « interdite »).
      await expect(data.expressBroadcasts.delete(c, ids.expressB)).rejects.toBeInstanceOf(NotFoundError);
    }
    expect(await snapshotCounts(handle.db)).toEqual(before);
    // Admin global : refusé tant que l'événement est enregistré (message sans jargon), puis accepté.
    await data.expressBroadcasts.update(ctx.admin, ids.expressA, { xiboEventId: 4242 });
    await expect(data.expressBroadcasts.delete(ctx.admin, ids.expressA)).rejects.toThrow(
      new ValidationError(EXPRESS_DELETE_SCHEDULED),
    );
    expect(EXPRESS_DELETE_SCHEDULED).not.toMatch(/xibo|http|api|événement/i);
    await data.expressBroadcasts.update(ctx.admin, ids.expressA, { xiboEventId: null });
    await data.expressBroadcasts.delete(ctx.admin, ids.expressA);
    await expect(data.expressBroadcasts.get(ctx.admin, ids.expressA)).rejects.toBeInstanceOf(NotFoundError);
  });

  it("le message ne contient aucun mot technique", () => {
    expect(EXPRESS_RAW_WRITE_DENIED).toBe("Une diffusion express se lance et s'annule depuis la page « Diffusion express ».");
    expect(EXPRESS_RAW_WRITE_DENIED).not.toMatch(/xibo|http|api|create|update/i);
  });

  it("admin dans l'espace d'un client : create et update refusés, rien n'est écrit", async () => {
    const { data, ids, ctx, handle } = f;
    const before = await snapshotCounts(handle.db);
    await expect(
      data.expressBroadcasts.create(ctx.adminAsA, { ...period, mediaId: ids.mediaA, screenIds: [ids.screenA] }),
    ).rejects.toThrow(new AccessDeniedError(EXPRESS_RAW_WRITE_DENIED));
    await expect(
      data.expressBroadcasts.update(ctx.adminAsA, ids.expressA, { status: "active", xiboEventId: 1 }),
    ).rejects.toThrow(new AccessDeniedError(EXPRESS_RAW_WRITE_DENIED));
    expect(await snapshotCounts(handle.db)).toEqual(before);
  });

  it("client sur la diffusion d'un autre : refusé (brut), introuvable (service), rien ne change chez B", async () => {
    const { data, ids, ctx } = f;
    const before = await data.expressBroadcasts.get(ctx.admin, ids.expressB);
    await expect(data.expressBroadcasts.update(ctx.a, ids.expressB, { status: "cancelled" })).rejects.toBeInstanceOf(
      AccessDeniedError,
    );
    await expect(data.expressBroadcasts.requestCancel(ctx.a, ids.expressB, duringFixture)).rejects.toBeInstanceOf(
      NotFoundError,
    );
    await expect(data.expressBroadcasts.requestCancel(ctx.adminAsA, ids.expressB, duringFixture)).rejects.toBeInstanceOf(
      NotFoundError,
    );
    expect(await data.expressBroadcasts.get(ctx.admin, ids.expressB)).toEqual(before);
  });

  it("admin global : create et update acceptés (réparations manuelles), statut et numéro d'événement compris", async () => {
    const { data, ids, ctx } = f;
    const created = await data.expressBroadcasts.create(ctx.admin, {
      ...period,
      clientId: ids.A,
      mediaId: ids.mediaA,
      screenIds: [ids.screenA],
      status: "active",
      xiboEventId: 4242,
    });
    expect(created).toMatchObject({ clientId: ids.A, status: "active", xiboEventId: 4242 });
    const updated = await data.expressBroadcasts.update(ctx.admin, created.id, { status: "ended", xiboEventId: null });
    expect(updated).toMatchObject({ status: "ended", xiboEventId: null });
    // Les règles de propriété restent : écran de B dans une diffusion de A refusé.
    await expect(
      data.expressBroadcasts.create(ctx.admin, { ...period, clientId: ids.A, mediaId: ids.mediaA, screenIds: [ids.screenB] }),
    ).rejects.toBeInstanceOf(AccessDeniedError);
  });

  it("le service marche toujours en contexte client et admin dans l'espace (création puis annulation)", async () => {
    const { data, ids, ctx } = f;
    for (const c of [ctx.a, ctx.adminAsA]) {
      const { broadcast, job } = await data.expressBroadcasts.createWithSyncJob(c, {
        ...period,
        mediaId: ids.mediaA,
        screenIds: [ids.screenA],
      });
      expect(broadcast).toMatchObject({ clientId: ids.A, status: "pending" });
      expect(job).toMatchObject({ type: "sync_express", clientId: ids.A });
      const cancelled = await data.expressBroadcasts.requestCancel(c, broadcast.id, new Date("2026-12-01T10:30:00Z"));
      expect(cancelled.broadcast.status).toBe("cancelled");
    }
    // Isolation : B ne voit ni n'annule les diffusions de A créées par le service.
    const mine = (await data.expressBroadcasts.list(ctx.a)).map((e) => e.id);
    const seenByB = (await data.expressBroadcasts.list(ctx.b)).map((e) => e.id);
    expect(seenByB.filter((id) => mine.includes(id))).toEqual([]);
  });

  it("le service refuse le média ou l'écran d'un autre client (introuvable), rien n'est créé", async () => {
    const { data, ids, ctx, handle } = f;
    const before = await snapshotCounts(handle.db);
    for (const c of [ctx.a, ctx.adminAsA]) {
      await expect(
        data.expressBroadcasts.createWithSyncJob(c, { ...period, mediaId: ids.mediaB, screenIds: [ids.screenA] }),
      ).rejects.toBeInstanceOf(NotFoundError);
      await expect(
        data.expressBroadcasts.createWithSyncJob(c, { ...period, mediaId: ids.mediaA, screenIds: [ids.screenB] }),
      ).rejects.toBeInstanceOf(NotFoundError);
    }
    expect(await snapshotCounts(handle.db)).toEqual(before);
  });
});
