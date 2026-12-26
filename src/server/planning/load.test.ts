// T11a : planning de la semaine lu par la garde (contenu, diffusions express,
// filtres, couleurs) et isolation : client A / client B, gérant limité à
// Bastille, admin dans l'espace de A.
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { AccessContext } from "@/server/auth";
import { createFixture, type Fixture } from "@/server/auth/test-fixtures";
import { occurrences } from "@/server/campaigns/occurrences";
import {
  campaignScreens,
  campaigns,
  expressBroadcastScreens,
  expressBroadcasts,
  restaurants,
  screens,
  userRestaurants,
  users,
} from "@/server/db/schema";
import { loadPlanningWeek, type PlanningWeek } from "./load";
import { CAMPAIGN_COLOR_COUNT, EXPRESS_COLOR_INDEX, planningWeekFrame } from "./week";

let f: Fixture;
beforeEach(async () => {
  f = await createFixture();
}, 30_000);
afterEach(async () => {
  await f?.handle.close();
});

/** Jeudi 26 novembre 2026, 10:30 à Paris. */
const now = new Date("2026-11-26T09:30:00Z");

const spans = (week: PlanningWeek) =>
  week.days.map((d) => d.blocks.map((b) => [b.name, b.from, b.to, b.startText, b.endText]));
const names = (week: PlanningWeek) => week.legend.map((l) => l.name);

async function addCampaign(name: string, screenIds: string[], over: Partial<typeof campaigns.$inferInsert> = {}) {
  const [c] = await f.handle.db
    .insert(campaigns)
    .values({
      clientId: f.ids.A,
      name,
      frequency: "daily",
      startTime: "18:00",
      endTime: "20:00",
      startDate: "2026-11-01",
      mode: "rotation",
      ...over,
    })
    .returning();
  if (screenIds.length > 0) await f.handle.db.insert(campaignScreens).values(screenIds.map((screenId) => ({ campaignId: c!.id, screenId })));
  return c!.id;
}

async function addScreen(name: string, restaurantId: string | null, n: number) {
  const [s] = await f.handle.db
    .insert(screens)
    .values({ clientId: f.ids.A, restaurantId, name, xiboDisplayId: 600 + n, xiboDisplayGroupId: 700 + n })
    .returning();
  return s!.id;
}

describe("contenu de la semaine (client A)", () => {
  it("campagne active chaque jour 08:00–11:00, en heure de Paris ; ligne maintenant ; rien de B", async () => {
    const { data, ctx, ids } = f;
    const week = await loadPlanningWeek(ctx.a, {}, now, data);
    expect(week).toMatchObject({
      monday: "2026-11-23",
      title: "Semaine du 23 novembre 2026",
      current: true,
      weekOffset: 0,
      canGoBack: true,
      canGoForward: true,
      empty: false,
      range: { from: 480, to: 1440 },
      now: { day: "2026-11-26", minute: 630 },
      screens: [{ id: ids.screenA, name: "Vitrine", restaurantId: ids.restaurantA }],
      restaurants: [],
      activeScreenId: null,
      activeRestaurantId: null,
    });
    expect(spans(week)).toEqual(Array(7).fill([["Petit-déj", 480, 660, "08:00", "11:00"]]));
    expect(week.days[0]!.blocks[0]).toMatchObject({
      kind: "campaign",
      sourceId: ids.campaignA,
      mode: "replace",
      screenNames: ["Vitrine"],
      screenCount: 1,
      otherScreenCount: 0,
      lane: 0,
      laneCount: 1,
    });
    expect(week.legend).toEqual([
      expect.objectContaining({ kind: "campaign", sourceId: ids.campaignA, name: "Petit-déj", description: "Remplace le contenu habituel" }),
    ]);
    const text = JSON.stringify(week);
    for (const secret of ["Viennoiseries", "Comptoir pains", "Croissants", ids.campaignB, ids.screenB, ids.expressB, ids.B]) {
      expect(text).not.toContain(secret);
    }
  });

  it("les blocs de la campagne sont exactement ses `occurrences` de la semaine", async () => {
    const { data, ctx, ids, handle } = f;
    const [row] = await handle.db.select().from(campaigns).where(eq(campaigns.id, ids.campaignA));
    const frame = planningWeekFrame(now);
    const expected = occurrences(row!, frame.start, frame.end);
    const week = await loadPlanningWeek(ctx.a, {}, now, data);
    const blocks = week.days.flatMap((d) => d.blocks);
    expect(blocks).toHaveLength(expected.length);
    expect(expected[0]).toEqual({ start: new Date("2026-11-23T07:00:00Z"), end: new Date("2026-11-23T10:00:00Z") });
  });

  it("semaine précédente : la diffusion express du vendredi 20 (11:00–12:00), la campagne pas encore commencée", async () => {
    const { data, ctx, ids } = f;
    const week = await loadPlanningWeek(ctx.a, { weekOffset: -1 }, now, data);
    expect(week).toMatchObject({ monday: "2026-11-16", current: false, now: null, weekOffset: -1 });
    expect(spans(week)[4]).toEqual([["Diffusion express\u00a0: Promo café", 660, 720, "11:00", "12:00"]]);
    expect(week.days[4]!.blocks[0]).toMatchObject({ kind: "express", sourceId: ids.expressA, mode: null, colorIndex: EXPRESS_COLOR_INDEX, screenNames: ["Vitrine"] });
    expect(week.legend).toEqual([
      expect.objectContaining({ kind: "express", name: "Diffusion express\u00a0: Promo café", description: "Diffusion express — passe devant tout" }),
    ]);
  });

  it("campagne en pause ou en suppression : absente ; semaine vide", async () => {
    const { data, ctx, ids, handle } = f;
    await handle.db.update(campaigns).set({ status: "paused" }).where(eq(campaigns.id, ids.campaignA));
    const paused = await loadPlanningWeek(ctx.a, {}, now, data);
    expect(paused).toMatchObject({ empty: true, legend: [], range: { from: 480, to: 1440 } });
    expect(paused.days.every((d) => d.blocks.length === 0)).toBe(true);
    await handle.db.update(campaigns).set({ status: "active", deletingAt: now }).where(eq(campaigns.id, ids.campaignA));
    expect((await loadPlanningWeek(ctx.a, {}, now, data)).empty).toBe(true);
  });

  it("campagne sans aucun écran : ne passe nulle part, absente", async () => {
    const { data, ctx } = f;
    await addCampaign("Sans écran", []);
    expect(names(await loadPlanningWeek(ctx.a, {}, now, data))).toEqual(["Petit-déj"]);
  });

  it("diffusions express : en attente, en cours, terminée montrées ; annulée à la main ou échouée absentes", async () => {
    const { data, ctx, ids, handle } = f;
    const shownFor = async (status: "pending" | "active" | "ended" | "cancelled" | "failed") => {
      await handle.db.update(expressBroadcasts).set({ status }).where(eq(expressBroadcasts.id, ids.expressA));
      return (await loadPlanningWeek(ctx.a, { weekOffset: -1 }, now, data)).legend.length;
    };
    expect(await shownFor("pending")).toBe(1);
    expect(await shownFor("active")).toBe(1);
    expect(await shownFor("ended")).toBe(1);
    expect(await shownFor("cancelled")).toBe(0);
    expect(await shownFor("failed")).toBe(0);
  });

  it("écran repris (releasedAt) : vue par écran coupée à la reprise ; vue « tous » jusqu'à la dernière fin", async () => {
    const { data, ctx, ids, handle } = f;
    const comptoir = await addScreen("Comptoir", null, 1);
    const salle = await addScreen("Salle", null, 2);
    await handle.db.insert(expressBroadcastScreens).values([
      { broadcastId: ids.expressA, screenId: comptoir },
      // Repris avant même le début : n'y a jamais passé.
      { broadcastId: ids.expressA, screenId: salle, releasedAt: new Date("2026-11-20T09:00:00Z") },
    ]);
    // Vitrine reprise à 11:30 (Paris) par une diffusion plus récente.
    await handle.db
      .update(expressBroadcastScreens)
      .set({ releasedAt: new Date("2026-11-20T10:30:00Z") })
      .where(eq(expressBroadcastScreens.screenId, ids.screenA));
    const all = await loadPlanningWeek(ctx.a, { weekOffset: -1 }, now, data);
    expect(all.days[4]!.blocks.map((b) => [b.from, b.to, b.screenNames])).toEqual([[660, 720, ["Comptoir", "Vitrine"]]]);
    const vitrine = await loadPlanningWeek(ctx.a, { weekOffset: -1, screenId: ids.screenA }, now, data);
    expect(vitrine.activeScreenId).toBe(ids.screenA);
    expect(vitrine.days[4]!.blocks.map((b) => [b.from, b.to, b.endText])).toEqual([[660, 690, "11:30"]]);
    const onComptoir = await loadPlanningWeek(ctx.a, { weekOffset: -1, screenId: comptoir }, now, data);
    expect(onComptoir.days[4]!.blocks.map((b) => [b.from, b.to])).toEqual([[660, 720]]);
    const onSalle = await loadPlanningWeek(ctx.a, { weekOffset: -1, screenId: salle }, now, data);
    expect(onSalle).toMatchObject({ activeScreenId: salle, empty: true });
  });

  it("diffusion remplacée partout (annulée, raison « remplacée ») : montrée jusqu'à la reprise", async () => {
    const { data, ctx, ids, handle } = f;
    await handle.db.update(expressBroadcasts).set({ status: "cancelled", cancelReason: "replaced" }).where(eq(expressBroadcasts.id, ids.expressA));
    await handle.db
      .update(expressBroadcastScreens)
      .set({ releasedAt: new Date("2026-11-20T10:15:00Z") })
      .where(eq(expressBroadcastScreens.broadcastId, ids.expressA));
    const week = await loadPlanningWeek(ctx.a, { weekOffset: -1 }, now, data);
    expect(week.days[4]!.blocks.map((b) => [b.from, b.to, b.screenNames])).toEqual([[660, 675, ["Vitrine"]]]);
  });

  it("couleurs : ordre de création, stables d'une semaine à l'autre et quand une campagne est en pause", async () => {
    const { data, ctx, ids, handle } = f;
    const created: string[] = [ids.campaignA];
    for (let i = 1; i <= CAMPAIGN_COLOR_COUNT + 1; i++) {
      const id = await addCampaign(`C${i}`, [ids.screenA], { startTime: `${String(11 + i).padStart(2, "0")}:00`, endTime: `${String(12 + i).padStart(2, "0")}:00` });
      await handle.db.update(campaigns).set({ createdAt: new Date(Date.UTC(2026, 10, 1, i)) }).where(eq(campaigns.id, id));
      created.push(id);
    }
    await handle.db.update(campaigns).set({ createdAt: new Date(Date.UTC(2026, 9, 1)) }).where(eq(campaigns.id, ids.campaignA));
    const colors = (week: PlanningWeek) => Object.fromEntries(week.legend.map((l) => [l.sourceId, l.colorIndex]));
    const thisWeek = colors(await loadPlanningWeek(ctx.a, {}, now, data));
    expect(created.map((id) => thisWeek[id])).toEqual([0, 1, 2, 3, 4, 5, 0, 1]);
    expect(colors(await loadPlanningWeek(ctx.a, { weekOffset: 3 }, now, data))).toEqual(thisWeek);
    await handle.db.update(campaigns).set({ status: "paused" }).where(eq(campaigns.id, created[2]!));
    const afterPause = colors(await loadPlanningWeek(ctx.a, {}, now, data));
    expect(afterPause[created[3]!]).toBe(3);
    expect(afterPause[created[2]!]).toBeUndefined();
    // Légende dans l'ordre de création.
    expect(names(await loadPlanningWeek(ctx.a, {}, now, data))).toEqual(["Petit-déj", "C1", "C3", "C4", "C5", "C6", "C7"]);
  });
});

describe("isolation entre clients", () => {
  it("B ne voit que ses données ; filtres avec les identifiants de l'autre client ignorés", async () => {
    const { data, ctx, ids } = f;
    const plain = await loadPlanningWeek(ctx.a, {}, now, data);
    for (const query of [
      { screenId: ids.screenB, restaurantId: ids.restaurantB },
      { screenId: ids.screenFree },
      { screenId: "\u0000", restaurantId: "x".repeat(5000) },
      { screenId: 42, restaurantId: ["a"] },
    ]) {
      const week = await loadPlanningWeek(ctx.a, query, now, data);
      expect(week).toEqual(plain);
      expect(JSON.stringify(week)).not.toContain(ids.screenB);
    }
    const forB = await loadPlanningWeek(ctx.b, { screenId: ids.screenA }, now, data);
    expect(forB.activeScreenId).toBeNull();
    expect(names(forB)).toEqual(["Viennoiseries"]);
    expect(forB.screens.map((s) => s.name)).toEqual(["Comptoir pains"]);
    const textB = JSON.stringify([forB, await loadPlanningWeek(ctx.b, { weekOffset: -1 }, now, data)]);
    for (const secret of ["Petit-déj", "Vitrine", "Promo café", ids.campaignA, ids.expressA, ids.screenA]) {
      expect(textB).not.toContain(secret);
    }
  });

  it("admin dans l'espace de A = vue de A", async () => {
    const { data, ctx } = f;
    for (const offset of [0, -1]) {
      expect(await loadPlanningWeek(ctx.adminAsA, { weekOffset: offset }, now, data)).toEqual(
        await loadPlanningWeek(ctx.a, { weekOffset: offset }, now, data),
      );
    }
  });

  it("contexte invalide : refusé par la garde", async () => {
    const { data } = f;
    await expect(loadPlanningWeek({ userId: "", role: "client", clientId: null }, {}, now, data)).rejects.toThrow();
  });
});

describe("restaurants : filtres, gérant limité à Bastille", () => {
  const r = { bastille: "", montmartre: "", comptoir: "", salle: "", mixte: "", montmartreOnly: "", bastilleOnly: "", eMixte: "" };
  let gerant: AccessContext;

  beforeEach(async () => {
    const { db } = f.handle;
    r.bastille = f.ids.restaurantA;
    await db.update(restaurants).set({ name: "Bastille" }).where(eq(restaurants.id, r.bastille));
    const [m] = await db.insert(restaurants).values({ clientId: f.ids.A, name: "Montmartre" }).returning();
    r.montmartre = m!.id;
    await db.update(screens).set({ restaurantId: r.bastille }).where(eq(screens.id, f.ids.screenA));
    r.comptoir = await addScreen("Comptoir", r.bastille, 1);
    r.salle = await addScreen("Salle Montmartre", r.montmartre, 2);
    r.mixte = await addCampaign("Campagne mixte", [f.ids.screenA, r.salle]);
    r.montmartreOnly = await addCampaign("Campagne Montmartre", [r.salle], { startTime: "12:00", endTime: "14:00" });
    r.bastilleOnly = await addCampaign("Campagne Bastille", [r.comptoir], { startTime: "06:30", endTime: "07:30" });
    const [e] = await db
      .insert(expressBroadcasts)
      .values({
        clientId: f.ids.A,
        mediaId: f.ids.mediaA,
        status: "active",
        startsAt: new Date("2026-11-25T14:00:00Z"),
        endsAt: new Date("2026-11-25T16:00:00Z"),
      })
      .returning();
    r.eMixte = e!.id;
    await db.insert(expressBroadcastScreens).values([
      { broadcastId: r.eMixte, screenId: f.ids.screenA },
      { broadcastId: r.eMixte, screenId: r.salle },
    ]);
    const [g] = await db
      .insert(users)
      .values({ email: "bastille@comptoir.example.com", name: "Gérant Bastille", role: "client", clientId: f.ids.A, limitedToRestaurants: true })
      .returning();
    await db.insert(userRestaurants).values({ userId: g!.id, restaurantId: r.bastille, clientId: f.ids.A });
    gerant = { userId: g!.id, role: "client", clientId: f.ids.A, restaurantIds: [r.bastille] };
  });

  it("franchisé : liste des restaurants, filtre Montmartre = blocs qui visent un écran de Montmartre", async () => {
    const { data, ctx } = f;
    const all = await loadPlanningWeek(ctx.a, {}, now, data);
    expect(all.restaurants.map((x) => x.name)).toEqual(["Bastille", "Montmartre"]);
    expect(all.screens.map((s) => s.name)).toEqual(["Comptoir", "Salle Montmartre", "Vitrine"]);
    expect(names(all)).toEqual(["Petit-déj", "Campagne mixte", "Campagne Montmartre", "Campagne Bastille", "Diffusion express\u00a0: Promo café"]);
    expect(all.range).toEqual({ from: 360, to: 1440 });
    const montmartre = await loadPlanningWeek(ctx.a, { restaurantId: r.montmartre }, now, data);
    expect(montmartre.activeRestaurantId).toBe(r.montmartre);
    expect(names(montmartre)).toEqual(["Campagne mixte", "Campagne Montmartre", "Diffusion express\u00a0: Promo café"]);
    // Plage : plus de bloc avant 08:00 dans ce filtre.
    expect(montmartre.range).toEqual({ from: 480, to: 1440 });
    // Le bloc garde tous les écrans visés (information), pas seulement ceux du filtre.
    const mixte = montmartre.days[0]!.blocks.find((b) => b.sourceId === r.mixte)!;
    expect(mixte.screenNames).toEqual(["Salle Montmartre", "Vitrine"]);
    // Mercredi : diffusion 15:00–17:00 et campagne mixte 18:00–20:00.
    expect(spans(montmartre)[2]).toEqual([
      ["Campagne Montmartre", 720, 840, "12:00", "14:00"],
      ["Diffusion express\u00a0: Promo café", 900, 1020, "15:00", "17:00"],
      ["Campagne mixte", 1080, 1200, "18:00", "20:00"],
    ]);
  });

  it("écran et restaurant : écran du restaurant → les deux ; écran d'un autre restaurant → restaurant ignoré", async () => {
    const { data, ctx } = f;
    const both = await loadPlanningWeek(ctx.a, { screenId: r.comptoir, restaurantId: r.bastille }, now, data);
    expect(both).toMatchObject({ activeScreenId: r.comptoir, activeRestaurantId: r.bastille });
    expect(names(both)).toEqual(["Campagne Bastille"]);
    const incoherent = await loadPlanningWeek(ctx.a, { screenId: r.comptoir, restaurantId: r.montmartre }, now, data);
    expect(incoherent).toMatchObject({ activeScreenId: r.comptoir, activeRestaurantId: null });
    expect(names(incoherent)).toEqual(["Campagne Bastille"]);
  });

  it("admin dans l'espace de A = vue du franchisé, filtres compris", async () => {
    const { data, ctx } = f;
    const query = { restaurantId: r.montmartre };
    expect(await loadPlanningWeek(ctx.adminAsA, query, now, data)).toEqual(await loadPlanningWeek(ctx.a, query, now, data));
  });

  it("gérant : seulement les blocs qui visent ses écrans ; écrans de Montmartre comptés, jamais nommés", async () => {
    const { data } = f;
    const week = await loadPlanningWeek(gerant, {}, now, data);
    expect(week.screens.map((s) => s.name)).toEqual(["Comptoir", "Vitrine"]);
    // Un seul restaurant pour lui : pas de filtre par restaurant.
    expect(week.restaurants).toEqual([]);
    expect(names(week)).toEqual(["Petit-déj", "Campagne mixte", "Campagne Bastille", "Diffusion express\u00a0: Promo café"]);
    const mixte = week.days[0]!.blocks.find((b) => b.sourceId === r.mixte)!;
    expect(mixte).toMatchObject({ screenNames: ["Vitrine"], screenCount: 1, otherScreenCount: 1 });
    const express = week.days[2]!.blocks.find((b) => b.kind === "express")!;
    expect(express).toMatchObject({ screenNames: ["Vitrine"], screenCount: 1, otherScreenCount: 1 });
    const text = JSON.stringify(week);
    for (const secret of ["Montmartre", r.salle, r.montmartre, r.montmartreOnly]) expect(text).not.toContain(secret);
  });

  it("gérant : écran ou restaurant de Montmartre dans les filtres → ignorés, sans fuite", async () => {
    const { data } = f;
    const plain = await loadPlanningWeek(gerant, {}, now, data);
    for (const query of [{ screenId: r.salle }, { restaurantId: r.montmartre }, { screenId: r.salle, restaurantId: r.montmartre }, { restaurantId: r.bastille }]) {
      const week = await loadPlanningWeek(gerant, query, now, data);
      expect(week).toEqual(plain);
    }
    const vitrine = await loadPlanningWeek(gerant, { screenId: f.ids.screenA }, now, data);
    expect(names(vitrine)).toEqual(["Petit-déj", "Campagne mixte", "Diffusion express\u00a0: Promo café"]);
  });

  it("gérant : écran repris à une diffusion partagée → la diffusion ne lui est plus visible (règle de la garde)", async () => {
    const { data, handle } = f;
    await handle.db
      .update(expressBroadcastScreens)
      .set({ releasedAt: new Date("2026-11-25T15:00:00Z") })
      .where(eq(expressBroadcastScreens.screenId, f.ids.screenA));
    const week = await loadPlanningWeek(gerant, {}, now, data);
    expect(week.legend.some((l) => l.kind === "express")).toBe(false);
    // Le franchisé la voit encore : coupée à 16:00 sur la Vitrine, jusqu'à 17:00 sur la Salle.
    const franchise = await loadPlanningWeek(f.ctx.a, { screenId: f.ids.screenA }, now, data);
    expect(franchise.days[2]!.blocks.find((b) => b.kind === "express")).toMatchObject({ from: 900, to: 960, endText: "16:00" });
  });
});

describe("dépôt : écrans des diffusions avec leur reprise", () => {
  it("jamais les diffusions d'un autre client", async () => {
    const { data, ctx, ids } = f;
    const forA = await data.expressBroadcasts.screenPeriods(ctx.a, [ids.expressA, ids.expressB]);
    expect([...forA.keys()]).toEqual([ids.expressA]);
    expect(forA.get(ids.expressA)).toEqual([{ screenId: ids.screenA, releasedAt: null }]);
    expect((await data.expressBroadcasts.screenPeriods(ctx.b, [ids.expressA])).size).toBe(0);
    expect((await data.expressBroadcasts.screenPeriods(ctx.adminAsA, [ids.expressB])).size).toBe(0);
    await expect(data.expressBroadcasts.screenPeriods(ctx.a, ["\u0000"])).rejects.toThrow();
  });

  it("gérant limité à Bastille : seulement ses écrans, jamais Montmartre ni B ; écran repris → diffusion partagée invisible", async () => {
    const { data, ids, handle } = f;
    const { db } = handle;
    const bastille = ids.restaurantA;
    const [m] = await db.insert(restaurants).values({ clientId: ids.A, name: "Montmartre" }).returning();
    await db.update(screens).set({ restaurantId: bastille }).where(eq(screens.id, ids.screenA));
    const salle = await addScreen("Salle Montmartre", m!.id, 2);
    const broadcast = async (screenIds: string[]) => {
      const [e] = await db
        .insert(expressBroadcasts)
        .values({
          clientId: ids.A,
          mediaId: ids.mediaA,
          status: "active",
          startsAt: new Date("2026-11-25T14:00:00Z"),
          endsAt: new Date("2026-11-25T16:00:00Z"),
        })
        .returning();
      await db.insert(expressBroadcastScreens).values(screenIds.map((screenId) => ({ broadcastId: e!.id, screenId })));
      return e!.id;
    };
    const mixte = await broadcast([ids.screenA, salle]);
    const montmartreOnly = await broadcast([salle]);
    const [g] = await db
      .insert(users)
      .values({ email: "bastille2@comptoir.example.com", name: "Gérant Bastille", role: "client", clientId: ids.A, limitedToRestaurants: true })
      .returning();
    await db.insert(userRestaurants).values({ userId: g!.id, restaurantId: bastille, clientId: ids.A });
    const gerantBastille: AccessContext = { userId: g!.id, role: "client", clientId: ids.A, restaurantIds: [bastille] };

    const periods = await data.expressBroadcasts.screenPeriods(gerantBastille, [mixte, montmartreOnly, ids.expressB]);
    // (1) seule la diffusion mixte, avec seulement la Vitrine ; (2) Montmartre seul et B absents.
    expect([...periods.keys()]).toEqual([mixte]);
    expect(periods.get(mixte)).toEqual([{ screenId: ids.screenA, releasedAt: null }]);
    expect(JSON.stringify([...periods])).not.toContain(salle);
    // Le franchisé, lui, reçoit les deux écrans.
    expect((await data.expressBroadcasts.screenPeriods(f.ctx.a, [mixte])).get(mixte)?.map((p) => p.screenId).sort()).toEqual(
      [ids.screenA, salle].sort(),
    );
    // (3) Vitrine reprise par une diffusion plus récente : la diffusion partagée ne passe plus chez lui.
    await db
      .update(expressBroadcastScreens)
      .set({ releasedAt: new Date("2026-11-25T15:00:00Z") })
      .where(eq(expressBroadcastScreens.screenId, ids.screenA));
    expect((await data.expressBroadcasts.screenPeriods(gerantBastille, [mixte, montmartreOnly, ids.expressB])).size).toBe(0);
  });
});
