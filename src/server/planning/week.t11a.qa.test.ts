// T11a QA : cas limites du calcul pur du planning (changements d'heure,
// minuit, semaines qui se suivent, colonnes, bornes 2000/2037, fuseau de la
// machine). Instants écrits en UTC, attentes en heure murale de Paris.
import { afterEach, describe, expect, it } from "vitest";
import { addDays, parisInstant } from "@/server/campaigns/calendar";
import { occurrences } from "@/server/campaigns/occurrences";
import type { CampaignTiming } from "@/server/campaigns/rule";
import {
  assignLanes,
  buildPlanningCalendar,
  EXPRESS_COLOR_INDEX,
  planningWeekFrame,
  type PlanningCalendar,
  type PlanningSource,
} from "./week";

const base: CampaignTiming = {
  frequency: "daily",
  weekdays: [],
  allDay: false,
  startTime: "18:00",
  endTime: "20:00",
  startDate: "2026-01-01",
  endDate: null,
  mode: "replace",
};

type Frame = ReturnType<typeof planningWeekFrame>;

function campaign(id: string, rule: CampaignTiming, frame: Frame): PlanningSource {
  return {
    kind: "campaign",
    sourceId: id,
    name: `Campagne ${id}`,
    mode: rule.mode,
    colorIndex: 0,
    intervals: occurrences(rule, frame.start, frame.end),
    screenNames: ["Vitrine"],
    otherScreenCount: 0,
  };
}

function express(id: string, start: string, end: string): PlanningSource {
  return {
    kind: "express",
    sourceId: id,
    name: `Diffusion express\u00a0: ${id}`,
    mode: null,
    colorIndex: EXPRESS_COLOR_INDEX,
    intervals: [{ start: new Date(start), end: new Date(end) }],
    screenNames: ["Vitrine"],
    otherScreenCount: 0,
  };
}

const spans = (c: PlanningCalendar) => c.days.map((d) => d.blocks.map((b) => [b.from, b.to, b.startText, b.endText]));

/** Invariants de toute semaine : minutes bornées, jamais à l'envers, colonnes cohérentes, clés uniques. */
function checkInvariants(c: PlanningCalendar) {
  expect(c.days).toHaveLength(7);
  const keys = c.days.flatMap((d) => d.blocks.map((b) => b.key));
  expect(new Set(keys).size).toBe(keys.length);
  for (const d of c.days) {
    for (const b of d.blocks) {
      expect(b.from).toBeGreaterThanOrEqual(0);
      expect(b.to).toBeLessThanOrEqual(1440);
      expect(b.to).toBeGreaterThanOrEqual(b.from);
      expect(b.lane).toBeGreaterThanOrEqual(0);
      expect(b.lane).toBeLessThan(b.laneCount);
      expect(b.from).toBeGreaterThanOrEqual(c.range.from);
    }
    for (const x of d.blocks) {
      for (const y of d.blocks) {
        if (x === y) continue;
        const xe = Math.max(x.to, x.from + 1);
        const ye = Math.max(y.to, y.from + 1);
        if (x.from < ye && y.from < xe) {
          // Deux blocs qui se chevauchent : jamais dans la même colonne, même nombre de colonnes.
          expect(x.lane).not.toBe(y.lane);
          expect(x.laneCount).toBe(y.laneCount);
        }
      }
    }
  }
}

describe("minuit et semaines qui se suivent", () => {
  // Créneau unique du dimanche 29 novembre 22:00 au lundi 30 novembre 02:00 (Paris).
  const night: CampaignTiming = { ...base, frequency: "once", startDate: "2026-11-29", endDate: "2026-11-30", startTime: "22:00", endTime: "02:00" };

  it("dimanche 22:00 → lundi 02:00 : fin du dimanche dans sa semaine, début du lundi dans la suivante", () => {
    const now = new Date("2026-11-26T09:30:00Z");
    const thisWeek = planningWeekFrame(now);
    const c1 = buildPlanningCalendar(thisWeek, [campaign("nuit", night, thisWeek)], now);
    expect(spans(c1)[6]).toEqual([[1320, 1440, "22:00", "minuit"]]);
    expect(spans(c1).slice(0, 6).flat()).toEqual([]);
    expect(c1.range.from).toBe(480);
    checkInvariants(c1);

    const nextWeek = planningWeekFrame(now, 1);
    expect(nextWeek.monday).toBe("2026-11-30");
    const c2 = buildPlanningCalendar(nextWeek, [campaign("nuit", night, nextWeek)], now);
    expect(spans(c2)[0]).toEqual([[0, 120, "00:00", "02:00"]]);
    expect(spans(c2).slice(1).flat()).toEqual([]);
    expect(c2.range.from).toBe(0);
    expect(c2.legend.map((l) => l.sourceId)).toEqual(["nuit"]);
    checkInvariants(c2);
  });

  it("diffusion express du samedi 20:00 au mardi 10:00 (deux semaines) : un bloc par jour", () => {
    const now = new Date("2026-11-26T09:30:00Z");
    // Samedi 28 nov. 20:00 Paris = 19:00 UTC ; mardi 1er déc. 10:00 Paris = 09:00 UTC.
    const e = express("longue", "2026-11-28T19:00:00Z", "2026-12-01T09:00:00Z");
    const c1 = buildPlanningCalendar(planningWeekFrame(now), [e], now);
    expect(spans(c1)).toEqual([[], [], [], [], [], [[1200, 1440, "20:00", "minuit"]], [[0, 1440, "00:00", "minuit"]]]);
    const c2 = buildPlanningCalendar(planningWeekFrame(now, 1), [e], now);
    expect(spans(c2)).toEqual([[[0, 1440, "00:00", "minuit"]], [[0, 600, "00:00", "10:00"]], [], [], [], [], []]);
    checkInvariants(c1);
    checkInvariants(c2);
  });

  it("fin exactement à minuit (lundi 00:00 de la semaine suivante) : rien la semaine suivante, jamais de bloc vide", () => {
    const now = new Date("2026-11-26T09:30:00Z");
    // Dimanche 29 nov. 23:00 Paris → lundi 30 nov. 00:00 Paris.
    const e = express("fin-minuit", "2026-11-29T22:00:00Z", "2026-11-29T23:00:00Z");
    const c1 = buildPlanningCalendar(planningWeekFrame(now), [e], now);
    expect(spans(c1)[6]).toEqual([[1380, 1440, "23:00", "minuit"]]);
    const c2 = buildPlanningCalendar(planningWeekFrame(now, 1), [e], now);
    expect(c2).toMatchObject({ empty: true, legend: [] });
    // Fin à minuit en milieu de semaine : pas de bloc 00:00–00:00 le lendemain.
    const mid = express("mercredi", "2026-11-25T20:00:00Z", "2026-11-25T23:00:00Z");
    const c3 = buildPlanningCalendar(planningWeekFrame(now), [mid], now);
    expect(spans(c3)[2]).toEqual([[1260, 1440, "21:00", "minuit"]]);
    expect(spans(c3)[3]).toEqual([]);
  });

  it("début exactement au lundi 00:00 suivant : absent de la semaine, présent le lundi suivant à 00:00", () => {
    const now = new Date("2026-11-26T09:30:00Z");
    const e = express("lundi", "2026-11-29T23:00:00Z", "2026-11-30T01:00:00Z");
    expect(buildPlanningCalendar(planningWeekFrame(now), [e], now).empty).toBe(true);
    const next = buildPlanningCalendar(planningWeekFrame(now, 1), [e], now);
    expect(spans(next)[0]).toEqual([[0, 120, "00:00", "02:00"]]);
  });

  it("« jusqu'à minuit » (24:00) les jours de 23 h et de 25 h", () => {
    const rule: CampaignTiming = { ...base, startTime: "22:00", endTime: "24:00" };
    for (const now of [new Date("2026-03-26T12:00:00Z"), new Date("2026-10-21T12:00:00Z")]) {
      const frame = planningWeekFrame(now);
      const c = buildPlanningCalendar(frame, [campaign("tard", rule, frame)], now);
      expect(spans(c)).toEqual(Array(7).fill([[1320, 1440, "22:00", "minuit"]]));
      checkInvariants(c);
    }
  });
});

describe("campagnes longues", () => {
  it("« une seule fois » sur quatre semaines : semaine du milieu pleine, première et dernière partielles", () => {
    const rule: CampaignTiming = { ...base, frequency: "once", startDate: "2026-11-25", endDate: "2026-12-16", startTime: "09:00", endTime: "13:30" };
    const now = new Date("2026-11-26T09:30:00Z");
    const shown = [0, 1, 2, 3].map((offset) => {
      const frame = planningWeekFrame(now, offset);
      const c = buildPlanningCalendar(frame, [campaign("long", rule, frame)], now);
      checkInvariants(c);
      return spans(c);
    });
    const full = [0, 1440, "00:00", "minuit"];
    expect(shown[0]).toEqual([[], [], [[540, 1440, "09:00", "minuit"]], [full], [full], [full], [full]]);
    expect(shown[1]).toEqual(Array(7).fill([full]));
    expect(shown[2]).toEqual(Array(7).fill([full]));
    expect(shown[3]).toEqual([[full], [full], [[0, 810, "00:00", "13:30"]], [], [], [], []]);
  });

  it("campagne sans date de fin : toujours là en décembre 2037 (dernière semaine affichable)", () => {
    const now = new Date("2026-11-26T09:30:00Z");
    const frame = planningWeekFrame(now, 10_000);
    expect(frame.monday).toBe("2037-12-28");
    const c = buildPlanningCalendar(frame, [campaign("toujours", { ...base, startDate: "2026-01-05" }, frame)], now);
    expect(spans(c)).toEqual(Array(7).fill([[1080, 1200, "18:00", "20:00"]]));
    expect(c.now).toBeNull();
  });
});

describe("changements d'heure (cas limites)", () => {
  it("heure répétée (25 octobre 2026) : 02:30 → 03:30 = 02:30 → 03:30 au mur", () => {
    const now = new Date("2026-10-21T12:00:00Z");
    const frame = planningWeekFrame(now);
    const rule: CampaignTiming = { ...base, startTime: "02:30", endTime: "03:30" };
    const c = buildPlanningCalendar(frame, [campaign("nuit", rule, frame)], now);
    expect(spans(c)).toEqual(Array(7).fill([[150, 210, "02:30", "03:30"]]));
    expect(c.range.from).toBe(120);
    checkInvariants(c);
  });

  it("heure répétée : diffusion 01:30 (heure d'été) → 02:30 (heure d'hiver) et deux diffusions dans les deux passages de 02:00–03:00", () => {
    const now = new Date("2026-10-21T12:00:00Z");
    const frame = planningWeekFrame(now);
    const c = buildPlanningCalendar(
      frame,
      [
        // 01:30 CEST = 23:30 UTC la veille ; 02:30 CET = 01:30 UTC.
        express("a", "2026-10-24T23:30:00Z", "2026-10-25T01:30:00Z"),
        // Premier passage 02:10–02:50 (CEST) puis second passage 02:10–02:50 (CET).
        express("b", "2026-10-25T00:10:00Z", "2026-10-25T00:50:00Z"),
        express("c", "2026-10-25T01:10:00Z", "2026-10-25T01:50:00Z"),
      ],
      now,
    );
    expect(spans(c)[6]).toEqual([
      [90, 150, "01:30", "02:30"],
      [130, 170, "02:10", "02:50"],
      [130, 170, "02:10", "02:50"],
    ]);
    checkInvariants(c);
  });

  it("heure sautée (29 mars 2026) : diffusion samedi 23:00 → dimanche 05:00 ; ligne maintenant à 03:00", () => {
    const now = new Date("2026-03-29T01:00:00Z"); // 03:00 heure d'été, juste après le saut
    const frame = planningWeekFrame(now);
    // Samedi 28 mars 23:00 CET = 22:00 UTC ; dimanche 05:00 CEST = 03:00 UTC.
    const c = buildPlanningCalendar(frame, [express("nuit", "2026-03-28T22:00:00Z", "2026-03-29T03:00:00Z")], now);
    expect(spans(c)[5]).toEqual([[1380, 1440, "23:00", "minuit"]]);
    expect(spans(c)[6]).toEqual([[0, 300, "00:00", "05:00"]]);
    expect(c.now).toEqual({ day: "2026-03-29", minute: 180 });
    checkInvariants(c);
  });

  it("heure sautée : règle ancienne 02:30–03:30 le 29 mars → dessinée 03:00–03:30, jamais d'erreur", () => {
    const now = new Date("2026-03-26T12:00:00Z");
    const frame = planningWeekFrame(now);
    const rule: CampaignTiming = { ...base, frequency: "once", startDate: "2026-03-29", startTime: "02:30", endTime: "03:30" };
    const c = buildPlanningCalendar(frame, [campaign("saut", rule, frame)], now);
    expect(spans(c)[6]).toEqual([[180, 210, "03:00", "03:30"]]);
    checkInvariants(c);
  });

  it("ligne maintenant dans l'heure répétée d'octobre (02:30 heure d'hiver) = minute 150", () => {
    const now = new Date("2026-10-25T01:30:00Z");
    const c = buildPlanningCalendar(planningWeekFrame(now), [], now);
    expect(c.now).toEqual({ day: "2026-10-25", minute: 150 });
  });

  it("lundi 00:00 et dimanche 23:59 pile", () => {
    const monday = new Date("2026-11-29T23:00:00Z");
    expect(buildPlanningCalendar(planningWeekFrame(monday), [], monday).now).toEqual({ day: "2026-11-30", minute: 0 });
    const sunday = new Date("2026-11-29T22:59:59.999Z");
    const f = planningWeekFrame(sunday);
    expect(f.monday).toBe("2026-11-23");
    expect(buildPlanningCalendar(f, [], sunday).now).toEqual({ day: "2026-11-29", minute: 1439 });
  });
});

describe("colonnes : beaucoup de blocs qui se chevauchent", () => {
  /** Générateur pseudo-aléatoire déterministe (mulberry32). */
  function rng(seed: number) {
    let a = seed;
    return () => {
      a = (a + 0x6d2b79f5) | 0;
      let t = Math.imul(a ^ (a >>> 15), 1 | a);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  it("500 jeux aléatoires : jamais deux blocs qui se chevauchent dans la même colonne ; colonnes = chevauchement maximal du groupe", () => {
    const random = rng(42);
    for (let round = 0; round < 500; round++) {
      const n = 1 + Math.floor(random() * 25);
      const blocks = Array.from({ length: n }, (_, id) => {
        const from = Math.floor(random() * 1440);
        // Un sur dix de durée nulle.
        const to = random() < 0.1 ? from : Math.min(1440, from + 1 + Math.floor(random() * 300));
        return { id, from, to };
      });
      const placed = assignLanes(blocks);
      expect(placed).toHaveLength(n);
      expect(new Set(placed.map((b) => b.id)).size).toBe(n);
      const end = (b: { from: number; to: number }) => Math.max(b.to, b.from + 1);
      for (const x of placed) {
        expect(x.lane).toBeLessThan(x.laneCount);
        for (const y of placed) {
          if (x === y) continue;
          if (x.from < end(y) && y.from < end(x)) {
            expect(x.lane, JSON.stringify(blocks)).not.toBe(y.lane);
            expect(x.laneCount).toBe(y.laneCount);
          }
        }
      }
      // Groupes = blocs reliés par des chevauchements ; colonnes du groupe = blocs simultanés au maximum.
      const seen = new Set<number>();
      for (const start of placed) {
        if (seen.has(start.id)) continue;
        const group = [start];
        seen.add(start.id);
        for (let i = 0; i < group.length; i++) {
          for (const y of placed) {
            const x = group[i]!;
            if (!seen.has(y.id) && x.from < end(y) && y.from < end(x)) {
              seen.add(y.id);
              group.push(y);
            }
          }
        }
        let maxConcurrent = 1;
        // Le maximum est atteint au début d'un bloc.
        for (const m of group.map((b) => b.from)) {
          maxConcurrent = Math.max(maxConcurrent, group.filter((b) => b.from <= m && m < end(b)).length);
        }
        for (const b of group) expect(b.laneCount, JSON.stringify(blocks)).toBe(maxConcurrent);
      }
    }
  });

  it("12 campagnes à la même heure + une diffusion express : 13 colonnes, toutes différentes", () => {
    const now = new Date("2026-11-26T09:30:00Z");
    const frame = planningWeekFrame(now);
    const sources = Array.from({ length: 12 }, (_, i) => campaign(`c${i}`, { ...base, startTime: "12:00", endTime: `${13 + (i % 5)}:00` }, frame));
    sources.push(express("e", "2026-11-26T11:30:00Z", "2026-11-26T12:30:00Z"));
    const c = buildPlanningCalendar(frame, sources, now);
    const thursday = c.days[3]!.blocks;
    expect(thursday).toHaveLength(13);
    expect(new Set(thursday.map((b) => b.lane)).size).toBe(13);
    expect(thursday.every((b) => b.laneCount === 13)).toBe(true);
    checkInvariants(c);
  });
});

describe("semaine affichée : bornes et décalages extrêmes", () => {
  it("now = 31 décembre 2037 : semaine du 28 décembre 2037, courante, on ne peut pas avancer", () => {
    const now = new Date("2037-12-31T12:00:00Z");
    for (const offset of [0, 1, 1e9, Number.MAX_SAFE_INTEGER]) {
      const f = planningWeekFrame(now, offset);
      expect(f).toMatchObject({ monday: "2037-12-28", current: true, canGoForward: false, canGoBack: true, weekOffset: 0 });
    }
    const f = planningWeekFrame(now);
    const c = buildPlanningCalendar(f, [campaign("x", { ...base, startDate: "2037-01-01" }, f)], now);
    expect(c.now).toEqual({ day: "2037-12-31", minute: 780 });
    expect(c.days.map((d) => d.day)).toEqual(Array.from({ length: 7 }, (_, i) => addDays("2037-12-28", i)));
    checkInvariants(c);
  });

  it("now = samedi 1er janvier 2000 (semaine du 27/12/1999, hors bornes) : première semaine affichable, sans erreur", () => {
    const now = new Date("2000-01-01T12:00:00Z");
    for (const offset of [0, -1, -1e9, -Number.MAX_VALUE]) {
      const f = planningWeekFrame(now, offset);
      expect(f).toMatchObject({ monday: "2000-01-03", canGoBack: false, canGoForward: true, weekOffset: 0 });
    }
    const f = planningWeekFrame(now);
    const c = buildPlanningCalendar(f, [campaign("an2000", { ...base, startDate: "2000-01-01" }, f)], now);
    expect(c.days.every((d) => d.blocks.length === 1)).toBe(true);
    // La semaine affichée ne contient pas `now` : pas de ligne, pas de « aujourd'hui ».
    expect(f.current).toBe(false);
    expect(c.now).toBeNull();
    expect(c.days.some((d) => d.isToday)).toBe(false);
    expect(planningWeekFrame(now, 1).monday).toBe("2000-01-10");
  });

  it("décalages étranges : très petit, BigInt, chaîne numérique, tableau → jamais d'erreur", () => {
    const now = new Date("2026-11-26T09:30:00Z");
    for (const odd of [5e-324, -5e-324, 0.999, BigInt(3), "1", [1], true]) {
      const f = planningWeekFrame(now, odd);
      expect(f.monday).toBe("2026-11-23");
      expect(Object.is(f.weekOffset, -0)).toBe(false);
    }
  });
});

describe("fuseau de la machine : le résultat ne change pas", () => {
  const initialTz = process.env.TZ;
  afterEach(() => {
    if (initialTz === undefined) delete process.env.TZ;
    else process.env.TZ = initialTz;
  });

  function snapshot() {
    const cases: [Date, number][] = [
      [new Date("2026-03-26T12:00:00Z"), 0],
      [new Date("2026-10-21T12:00:00Z"), 0],
      [new Date("2026-11-29T22:59:00Z"), 0],
      [new Date("2026-11-29T23:01:00Z"), -1],
      [new Date("2037-12-31T23:30:00Z"), 0],
      [new Date("2000-01-03T00:30:00Z"), 0],
    ];
    return JSON.stringify(
      cases.map(([now, offset]) => {
        const frame = planningWeekFrame(now, offset);
        const night: CampaignTiming = { ...base, frequency: "once", startDate: frame.sunday, endDate: addDays(frame.sunday, 1), startTime: "22:00", endTime: "02:00" };
        const sources = [
          campaign("soir", { ...base, startDate: "2000-01-03" }, frame),
          campaign("nuit", night, frame),
          campaign("matin", { ...base, startDate: "2000-01-03", startTime: "02:30", endTime: "06:15", mode: "rotation" }, frame),
          express("e", parisInstant(frame.monday, "23:30").toISOString(), parisInstant(addDays(frame.monday, 2), "01:15").toISOString()),
        ];
        return { frame, calendar: buildPlanningCalendar(frame, sources, now) };
      }),
    );
  }

  it("Paris, New York, Kiritimati (UTC+14), UTC : même planning", () => {
    process.env.TZ = "Europe/Paris";
    const reference = snapshot();
    for (const tz of ["America/New_York", "Pacific/Kiritimati", "UTC", "Pacific/Pago_Pago"]) {
      process.env.TZ = tz;
      // Vérifie que le fuseau a bien changé dans ce processus.
      expect(new Date("2026-06-01T00:00:00Z").getTimezoneOffset()).not.toBe(-120);
      expect(snapshot(), tz).toBe(reference);
    }
  });
});
