// T122 : le planning et « Mes écrans » ne lisent plus tout l'historique des
// diffusions express. `expressBroadcasts.listOverlapping` ne renvoie que celles
// qui chevauchent la fenêtre demandée (même périmètre, mêmes droits, même ordre
// que `list`) ; `loadPlanningWeek` lui demande la semaine affichée ET l'instant
// `now`. Toutes les dates sont fixes et passées en paramètre (`now`) : rien ne
// dépend de la vraie date (règle T38, `TEST_AVANCE_JOURS=366`).
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { AccessContext, DataAccess, ExpressBroadcast } from "@/server/auth";
import { createFixture, type Fixture } from "@/server/auth/test-fixtures";
import { expressBroadcastScreens, expressBroadcasts, jobs, restaurants, screens, userRestaurants, users } from "@/server/db/schema";
import { loadPlanningWeek, type PlanningQuery } from "./load";
import { planningWeekFrame } from "./week";

let f: Fixture;
beforeEach(async () => {
  f = await createFixture();
}, 30_000);
afterEach(async () => {
  await f?.handle.close();
});

/** Jeudi 26 novembre 2026, 10:30 à Paris (semaine du lundi 23). */
const NOW = new Date("2026-11-26T09:30:00Z");
const at = (iso: string) => new Date(iso);
const HOUR = 3_600_000;

let eventNo = 9000;

async function addBroadcast(
  screenIds: string[],
  startsAt: Date,
  endsAt: Date,
  over: Partial<typeof expressBroadcasts.$inferInsert> = {},
  released: Record<string, Date> = {},
): Promise<string> {
  const { db } = f.handle;
  const [b] = await db
    .insert(expressBroadcasts)
    .values({ clientId: f.ids.A, mediaId: f.ids.mediaA, status: "ended", startsAt, endsAt, ...over })
    .returning();
  if (screenIds.length > 0) {
    await db.insert(expressBroadcastScreens).values(screenIds.map((screenId) => ({ broadcastId: b!.id, screenId, releasedAt: released[screenId] ?? null })));
  }
  return b!.id;
}

/** Deux restaurants chez A (Vitrine à Bastille, Salle à Montmartre) et un gérant limité à Bastille. */
async function twoRestaurants() {
  const { db } = f.handle;
  const { ids } = f;
  await db.update(restaurants).set({ name: "Bastille" }).where(eq(restaurants.id, ids.restaurantA));
  await db.update(screens).set({ restaurantId: ids.restaurantA }).where(eq(screens.id, ids.screenA));
  const [m] = await db.insert(restaurants).values({ clientId: ids.A, name: "Montmartre" }).returning();
  const [salle] = await db
    .insert(screens)
    .values({ clientId: ids.A, restaurantId: m!.id, name: "Salle", xiboDisplayId: 650, xiboDisplayGroupId: 750 })
    .returning();
  const [g] = await db
    .insert(users)
    .values({ email: "bastille.t122@comptoir.example.com", name: "Gérant Bastille", role: "client", clientId: ids.A, limitedToRestaurants: true })
    .returning();
  await db.insert(userRestaurants).values({ userId: g!.id, restaurantId: ids.restaurantA, clientId: ids.A });
  const gerant: AccessContext = { userId: g!.id, role: "client", clientId: ids.A, restaurantIds: [ids.restaurantA] };
  return { montmartre: m!.id, salle: salle!.id, gerant };
}

/** `data` dont `listOverlapping` note ce qu'il renvoie ; `list` (tout l'historique) est interdit. */
function spyData(data: DataAccess) {
  const calls: { from: Date; to: Date; rows: ExpressBroadcast[] }[] = [];
  const spied: DataAccess = {
    ...data,
    expressBroadcasts: {
      ...data.expressBroadcasts,
      list: () => {
        throw new Error("tout l'historique ne doit plus être lu");
      },
      listOverlapping: async (ctx, from, to) => {
        const rows = await data.expressBroadcasts.listOverlapping(ctx, from, to);
        calls.push({ from, to, rows });
        return rows;
      },
    },
  };
  return { data: spied, calls };
}

/** Ancienne lecture (avant T122) : toute la liste du périmètre, filtrée ensuite par `loadPlanningWeek`. */
function legacyData(data: DataAccess): DataAccess {
  return {
    ...data,
    expressBroadcasts: { ...data.expressBroadcasts, listOverlapping: (ctx) => data.expressBroadcasts.list(ctx) },
  };
}

describe("listOverlapping : lecture de la garde", () => {
  it("seulement ends_at > from et starts_at < to (bornes exclues), même ordre que `list`", async () => {
    const { data, ctx, ids } = f;
    const from = at("2026-11-23T00:00:00Z");
    const to = at("2026-11-24T00:00:00Z");
    const endsAtFrom = await addBroadcast([ids.screenA], at("2026-11-22T23:00:00Z"), from);
    const endsJustAfter = await addBroadcast([ids.screenA], at("2026-11-22T23:00:00Z"), new Date(from.getTime() + 1));
    const startsAtTo = await addBroadcast([ids.screenA], to, at("2026-11-24T01:00:00Z"));
    const startsJustBefore = await addBroadcast([ids.screenA], new Date(to.getTime() - 1), at("2026-11-24T01:00:00Z"));
    const covers = await addBroadcast([ids.screenA], at("2026-11-01T00:00:00Z"), at("2026-12-01T00:00:00Z"), { status: "active" });
    const sameStart = await addBroadcast([ids.screenA], at("2026-11-23T10:00:00Z"), at("2026-11-23T11:00:00Z"), { status: "pending" });
    const sameStart2 = await addBroadcast([ids.screenA], at("2026-11-23T10:00:00Z"), at("2026-11-23T12:00:00Z"), { status: "cancelled" });

    const got = await data.expressBroadcasts.listOverlapping(ctx.a, from, to);
    const ids_ = got.map((b) => b.id);
    expect(ids_).not.toContain(endsAtFrom);
    expect(ids_).not.toContain(startsAtTo);
    expect(ids_).not.toContain(ids.expressA); // 20 novembre : avant la fenêtre
    expect(new Set(ids_)).toEqual(new Set([endsJustAfter, startsJustBefore, covers, sameStart, sameStart2]));
    // Ordre : exactement celui de `list` (début le plus récent d'abord, puis identifiant).
    const all = await data.expressBroadcasts.list(ctx.a);
    expect(ids_).toEqual(all.filter((b) => b.endsAt > from && b.startsAt < to).map((b) => b.id));
    // Fenêtre très large : la même liste que `list`, lignes comprises.
    expect(await data.expressBroadcasts.listOverlapping(ctx.a, at("2000-01-01T00:00:00Z"), at("2100-01-01T00:00:00Z"))).toEqual(all);
  });

  it("isolation : client A, client B, admin dans l'espace de A, admin global", async () => {
    const { data, ctx, ids } = f;
    const from = at("2026-11-01T00:00:00Z");
    const to = at("2026-12-01T00:00:00Z");
    const a = (await data.expressBroadcasts.listOverlapping(ctx.a, from, to)).map((b) => b.id);
    const b = (await data.expressBroadcasts.listOverlapping(ctx.b, from, to)).map((b) => b.id);
    const asA = (await data.expressBroadcasts.listOverlapping(ctx.adminAsA, from, to)).map((b) => b.id);
    const admin = (await data.expressBroadcasts.listOverlapping(ctx.admin, from, to)).map((b) => b.id);
    expect(a).toEqual([ids.expressA]);
    expect(b).toEqual([ids.expressB]);
    expect(asA).toEqual([ids.expressA]);
    expect(new Set(admin)).toEqual(new Set([ids.expressA, ids.expressB]));
  });

  it("gérant limité : seulement les diffusions qui visent un écran de ses restaurants", async () => {
    const { data, ctx, ids } = f;
    const { salle, gerant } = await twoRestaurants();
    const start = at("2026-11-24T10:00:00Z");
    const end = at("2026-11-24T12:00:00Z");
    const vitrine = await addBroadcast([ids.screenA], start, end);
    const mixte = await addBroadcast([ids.screenA, salle], start, end);
    const montmartre = await addBroadcast([salle], start, end);
    const from = at("2026-11-23T00:00:00Z");
    const to = at("2026-11-30T00:00:00Z");
    const seen = (await data.expressBroadcasts.listOverlapping(gerant, from, to)).map((b) => b.id);
    expect(new Set(seen)).toEqual(new Set([vitrine, mixte]));
    expect(seen).not.toContain(montmartre);
    expect(seen).not.toContain(ids.expressB);
    // Mêmes droits que `list` : la même chose, filtrée par la fenêtre.
    expect(seen).toEqual((await data.expressBroadcasts.list(gerant)).filter((b) => b.endsAt > from && b.startsAt < to).map((b) => b.id));
    // Le franchisé voit les trois.
    expect(new Set((await data.expressBroadcasts.listOverlapping(ctx.a, from, to)).map((b) => b.id))).toEqual(new Set([vitrine, mixte, montmartre]));
  });

  it("contexte incohérent ou dates invalides : refusé, rien n'est lu", async () => {
    const { data, ctx, ids } = f;
    const from = at("2026-11-01T00:00:00Z");
    const to = at("2026-12-01T00:00:00Z");
    const bad = [
      { userId: ids.userA, role: "client", clientId: ids.A, actingAsClientId: ids.B },
      { userId: ids.userA, role: "client", clientId: null },
      null,
    ] as unknown as AccessContext[];
    for (const c of bad) await expect(data.expressBroadcasts.listOverlapping(c, from, to)).rejects.toThrow();
    for (const [x, y] of [
      [new Date(Number.NaN), to],
      [from, new Date(Number.NaN)],
      ["2026-11-01" as unknown as Date, to],
    ] as const) {
      await expect(data.expressBroadcasts.listOverlapping(ctx.a, x, y)).rejects.toThrow();
    }
  });
});

describe("loadPlanningWeek : seules les diffusions utiles sont lues", () => {
  it("une diffusion très ancienne n'est plus renvoyée par la base (la liste complète n'est jamais demandée)", async () => {
    const { data, ctx, ids } = f;
    const ancienne = await addBroadcast([ids.screenA], at("2020-03-02T10:00:00Z"), at("2020-03-02T11:00:00Z"));
    const lointaine = await addBroadcast([ids.screenA], at("2031-06-02T10:00:00Z"), at("2031-06-02T11:00:00Z"), { status: "pending" });
    const cetteSemaine = await addBroadcast([ids.screenA], at("2026-11-24T10:00:00Z"), at("2026-11-24T11:00:00Z"));
    const spy = spyData(data);
    for (const weekOffset of [-1, 0, 1]) {
      spy.calls.length = 0;
      await loadPlanningWeek(ctx.a, { weekOffset }, NOW, spy.data);
      expect(spy.calls).toHaveLength(1);
      const read = spy.calls[0]!.rows.map((b) => b.id);
      expect(read).not.toContain(ancienne);
      expect(read).not.toContain(lointaine);
      if (weekOffset === 0) expect(read).toEqual([cetteSemaine]);
      if (weekOffset === -1) expect(read).toEqual([cetteSemaine, ids.expressA]);
    }
    // Les deux existent bien : seule la fenêtre les écarte.
    expect((await data.expressBroadcasts.list(ctx.a)).map((b) => b.id)).toEqual(expect.arrayContaining([ancienne, lointaine]));
  });

  it("fenêtre lue : la semaine affichée et l'instant `now` (semaines passée et future)", async () => {
    const { data, ctx } = f;
    const spy = spyData(data);
    for (const weekOffset of [-1, 0, 1]) {
      spy.calls.length = 0;
      await loadPlanningWeek(ctx.a, { weekOffset }, NOW, spy.data);
      const frame = planningWeekFrame(NOW, weekOffset);
      const { from, to } = spy.calls[0]!;
      expect(from).toEqual(new Date(Math.min(frame.start.getTime(), NOW.getTime())));
      expect(to).toEqual(new Date(Math.max(frame.end.getTime(), NOW.getTime() + 1)));
      expect(from <= frame.start && to >= frame.end).toBe(true);
      expect(from <= NOW && NOW < to).toBe(true);
    }
  });

  it("diffusions à cheval sur le début et la fin de la semaine : affichées, coupées aux bornes", async () => {
    const { data, ctx, ids } = f;
    const frame = planningWeekFrame(NOW);
    // Dimanche 22 22:00 → lundi 23 02:00 (Paris) ; dimanche 29 23:00 → lundi 30 01:00.
    const debut = await addBroadcast([ids.screenA], new Date(frame.start.getTime() - 2 * HOUR), new Date(frame.start.getTime() + 2 * HOUR));
    const fin = await addBroadcast([ids.screenA], new Date(frame.end.getTime() - HOUR), new Date(frame.end.getTime() + HOUR), { status: "pending" });
    const finitPile = await addBroadcast([ids.screenA], new Date(frame.start.getTime() - HOUR), frame.start);
    const commencePile = await addBroadcast([ids.screenA], frame.end, new Date(frame.end.getTime() + HOUR), { status: "pending" });
    const spy = spyData(data);
    const week = await loadPlanningWeek(ctx.a, {}, NOW, spy.data);
    const read = spy.calls[0]!.rows.map((b) => b.id);
    expect(new Set(read)).toEqual(new Set([debut, fin]));
    const blocks = week.days.flatMap((d) => d.blocks.filter((b) => b.kind === "express").map((b) => [d.day, b.sourceId, b.startText, b.endText]));
    expect(blocks).toEqual([
      ["2026-11-23", debut, "00:00", "02:00"],
      ["2026-11-29", fin, "23:00", "minuit"],
    ]);
    expect(JSON.stringify(week)).not.toContain(finitPile);
    expect(JSON.stringify(week)).not.toContain(commencePile);
  });

  it("semaines passée et future : une diffusion arrêtée ou ratée à ses heures compte toujours pour « maintenant »", async () => {
    const { data, ctx, ids } = f;
    const { salle, gerant } = await twoRestaurants();
    const arretee = await addBroadcast([ids.screenA], new Date(NOW.getTime() - HOUR), new Date(NOW.getTime() + HOUR), {
      status: "cancelled",
      xiboEventId: eventNo++,
    });
    const ratee = await addBroadcast([salle], new Date(NOW.getTime() - HOUR), new Date(NOW.getTime() + 2 * HOUR), {
      status: "failed",
      xiboEventId: eventNo++,
    });
    for (const weekOffset of [-1, 1]) {
      const week = await loadPlanningWeek(ctx.a, { weekOffset }, NOW, data);
      expect(week.current).toBe(false);
      expect(week.nowByScreen[ids.screenA]).toEqual([expect.objectContaining({ sourceId: arretee, level: "express", sure: false })]);
      expect(week.nowByScreen[salle]).toEqual([expect.objectContaining({ sourceId: ratee, level: "express", sure: false })]);
      // Ni l'une ni l'autre n'est dans la semaine affichée.
      const shown = week.days.flatMap((d) => d.blocks.map((b) => b.sourceId));
      expect(shown).not.toContain(arretee);
      expect(shown).not.toContain(ratee);
      // Gérant de Bastille : seulement la sienne.
      const g = await loadPlanningWeek(gerant, { weekOffset }, NOW, data);
      expect(g.nowByScreen).toEqual({ [ids.screenA]: [expect.objectContaining({ sourceId: arretee })] });
      expect(JSON.stringify(g)).not.toContain(ratee);
      // Même résultat que l'ancienne lecture.
      expect(week).toEqual(await loadPlanningWeek(ctx.a, { weekOffset }, NOW, legacyData(data)));
      expect(g).toEqual(await loadPlanningWeek(gerant, { weekOffset }, NOW, legacyData(data)));
    }
  });

  it("isolation : les diffusions de B ne sont jamais lues pour A (ni l'inverse)", async () => {
    const { data, ctx, ids } = f;
    const spy = spyData(data);
    await loadPlanningWeek(ctx.a, { weekOffset: -1 }, NOW, spy.data);
    await loadPlanningWeek(ctx.b, { weekOffset: -1 }, NOW, spy.data);
    await loadPlanningWeek(ctx.adminAsA, { weekOffset: -1 }, NOW, spy.data);
    expect(spy.calls.map((c) => c.rows.map((b) => b.id))).toEqual([[ids.expressA], [ids.expressB], [ids.expressA]]);
  });
});

describe("changements d'heure (Europe/Paris)", () => {
  it.each([
    // Dernier dimanche d'octobre 2026 : 25 octobre, 03:00 CEST → 02:00 CET.
    ["octobre", at("2026-10-25T09:00:00Z"), at("2026-10-18T22:00:00Z"), at("2026-10-25T23:00:00Z")],
    // Dernier dimanche de mars 2027 : 28 mars, 02:00 CET → 03:00 CEST.
    ["mars", at("2027-03-28T09:00:00Z"), at("2027-03-21T23:00:00Z"), at("2027-03-28T22:00:00Z")],
  ])("semaine du changement de %s : bornes de Paris, diffusions aux bornes et dans l'heure changée", async (_m, now, start, end) => {
    const { data, ctx, ids } = f;
    const frame = planningWeekFrame(now);
    expect([frame.start, frame.end]).toEqual([start, end]);
    const dedans = await addBroadcast([ids.screenA], new Date(start.getTime() - HOUR), new Date(start.getTime() + HOUR));
    const avant = await addBroadcast([ids.screenA], new Date(start.getTime() - 2 * HOUR), start);
    const fin = await addBroadcast([ids.screenA], new Date(end.getTime() - 30 * 60_000), new Date(end.getTime() + HOUR), { status: "pending" });
    const apres = await addBroadcast([ids.screenA], end, new Date(end.getTime() + HOUR), { status: "pending" });
    // Dimanche 00:30 → 04:30 UTC : traverse l'heure qui change.
    const nuit = await addBroadcast([ids.screenA], new Date(end.getTime() - 23 * HOUR), new Date(end.getTime() - 19 * HOUR));
    const arretee = await addBroadcast([ids.screenA], new Date(now.getTime() - HOUR), new Date(now.getTime() + HOUR), {
      status: "cancelled",
      xiboEventId: eventNo++,
    });
    const spy = spyData(data);
    for (const weekOffset of [-1, 0, 1]) {
      spy.calls.length = 0;
      const week = await loadPlanningWeek(ctx.a, { weekOffset }, now, spy.data);
      const read = new Set(spy.calls[0]!.rows.map((b) => b.id));
      expect(read.has(arretee)).toBe(true);
      expect(read.has(avant) && weekOffset === 0).toBe(false);
      expect(read.has(apres) && weekOffset === 0).toBe(false);
      if (weekOffset === 0) for (const id of [dedans, fin, nuit]) expect(read.has(id)).toBe(true);
      expect(week.nowByScreen[ids.screenA]).toEqual(expect.arrayContaining([expect.objectContaining({ sourceId: arretee, sure: false })]));
      expect(week).toEqual(await loadPlanningWeek(ctx.a, { weekOffset }, now, legacyData(data)));
    }
  });
});

describe("même résultat qu'avec l'ancienne lecture (toute la liste)", () => {
  it("jeu varié : statuts, écrans repris, tâches, semaines, filtres et comptes", async () => {
    const { data, ctx, ids, handle } = f;
    const { db } = handle;
    const { montmartre, salle, gerant } = await twoRestaurants();
    const h = (n: number) => new Date(NOW.getTime() + n * HOUR);
    const shapes: [number, number][] = [
      [-24 * 400, -24 * 400 + 1], // très ancienne
      [-24 * 9, -24 * 9 + 2], // semaine -2
      [-24 * 4, -24 * 4 + 3], // semaine -1
      [-24 * 3 - 12, -24 * 3 + 2], // à cheval sur lundi 23 (00:00 Paris)
      [-2, 1], // maintenant
      [-1, 3], // maintenant
      [2, 4], // plus tard cette semaine
      [24 * 3 + 12, 24 * 4], // à cheval sur lundi 30
      [24 * 7, 24 * 7 + 2], // semaine +1
      [24 * 15, 24 * 15 + 2], // semaine +2
      [24 * 400, 24 * 400 + 1], // très lointaine
    ];
    const variants: Partial<typeof expressBroadcasts.$inferInsert>[] = [
      { status: "pending" },
      { status: "active", xiboEventId: 0 },
      { status: "ended" },
      { status: "cancelled", xiboEventId: 0 },
      { status: "cancelled" },
      { status: "cancelled", cancelReason: "replaced" },
      { status: "failed", xiboEventId: 0 },
      { status: "failed" },
    ];
    const targets = [[ids.screenA], [salle], [ids.screenA, salle]];
    let n = 0;
    for (const [s, e] of shapes) {
      for (const v of variants) {
        const over = { ...v, ...(v.xiboEventId === 0 ? { xiboEventId: eventNo++ } : {}) };
        const screensOf = targets[n % targets.length]!;
        // Un écran sur cinq repris par une plus récente au milieu de la diffusion.
        const released = n % 5 === 0 ? { [screensOf[0]!]: new Date((h(s).getTime() + h(e).getTime()) / 2) } : {};
        const id = await addBroadcast(screensOf, h(s), h(e), over, released);
        if (n % 4 === 1) await db.insert(jobs).values({ clientId: ids.A, type: "sync_express", status: "failed", payload: { broadcastId: id }, createdAt: h(s) });
        if (n % 7 === 2) await db.insert(jobs).values({ clientId: ids.A, type: "sync_express", status: "running", payload: { broadcastId: id }, createdAt: h(s) });
        n++;
      }
    }
    // Une diffusion de B à la même heure : jamais visible chez A.
    await db.insert(expressBroadcasts).values({ clientId: ids.B, mediaId: ids.mediaB, status: "active", startsAt: h(-1), endsAt: h(1) });

    const queries: PlanningQuery[] = [
      ...[-2, -1, 0, 1, 2].map((weekOffset) => ({ weekOffset })),
      { screenId: ids.screenA },
      { screenId: salle, weekOffset: -1 },
      { restaurantId: montmartre },
      { restaurantId: ids.restaurantA, weekOffset: 1 },
      { screenId: ids.screenB },
    ];
    const accounts = [ctx.a, ctx.adminAsA, ctx.b, gerant];
    const legacy = legacyData(data);
    let express = 0;
    for (const c of accounts) {
      for (const q of queries) {
        const now = await loadPlanningWeek(c, q, NOW, data);
        const before = await loadPlanningWeek(c, q, NOW, legacy);
        expect(now, JSON.stringify(q)).toEqual(before);
        expect(JSON.stringify(now)).toBe(JSON.stringify(before));
        express += now.days.flatMap((d) => d.blocks).filter((b) => b.kind === "express").length;
      }
    }
    // Le jeu n'est pas vide : la comparaison porte sur de vraies diffusions.
    expect(express).toBeGreaterThan(20);
  }, 60_000);
});
