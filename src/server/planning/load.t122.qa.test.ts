// T122 (QA) : cas limites de la lecture « utile » des diffusions express par
// `loadPlanningWeek` (fenêtre = semaine affichée ∪ instant `now`).
// Chaque cas compare aussi avec l'ancienne lecture (toute la liste du
// périmètre) : l'affichage ne doit jamais changer. Toutes les dates sont fixes
// et passées en paramètre (`now`) : rien ne dépend de la vraie date (T38,
// `TEST_AVANCE_JOURS=366`).
import { eq, sql } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { AccessContext, DataAccess, ExpressBroadcast } from "@/server/auth";
import { createFixture, type Fixture } from "@/server/auth/test-fixtures";
import { expressBroadcastScreens, expressBroadcasts, restaurants, screens, userRestaurants, users } from "@/server/db/schema";
import { loadPlanningWeek, type PlanningQuery, type PlanningWeek } from "./load";
import { planningWeekFrame } from "./week";

let f: Fixture;
beforeEach(async () => {
  f = await createFixture();
}, 30_000);
afterEach(async () => {
  await f?.handle.close();
});

/** Jeudi 26 novembre 2026, 10:30 à Paris. */
const NOW = new Date("2026-11-26T09:30:00Z");
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const plus = (d: Date, ms: number) => new Date(d.getTime() + ms);

let eventNo = 31_000;

async function addBroadcast(
  screenIds: string[],
  startsAt: Date,
  endsAt: Date,
  over: Partial<typeof expressBroadcasts.$inferInsert> = {},
): Promise<string> {
  const { db } = f.handle;
  const [b] = await db
    .insert(expressBroadcasts)
    .values({ clientId: f.ids.A, mediaId: f.ids.mediaA, status: "ended", startsAt, endsAt, ...over })
    .returning();
  if (screenIds.length > 0) {
    await db.insert(expressBroadcastScreens).values(screenIds.map((screenId) => ({ broadcastId: b!.id, screenId })));
  }
  return b!.id;
}

/** Diffusion arrêtée dont le passage est encore enregistré : compte pour « maintenant » si elle est à ses heures. */
const stopped = (status: "cancelled" | "failed" = "cancelled") => ({ status, xiboEventId: eventNo++ });

/** `data` qui note ce que `listOverlapping` renvoie ; `list` (tout l'historique) est interdit. */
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

/** Ancienne lecture (avant T122) : toute la liste du périmètre. */
function legacyData(data: DataAccess): DataAccess {
  return {
    ...data,
    expressBroadcasts: { ...data.expressBroadcasts, listOverlapping: (ctx) => data.expressBroadcasts.list(ctx) },
  };
}

/** Charge avec la nouvelle lecture, vérifie l'égalité stricte avec l'ancienne, renvoie le planning et les lignes lues. */
async function loadBoth(ctx: AccessContext, query: PlanningQuery, now: Date) {
  const spy = spyData(f.data);
  const week = await loadPlanningWeek(ctx, query, now, spy.data);
  const before = await loadPlanningWeek(ctx, query, now, legacyData(f.data));
  expect(week, JSON.stringify(query)).toEqual(before);
  expect(JSON.stringify(week)).toBe(JSON.stringify(before));
  expect(spy.calls).toHaveLength(1);
  return { week, read: spy.calls[0]!.rows.map((b) => b.id), call: spy.calls[0]! };
}

const shownIds = (week: PlanningWeek) => new Set(week.days.flatMap((d) => d.blocks.map((b) => b.sourceId)));
/** Diffusions express « maintenant » d'un écran (les campagnes du jeu de test sont ignorées). */
const nowIds = (week: PlanningWeek, screenId: string) =>
  (week.nowByScreen[screenId] ?? []).filter((e) => e.level === "express").map((e) => e.sourceId);

/** Gérant limité à un restaurant (Bastille, écran A) ; un second restaurant (Montmartre, écran Salle). */
async function twoRestaurants() {
  const { db } = f.handle;
  const { ids } = f;
  await db.update(screens).set({ restaurantId: ids.restaurantA }).where(eq(screens.id, ids.screenA));
  const [m] = await db.insert(restaurants).values({ clientId: ids.A, name: "Montmartre" }).returning();
  const [salle] = await db
    .insert(screens)
    .values({ clientId: ids.A, restaurantId: m!.id, name: "Salle", xiboDisplayId: 651, xiboDisplayGroupId: 751 })
    .returning();
  const [g] = await db
    .insert(users)
    .values({ email: "gerant.t122qa@comptoir.example.com", name: "Gérant", role: "client", clientId: ids.A, limitedToRestaurants: true })
    .returning();
  await db.insert(userRestaurants).values({ userId: g!.id, restaurantId: ids.restaurantA, clientId: ids.A });
  const gerant: AccessContext = { userId: g!.id, role: "client", clientId: ids.A, restaurantIds: [ids.restaurantA] };
  return { salle: salle!.id, gerant };
}

describe("bornes de la fenêtre lue, semaine lointaine (±10)", () => {
  it("semaine +10 : la fenêtre part de `now` ; finie pile à `now` = pas lue, finie 1 ms après = lue et « maintenant »", async () => {
    const { ctx, ids } = f;
    const finitPile = await addBroadcast([ids.screenA], plus(NOW, -HOUR), NOW, stopped());
    const finitJusteApres = await addBroadcast([ids.screenA], plus(NOW, -HOUR), plus(NOW, 1), stopped("failed"));
    const finieHier = await addBroadcast([ids.screenA], plus(NOW, -DAY - HOUR), plus(NOW, -DAY));
    const frame = planningWeekFrame(NOW, 10);
    // Commence pile à la fin de la semaine +10 : pas lue ; 1 ms avant : lue et affichée.
    const commencePile = await addBroadcast([ids.screenA], frame.end, plus(frame.end, HOUR), { status: "pending" });
    const commenceAvant = await addBroadcast([ids.screenA], plus(frame.end, -1), plus(frame.end, HOUR), { status: "pending" });
    const { week, read, call } = await loadBoth(ctx.a, { weekOffset: 10 }, NOW);
    expect(week.weekOffset).toBe(10);
    expect([call.from, call.to]).toEqual([NOW, frame.end]);
    expect(new Set(read)).toEqual(new Set([finitJusteApres, commenceAvant]));
    for (const id of [finitPile, finieHier, commencePile, ids.expressA]) expect(read).not.toContain(id);
    expect(nowIds(week, ids.screenA)).toEqual([finitJusteApres]);
    expect(shownIds(week).has(commenceAvant)).toBe(true);
    expect(shownIds(week).has(commencePile)).toBe(false);
  });

  it("semaine -10 : la fenêtre va jusqu'à `now` + 1 ms ; annulée qui commence pile à `now` = lue et « maintenant »", async () => {
    const { ctx, ids } = f;
    const frame = planningWeekFrame(NOW, -10);
    const commencePile = await addBroadcast([ids.screenA], NOW, plus(NOW, HOUR), stopped());
    const commenceApres = await addBroadcast([ids.screenA], plus(NOW, 1), plus(NOW, HOUR), stopped());
    const demain = await addBroadcast([ids.screenA], plus(NOW, DAY), plus(NOW, DAY + HOUR), { status: "pending" });
    // Finie pile au début de la semaine -10 : pas lue ; 1 ms après : lue et affichée.
    const finitPile = await addBroadcast([ids.screenA], plus(frame.start, -HOUR), frame.start);
    const finitApres = await addBroadcast([ids.screenA], plus(frame.start, -HOUR), plus(frame.start, 1));
    const { week, read, call } = await loadBoth(ctx.a, { weekOffset: -10 }, NOW);
    expect(week.weekOffset).toBe(-10);
    expect([call.from, call.to]).toEqual([frame.start, plus(NOW, 1)]);
    expect(read).toContain(commencePile);
    expect(read).toContain(finitApres);
    for (const id of [commenceApres, demain, finitPile]) expect(read).not.toContain(id);
    expect(nowIds(week, ids.screenA)).toEqual([commencePile]);
    expect(shownIds(week).has(finitApres)).toBe(true);
    expect(shownIds(week).has(finitPile)).toBe(false);
  });

  it("décalage hors limites (±5000) : semaine bornée, « maintenant » toujours juste", async () => {
    const { ctx, ids } = f;
    const arretee = await addBroadcast([ids.screenA], plus(NOW, -HOUR), plus(NOW, HOUR), stopped());
    for (const weekOffset of [5000, -5000, Number.NaN, Infinity, 2.7]) {
      const { week, read } = await loadBoth(ctx.a, { weekOffset }, NOW);
      expect(read).toContain(arretee);
      expect(nowIds(week, ids.screenA)).toEqual([arretee]);
    }
  });

  it("`now` pile à minuit (lundi 00:00 à Paris), semaine précédente : annulée qui commence à minuit = « maintenant »", async () => {
    const { ctx, ids } = f;
    const minuit = planningWeekFrame(NOW).start; // lundi 23 novembre 00:00 à Paris
    const aMinuit = await addBroadcast([ids.screenA], minuit, plus(minuit, HOUR), stopped());
    const finitAMinuit = await addBroadcast([ids.screenA], plus(minuit, -HOUR), minuit, stopped());
    const dimancheSoir = await addBroadcast([ids.screenA], plus(minuit, -2 * HOUR), plus(minuit, -HOUR));
    const { week, read } = await loadBoth(ctx.a, { weekOffset: -1 }, minuit);
    expect(week.current).toBe(false);
    expect(read).toContain(aMinuit);
    expect(read).toContain(dimancheSoir);
    expect(nowIds(week, ids.screenA)).toEqual([aMinuit]);
    expect(shownIds(week).has(dimancheSoir)).toBe(true);
    expect(shownIds(week).has(aMinuit)).toBe(false);
    expect(JSON.stringify(week.nowByScreen)).not.toContain(finitAMinuit);
    // Même instant, semaine courante (lundi) : la « finie à minuit » n'est ni lue ni montrée.
    const cur = await loadBoth(ctx.a, {}, minuit);
    expect(cur.read).not.toContain(finitAMinuit);
    expect(cur.read).not.toContain(dimancheSoir);
    expect(nowIds(cur.week, ids.screenA)).toEqual([aMinuit]);
  });

  it("`now` 1 ms avant la fin de la semaine, semaine suivante : annulée qui finit à minuit = « maintenant »", async () => {
    const { ctx, ids } = f;
    const end = planningWeekFrame(NOW).end; // lundi 30 novembre 00:00 à Paris
    const now = plus(end, -1);
    const jusquaMinuit = await addBroadcast([ids.screenA], plus(end, -HOUR), end, stopped());
    const { week, read, call } = await loadBoth(ctx.a, { weekOffset: 1 }, now);
    expect(call.from).toEqual(now);
    expect(read).toContain(jusquaMinuit);
    expect(nowIds(week, ids.screenA)).toEqual([jusquaMinuit]);
  });
});

describe("diffusion longue et statuts", () => {
  it("diffusion de plusieurs semaines qui englobe la semaine : lue et affichée chaque jour, semaines -3 à +3", async () => {
    const { ctx, ids } = f;
    const longue = await addBroadcast([ids.screenA], plus(NOW, -30 * DAY), plus(NOW, 30 * DAY), { status: "active", xiboEventId: eventNo++ });
    const remplacee = await addBroadcast([ids.screenA], plus(NOW, -40 * DAY), plus(NOW, 40 * DAY), { status: "cancelled", cancelReason: "replaced" });
    for (const weekOffset of [-3, -1, 0, 1, 3]) {
      const { week, read } = await loadBoth(ctx.a, { weekOffset }, NOW);
      // Semaine passée : la fenêtre va jusqu'à `now`, elle contient aussi la diffusion du 20 novembre.
      expect(new Set(read)).toEqual(new Set([longue, remplacee, ...(weekOffset < 0 ? [ids.expressA] : [])]));
      for (const d of week.days) {
        const ids_ = d.blocks.filter((b) => b.kind === "express").map((b) => b.sourceId);
        expect(ids_, d.day).toEqual(expect.arrayContaining([longue, remplacee]));
      }
    }
  });

  it("chaque statut dans la semaine affichée et à cheval sur `now` : même affichage que l'ancienne lecture", async () => {
    const { ctx, ids } = f;
    const variants: [string, Partial<typeof expressBroadcasts.$inferInsert>][] = [
      ["pending", { status: "pending" }],
      ["active", { status: "active", xiboEventId: 0 }],
      ["ended", { status: "ended" }],
      ["cancelled", { status: "cancelled" }],
      ["cancelled+event", { status: "cancelled", xiboEventId: 0 }],
      ["replaced", { status: "cancelled", cancelReason: "replaced" }],
      ["replaced+event", { status: "cancelled", cancelReason: "replaced", xiboEventId: 0 }],
      ["failed", { status: "failed" }],
      ["failed+event", { status: "failed", xiboEventId: 0 }],
    ];
    const made: Record<string, { week: string; now: string }> = {};
    for (const [name, v] of variants) {
      const ev = () => (v.xiboEventId === 0 ? { xiboEventId: eventNo++ } : {});
      made[name] = {
        // Mardi 24 novembre, 11:00-12:00 à Paris : dans la semaine, pas maintenant.
        week: await addBroadcast([ids.screenA], new Date("2026-11-24T10:00:00Z"), new Date("2026-11-24T11:00:00Z"), { ...v, ...ev() }),
        // À cheval sur `now`.
        now: await addBroadcast([ids.screenA], plus(NOW, -HOUR), plus(NOW, HOUR), { ...v, ...ev() }),
      };
    }
    const cur = await loadBoth(ctx.a, {}, NOW);
    const shown = shownIds(cur.week);
    // Affichés dans la semaine : pending, active, ended, et les remplacées (T11a).
    for (const name of ["pending", "active", "ended", "replaced", "replaced+event"]) expect(shown.has(made[name]!.week), name).toBe(true);
    for (const name of ["cancelled", "cancelled+event", "failed", "failed+event"]) expect(shown.has(made[name]!.week), name).toBe(false);
    // Semaines ±10 : aucune diffusion de la semaine courante n'est montrée, mais « maintenant » reste le même.
    for (const weekOffset of [-10, 10]) {
      const far = await loadBoth(ctx.a, { weekOffset }, NOW);
      expect(far.week.days.flatMap((d) => d.blocks.filter((b) => b.kind === "express"))).toEqual([]);
      for (const name of ["cancelled+event", "failed+event"]) expect(far.read, name).toContain(made[name]!.now);
      // Les arrêtées « à leurs heures » encore enregistrées sont signalées, comme en semaine courante.
      const stoppedNow = new Set(nowIds(far.week, ids.screenA));
      for (const name of ["cancelled+event", "failed+event"]) expect(stoppedNow.has(made[name]!.now), name).toBe(true);
      for (const name of ["cancelled", "failed"]) expect(stoppedNow.has(made[name]!.now), name).toBe(false);
    }
  });
});

describe("heures avec microsecondes en base (écriture SQL directe)", () => {
  it("bornes à 0,5 ms près de la semaine et de `now` : même résultat que l'ancienne lecture, semaines -10, 0, +10", async () => {
    const { ctx, ids, handle } = f;
    const { db } = handle;
    const frame = planningWeekFrame(NOW);
    /** Décale en base `starts_at` / `ends_at` de `us` microsecondes depuis l'instant donné. */
    const setMicro = async (id: string, column: "starts_at" | "ends_at", instant: Date, us: number) => {
      const col = sql.raw(column);
      await db.execute(
        sql`update express_broadcasts set ${col} = ${instant.toISOString()}::timestamptz + make_interval(secs => ${us / 1e6}) where id = ${id}`,
      );
    };
    const cases: { id: string; column: "starts_at" | "ends_at"; instant: Date; us: number }[] = [];
    const add = async (column: "starts_at" | "ends_at", instant: Date, us: number, over: Partial<typeof expressBroadcasts.$inferInsert>) => {
      const start = column === "starts_at" ? instant : plus(instant, -HOUR);
      const end = column === "ends_at" ? instant : plus(instant, HOUR);
      const id = await addBroadcast([ids.screenA], plus(start, -1), plus(end, 1), over);
      await setMicro(id, column, instant, us);
      cases.push({ id, column, instant, us });
    };
    for (const us of [-999, -500, -1, 1, 500, 999, 1001]) {
      await add("ends_at", frame.start, us, {});
      await add("starts_at", frame.end, us, { status: "pending" });
      await add("starts_at", NOW, us, stopped());
      await add("ends_at", NOW, us, stopped("failed"));
    }
    // Les microsecondes sont bien en base (sinon le test ne prouve rien).
    const { rows } = (await db.execute(sql`select count(*)::int as n from express_broadcasts where extract(microseconds from ends_at)::int % 1000 <> 0 or extract(microseconds from starts_at)::int % 1000 <> 0`)) as unknown as { rows: { n: number }[] };
    expect(rows[0]!.n).toBe(cases.length);
    for (const weekOffset of [-10, -1, 0, 1, 10]) {
      const { read } = await loadBoth(ctx.a, { weekOffset }, NOW);
      // Ce que l'ancienne lecture garde (tel que lu par l'application) est toujours dans la nouvelle.
      const all = await f.data.expressBroadcasts.list(ctx.a);
      const w = planningWeekFrame(NOW, weekOffset);
      const kept = all.filter(
        (b) =>
          (b.endsAt > w.start && b.startsAt < w.end) ||
          ((b.status === "cancelled" || b.status === "failed") && b.startsAt <= NOW && NOW < b.endsAt),
      );
      for (const b of kept) expect(read, `${weekOffset} ${b.id}`).toContain(b.id);
    }
  });
});

describe("isolation", () => {
  it("diffusion de B dans la fenêtre et à ses heures maintenant : jamais lue pour A, l'admin dans l'espace de A ni le gérant", async () => {
    const { ctx, ids, handle } = f;
    const { salle, gerant } = await twoRestaurants();
    // B : active et arrêtée, toutes deux à cheval sur `now`, dans toutes les fenêtres.
    const bRows = await handle.db
      .insert(expressBroadcasts)
      .values([
        { clientId: ids.B, mediaId: ids.mediaB, status: "active", xiboEventId: eventNo++, startsAt: plus(NOW, -400 * DAY), endsAt: plus(NOW, 400 * DAY) },
        { clientId: ids.B, mediaId: ids.mediaB, status: "cancelled", xiboEventId: eventNo++, startsAt: plus(NOW, -HOUR), endsAt: plus(NOW, HOUR) },
      ])
      .returning();
    await handle.db.insert(expressBroadcastScreens).values(bRows.map((b) => ({ broadcastId: b.id, screenId: ids.screenB })));
    const bIds = [ids.expressB, ...bRows.map((b) => b.id)];
    // A : une arrêtée sur l'écran de Montmartre (hors du gérant) et une sur l'écran A.
    const montmartre = await addBroadcast([salle], plus(NOW, -HOUR), plus(NOW, HOUR), stopped());
    const bastille = await addBroadcast([ids.screenA], plus(NOW, -HOUR), plus(NOW, HOUR), stopped("failed"));
    for (const weekOffset of [-10, -1, 0, 10]) {
      for (const c of [ctx.a, ctx.adminAsA, gerant]) {
        const { week, read } = await loadBoth(c, { weekOffset }, NOW);
        const text = JSON.stringify(week);
        for (const id of bIds) {
          expect(read).not.toContain(id);
          expect(text).not.toContain(id);
        }
        expect(week.nowByScreen[ids.screenB]).toBeUndefined();
        expect(nowIds(week, ids.screenA)).toEqual([bastille]);
        if (c === gerant) {
          expect(read).not.toContain(montmartre);
          expect(text).not.toContain(montmartre);
        } else {
          expect(nowIds(week, salle)).toEqual([montmartre]);
        }
      }
      // B voit ses deux diffusions, rien de A.
      const b = await loadBoth(ctx.b, { weekOffset }, NOW);
      expect(new Set(b.read)).toEqual(new Set(weekOffset < 0 ? bIds : bIds.slice(1)));
      for (const id of [montmartre, bastille, ids.expressA]) expect(JSON.stringify(b.week)).not.toContain(id);
      expect(nowIds(b.week, ids.screenB)).toEqual(expect.arrayContaining([bRows[1]!.id]));
    }
  });
});

describe("changements d'heure (Europe/Paris) : `now` pile à l'instant du changement", () => {
  it.each([
    // 25 octobre 2026, 03:00 CEST → 02:00 CET (01:00 UTC).
    ["octobre", new Date("2026-10-25T01:00:00Z")],
    // 28 mars 2027, 02:00 CET → 03:00 CEST (01:00 UTC).
    ["mars", new Date("2027-03-28T01:00:00Z")],
  ])("%s : annulée qui commence au changement, semaines -10, 0, +10", async (_m, now) => {
    const { ctx, ids } = f;
    const auChangement = await addBroadcast([ids.screenA], now, plus(now, HOUR), stopped());
    const finitAuChangement = await addBroadcast([ids.screenA], plus(now, -HOUR), now, stopped());
    const frame = planningWeekFrame(now);
    // Dimanche du changement : la semaine finit le soir même à minuit (heure de Paris).
    const finSemaine = await addBroadcast([ids.screenA], plus(frame.end, -HOUR), frame.end, { status: "pending" });
    for (const weekOffset of [-10, 0, 10]) {
      const { week, read } = await loadBoth(ctx.a, { weekOffset }, now);
      expect(read).toContain(auChangement);
      expect(nowIds(week, ids.screenA)).toEqual([auChangement]);
      expect(JSON.stringify(week.nowByScreen)).not.toContain(finitAuChangement);
      if (weekOffset === 0) {
        expect(read).toContain(finSemaine);
        expect(shownIds(week).has(finSemaine)).toBe(true);
      } else {
        // Semaine +10 : la fenêtre part de `now` et contient ce dimanche soir (lu en trop, jamais montré).
        expect(read.includes(finSemaine)).toBe(weekOffset > 0);
        expect(shownIds(week).has(finSemaine)).toBe(false);
      }
    }
  });
});
