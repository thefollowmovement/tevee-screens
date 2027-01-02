// T11a QA : planning lu par la garde, cas limites (diffusions sur plusieurs
// jours / semaines, reprise d'écran par restaurant, gérant et diffusion
// partagée, identifiants forgés, données incohérentes entre clients,
// changements d'heure, campagne sans fin).
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { AccessContext } from "@/server/auth";
import { createFixture, type Fixture } from "@/server/auth/test-fixtures";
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

let f: Fixture;
beforeEach(async () => {
  f = await createFixture();
}, 30_000);
afterEach(async () => {
  await f?.handle.close();
});

/** Jeudi 26 novembre 2026, 10:30 à Paris. */
const now = new Date("2026-11-26T09:30:00Z");

const spans = (week: PlanningWeek) => week.days.map((d) => d.blocks.map((b) => [b.name, b.from, b.to, b.startText, b.endText]));
const names = (week: PlanningWeek) => week.legend.map((l) => l.name);

async function addCampaign(name: string, screenIds: string[], over: Partial<typeof campaigns.$inferInsert> = {}) {
  const [c] = await f.handle.db
    .insert(campaigns)
    .values({ clientId: f.ids.A, name, frequency: "daily", startTime: "18:00", endTime: "20:00", startDate: "2026-11-01", mode: "rotation", ...over })
    .returning();
  if (screenIds.length > 0) await f.handle.db.insert(campaignScreens).values(screenIds.map((screenId) => ({ campaignId: c!.id, screenId })));
  return c!.id;
}

async function addScreen(name: string, restaurantId: string | null, n: number, clientId = f.ids.A) {
  const [s] = await f.handle.db
    .insert(screens)
    .values({ clientId, restaurantId, name, xiboDisplayId: 800 + n, xiboDisplayGroupId: 900 + n })
    .returning();
  return s!.id;
}

async function addBroadcast(startsAt: string, endsAt: string, links: { screenId: string; releasedAt?: Date | null }[], over: Partial<typeof expressBroadcasts.$inferInsert> = {}) {
  const [e] = await f.handle.db
    .insert(expressBroadcasts)
    .values({ clientId: f.ids.A, mediaId: f.ids.mediaA, status: "active", startsAt: new Date(startsAt), endsAt: new Date(endsAt), ...over })
    .returning();
  if (links.length > 0) await f.handle.db.insert(expressBroadcastScreens).values(links.map((l) => ({ broadcastId: e!.id, ...l })));
  return e!.id;
}

describe("diffusions express et campagnes longues", () => {
  it("diffusion du samedi 22:00 au lundi 06:00 : samedi, dimanche cette semaine ; lundi la suivante (plage dès 00:00)", async () => {
    const { data, ctx, ids } = f;
    // Samedi 28 nov. 22:00 Paris = 21:00 UTC ; lundi 30 nov. 06:00 Paris = 05:00 UTC.
    const e = await addBroadcast("2026-11-28T21:00:00Z", "2026-11-30T05:00:00Z", [{ screenId: ids.screenA }], { status: "pending" });
    const week = await loadPlanningWeek(ctx.a, {}, now, data);
    const express = (w: PlanningWeek) => w.days.map((d) => d.blocks.filter((b) => b.sourceId === e).map((b) => [b.from, b.to, b.endText]));
    expect(express(week)).toEqual([[], [], [], [], [], [[1320, 1440, "minuit"]], [[0, 1440, "minuit"]]]);
    expect(week.range.from).toBe(0);
    const next = await loadPlanningWeek(ctx.a, { weekOffset: 1 }, now, data);
    expect(express(next)).toEqual([[[0, 360, "06:00"]], [], [], [], [], [], []]);
    expect(next.legend.filter((l) => l.kind === "express").map((l) => l.sourceId)).toEqual([e]);
  });

  it("« une seule fois » du 20 novembre au 10 décembre : semaine du 30 novembre pleine, fin le jeudi 10 à midi, rien après", async () => {
    const { data, ctx, ids } = f;
    await addCampaign("Noël", [ids.screenA], { frequency: "once", startDate: "2026-11-20", endDate: "2026-12-10", startTime: "09:00", endTime: "12:00" });
    const noel = (w: PlanningWeek) => w.days.map((d) => d.blocks.filter((b) => b.name === "Noël").map((b) => [b.from, b.to]));
    expect(noel(await loadPlanningWeek(ctx.a, { weekOffset: 1 }, now, data))).toEqual(Array(7).fill([[0, 1440]]));
    expect(noel(await loadPlanningWeek(ctx.a, { weekOffset: 2 }, now, data))).toEqual([[[0, 1440]], [[0, 1440]], [[0, 1440]], [[0, 720]], [], [], []]);
    expect(names(await loadPlanningWeek(ctx.a, { weekOffset: 3 }, now, data))).not.toContain("Noël");
    expect(noel(await loadPlanningWeek(ctx.a, { weekOffset: -1 }, now, data))[4]).toEqual([[540, 1440]]);
  });

  it("campagne sans date de fin : présente en 2037 ; campagne terminée : absente", async () => {
    const { data, ctx, ids } = f;
    await addCampaign("Sans fin", [ids.screenA]);
    await addCampaign("Finie", [ids.screenA], { endDate: "2026-11-22" });
    const far = await loadPlanningWeek(ctx.a, { weekOffset: 10_000 }, now, data);
    expect(far.monday).toBe("2037-12-28");
    expect(names(far)).toEqual(["Petit-déj", "Sans fin"]);
    expect(names(await loadPlanningWeek(ctx.a, {}, now, data))).not.toContain("Finie");
    expect(names(await loadPlanningWeek(ctx.a, { weekOffset: -1 }, now, data))).toContain("Finie");
  });

  it("changement d'heure d'octobre lu depuis la base : « une seule fois » 25 octobre 01:00–04:00 → 01:00–04:00", async () => {
    const { data, ctx, ids } = f;
    await addCampaign("Nuit d'octobre", [ids.screenA], { frequency: "once", startDate: "2026-10-25", startTime: "01:00", endTime: "04:00" });
    const oct = new Date("2026-10-21T10:00:00Z");
    const week = await loadPlanningWeek(ctx.a, {}, oct, data);
    expect(week.monday).toBe("2026-10-19");
    expect(spans(week)[6]).toEqual([["Nuit d'octobre", 60, 240, "01:00", "04:00"]]);
    expect(week.range.from).toBe(60);
  });

  it("vue d'un restaurant : la diffusion finit à la reprise du dernier écran de CE restaurant", async () => {
    const { data, ctx, ids, handle } = f;
    const { db } = handle;
    await db.update(restaurants).set({ name: "Bastille" }).where(eq(restaurants.id, ids.restaurantA));
    const [m] = await db.insert(restaurants).values({ clientId: ids.A, name: "Montmartre" }).returning();
    const salle = await addScreen("Salle", m!.id, 1);
    // Mercredi 25 nov. 15:00–17:00 Paris ; Vitrine (Bastille) reprise à 15:30, Salle (Montmartre) jusqu'au bout.
    const e = await addBroadcast("2026-11-25T14:00:00Z", "2026-11-25T16:00:00Z", [
      { screenId: ids.screenA, releasedAt: new Date("2026-11-25T14:30:00Z") },
      { screenId: salle },
    ]);
    const block = (w: PlanningWeek) => w.days[2]!.blocks.find((b) => b.sourceId === e);
    expect(block(await loadPlanningWeek(ctx.a, {}, now, data))).toMatchObject({ from: 900, to: 1020, screenNames: ["Salle", "Vitrine"] });
    expect(block(await loadPlanningWeek(ctx.a, { restaurantId: ids.restaurantA }, now, data))).toMatchObject({ from: 900, to: 930, endText: "15:30" });
    expect(block(await loadPlanningWeek(ctx.a, { restaurantId: m!.id }, now, data))).toMatchObject({ from: 900, to: 1020, endText: "17:00" });
  });

  it("gérant Bastille + diffusion partagée : finit chez lui à sa fin, jamais le nom ni l'heure de reprise de Montmartre", async () => {
    const { data, ids, handle } = f;
    const { db } = handle;
    const [m] = await db.insert(restaurants).values({ clientId: ids.A, name: "Montmartre" }).returning();
    const salle = await addScreen("Salle Montmartre", m!.id, 1);
    // Salle reprise à 15:20 Paris ; Vitrine (Bastille) va au bout (17:00).
    const e = await addBroadcast("2026-11-25T14:00:00Z", "2026-11-25T16:00:00Z", [
      { screenId: ids.screenA },
      { screenId: salle, releasedAt: new Date("2026-11-25T14:20:00Z") },
    ]);
    const [g] = await db
      .insert(users)
      .values({ email: "gerant@qa.example.com", name: "Gérant", role: "client", clientId: ids.A, limitedToRestaurants: true })
      .returning();
    await db.insert(userRestaurants).values({ userId: g!.id, restaurantId: ids.restaurantA, clientId: ids.A });
    const gerant: AccessContext = { userId: g!.id, role: "client", clientId: ids.A, restaurantIds: [ids.restaurantA] };
    const week = await loadPlanningWeek(gerant, {}, now, data);
    expect(week.days[2]!.blocks.find((b) => b.sourceId === e)).toMatchObject({ from: 900, to: 1020, screenNames: ["Vitrine"] });
    const text = JSON.stringify(week);
    for (const secret of ["Salle Montmartre", "Montmartre", salle, m!.id, "15:20"]) expect(text).not.toContain(secret);
    // Filtre forgé avec l'écran de Montmartre : ignoré.
    expect(await loadPlanningWeek(gerant, { screenId: salle }, now, data)).toEqual(week);
  });

  it("deux diffusions qui se chevauchent + campagne : colonnes distinctes, légende campagne puis diffusions par début", async () => {
    const { data, ctx, ids } = f;
    const e1 = await addBroadcast("2026-11-24T08:00:00Z", "2026-11-24T10:00:00Z", [{ screenId: ids.screenA }], { status: "ended" });
    const e2 = await addBroadcast("2026-11-24T07:30:00Z", "2026-11-24T09:00:00Z", [{ screenId: ids.screenA }], { status: "ended" });
    const week = await loadPlanningWeek(ctx.a, {}, now, data);
    const tuesday = week.days[1]!.blocks;
    expect(tuesday).toHaveLength(3);
    expect(new Set(tuesday.map((b) => b.lane)).size).toBe(3);
    expect(tuesday.every((b) => b.laneCount === 3)).toBe(true);
    expect(week.legend.map((l) => l.sourceId)).toEqual([ids.campaignA, e2, e1]);
  });
});

describe("identifiants forgés et données incohérentes", () => {
  it("filtres : vide, espaces, majuscules, très long, nul, restaurant sans écran, requête nulle → « Tous », sans erreur", async () => {
    const { data, ctx, ids, handle } = f;
    const [m] = await handle.db.insert(restaurants).values({ clientId: ids.A, name: "Montmartre" }).returning();
    const [empty] = await handle.db.insert(restaurants).values({ clientId: ids.A, name: "Sans écran" }).returning();
    await addScreen("Salle", m!.id, 1);
    const plain = await loadPlanningWeek(ctx.a, {}, now, data);
    // Deux restaurants avec écrans : le filtre existe (le restaurant sans écran n'y est pas).
    expect(plain.restaurants.map((r) => r.id).sort()).toEqual([ids.restaurantA, m!.id].sort());
    for (const query of [
      { screenId: "", restaurantId: "" },
      { screenId: ` ${ids.screenA}`, restaurantId: `${ids.restaurantA} ` },
      { screenId: ids.screenA.toUpperCase(), restaurantId: ids.restaurantA.toUpperCase() },
      { screenId: "a".repeat(100_000), restaurantId: "\u0000".repeat(10) },
      { restaurantId: empty!.id },
      { screenId: ids.screenB, restaurantId: ids.restaurantB },
      { screenId: { toString: () => ids.screenA }, restaurantId: [ids.restaurantA] },
      { weekOffset: "1" as unknown as number },
    ]) {
      expect(await loadPlanningWeek(ctx.a, query, now, data)).toEqual(plain);
    }
    expect(await loadPlanningWeek(ctx.a, null as unknown as object, now, data)).toEqual(plain);
    expect(plain.restaurants.map((r) => r.id)).not.toContain(empty!.id);
  });

  it("campagne de A liée par erreur à un écran de B : l'écran de B n'apparaît jamais", async () => {
    const { data, ctx, ids, handle } = f;
    await handle.db.insert(campaignScreens).values({ campaignId: ids.campaignA, screenId: ids.screenB });
    const onlyB = await addCampaign("Seulement B", [ids.screenB]);
    const week = await loadPlanningWeek(ctx.a, {}, now, data);
    expect(week.days[0]!.blocks.find((b) => b.sourceId === ids.campaignA)).toMatchObject({ screenNames: ["Vitrine"], screenCount: 1 });
    expect(names(week)).not.toContain("Seulement B");
    const text = JSON.stringify(week);
    for (const secret of [ids.screenB, "Comptoir pains", onlyB]) expect(text).not.toContain(secret);
    expect(await loadPlanningWeek(ctx.a, { screenId: ids.screenB }, now, data)).toEqual(week);
  });

  it("diffusion de A liée par erreur à un écran de B : jamais montré", async () => {
    const { data, ctx, ids, handle } = f;
    await handle.db.insert(expressBroadcastScreens).values({ broadcastId: ids.expressA, screenId: ids.screenB });
    const week = await loadPlanningWeek(ctx.a, { weekOffset: -1 }, now, data);
    expect(week.days[4]!.blocks.map((b) => b.screenNames)).toEqual([["Vitrine"]]);
    expect(JSON.stringify(week)).not.toContain("Comptoir pains");
  });

  it("B ne voit rien des diffusions de A, même sur plusieurs semaines", async () => {
    const { data, ctx, ids } = f;
    const e = await addBroadcast("2026-11-28T21:00:00Z", "2026-12-08T05:00:00Z", [{ screenId: ids.screenA }]);
    for (const weekOffset of [-1, 0, 1, 2]) {
      const text = JSON.stringify(await loadPlanningWeek(ctx.b, { weekOffset, screenId: ids.screenA }, now, data));
      for (const secret of [e, ids.expressA, "Promo café", "Vitrine", ids.screenA]) expect(text).not.toContain(secret);
    }
  });

  it("screenPeriods : doublons, inconnu, liste vide, gérant limité à ses écrans", async () => {
    const { data, ctx, ids, handle } = f;
    const { db } = handle;
    expect((await data.expressBroadcasts.screenPeriods(ctx.a, [])).size).toBe(0);
    const twice = await data.expressBroadcasts.screenPeriods(ctx.a, [ids.expressA, ids.expressA]);
    expect(twice.get(ids.expressA)).toEqual([{ screenId: ids.screenA, releasedAt: null }]);
    expect((await data.expressBroadcasts.screenPeriods(ctx.a, ["00000000-0000-4000-8000-000000000000"])).size).toBe(0);
    await expect(data.expressBroadcasts.screenPeriods(ctx.a, [""])).rejects.toThrow();
    const [m] = await db.insert(restaurants).values({ clientId: ids.A, name: "Montmartre" }).returning();
    const salle = await addScreen("Salle", m!.id, 1);
    await db.insert(expressBroadcastScreens).values({ broadcastId: ids.expressA, screenId: salle });
    const [g] = await db
      .insert(users)
      .values({ email: "g2@qa.example.com", name: "G", role: "client", clientId: ids.A, limitedToRestaurants: true })
      .returning();
    await db.insert(userRestaurants).values({ userId: g!.id, restaurantId: ids.restaurantA, clientId: ids.A });
    const gerant: AccessContext = { userId: g!.id, role: "client", clientId: ids.A, restaurantIds: [ids.restaurantA] };
    expect((await data.expressBroadcasts.screenPeriods(gerant, [ids.expressA])).get(ids.expressA)).toEqual([{ screenId: ids.screenA, releasedAt: null }]);
    expect((await data.expressBroadcasts.screenPeriods(ctx.a, [ids.expressA])).get(ids.expressA)?.map((p) => p.screenId).sort()).toEqual([ids.screenA, salle].sort());
    // Gérant d'un autre restaurant (Montmartre) : la diffusion partagée lui montre seulement la Salle.
    const [g2] = await db
      .insert(users)
      .values({ email: "g3@qa.example.com", name: "G3", role: "client", clientId: ids.A, limitedToRestaurants: true })
      .returning();
    await db.insert(userRestaurants).values({ userId: g2!.id, restaurantId: m!.id, clientId: ids.A });
    const montmartre: AccessContext = { userId: g2!.id, role: "client", clientId: ids.A, restaurantIds: [m!.id] };
    expect((await data.expressBroadcasts.screenPeriods(montmartre, [ids.expressA])).get(ids.expressA)).toEqual([{ screenId: salle, releasedAt: null }]);
    const week = await loadPlanningWeek(montmartre, { weekOffset: -1 }, now, data);
    expect(week.days[4]!.blocks).toEqual([expect.objectContaining({ screenNames: ["Salle"], otherScreenCount: 1 })]);
    expect(JSON.stringify(week)).not.toContain("Vitrine");
  });
});

describe("fuseau de la machine", () => {
  const initialTz = process.env.TZ;
  afterEach(() => {
    if (initialTz === undefined) delete process.env.TZ;
    else process.env.TZ = initialTz;
  });

  it("New York et Kiritimati : même planning qu'à Paris (dimanche soir et lundi matin)", async () => {
    const { data, ctx, ids } = f;
    await addBroadcast("2026-11-28T21:00:00Z", "2026-11-30T05:00:00Z", [{ screenId: ids.screenA }]);
    await addCampaign("Tard", [ids.screenA], { startTime: "23:00", endTime: "24:00" });
    const instants = [now, new Date("2026-11-29T22:30:00Z"), new Date("2026-11-29T23:30:00Z")];
    process.env.TZ = "Europe/Paris";
    const reference = await Promise.all(instants.map((t) => loadPlanningWeek(ctx.a, {}, t, data)));
    for (const tz of ["America/New_York", "Pacific/Kiritimati"]) {
      process.env.TZ = tz;
      const other = await Promise.all(instants.map((t) => loadPlanningWeek(ctx.a, {}, t, data)));
      expect(other, tz).toEqual(reference);
    }
  });
});
