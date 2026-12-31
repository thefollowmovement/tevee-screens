// T150 : une campagne (ou une diffusion express) du client A liée par erreur à
// l'écran du client B (lien posé à la main en base, comme le laisserait la
// course « l'admin retire l'écran pendant que A l'ajoute »). Ce que voit A,
// compte sans limite de restaurants, admin dans son espace et gérant limité à
// un restaurant : jamais le nom, l'identifiant ni le compte de l'écran de B.
// Garde seule (base PGlite, sans Xibo). Aucune date fixe dans les vérifications :
// la campagne du jeu de données est quotidienne sans fin, la diffusion est
// posée autour de l'heure actuelle.
import { and, eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  auditLog,
  campaigns,
  campaignScreens,
  campaignXiboEvents,
  expressBroadcastScreens,
  expressBroadcasts,
  jobs,
  screens,
  userRestaurants,
  users,
} from "@/server/db/schema";
import { listCampaignRows, loadCampaignFormValues } from "@/server/campaigns/overview";
import { listExpressBroadcasts } from "@/server/express/service";
import { loadPlanningWeek } from "@/server/planning/load";
import { translate } from "@/i18n";
import { makeExpressReady } from "@/test-utils/express-ready";
import type { AccessContext } from "../context";
import { ValidationError } from "../errors";
import { createFixture, type Fixture } from "../test-fixtures";
import { ScreenInCampaignsError } from "./campaign-release";

let f: Fixture;
let gerant: AccessContext;
/** Comptes de A : sans limite, admin dans l'espace, gérant limité à son restaurant. */
let accountsOfA: [string, AccessContext][];

beforeEach(async () => {
  f = await createFixture();
  const { db } = f.handle;
  await db.update(screens).set({ restaurantId: f.ids.restaurantA }).where(eq(screens.id, f.ids.screenA));
  await db.update(screens).set({ restaurantId: f.ids.restaurantB }).where(eq(screens.id, f.ids.screenB));
  const [g] = await db
    .insert(users)
    .values({ email: "gerant150@comptoir.example.com", name: "Gérant limité", role: "client", clientId: f.ids.A, limitedToRestaurants: true })
    .returning();
  await db.insert(userRestaurants).values({ userId: g!.id, restaurantId: f.ids.restaurantA, clientId: f.ids.A });
  gerant = { userId: g!.id, role: "client", clientId: f.ids.A, restaurantIds: [f.ids.restaurantA] };
  accountsOfA = [
    ["compte sans limite", f.ctx.a],
    ["admin dans l'espace de A", f.ctx.adminAsA],
    ["gérant limité", gerant],
  ];
  // Diffusion de A en cours (autour de maintenant), pour la page et le planning.
  const now = Date.now();
  await db
    .update(expressBroadcasts)
    .set({ status: "active", startsAt: new Date(now - 600_000), endsAt: new Date(now + 3_600_000) })
    .where(eq(expressBroadcasts.id, f.ids.expressA));
  // Liens posés à la main : campagne et diffusion de A vers l'écran de B.
  await db.insert(campaignScreens).values({ campaignId: f.ids.campaignA, screenId: f.ids.screenB });
  await db.insert(expressBroadcastScreens).values({ broadcastId: f.ids.expressA, screenId: f.ids.screenB });
}, 30_000);
afterEach(async () => {
  await f?.handle.close();
});

/** Rien de l'écran de B (nom ou identifiant) dans `value`. */
function expectNothingOfB(value: unknown, label: string) {
  const text = JSON.stringify(value, (_k, v: unknown) => (v instanceof Map ? Object.fromEntries(v) : v instanceof Set ? [...v] : v));
  expect(text, label).not.toContain(f.ids.screenB);
  expect(text, label).not.toContain("Comptoir pains");
}

describe("T150 : campagne de A liée par erreur à l'écran de B", () => {
  it("écrans de la campagne : seulement celui de A, pour chaque compte de A et pour l'admin global", async () => {
    for (const [label, ctx] of [...accountsOfA, ["admin global", f.ctx.admin] as [string, AccessContext]]) {
      expect(await f.data.campaigns.listScreens(ctx, f.ids.campaignA), label).toEqual([f.ids.screenA]);
      const byCampaign = await f.data.campaigns.screensByCampaign(ctx, [f.ids.campaignA]);
      expect(byCampaign.get(f.ids.campaignA), label).toEqual([f.ids.screenA]);
    }
  });

  it("modifiable, aucun écran « d'ailleurs » compté (l'écran de B n'est pas un autre restaurant de A)", async () => {
    for (const [label, ctx] of accountsOfA) {
      const access = await f.data.campaigns.accessInfo(ctx, [f.ids.campaignA]);
      expect(access.get(f.ids.campaignA), label).toEqual({ editable: true, otherScreenCount: 0 });
    }
  });

  it("liste des campagnes, page de la campagne et planning de la semaine : rien de l'écran de B", async () => {
    const now = new Date();
    for (const [label, ctx] of accountsOfA) {
      const rows = await listCampaignRows(ctx, now, { data: f.data, library: [] });
      const row = rows.find((r) => r.id === f.ids.campaignA);
      expect(row, label).toBeDefined();
      expect(row!.screenNames, label).toEqual(["Vitrine"]);
      expect(row!.otherScreenCount, label).toBe(0);
      expect(row!.editable, label).toBe(true);
      expectNothingOfB(rows, `${label} : liste`);

      const form = await loadCampaignFormValues(ctx, f.ids.campaignA, f.data);
      expect(form.values.screenIds, label).toEqual([f.ids.screenA]);
      expect(form.editable, label).toBe(true);
      expectNothingOfB(form, `${label} : page de la campagne`);

      const week = await loadPlanningWeek(ctx, {}, now, f.data);
      expectNothingOfB(week, `${label} : planning`);
    }
  });
});

describe("T150 : diffusion express de A liée par erreur à l'écran de B", () => {
  it("écrans de la diffusion : seulement celui de A, pour chaque compte de A et pour l'admin global", async () => {
    for (const [label, ctx] of [...accountsOfA, ["admin global", f.ctx.admin] as [string, AccessContext]]) {
      const id = f.ids.expressA;
      expect(await f.data.expressBroadcasts.listScreens(ctx, id), label).toEqual([f.ids.screenA]);
      expect(await f.data.expressBroadcasts.listScreens(ctx, id, { includeReleased: true }), label).toEqual([f.ids.screenA]);
      expect((await f.data.expressBroadcasts.screensByBroadcast(ctx, [id])).get(id), label).toEqual([f.ids.screenA]);
      expect((await f.data.expressBroadcasts.screenPeriods(ctx, [id])).get(id), label).toEqual([
        { screenId: f.ids.screenA, releasedAt: null },
      ]);
    }
  });

  it("arrêtable, aucun écran « d'ailleurs » compté ; page « Diffusion express » sans l'écran de B", async () => {
    for (const [label, ctx] of accountsOfA) {
      const access = await f.data.expressBroadcasts.accessInfo(ctx, [f.ids.expressA]);
      expect(access.get(f.ids.expressA), label).toEqual({ editable: true, otherScreenCount: 0 });
      const list = await listExpressBroadcasts(ctx, { data: f.data });
      const item = [...list.current, ...list.upcoming, ...list.recent].find((b) => b.id === f.ids.expressA);
      expect(item?.screenIds, label).toEqual([f.ids.screenA]);
      expectNothingOfB(list, `${label} : page Diffusion express`);
    }
  });
});

describe("T150 : l'admin retire, donne ou supprime l'écran lié par erreur à la campagne de A", () => {
  const linksOfCampaignA = async () =>
    (await f.handle.db.select().from(campaignScreens).where(eq(campaignScreens.campaignId, f.ids.campaignA))).map((l) => l.screenId).sort();
  const auditOf = async (action: string, screenId: string) =>
    (await f.handle.db.select().from(auditLog).where(and(eq(auditLog.action, action), eq(auditLog.targetId, screenId)))).map((a) => a.details);

  it("retrait de l'écran de B : plus bloqué par la campagne de A, son lien est retiré et compté au journal, sans la nommer", async () => {
    const { db } = f.handle;
    // Ce qui bloquerait l'écran de B pour lui-même (sa campagne en cours, ses diffusions) est retiré d'abord.
    await db.delete(campaignScreens).where(eq(campaignScreens.campaignId, f.ids.campaignB));
    await db.delete(expressBroadcastScreens).where(eq(expressBroadcastScreens.screenId, f.ids.screenB));
    await f.data.screens.assignWithXiboJob(f.ctx.admin, f.ids.screenB, null);
    expect((await db.select().from(screens).where(eq(screens.id, f.ids.screenB)))[0]!.clientId).toBeNull();
    expect(await linksOfCampaignA()).toEqual([f.ids.screenA]);
    const [details] = await auditOf("screen.unassign", f.ids.screenB);
    expect(details).toMatchObject({ name: "Comptoir pains", removedForeignCampaigns: 1 });
    expect(JSON.stringify(details)).not.toContain(f.ids.campaignA);
    expect(JSON.stringify(details)).not.toContain("Petit-déj");
  });

  it("écran sans client lié par erreur à la campagne de A, donné à B : lien retiré (compté sur la ligne « attribué »)", async () => {
    const { db } = f.handle;
    await db.insert(campaignScreens).values({ campaignId: f.ids.campaignA, screenId: f.ids.screenFree });
    await f.data.screens.assignWithXiboJob(f.ctx.admin, f.ids.screenFree, f.ids.B, { name: "Four" });
    expect(await linksOfCampaignA()).toEqual([f.ids.screenA, f.ids.screenB].sort());
    const [details] = await auditOf("screen.assign", f.ids.screenFree);
    expect(details).toMatchObject({ removedForeignCampaigns: 1 });
    // B ne voit jamais la campagne de A pour autant.
    expect((await f.data.campaigns.list(f.ctx.b)).map((c) => c.id)).not.toContain(f.ids.campaignA);
  });

  it("suppression d'un écran sans client lié par erreur : acceptée, lien retiré, compté au journal", async () => {
    const { db } = f.handle;
    await db.insert(campaignScreens).values({ campaignId: f.ids.campaignA, screenId: f.ids.screenFree });
    const { alreadyRequested } = await f.data.screens.requestDeletion(f.ctx.admin, f.ids.screenFree);
    expect(alreadyRequested).toBe(false);
    expect(await linksOfCampaignA()).toEqual([f.ids.screenA, f.ids.screenB].sort());
    const [details] = await auditOf("screen.delete_requested", f.ids.screenFree);
    expect(details).toMatchObject({ name: "Nouvel écran", removedForeignCampaigns: 1 });
  });

  // T197 : le refus (montré seulement à l'équipe Tevee) nomme désormais la campagne et son client.
  it("suppression refusée si la campagne liée a encore un passage enregistré sur le groupe de l'écran, en la nommant avec son client", async () => {
    const { db } = f.handle;
    await db.update(screens).set({ xiboDisplayGroupId: 203 }).where(eq(screens.id, f.ids.screenFree));
    await db.insert(campaignScreens).values({ campaignId: f.ids.campaignA, screenId: f.ids.screenFree });
    await db.insert(campaignXiboEvents).values({ campaignId: f.ids.campaignA, xiboEventId: 777, displayGroupId: 203 });
    const error = await f.data.screens.requestDeletion(f.ctx.admin, f.ids.screenFree).then(
      () => null,
      (e: unknown) => e,
    );
    expect(error).toBeInstanceOf(ScreenInCampaignsError);
    const [campaignA] = await db.select().from(campaigns).where(eq(campaigns.id, f.ids.campaignA));
    expect((error as Error).message).toContain(`${campaignA!.name} (Le Comptoir)`);
    expect((error as ScreenInCampaignsError).otherClientCampaigns.map((c) => c.id)).toEqual([f.ids.campaignA]);
    expect(await linksOfCampaignA()).toEqual([f.ids.screenA, f.ids.screenB, f.ids.screenFree].sort());
    expect((await db.select().from(screens).where(eq(screens.id, f.ids.screenFree)))[0]!.deletingAt).toBeNull();
  });
});

describe("T150 tour 2 : reprise, remplacement, arrêt et désactivation avec un lien vers l'écran de B", () => {
  const RESUME_MISSING = translate("fr", "campaignError.screensMissingResume");
  const errorOf = (p: Promise<unknown>) =>
    p.then(
      () => null,
      (e: unknown) => e,
    );
  /** Campagne de A en pause, média envoyé et écran de A préparé ; l'écran de B n'est pas préparé. */
  async function pausedCampaignOfA() {
    const { db } = f.handle;
    await makeExpressReady(db, { mediaIds: [f.ids.mediaA], screenIds: [f.ids.screenA] });
    await db.update(campaigns).set({ status: "paused" }).where(eq(campaigns.id, f.ids.campaignA));
  }

  it("reprise d'une campagne en pause : l'écran de B (pas prêt) est ignoré, jamais nommé ; reprise sur l'écran de A", async () => {
    await pausedCampaignOfA();
    for (const [label, ctx] of accountsOfA) {
      await f.handle.db.update(campaigns).set({ status: "paused" }).where(eq(campaigns.id, f.ids.campaignA));
      const error = await errorOf(f.data.campaigns.setStatusWithSyncJob(ctx, f.ids.campaignA, "active"));
      expect(error, label).toBeNull();
      expect((await f.handle.db.select().from(campaigns).where(eq(campaigns.id, f.ids.campaignA)))[0]!.status, label).toBe("active");
    }
  });

  it("reprise d'une campagne liée seulement à l'écran de B : « choisissez au moins un écran », sans son nom", async () => {
    await pausedCampaignOfA();
    await f.handle.db
      .delete(campaignScreens)
      .where(and(eq(campaignScreens.campaignId, f.ids.campaignA), eq(campaignScreens.screenId, f.ids.screenA)));
    for (const ctx of [f.ctx.a, f.ctx.adminAsA]) {
      const error = await errorOf(f.data.campaigns.setStatusWithSyncJob(ctx, f.ids.campaignA, "active"));
      expect(error).toBeInstanceOf(ValidationError);
      expect((error as Error).message).toBe(RESUME_MISSING);
      expect((error as Error).message).not.toContain("Comptoir pains");
    }
  });

  it("« Remplacera la diffusion en cours » : rien de B, la diffusion n'a plus d'écran de A (compte sans limite et gérant)", async () => {
    const now = new Date();
    for (const [label, ctx] of accountsOfA) {
      const found = await f.data.expressBroadcasts.replacementsFor(ctx, [f.ids.screenA], now);
      const mine = found.find((r) => r.broadcastId === f.ids.expressA);
      expect(mine, label).toMatchObject({ screenIds: [f.ids.screenA], remainingScreenIds: [] });
      if ("remainingElsewhere" in mine!) expect(mine!.remainingElsewhere, label).toBe(0);
      expectNothingOfB(found, `${label} : remplacement`);
    }
  });

  it("arrêt de la diffusion et désactivation du client : la tâche ne cite jamais l'écran de B", async () => {
    const { job } = await f.data.expressBroadcasts.requestCancel(f.ctx.a, f.ids.expressA, new Date());
    expect(job.payload.screenIds).toEqual([f.ids.screenA]);
    // Désactivation de A (nouvelle diffusion en cours, même lien étranger).
    const { db } = f.handle;
    await db.delete(jobs);
    await db
      .update(expressBroadcasts)
      .set({ status: "active", xiboEventId: 4_321 })
      .where(eq(expressBroadcasts.id, f.ids.expressA));
    await f.data.clients.setActive(f.ctx.admin, f.ids.A, false, new Date());
    const syncs = (await db.select().from(jobs).where(eq(jobs.type, "sync_express"))).filter((j) => j.payload.broadcastId === f.ids.expressA);
    expect(syncs).toHaveLength(1);
    expect(syncs[0]!.payload.screenIds).toEqual([f.ids.screenA]);
    expectNothingOfB(await db.select().from(jobs).where(eq(jobs.clientId, f.ids.A)), "tâches de A");
  });

  it("écran de A repris par une diffusion plus récente, lien vers l'écran de B encore « visé » : la liste garde l'écran de A", async () => {
    const { db } = f.handle;
    await db
      .update(expressBroadcastScreens)
      .set({ releasedAt: new Date() })
      .where(and(eq(expressBroadcastScreens.broadcastId, f.ids.expressA), eq(expressBroadcastScreens.screenId, f.ids.screenA)));
    for (const [label, ctx] of [
      ["compte sans limite", f.ctx.a],
      ["admin global", f.ctx.admin],
    ] as [string, AccessContext][]) {
      const byBroadcast = await f.data.expressBroadcasts.screensByBroadcast(ctx, [f.ids.expressA]);
      expect(byBroadcast.get(f.ids.expressA), label).toEqual([f.ids.screenA]);
    }
  });
});
