// T10b1 : lecture de la page « Diffusion express » (statut lisible, heures de
// Paris, annulation possible) et isolation entre clients.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createFixture, type Fixture } from "@/server/auth/test-fixtures";
import { expressBroadcastScreens, jobs } from "@/server/db/schema";
import { makeExpressReady } from "@/test-utils/express-ready";
import { expressOverview, MEDIA_GONE } from "./overview";
import { EXPRESS_MESSAGES } from "./rules";

let f: Fixture;
beforeEach(async () => {
  f = await createFixture();
}, 30_000);
afterEach(async () => {
  await f?.handle.close();
});

/** Pendant la diffusion `expressA` du jeu de test (20/11/2026, 11:00–12:00 à Paris). */
const during = new Date("2026-11-20T10:30:00Z");
const JARGON = /xibo|widget|playlist|layout|http|\b[1-5]\d\d\b|token|displaygroup|schedule|tâche|job/i;

describe("lecture de la page « Diffusion express »", () => {
  it("diffusion en préparation : visuel, écrans, heures de Paris, annulable", async () => {
    const { data, ctx, ids } = f;
    const overview = await expressOverview(ctx.a, { data, now: during });
    expect(overview.upcoming).toEqual([]);
    expect(overview.recent).toEqual([]);
    expect(overview.current).toEqual([
      expect.objectContaining({
        id: ids.expressA,
        mediaName: "Promo café",
        screenNames: ["Vitrine"],
        status: "preparing",
        statusLabel: "En préparation",
        message: null,
        startLabel: "11:00",
        endLabel: "jusqu'à 12:00",
        canCancel: true,
      }),
    ]);
  });

  it("jamais le nom d'un écran, d'un visuel ou d'une diffusion d'un autre client", async () => {
    const { data, ctx, ids, handle } = f;
    // Donnée incohérente glissée en base : un écran de B rattaché à la diffusion de A.
    await handle.db.insert(expressBroadcastScreens).values({ broadcastId: ids.expressA, screenId: ids.screenB });
    // Tâche de B qui vise l'identifiant de la diffusion de A : ignorée.
    await handle.db.insert(jobs).values({
      clientId: ids.B,
      type: "sync_express",
      status: "failed",
      error: EXPRESS_MESSAGES.failed,
      payload: { broadcastId: ids.expressA },
    });
    for (const c of [ctx.a, ctx.adminAsA]) {
      const overview = await expressOverview(c, { data, now: during });
      const all = [...overview.current, ...overview.upcoming, ...overview.recent];
      expect(all.map((v) => v.id)).toEqual([ids.expressA]);
      expect(all[0]!.screenNames).toEqual(["Vitrine"]);
      expect(all[0]!.status).toBe("preparing");
      const text = JSON.stringify(all);
      expect(text).not.toContain("Comptoir pains");
      expect(text).not.toContain("Croissants");
    }
    // Lecture des tâches par la garde : l'identifiant de la diffusion de B ne renvoie rien à A.
    await handle.db.insert(jobs).values({ clientId: ids.B, type: "sync_express", status: "failed", payload: { broadcastId: ids.expressB } });
    expect((await data.expressBroadcasts.latestSyncJobs(ctx.a, [ids.expressB, ids.expressA])).size).toBe(0);
    expect((await data.expressBroadcasts.latestSyncJobs(ctx.b, [ids.expressB])).get(ids.expressB)).toMatchObject({ status: "failed" });
    const forB = await expressOverview(ctx.b, { data, now: during });
    expect([...forB.current, ...forB.recent].map((v) => v.id)).toEqual([ids.expressB]);
    expect(JSON.stringify(forB)).not.toContain("Vitrine");
  });

  it("statuts et annulation possible selon le cycle de vie (même règle que la garde)", async () => {
    const { data, ctx, ids, handle } = f;
    const mk = (over: object) =>
      data.expressBroadcasts.create(ctx.admin, {
        clientId: ids.A,
        mediaId: ids.mediaA,
        startsAt: new Date("2026-11-20T10:00:00Z"),
        endsAt: new Date("2026-11-20T15:00:00Z"),
        screenIds: [ids.screenA],
        ...over,
      });
    const live = await mk({ status: "active", xiboEventId: 11 });
    const stopping = await mk({ status: "cancelled", xiboEventId: 12 });
    const cancelled = await mk({ status: "cancelled" });
    const failed = await mk({ status: "failed" });
    await handle.db.insert(jobs).values({
      clientId: ids.A,
      type: "sync_express",
      status: "failed",
      error: "HTTP 500 sur /api/schedule",
      payload: { broadcastId: failed.id },
    });
    const ended = await mk({ status: "active", endsAt: new Date("2026-11-20T10:20:00Z"), xiboEventId: 13 });
    const overview = await expressOverview(ctx.a, { data, now: during });
    const byId = new Map([...overview.current, ...overview.upcoming, ...overview.recent].map((v) => [v.id, v]));
    expect(byId.get(live.id)).toMatchObject({ statusLabel: "En cours", canCancel: true, endLabel: "jusqu'à 16:00" });
    expect(byId.get(stopping.id)).toMatchObject({ statusLabel: "Arrêt en cours", canCancel: true });
    expect(byId.get(cancelled.id)).toMatchObject({ statusLabel: "Annulée", canCancel: false });
    expect(byId.get(failed.id)).toMatchObject({
      statusLabel: "N'a pas pu être lancée",
      message: EXPRESS_MESSAGES.failed,
      canCancel: false,
    });
    expect(byId.get(ended.id)).toMatchObject({ statusLabel: "Terminée", canCancel: false });
    // canCancel = ce que la garde accepterait maintenant.
    for (const view of byId.values()) {
      const accepted = await data.expressBroadcasts
        .requestCancel(ctx.a, view.id, during)
        .then(() => true, () => false);
      expect(accepted, view.statusLabel).toBe(view.canCancel);
    }
    expect(JSON.stringify(overview)).not.toMatch(JARGON);
  });

  it("créée par le service : en préparation, puis visuel supprimé affiché sans planter", async () => {
    const { data, ctx, ids } = f;
    await makeExpressReady(f.handle.db, { mediaIds: [ids.mediaA], screenIds: [ids.screenA] });
    const { broadcast } = await data.expressBroadcasts.createWithSyncJob(ctx.a, {
      mediaId: ids.mediaA,
      screenIds: [ids.screenA],
      startsAt: new Date("2026-12-02T09:15:00Z"),
      endsAt: new Date("2026-12-03T01:00:00Z"),
    });
    const now = new Date("2026-12-02T09:15:00Z");
    const view = (await expressOverview(ctx.a, { data, now })).current.find((v) => v.id === broadcast.id)!;
    expect(view).toMatchObject({ statusLabel: "En préparation", startLabel: "10:15", endLabel: "jusqu'à demain 02:00" });
    expect(MEDIA_GONE).not.toMatch(JARGON);
  });
});
