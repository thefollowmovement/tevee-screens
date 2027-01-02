// QA T10b1 : lecture de la page « Diffusion express » — cas limites.
// - `canCancel` identique à ce que `requestCancel` accepte, pour tous les
//   statuts × fin passée / pile maintenant / à venir × numéro d'événement ;
// - jamais « Annulée » tant que l'écran peut encore la montrer, jamais
//   « En cours » une fois la fin passée ;
// - isolation : client A / client B, admin dans l'espace, écran réattribué à
//   un autre client entre-temps ;
// - aucune trace de jargon (même si la tâche a enregistré une erreur technique).
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createFixture, type Fixture } from "@/server/auth/test-fixtures";
import { expressBroadcastScreens, expressBroadcasts, jobs, screens } from "@/server/db/schema";
import { makeExpressReady } from "@/test-utils/express-ready";
import { expressOverview, type ExpressView } from "./overview";
import { RECENT_LIMIT } from "./service";

let f: Fixture;
beforeEach(async () => {
  f = await createFixture();
}, 30_000);
afterEach(async () => {
  await f?.handle.close();
});

const now = new Date("2026-12-02T09:15:00Z"); // 10:15 à Paris
const MIN = 60_000;
const JARGON = /xibo|widget|playlist|layout|http|\b[1-5]\d\d\b|token|displaygroup|schedule|tâche|job|error|exception|undefined|null|nan/i;
/** Textes destinés au commerçant (les identifiants et dates brutes ne sont pas affichés). */
const texts = (views: ExpressView[]) =>
  views.flatMap((v) => [v.mediaName, ...v.screenNames, v.statusLabel, v.message ?? "", v.startLabel, v.endLabel]).join(" | ");
const all = (o: { current: ExpressView[]; upcoming: ExpressView[]; recent: ExpressView[] }) => [
  ...o.current,
  ...o.upcoming,
  ...o.recent,
];

describe("QA T10b1 — canCancel = ce que requestCancel accepte, pour tous les cas", () => {
  it("5 statuts × fin passée / pile maintenant / +1 ms / à venir × événement enregistré ou non × dernière tâche", async () => {
    const { data, ctx, ids, handle } = f;
    const ends = {
      passée: new Date(now.getTime() - MIN),
      pile: now,
      "+1 ms": new Date(now.getTime() + 1),
      avenir: new Date(now.getTime() + 30 * MIN),
    };
    const statuses = ["pending", "active", "ended", "cancelled", "failed"] as const;
    const jobStates = [undefined, "pending", "running", "succeeded", "failed"] as const;
    let eventNo = 1000;
    let checked = 0;
    for (const status of statuses) {
      for (const [endName, endsAt] of Object.entries(ends)) {
        for (const withEvent of [false, true]) {
          for (const jobState of jobStates) {
            const eventId = withEvent ? eventNo++ : null;
            const label = `${status} / fin ${endName} / événement ${eventId ?? "aucun"} / tâche ${jobState ?? "aucune"}`;
            const b = await data.expressBroadcasts.create(ctx.admin, {
              clientId: ids.A,
              mediaId: ids.mediaA,
              startsAt: new Date(now.getTime() - 60 * MIN),
              endsAt,
              status,
              xiboEventId: eventId,
              screenIds: [ids.screenA],
            });
            if (jobState) {
              await handle.db.insert(jobs).values({
                clientId: ids.A,
                type: "sync_express",
                status: jobState,
                // Erreur technique enregistrée telle quelle : la page ne doit jamais la montrer.
                error: jobState === "failed" ? "XiboError: HTTP 500 sur /api/schedule (token expiré)" : null,
                payload: { broadcastId: b.id },
              });
            }
            const view = all(await expressOverview(ctx.a, { data, now })).find((v) => v.id === b.id);
            expect(view, label).toBeDefined();
            expect(view!.statusLabel, label).not.toBe("");
            expect(texts([view!]), label).not.toMatch(JARGON);
            if (endsAt.getTime() <= now.getTime()) expect(view!.statusLabel, label).not.toBe("En cours");
            if (view!.statusLabel === "Annulée") {
              // « Annulée » seulement si plus rien n'est enregistré sur les écrans et qu'aucun retrait n'est en cours ou en échec.
              expect(label).toContain("événement aucun");
              expect(label).not.toMatch(/tâche (pending|running|failed)/);
            }
            const accepted = await data.expressBroadcasts.requestCancel(ctx.a, b.id, now).then(
              () => true,
              () => false,
            );
            expect(accepted, label).toBe(view!.canCancel);
            checked++;
            // Ne pas encombrer les lectures suivantes (les « récentes » sont limitées à 20).
            await handle.db.delete(jobs).where(eq(jobs.type, "sync_express"));
            await handle.db.delete(expressBroadcasts).where(eq(expressBroadcasts.id, b.id));
          }
        }
      }
    }
    expect(checked).toBe(5 * 4 * 2 * 5);
  }, 120_000);
});

describe("QA T10b1 — isolation de la lecture", () => {
  it("client B, admin dans l'espace de B : jamais une diffusion, un visuel ou un écran de A", async () => {
    const { data, ctx, ids } = f;
    const during = new Date("2026-11-20T10:30:00Z");
    const adminAsB = { userId: ids.admin, role: "admin" as const, clientId: null, actingAsClientId: ids.B };
    for (const c of [ctx.b, adminAsB]) {
      const views = all(await expressOverview(c, { data, now: during }));
      expect(views.map((v) => v.id)).toEqual([ids.expressB]);
      const text = JSON.stringify(views);
      expect(text).not.toContain("Vitrine");
      expect(text).not.toContain("Promo café");
      expect(text).not.toContain(ids.expressA);
      expect(text).not.toContain(ids.mediaA);
    }
  });

  it("écran de A réattribué à B entre-temps : son nom n'apparaît plus chez A, la diffusion de A n'apparaît pas chez B", async () => {
    const { data, ctx, ids, handle } = f;
    const during = new Date("2026-11-20T10:30:00Z");
    await handle.db.update(screens).set({ clientId: ids.B, name: "Ancienne vitrine (B)" }).where(eq(screens.id, ids.screenA));
    const forA = all(await expressOverview(ctx.a, { data, now: during }));
    expect(forA.map((v) => v.id)).toEqual([ids.expressA]);
    expect(forA[0]!.screenNames).toEqual([]);
    expect(JSON.stringify(forA)).not.toContain("Ancienne vitrine");
    const forB = all(await expressOverview(ctx.b, { data, now: during }));
    expect(forB.map((v) => v.id)).toEqual([ids.expressB]);
  });

  it("écran rendu libre (plus attribué) : la diffusion reste lisible, sans nom d'écran", async () => {
    const { data, ctx, ids, handle } = f;
    await handle.db.update(screens).set({ clientId: null }).where(eq(screens.id, ids.screenA));
    const [view] = all(await expressOverview(ctx.a, { data, now: new Date("2026-11-20T10:30:00Z") }));
    expect(view).toMatchObject({ id: ids.expressA, screenNames: [] });
  });

  it("client sans aucune diffusion : listes vides, pas d'erreur", async () => {
    const { data, ctx, handle } = f;
    await handle.db.delete(expressBroadcastScreens);
    await handle.db.delete(jobs);
    await handle.db.delete(expressBroadcasts);
    expect(await expressOverview(ctx.a, { data, now })).toEqual({ current: [], upcoming: [], recent: [] });
  });

  it("une tâche « en échec » d'un autre client sur la diffusion de A ne la fait pas passer « N'a pas pu être lancée »", async () => {
    const { data, ctx, ids, handle } = f;
    const during = new Date("2026-11-20T10:30:00Z");
    // Tâche plus récente, d'un autre client, qui vise A : ignorée même si c'est la dernière.
    await handle.db.insert(jobs).values({ clientId: ids.A, type: "sync_express", status: "pending", payload: { broadcastId: ids.expressA } });
    await new Promise((r) => setTimeout(r, 5));
    await handle.db.insert(jobs).values({
      clientId: ids.B,
      type: "sync_express",
      status: "failed",
      error: "Erreur",
      payload: { broadcastId: ids.expressA },
    });
    const [view] = all(await expressOverview(ctx.a, { data, now: during }));
    expect(view).toMatchObject({ statusLabel: "En préparation", message: null });
  });
});

describe("QA T10b1 — heures affichées", () => {
  it("fin à minuit pile, à cheval sur le 31 décembre, et nombre de récentes limité", async () => {
    const { data, ctx, ids } = f;
    await makeExpressReady(f.handle.db, { mediaIds: [ids.mediaA], screenIds: [ids.screenA] });
    const mk = (startsAt: Date, endsAt: Date) =>
      data.expressBroadcasts.createWithSyncJob(ctx.a, { mediaId: ids.mediaA, screenIds: [ids.screenA], startsAt, endsAt });
    // Le 2 décembre 10:15 → minuit (3 décembre 00:00 à Paris = 2 décembre 23:00 UTC).
    const midnight = await mk(now, new Date("2026-12-02T23:00:00Z"));
    // Le 31 décembre 23:50 → 1er janvier 00:30.
    const nye = new Date("2026-12-31T22:50:00Z");
    const newYear = await mk(nye, new Date("2026-12-31T23:30:00Z"));
    const atNow = all(await expressOverview(ctx.a, { data, now }));
    expect(atNow.find((v) => v.id === midnight.broadcast.id)).toMatchObject({ startLabel: "10:15", endLabel: "jusqu'à demain 00:00" });
    const atNye = all(await expressOverview(ctx.a, { data, now: nye }));
    expect(atNye.find((v) => v.id === newYear.broadcast.id)).toMatchObject({
      startLabel: "23:50",
      endLabel: "jusqu'à demain 00:30",
    });
    // Plus de 20 terminées : les 20 plus récentes seulement.
    for (let i = 0; i < RECENT_LIMIT + 3; i++) {
      await data.expressBroadcasts.create(ctx.admin, {
        clientId: ids.A,
        mediaId: ids.mediaA,
        startsAt: new Date(now.getTime() - (i + 2) * 60 * MIN),
        endsAt: new Date(now.getTime() - (i + 1) * 60 * MIN),
        status: "ended",
        screenIds: [ids.screenA],
      });
    }
    const later = await expressOverview(ctx.a, { data, now });
    expect(later.recent.length).toBe(RECENT_LIMIT);
    expect(texts(all(later))).not.toMatch(JARGON);
  });
});
