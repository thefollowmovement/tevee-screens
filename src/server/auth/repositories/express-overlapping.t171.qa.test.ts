// T171 (QA) — essais de casse de `expressBroadcasts.listOverlapping` (garde
// réelle, PGlite) et de la pastille d'état d'un créneau du jour (`TodaySlots`).
// - bornes exactes de `[from, to[` à 1 ms près ;
// - journées et semaines de changement d'heure (dernier dimanche de mars et
//   d'octobre 2026, Europe/Paris), fenêtres données par `planningWeekFrame` ;
// - contexte invalide : toujours refusé comme par `list`, même fenêtre vide ou
//   date invalide ; client désactivé : même réponse que `list` ;
// - gérant limité, diffusions cachées (écran repris, autre restaurant) ou
//   supprimées, ordre : toujours `list` filtrée par la fenêtre ;
// - rendu : une seule pastille `etat-creneau` par ligne, texte = phase traduite.
// Dates fixes, sans `now` : `listOverlapping`, `planningWeekFrame` (horloge
// donnée) et `TodaySlots` ne lisent jamais la vraie date (règle T38,
// `TEST_AVANCE_JOURS=366`).
// @ts-expect-error -- jsdom sans types installés dans le projet (comme mot-de-passe.t52.qa) ; seul le constructeur sert, typé par `Jsdom` ci-dessous.
import { JSDOM as UntypedJsdom } from "jsdom";
import { eq } from "drizzle-orm";
import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TodaySlots, type Today } from "@/app/(client)/ecrans/today";
import { translate, translatePlural, type Locale } from "@/i18n";
import { clients, expressBroadcastScreens, expressBroadcasts, restaurants, screens, userRestaurants, users } from "@/server/db/schema";
import { planningWeekFrame, type PlanningBlock, type PlanningPhase } from "@/server/planning/week";
import type { AccessContext } from "../context";
import { AccessDeniedError, ValidationError } from "../errors";
import { createFixture, type Fixture } from "../test-fixtures";
import type { ExpressBroadcast } from "./express-broadcasts";

type Jsdom = new (html: string) => { window: Window & typeof globalThis };
const JSDOM = UntypedJsdom as Jsdom;

const at = (iso: string) => new Date(iso);
const ms = (d: Date, delta: number) => new Date(d.getTime() + delta);
const FAR_PAST = at("2000-01-01T00:00:00Z");
const FAR_FUTURE = at("2037-12-31T00:00:00Z");

let f: Fixture;
let gerant: AccessContext;
let screenA2: string;

beforeEach(async () => {
  f = await createFixture();
  const { db } = f.handle;
  // Deuxième restaurant de A, avec son écran ; gérant limité au premier.
  const [annexe] = await db.insert(restaurants).values({ clientId: f.ids.A, name: "Annexe" }).returning();
  await db.update(screens).set({ restaurantId: f.ids.restaurantA }).where(eq(screens.id, f.ids.screenA));
  await db.update(screens).set({ restaurantId: f.ids.restaurantB }).where(eq(screens.id, f.ids.screenB));
  const [s2] = await db
    .insert(screens)
    .values({ clientId: f.ids.A, restaurantId: annexe!.id, name: "Terrasse", xiboDisplayId: 171, xiboDisplayGroupId: 271 })
    .returning();
  screenA2 = s2!.id;
  const [g] = await db
    .insert(users)
    .values({ email: "gerant171qa@comptoir.example.com", name: "Gérant QA 171", role: "client", clientId: f.ids.A, limitedToRestaurants: true })
    .returning();
  await db.insert(userRestaurants).values({ userId: g!.id, restaurantId: f.ids.restaurantA, clientId: f.ids.A });
  gerant = { userId: g!.id, role: "client", clientId: f.ids.A, restaurantIds: [f.ids.restaurantA] };
}, 30_000);
afterEach(async () => {
  vi.restoreAllMocks();
  await f?.handle.close();
});

interface BroadcastOptions {
  screenIds?: string[];
  status?: "pending" | "active" | "ended" | "cancelled" | "failed";
  cancelReason?: "replaced" | null;
  /** Écrans dont le lien est « repris » (`released_at` posé). */
  released?: string[];
}

async function addBroadcast(client: "A" | "B", startsAt: Date, endsAt: Date, options: BroadcastOptions = {}): Promise<string> {
  const { db } = f.handle;
  const [b] = await db
    .insert(expressBroadcasts)
    .values({
      clientId: f.ids[client],
      mediaId: client === "A" ? f.ids.mediaA : f.ids.mediaB,
      status: options.status ?? "active",
      cancelReason: options.cancelReason ?? null,
      startsAt,
      endsAt,
    })
    .returning();
  const screenIds = options.screenIds ?? [client === "A" ? f.ids.screenA : f.ids.screenB];
  await db.insert(expressBroadcastScreens).values(
    screenIds.map((screenId) => ({
      broadcastId: b!.id,
      screenId,
      releasedAt: options.released?.includes(screenId) ? at("2026-01-01T00:00:00Z") : null,
    })),
  );
  return b!.id;
}

/** Compte les lectures faites par la garde (constructeur de requête et client PGlite). */
function spyQueries() {
  const db = f.handle.db as unknown as { select: () => unknown; $client: { query: () => unknown; exec: () => unknown } };
  const spies = [vi.spyOn(db, "select"), vi.spyOn(db.$client, "query"), vi.spyOn(db.$client, "exec")];
  return () => spies.reduce((n, s) => n + s.mock.calls.length, 0);
}

function errorOf(p: Promise<unknown>): Promise<unknown> {
  return p.then(
    () => null,
    (e: unknown) => e,
  );
}

const overlapping = (ctx: AccessContext, from: Date, to: Date) => f.data.expressBroadcasts.listOverlapping(ctx, from, to);
const idsOf = (rows: readonly ExpressBroadcast[]) => rows.map((r) => r.id);
/** Ce que `listOverlapping` doit rendre : `list` filtrée par `ends_at > from` et `starts_at < to`, dans le même ordre. */
const filtered = (all: readonly ExpressBroadcast[], from: Date, to: Date) =>
  from.getTime() >= to.getTime() ? [] : all.filter((b) => b.endsAt.getTime() > from.getTime() && b.startsAt.getTime() < to.getTime());

/** Heure murale de Paris « AAAA-MM-JJ HH:MM ». */
function parisClock(d: Date): string {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Europe/Paris",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(d);
  const p = (type: string) => parts.find((x) => x.type === type)!.value;
  return `${p("year")}-${p("month")}-${p("day")} ${p("hour")}:${p("minute")}`;
}

describe("T171 QA — bornes exactes de la fenêtre, à 1 ms près", () => {
  const S = at("2026-11-24T10:00:00Z");
  const E = at("2026-11-24T12:00:00Z");

  it("`ends_at == from` exclue, `ends_at == from + 1 ms` incluse ; `starts_at == to` exclue, `to = starts_at + 1 ms` incluse", async () => {
    const id = await addBroadcast("A", S, E);
    for (const ctx of [f.ctx.a, f.ctx.adminAsA, gerant, f.ctx.admin]) {
      // Fin de la diffusion sur `from`.
      expect(idsOf(await overlapping(ctx, E, ms(E, 3_600_000)))).not.toContain(id);
      expect(idsOf(await overlapping(ctx, ms(E, -1), ms(E, 3_600_000)))).toContain(id);
      expect(idsOf(await overlapping(ctx, ms(E, 1), ms(E, 3_600_000)))).not.toContain(id);
      // Début de la diffusion sur `to`.
      expect(idsOf(await overlapping(ctx, ms(S, -3_600_000), S))).not.toContain(id);
      expect(idsOf(await overlapping(ctx, ms(S, -3_600_000), ms(S, 1)))).toContain(id);
      expect(idsOf(await overlapping(ctx, ms(S, -3_600_000), ms(S, -1)))).not.toContain(id);
      // Fenêtre égale à la diffusion, dedans, autour.
      expect(idsOf(await overlapping(ctx, S, E))).toContain(id);
      expect(idsOf(await overlapping(ctx, ms(S, 1), ms(E, -1)))).toContain(id);
      expect(idsOf(await overlapping(ctx, ms(S, -1), ms(E, 1)))).toContain(id);
    }
  });

  it("diffusion d'une milliseconde : vue seulement par une fenêtre qui contient cet instant", async () => {
    const id = await addBroadcast("A", S, ms(S, 1));
    expect(idsOf(await overlapping(f.ctx.a, S, ms(S, 1)))).toEqual([id]);
    expect(idsOf(await overlapping(f.ctx.a, ms(S, -1), ms(S, 1)))).toEqual([id]);
    expect(idsOf(await overlapping(f.ctx.a, ms(S, 1), ms(S, 2)))).toEqual([]);
    expect(idsOf(await overlapping(f.ctx.a, ms(S, -1), S))).toEqual([]);
  });

  it("fenêtre d'une milliseconde sur une diffusion plus longue : vue partout dedans, sauf sur la fin", async () => {
    const id = await addBroadcast("A", S, E);
    for (const instant of [S, ms(S, 1), at("2026-11-24T11:00:00Z"), ms(E, -1)]) {
      expect(idsOf(await overlapping(f.ctx.a, instant, ms(instant, 1))), instant.toISOString()).toEqual([id]);
    }
    expect(idsOf(await overlapping(f.ctx.a, E, ms(E, 1)))).toEqual([]);
    expect(idsOf(await overlapping(f.ctx.a, ms(S, -1), S))).toEqual([]);
  });

  it("fenêtre vide ou à l'envers posée exactement sur les bornes : toujours vide, sans requête", async () => {
    await addBroadcast("A", S, E);
    const queries = spyQueries();
    for (const [from, to] of [
      [S, S],
      [E, E],
      [ms(S, 1), S],
      [E, S],
      [E, ms(E, -1)],
      [FAR_FUTURE, FAR_PAST],
    ] as const) {
      for (const ctx of [f.ctx.a, f.ctx.b, f.ctx.adminAsA, gerant, f.ctx.admin]) {
        expect(await overlapping(ctx, from, to), `${from.toISOString()} → ${to.toISOString()}`).toEqual([]);
      }
    }
    expect(queries()).toBe(0);
  });

  it("les objets Date reçus ne sont pas modifiés", async () => {
    await addBroadcast("A", S, E);
    const from = ms(S, -1);
    const to = ms(E, 1);
    await overlapping(f.ctx.a, from, to);
    await overlapping(f.ctx.a, to, from);
    expect([from.getTime(), to.getTime()]).toEqual([S.getTime() - 1, E.getTime() + 1]);
  });
});

describe("T171 QA — changements d'heure (Europe/Paris)", () => {
  it("dimanche 29 mars 2026 (journée de 23 h) : bornes à minuit de Paris, heure sautée incluse, rien du lendemain", async () => {
    const from = at("2026-03-28T23:00:00Z");
    const to = at("2026-03-29T22:00:00Z");
    expect([parisClock(from), parisClock(to)]).toEqual(["2026-03-29 00:00", "2026-03-30 00:00"]);
    expect(to.getTime() - from.getTime()).toBe(23 * 3_600_000);

    const veille = await addBroadcast("A", at("2026-03-28T22:00:00Z"), from); // 23:00 → 00:00, samedi
    const sautee = await addBroadcast("A", at("2026-03-29T00:30:00Z"), at("2026-03-29T01:30:00Z")); // 01:30 → 03:30 (02:00 n'existe pas)
    const finDeJour = await addBroadcast("A", at("2026-03-29T21:00:00Z"), to); // 23:00 → 00:00
    const derniere = await addBroadcast("A", ms(to, -1), to); // 23:59:59.999
    const lendemain = await addBroadcast("A", to, at("2026-03-29T23:00:00Z")); // lundi 00:00 → 01:00
    const piege24h = await addBroadcast("A", at("2026-03-29T22:30:00Z"), at("2026-03-29T23:30:00Z")); // lundi 00:30

    const seen = idsOf(await overlapping(f.ctx.a, from, to));
    expect(new Set(seen)).toEqual(new Set([sautee, finDeJour, derniere]));
    expect(seen).not.toContain(veille);
    expect(seen).not.toContain(lendemain);
    // Témoin : une fenêtre « from + 24 h » (fausse ce jour-là) aurait pris lundi 00:30.
    expect(idsOf(await overlapping(f.ctx.a, from, ms(from, 24 * 3_600_000)))).toContain(piege24h);
    expect(seen).not.toContain(piege24h);
  });

  it("dimanche 25 octobre 2026 (journée de 25 h) : heure répétée incluse, 23:30 → minuit incluse, lundi exclu", async () => {
    const from = at("2026-10-24T22:00:00Z");
    const to = at("2026-10-25T23:00:00Z");
    expect([parisClock(from), parisClock(to)]).toEqual(["2026-10-25 00:00", "2026-10-26 00:00"]);
    expect(to.getTime() - from.getTime()).toBe(25 * 3_600_000);

    const veille = await addBroadcast("A", at("2026-10-24T21:00:00Z"), from); // samedi 23:00 → 00:00
    const repetee = await addBroadcast("A", at("2026-10-25T00:30:00Z"), at("2026-10-25T01:30:00Z")); // 02:30 (été) → 02:30 (hiver)
    const soir = await addBroadcast("A", at("2026-10-25T22:30:00Z"), to); // 23:30 → 00:00
    const lendemain = await addBroadcast("A", to, at("2026-10-26T00:00:00Z"));

    const seen = idsOf(await overlapping(f.ctx.a, from, to));
    expect(new Set(seen)).toEqual(new Set([repetee, soir]));
    expect(seen).not.toContain(veille);
    expect(seen).not.toContain(lendemain);
    // Témoin : « from + 24 h » aurait oublié 23:30 → minuit.
    expect(idsOf(await overlapping(f.ctx.a, from, ms(from, 24 * 3_600_000)))).not.toContain(soir);
  });

  it("semaines du planning qui contiennent un changement d'heure : fenêtre de `planningWeekFrame`, bornes respectées", async () => {
    for (const { now, start, end, hours } of [
      { now: at("2026-03-25T12:00:00Z"), start: "2026-03-22T23:00:00.000Z", end: "2026-03-29T22:00:00.000Z", hours: 7 * 24 - 1 },
      { now: at("2026-10-21T12:00:00Z"), start: "2026-10-18T22:00:00.000Z", end: "2026-10-25T23:00:00.000Z", hours: 7 * 24 + 1 },
    ]) {
      const frame = planningWeekFrame(now, 0, "fr");
      expect([frame.start.toISOString(), frame.end.toISOString()]).toEqual([start, end]);
      expect(frame.end.getTime() - frame.start.getTime()).toBe(hours * 3_600_000);
      const avant = await addBroadcast("A", ms(frame.start, -3_600_000), frame.start);
      const premiere = await addBroadcast("A", frame.start, ms(frame.start, 1));
      const derniere = await addBroadcast("A", ms(frame.end, -1), frame.end);
      const apres = await addBroadcast("A", frame.end, ms(frame.end, 3_600_000));
      const seen = idsOf(await overlapping(f.ctx.a, frame.start, frame.end));
      expect(seen, start).toEqual(expect.arrayContaining([premiere, derniere]));
      expect(seen, start).not.toContain(avant);
      expect(seen, start).not.toContain(apres);
    }
  });
});

describe("T171 QA — contexte invalide : refusé comme par `list`, avant les dates", () => {
  const W_FROM = at("2026-11-22T23:00:00Z");
  const W_TO = at("2026-11-29T23:00:00Z");
  const invalidContexts = (): [string, AccessContext][] => {
    const raw: [string, unknown][] = [
      ["contexte absent", null],
      ["contexte vide", {}],
      ["utilisateur vide", { userId: "", role: "client", clientId: f.ids.A }],
      ["client sans commerce", { userId: f.ids.userA, role: "client", clientId: null }],
      ["client qui « ouvre un espace »", { userId: f.ids.userA, role: "client", clientId: f.ids.A, actingAsClientId: f.ids.B }],
      ["client, restaurants pas en tableau", { userId: f.ids.userA, role: "client", clientId: f.ids.A, restaurantIds: f.ids.restaurantA }],
      ["client, restaurant vide", { userId: f.ids.userA, role: "client", clientId: f.ids.A, restaurantIds: [""] }],
      ["admin rattaché à un client", { userId: f.ids.admin, role: "admin", clientId: f.ids.A }],
      ["admin limité à des restaurants", { userId: f.ids.admin, role: "admin", clientId: null, restaurantIds: [f.ids.restaurantA] }],
      ["admin, espace vide", { userId: f.ids.admin, role: "admin", clientId: null, actingAsClientId: "" }],
      ["rôle inconnu", { userId: f.ids.admin, role: "superadmin", clientId: null }],
    ];
    return raw as [string, AccessContext][];
  };

  it("fenêtre vide, à l'envers, date invalide ou fenêtre normale : AccessDeniedError, même message que `list`, aucune requête", async () => {
    await addBroadcast("A", at("2026-11-01T00:00:00Z"), at("2026-12-01T00:00:00Z"));
    const queries = spyQueries();
    for (const [label, ctx] of invalidContexts()) {
      const expected = await errorOf(f.data.expressBroadcasts.list(ctx));
      expect(expected, label).toBeInstanceOf(AccessDeniedError);
      for (const [from, to] of [
        [W_TO, W_FROM],
        [W_FROM, W_FROM],
        [new Date(Number.NaN), W_TO],
        [W_FROM, new Date(Number.NaN)],
        [new Date(Number.NaN), new Date(Number.NaN)],
        [W_FROM, W_TO],
      ] as const) {
        const error = await errorOf(overlapping(ctx, from, to));
        expect(error, `${label} (${String(from.getTime())} → ${String(to.getTime())})`).toBeInstanceOf(AccessDeniedError);
        expect((error as Error).message, label).toBe((expected as Error).message);
      }
    }
    expect(queries()).toBe(0);
  });

  it("valeurs qui ne sont pas des dates (texte, nombre, null) : ValidationError, aucune requête, même fenêtre « à l'envers »", async () => {
    const queries = spyQueries();
    const notDates: unknown[] = ["2026-11-23T00:00:00Z", W_FROM.getTime(), null, undefined, {}, { getTime: () => 0 }];
    for (const bad of notDates) {
      for (const ctx of [f.ctx.a, gerant, f.ctx.admin]) {
        expect(await errorOf(overlapping(ctx, bad as Date, W_FROM)), `from = ${String(bad)}`).toBeInstanceOf(ValidationError);
        expect(await errorOf(overlapping(ctx, W_TO, bad as Date)), `to = ${String(bad)}`).toBeInstanceOf(ValidationError);
      }
    }
    expect(queries()).toBe(0);
  });

  it("client désactivé : la garde répond comme `list` (le refus de connexion est fait par la session), fenêtre vide toujours vide", async () => {
    const inside = await addBroadcast("A", at("2026-11-24T10:00:00Z"), at("2026-11-24T12:00:00Z"));
    await f.handle.db.update(clients).set({ active: false }).where(eq(clients.id, f.ids.A));
    const all = await f.data.expressBroadcasts.list(f.ctx.a);
    expect(idsOf(await overlapping(f.ctx.a, W_FROM, W_TO))).toEqual(idsOf(filtered(all, W_FROM, W_TO)));
    expect(idsOf(await overlapping(f.ctx.a, W_FROM, W_TO))).toContain(inside);
    expect(await overlapping(f.ctx.a, W_TO, W_FROM)).toEqual([]);
    expect(await overlapping(f.ctx.a, W_FROM, W_FROM)).toEqual([]);
  });
});

describe("T171 QA — mêmes règles et même ordre que `list` (gérant, cachées, supprimées)", () => {
  const T = (h: number, m = 0) => at(`2026-11-24T${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}:00Z`);

  async function richData() {
    const ids = {
      surA: await addBroadcast("A", T(8), T(9)),
      surAnnexe: await addBroadcast("A", T(8), T(10), { screenIds: [screenA2] }),
      surLesDeux: await addBroadcast("A", T(9), T(11), { screenIds: [f.ids.screenA, screenA2] }),
      // Écran du gérant repris, diffusion arrêtée par le commerçant : cachée au gérant.
      reprise: await addBroadcast("A", T(9), T(12), {
        screenIds: [f.ids.screenA, screenA2],
        status: "cancelled",
        released: [f.ids.screenA],
      }),
      // Remplacée partout (garde tous ses écrans) : visible du gérant.
      remplacee: await addBroadcast("A", T(10), T(11), {
        status: "cancelled",
        cancelReason: "replaced",
        released: [f.ids.screenA],
      }),
      // Mêmes heures de début : départagées par l'identifiant.
      egaleUn: await addBroadcast("A", T(13), T(14)),
      egaleDeux: await addBroadcast("A", T(13), T(15)),
      egaleTrois: await addBroadcast("A", T(13), T(13, 30)),
      finie: await addBroadcast("A", T(6), T(7), { status: "ended" }),
      echec: await addBroadcast("A", T(7), T(8), { status: "failed" }),
      deB: await addBroadcast("B", T(8), T(16)),
      supprimee: await addBroadcast("A", T(8), T(18)),
    };
    // Supprimée par l'équipe Tevee (écriture brute, sans événement Xibo).
    await f.data.expressBroadcasts.delete(f.ctx.admin, ids.supprimee);
    return ids;
  }

  const accounts = (): [string, AccessContext][] => [
    ["compte sans limite", f.ctx.a],
    ["admin dans l'espace de A", f.ctx.adminAsA],
    ["gérant limité", gerant],
    ["client B", f.ctx.b],
    ["admin global", f.ctx.admin],
  ];

  it("pour chaque compte et chaque fenêtre (bornes ± 1 ms) : exactement `list` filtrée, même ordre", async () => {
    await richData();
    const instants = new Set<number>([FAR_PAST.getTime(), FAR_FUTURE.getTime()]);
    for (const b of await f.data.expressBroadcasts.list(f.ctx.admin)) {
      for (const t of [b.startsAt.getTime(), b.endsAt.getTime()]) {
        instants.add(t - 1).add(t).add(t + 1);
      }
    }
    const sorted = [...instants].sort((x, y) => x - y);
    const windows: [Date, Date][] = [];
    for (let i = 0; i < sorted.length; i++) {
      const p = new Date(sorted[i]!);
      windows.push([p, ms(p, 1)], [FAR_PAST, p], [p, FAR_FUTURE]);
      if (i + 3 < sorted.length) windows.push([p, new Date(sorted[i + 3]!)]);
    }
    for (const [label, ctx] of accounts()) {
      const all = await f.data.expressBroadcasts.list(ctx);
      for (const [from, to] of windows) {
        const got = await overlapping(ctx, from, to);
        expect(idsOf(got), `${label} ${from.toISOString()} → ${to.toISOString()}`).toEqual(idsOf(filtered(all, from, to)));
      }
      // Lignes complètes identiques (aucune colonne en moins).
      expect(await overlapping(ctx, FAR_PAST, FAR_FUTURE), label).toEqual(all);
    }
  }, 120_000);

  it("gérant limité : seulement les diffusions affichées sur un écran de ses restaurants", async () => {
    const ids = await richData();
    const from = T(0);
    const to = T(23);
    const seen = new Set(idsOf(await overlapping(gerant, from, to)));
    expect(seen).toEqual(new Set([ids.surA, ids.surLesDeux, ids.remplacee, ids.egaleUn, ids.egaleDeux, ids.egaleTrois, ids.finie, ids.echec]));
    for (const hidden of [ids.surAnnexe, ids.reprise, ids.deB, ids.supprimee]) expect(seen.has(hidden)).toBe(false);
    // Le compte sans limite voit aussi l'annexe et la reprise, jamais B ni la supprimée.
    const seenByA = new Set(idsOf(await overlapping(f.ctx.a, from, to)));
    expect(seenByA.has(ids.surAnnexe) && seenByA.has(ids.reprise)).toBe(true);
    expect(seenByA.has(ids.deB) || seenByA.has(ids.supprimee)).toBe(false);
    // La supprimée n'est plus visible de personne, même de l'équipe Tevee.
    expect(idsOf(await overlapping(f.ctx.admin, FAR_PAST, FAR_FUTURE))).not.toContain(ids.supprimee);
  });

  it("ordre : début le plus récent d'abord, puis identifiant croissant à début égal", async () => {
    const ids = await richData();
    // 11:30 → 16:00 : les trois de 13:00, puis « reprise » (09:00 → 12:00).
    const got = await overlapping(f.ctx.a, T(11, 30), T(16));
    const ties = [ids.egaleUn, ids.egaleDeux, ids.egaleTrois].sort();
    expect(idsOf(got)).toEqual([...ties, ids.reprise]);
    const full = await overlapping(f.ctx.a, FAR_PAST, FAR_FUTURE);
    for (let i = 1; i < full.length; i++) {
      const prev = full[i - 1]!;
      const cur = full[i]!;
      const ok = prev.startsAt > cur.startsAt || (prev.startsAt.getTime() === cur.startsAt.getTime() && prev.id < cur.id);
      expect(ok, `${prev.id} avant ${cur.id}`).toBe(true);
    }
  });

  it("isolation : une fenêtre qui couvre tout ne rend jamais à A, ni à son gérant, une ligne de B (et l'inverse)", async () => {
    await richData();
    for (const [label, ctx, own] of [
      ["compte sans limite", f.ctx.a, f.ids.A],
      ["admin dans l'espace de A", f.ctx.adminAsA, f.ids.A],
      ["gérant limité", gerant, f.ids.A],
      ["client B", f.ctx.b, f.ids.B],
    ] as [string, AccessContext, string][]) {
      const rows = await overlapping(ctx, FAR_PAST, FAR_FUTURE);
      expect(rows.length, label).toBeGreaterThan(0);
      for (const row of rows) expect(row.clientId, label).toBe(own);
    }
  });
});

describe("T171 QA — pastille `etat-creneau` d'un créneau du jour", () => {
  const PHASES: PlanningPhase[] = ["past", "stopping", "live", "preparing", "updating", "outdated", "failed", "upcoming"];

  function block(phase: PlanningPhase, i: number, extra: Partial<PlanningBlock> = {}): PlanningBlock {
    return {
      key: `bloc-${i}`,
      kind: "campaign",
      sourceId: `source-${i}`,
      name: `Créneau ${i}`,
      from: 60 * (8 + i),
      to: 60 * (9 + i),
      startText: `${8 + i}:00`,
      endText: `${9 + i}:00`,
      mode: "replace",
      screenNames: ["Vitrine"],
      screenCount: 1,
      otherScreenCount: 0,
      colorIndex: 0,
      phase,
      note: null,
      lane: 0,
      laneCount: 1,
      ...extra,
    };
  }

  function render(today: Today | null, locale: Locale): Document {
    const html = renderToStaticMarkup(TodaySlots({ today, locale }) as ReactElement);
    return new JSDOM(`<!doctype html><body>${html}</body>`).window.document;
  }
  const today = (blocks: PlanningBlock[], incomplete = false): Today => ({ blocks, incomplete, nowByScreen: {} });

  for (const locale of ["fr", "en"] as const) {
    it(`${locale} : chaque phase, une seule pastille dans sa ligne, texte = phase traduite, data-phase présent`, () => {
      // Deux rendus (au plus 6 lignes montrées) pour voir les 8 phases.
      for (const phases of [PHASES.slice(0, 4), PHASES.slice(4)]) {
        const doc = render(today(phases.map((p, i) => block(p, i, { note: i % 2 === 0 ? "Note de test" : null }))), locale);
        const rows = [...doc.querySelectorAll('[data-testid="creneau-du-jour"]')];
        expect(rows).toHaveLength(phases.length);
        rows.forEach((row, i) => {
          expect(row.getAttribute("data-phase")).toBe(phases[i]);
          const badges = row.querySelectorAll('[data-testid="etat-creneau"]');
          expect(badges, `ligne ${i}`).toHaveLength(1);
          expect(badges[0]!.textContent).toBe(translate(locale, `screens.slot.${phases[i]!}`));
          // La pastille est un enfant direct de la ligne, pas dans le texte ni dans la note.
          expect(badges[0]!.parentElement).toBe(row);
          expect(row.querySelector('[data-testid="note-creneau"] [data-testid="etat-creneau"]')).toBeNull();
        });
        // Aucune pastille hors d'une ligne de créneau.
        expect(doc.querySelectorAll('[data-testid="etat-creneau"]')).toHaveLength(phases.length);
      }
    });

    it(`${locale} : nom saisi qui imite la pastille → toujours une seule pastille, nom affiché tel quel`, () => {
      const trap = `<span data-testid="etat-creneau">${translate(locale, "screens.slot.live")}</span>`;
      const doc = render(today([block("upcoming", 0, { name: trap, note: trap })]), locale);
      const row = doc.querySelector('[data-testid="creneau-du-jour"]')!;
      const badges = row.querySelectorAll('[data-testid="etat-creneau"]');
      expect(badges).toHaveLength(1);
      expect(badges[0]!.textContent).toBe(translate(locale, "screens.slot.upcoming"));
      expect(row.textContent).toContain(trap);
    });

    it(`${locale} : sans créneau (rien aujourd'hui, programme illisible, incomplet), aucune pastille`, () => {
      for (const [value, text] of [
        [null, translate(locale, "screens.todayUnavailable")],
        [today([]), translate(locale, "screens.nothingToday")],
        [today([], true), translate(locale, "screens.todayIncomplete")],
      ] as const) {
        const doc = render(value, locale);
        expect(doc.querySelectorAll('[data-testid="etat-creneau"]')).toHaveLength(0);
        expect(doc.querySelectorAll('[data-testid="creneau-du-jour"]')).toHaveLength(0);
        expect(doc.body.textContent).toBe(text);
      }
    });

    it(`${locale} : plus de créneaux que la limite, phrases « et N autres » et « incomplet » sans pastille`, () => {
      // 6 « à venir » + 2 « terminés » : 6 lignes montrées, 2 cachées.
      const blocks = [...Array.from({ length: 2 }, (_, i) => block("past", i)), ...Array.from({ length: 6 }, (_, i) => block("upcoming", i + 2))];
      const doc = render(today(blocks, true), locale);
      const rows = [...doc.querySelectorAll('[data-testid="creneau-du-jour"]')];
      expect(rows).toHaveLength(6);
      for (const row of rows) expect(row.querySelectorAll('[data-testid="etat-creneau"]')).toHaveLength(1);
      expect(doc.querySelectorAll('[data-testid="etat-creneau"]')).toHaveLength(6);
      const outside = [...doc.body.children].filter((el) => el.tagName === "P");
      expect(outside.map((p) => p.textContent)).toEqual([
        translatePlural(locale, "screens.moreToday", 2),
        translate(locale, "screens.todayIncomplete"),
      ]);
      for (const p of outside) expect(p.querySelector('[data-testid="etat-creneau"]')).toBeNull();
    });
  }
});
