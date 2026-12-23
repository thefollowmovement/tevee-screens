// T11a : calcul du planning de la semaine (pur). Heure de Paris explicite :
// les instants sont écrits en UTC et les attentes en heure murale de Paris,
// quel que soit le fuseau de la machine.
import { describe, expect, it } from "vitest";
import { parisInstant } from "@/server/campaigns/calendar";
import { occurrences } from "@/server/campaigns/occurrences";
import type { CampaignTiming } from "@/server/campaigns/rule";
import {
  assignLanes,
  buildPlanningCalendar,
  displayRange,
  EXPRESS_COLOR_INDEX,
  LEGEND_TEXTS,
  planningWeekFrame,
  type PlanningSource,
} from "./week";

const HOUR = 3_600_000;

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

function campaignSource(id: string, rule: CampaignTiming, frame: ReturnType<typeof planningWeekFrame>, over: Partial<PlanningSource> = {}): PlanningSource {
  return {
    kind: "campaign",
    sourceId: id,
    name: `Campagne ${id}`,
    mode: rule.mode,
    colorIndex: 0,
    intervals: occurrences(rule, frame.start, frame.end),
    screenNames: ["Vitrine"],
    otherScreenCount: 0,
    ...over,
  };
}

/** Semaine de `now` et son planning avec ces règles. */
function weekWith(now: Date, rules: Record<string, CampaignTiming>, offset = 0) {
  const frame = planningWeekFrame(now, offset);
  const sources = Object.entries(rules).map(([id, rule], i) => campaignSource(id, rule, frame, { colorIndex: i }));
  return { frame, calendar: buildPlanningCalendar(frame, sources, now) };
}

const span = (b: { from: number; to: number; startText: string; endText: string }) => [b.from, b.to, b.startText, b.endText];

describe("semaine affichée", () => {
  it("semaine de now, titre, jours lundi → dimanche, aujourd'hui", () => {
    // Jeudi 3 décembre 2026, 10:30 à Paris.
    const now = new Date("2026-12-03T09:30:00Z");
    const { frame, calendar } = weekWith(now, {});
    expect(frame).toMatchObject({ monday: "2026-11-30", sunday: "2026-12-06", title: "Semaine du 30 novembre 2026", current: true, weekOffset: 0 });
    expect(calendar.days.map((d) => d.label)).toEqual([
      "lun. 30 nov.",
      "mar. 1er déc.",
      "mer. 2 déc.",
      "jeu. 3 déc.",
      "ven. 4 déc.",
      "sam. 5 déc.",
      "dim. 6 déc.",
    ]);
    expect(calendar.days.filter((d) => d.isToday).map((d) => d.day)).toEqual(["2026-12-03"]);
    expect(frame.start).toEqual(new Date("2026-11-29T23:00:00Z"));
    expect(frame.end).toEqual(new Date("2026-12-06T23:00:00Z"));
  });

  it("dimanche 23:30 à Paris : encore la semaine du lundi précédent ; lundi 00:30 : la suivante", () => {
    // Dimanche 6 décembre 2026 23:30 à Paris = 22:30 UTC.
    expect(planningWeekFrame(new Date("2026-12-06T22:30:00Z")).monday).toBe("2026-11-30");
    // Lundi 7 décembre 00:30 à Paris = dimanche 23:30 UTC.
    expect(planningWeekFrame(new Date("2026-12-06T23:30:00Z")).monday).toBe("2026-12-07");
  });

  it("décalage ± n semaines, current faux ailleurs", () => {
    const now = new Date("2026-12-03T09:30:00Z");
    expect(planningWeekFrame(now, 1)).toMatchObject({ monday: "2026-12-07", current: false, weekOffset: 1 });
    expect(planningWeekFrame(now, -2)).toMatchObject({ monday: "2026-11-16", current: false, weekOffset: -2 });
  });

  it("décalage absurde : NaN, infini, texte, objet → 0 ; décimal tronqué ; énorme → borne", () => {
    const now = new Date("2026-12-03T09:30:00Z");
    for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, "3", null, undefined, {}, -0]) {
      expect(planningWeekFrame(now, bad)).toMatchObject({ monday: "2026-11-30", weekOffset: 0 });
    }
    expect(Object.is(planningWeekFrame(now, -0).weekOffset, 0)).toBe(true);
    expect(planningWeekFrame(now, 1.9).monday).toBe("2026-12-07");
    expect(planningWeekFrame(now, -1.9).monday).toBe("2026-11-23");
    expect(planningWeekFrame(now, 1e12)).toMatchObject({ monday: "2037-12-28", canGoForward: false, canGoBack: true });
    expect(planningWeekFrame(now, -1e12)).toMatchObject({ monday: "2000-01-03", canGoBack: false, canGoForward: true });
    // Décalage normalisé = ce qui est vraiment affiché.
    expect(planningWeekFrame(now, 1e12).weekOffset).toBe(578);
    expect(planningWeekFrame(now, 578).monday).toBe("2037-12-28");
    expect(planningWeekFrame(now, 577).canGoForward).toBe(true);
  });

  it("bornes 2000 et 2037 : semaine entière calculable, navigation coupée", () => {
    const early = planningWeekFrame(new Date("2000-01-05T12:00:00Z"), -3);
    expect(early).toMatchObject({ monday: "2000-01-03", canGoBack: false, current: true, weekOffset: 0 });
    const late = planningWeekFrame(new Date("2037-12-30T12:00:00Z"), 10);
    expect(late).toMatchObject({ monday: "2037-12-28", canGoForward: false, current: true, weekOffset: 0 });
    // Une campagne tous les jours se calcule jusqu'au dimanche 3 janvier 2038.
    const calendar = buildPlanningCalendar(late, [campaignSource("x", { ...base, startDate: "2037-12-01" }, late)], new Date("2037-12-30T12:00:00Z"));
    expect(calendar.days.map((d) => d.blocks.length)).toEqual([1, 1, 1, 1, 1, 1, 1]);
    expect(calendar.days[6]!.day).toBe("2038-01-03");
  });

  it("horloge invalide → erreur", () => {
    expect(() => planningWeekFrame(new Date(Number.NaN))).toThrow();
  });
});

describe("changements d'heure", () => {
  it("semaine du dimanche 29 mars 2026 (journée de 23 h) : 18:00–20:00 reste 18:00–20:00 tous les jours", () => {
    const now = new Date("2026-03-26T12:00:00Z");
    const { frame, calendar } = weekWith(now, { soir: base });
    expect(frame.monday).toBe("2026-03-23");
    expect(calendar.days.map((d) => d.blocks.map(span))).toEqual(Array(7).fill([[1080, 1200, "18:00", "20:00"]]));
    // Le dimanche dure 23 h, mais le créneau dure bien 2 h (16:00–18:00 UTC, heure d'été).
    expect(parisInstant("2026-03-29", "24:00").getTime() - parisInstant("2026-03-29", "00:00").getTime()).toBe(23 * HOUR);
    const [sunday] = occurrences(base, parisInstant("2026-03-29", "00:00"), parisInstant("2026-03-29", "24:00"));
    expect(sunday).toEqual({ start: new Date("2026-03-29T16:00:00Z"), end: new Date("2026-03-29T18:00:00Z") });
    expect(calendar.range).toEqual({ from: 480, to: 1440 });
  });

  it("créneau 01:00–04:00 le 29 mars : 01:00 → 04:00 au mur (2 h réelles), plage élargie à 01:00", () => {
    const now = new Date("2026-03-26T12:00:00Z");
    const night: CampaignTiming = { ...base, frequency: "once", startDate: "2026-03-29", endDate: null, startTime: "01:00", endTime: "04:00" };
    const { calendar } = weekWith(now, { nuit: night });
    expect(calendar.days[6]!.blocks.map(span)).toEqual([[60, 240, "01:00", "04:00"]]);
    expect(calendar.days.slice(0, 6).every((d) => d.blocks.length === 0)).toBe(true);
    expect(calendar.range).toEqual({ from: 60, to: 1440 });
  });

  it("semaine du dimanche 25 octobre 2026 (journée de 25 h) : mêmes heures, toute la journée = 00:00 → minuit", () => {
    const now = new Date("2026-10-21T12:00:00Z");
    const allDay: CampaignTiming = { ...base, frequency: "once", allDay: true, startTime: null, endTime: null, startDate: "2026-10-25" };
    const { frame, calendar } = weekWith(now, { soir: base, dimanche: allDay });
    expect(frame.monday).toBe("2026-10-19");
    expect(calendar.days.slice(0, 6).map((d) => d.blocks.map(span))).toEqual(Array(6).fill([[1080, 1200, "18:00", "20:00"]]));
    expect(calendar.days[6]!.blocks.map(span)).toEqual([
      [0, 1440, "00:00", "minuit"],
      [1080, 1200, "18:00", "20:00"],
    ]);
    expect(parisInstant("2026-10-25", "24:00").getTime() - parisInstant("2026-10-25", "00:00").getTime()).toBe(25 * HOUR);
    // Deux blocs qui se chevauchent : deux colonnes.
    expect(calendar.days[6]!.blocks.map((b) => [b.lane, b.laneCount])).toEqual([
      [0, 2],
      [1, 2],
    ]);
    expect(calendar.range).toEqual({ from: 0, to: 1440 });
  });

  it("diffusion express dans l'heure répétée d'octobre : bloc jamais à l'envers", () => {
    const now = new Date("2026-10-21T12:00:00Z");
    const frame = planningWeekFrame(now);
    // 02:50 (heure d'été, 00:50 UTC) → 02:10 (heure d'hiver, 01:10 UTC).
    const calendar = buildPlanningCalendar(
      frame,
      [
        {
          kind: "express",
          sourceId: "e",
          name: "Diffusion express\u00a0: Promo",
          mode: null,
          colorIndex: EXPRESS_COLOR_INDEX,
          intervals: [{ start: new Date("2026-10-25T00:50:00Z"), end: new Date("2026-10-25T01:10:00Z") }],
          screenNames: ["Vitrine"],
          otherScreenCount: 0,
        },
      ],
      now,
    );
    const [block] = calendar.days[6]!.blocks;
    expect(block).toMatchObject({ from: 170, to: 170, startText: "02:50", endText: "02:10" });
  });
});

describe("découpage des créneaux", () => {
  const now = new Date("2026-12-03T09:30:00Z");

  it("créneau qui passe minuit : fin du jour J, début du jour J+1", () => {
    const night: CampaignTiming = { ...base, frequency: "once", startDate: "2026-12-01", endDate: "2026-12-02", startTime: "22:00", endTime: "02:00" };
    const { calendar } = weekWith(now, { nuit: night });
    expect(calendar.days[1]!.blocks.map(span)).toEqual([[1320, 1440, "22:00", "minuit"]]);
    expect(calendar.days[2]!.blocks.map(span)).toEqual([[0, 120, "00:00", "02:00"]]);
    expect(calendar.range.from).toBe(0);
    // Clés uniques, même source.
    const keys = calendar.days.flatMap((d) => d.blocks.map((b) => b.key));
    expect(new Set(keys).size).toBe(2);
  });

  it("créneau qui déborde de la semaine : coupé au lundi 00:00 et au dimanche minuit", () => {
    const long: CampaignTiming = { ...base, frequency: "once", startDate: "2026-11-28", endDate: "2026-12-10", startTime: "12:00", endTime: "12:00" };
    const { calendar } = weekWith(now, { long });
    expect(calendar.days.map((d) => d.blocks.map(span))).toEqual(Array(7).fill([[0, 1440, "00:00", "minuit"]]));
  });

  it("« jusqu'à minuit » (24:00) : endText « minuit »", () => {
    const { calendar } = weekWith(now, { tard: { ...base, startTime: "22:00", endTime: "24:00" } });
    expect(calendar.days[0]!.blocks.map(span)).toEqual([[1320, 1440, "22:00", "minuit"]]);
  });

  it("campagne « une seule fois » sur plusieurs jours", () => {
    const once: CampaignTiming = { ...base, frequency: "once", startDate: "2026-11-30", endDate: "2026-12-03", startTime: "10:00", endTime: "15:00" };
    const { calendar } = weekWith(now, { once });
    expect(calendar.days.map((d) => d.blocks.map(span))).toEqual([
      [[600, 1440, "10:00", "minuit"]],
      [[0, 1440, "00:00", "minuit"]],
      [[0, 1440, "00:00", "minuit"]],
      [[0, 900, "00:00", "15:00"]],
      [],
      [],
      [],
    ]);
  });

  it("toute la journée, certains jours", () => {
    const rule: CampaignTiming = { ...base, frequency: "weekdays", weekdays: [2, 6], allDay: true, startTime: null, endTime: null };
    const { calendar } = weekWith(now, { rule });
    expect(calendar.days.map((d) => d.blocks.map(span))).toEqual([
      [],
      [[0, 1440, "00:00", "minuit"]],
      [],
      [],
      [],
      [[0, 1440, "00:00", "minuit"]],
      [],
    ]);
  });

  it("les blocs d'une campagne sont exactement ses `occurrences` (aucune règle recopiée)", () => {
    const rules: CampaignTiming[] = [
      { ...base, frequency: "weekdays", weekdays: [1, 3, 5], startTime: "09:15", endTime: "24:00" },
      { ...base, startDate: "2026-12-02", endDate: "2026-12-05", startTime: "07:45", endTime: "08:10" },
      { ...base, frequency: "once", startDate: "2026-12-04", endDate: "2026-12-04", startTime: "11:00", endTime: "11:30" },
      { ...base, frequency: "weekdays", weekdays: [7], allDay: true, startTime: null, endTime: null, endDate: "2026-12-06" },
    ];
    for (const weekNow of [now, new Date("2026-03-26T12:00:00Z"), new Date("2026-10-21T12:00:00Z")]) {
      const frame = planningWeekFrame(weekNow);
      for (const rule of rules) {
        const expected = occurrences(rule, frame.start, frame.end);
        const calendar = buildPlanningCalendar(frame, [campaignSource("r", rule, frame)], weekNow);
        const blocks = calendar.days.flatMap((d) => d.blocks.map((b) => ({ day: d.day, ...b })));
        // Aucun de ces créneaux ne passe minuit : un bloc par créneau, mêmes instants.
        expect(blocks).toHaveLength(expected.length);
        blocks.forEach((b, i) => {
          const o = expected[i]!;
          const start = parisInstant(b.day, b.startText);
          expect(start).toEqual(o.start);
          const end = b.endText === "minuit" ? parisInstant(b.day, "24:00") : parisInstant(b.day, b.endText);
          expect(end).toEqual(o.end);
        });
      }
    }
  });
});

describe("colonnes (lanes)", () => {
  const lanes = (blocks: { from: number; to: number }[]) => assignLanes(blocks).map((b) => [b.from, b.to, b.lane, b.laneCount]);

  it("aucun chevauchement : une colonne ; bout à bout ne se chevauchent pas", () => {
    expect(lanes([{ from: 600, to: 660 }, { from: 660, to: 720 }])).toEqual([
      [600, 660, 0, 1],
      [660, 720, 0, 1],
    ]);
  });

  it("deux blocs qui se chevauchent : deux colonnes", () => {
    expect(lanes([{ from: 660, to: 780 }, { from: 600, to: 720 }])).toEqual([
      [600, 720, 0, 2],
      [660, 780, 1, 2],
    ]);
  });

  it("trois blocs qui se chevauchent tous : trois colonnes", () => {
    expect(lanes([{ from: 600, to: 900 }, { from: 610, to: 700 }, { from: 620, to: 650 }])).toEqual([
      [600, 900, 0, 3],
      [610, 700, 1, 3],
      [620, 650, 2, 3],
    ]);
  });

  it("trois blocs, une colonne réutilisée ; groupes séparés comptés à part", () => {
    expect(
      lanes([
        { from: 600, to: 900 },
        { from: 660, to: 720 },
        { from: 720, to: 780 },
        { from: 1000, to: 1100 },
      ]),
    ).toEqual([
      [600, 900, 0, 2],
      [660, 720, 1, 2],
      [720, 780, 1, 2],
      [1000, 1100, 0, 1],
    ]);
  });

  it("même début : le plus long à gauche ; égalité parfaite : ordre reçu (déterministe)", () => {
    const result = assignLanes([
      { id: "a", from: 600, to: 660 },
      { id: "b", from: 600, to: 720 },
      { id: "c", from: 600, to: 660 },
    ]);
    expect(result.map((b) => [b.id, b.lane, b.laneCount])).toEqual([
      ["b", 0, 3],
      ["a", 1, 3],
      ["c", 2, 3],
    ]);
  });

  it("bloc de durée nulle : jamais caché sous un autre", () => {
    expect(lanes([{ from: 600, to: 660 }, { from: 600, to: 600 }])).toEqual([
      [600, 660, 0, 2],
      [600, 600, 1, 2],
    ]);
  });
});

describe("plage, ligne maintenant, légende, vide", () => {
  it("plage 08:00–24:00 par défaut ; élargie à l'heure pleine précédente", () => {
    expect(displayRange([])).toEqual({ from: 480, to: 1440 });
    expect(displayRange([{ from: 600 }])).toEqual({ from: 480, to: 1440 });
    expect(displayRange([{ from: 390 }, { from: 900 }])).toEqual({ from: 360, to: 1440 });
    expect(displayRange([{ from: 420 }])).toEqual({ from: 420, to: 1440 });
    expect(displayRange([{ from: 0 }])).toEqual({ from: 0, to: 1440 });
  });

  it("bloc à 06:30 dans la semaine → plage depuis 06:00", () => {
    const now = new Date("2026-12-03T09:30:00Z");
    const { calendar } = weekWith(now, { matin: { ...base, frequency: "once", startDate: "2026-12-05", startTime: "06:30", endTime: "07:00" } });
    expect(calendar.range).toEqual({ from: 360, to: 1440 });
  });

  it("ligne « maintenant » : jour et minute de Paris dans la semaine, null hors de la semaine", () => {
    const now = new Date("2026-12-03T09:30:00Z");
    expect(weekWith(now, {}).calendar.now).toEqual({ day: "2026-12-03", minute: 630 });
    expect(weekWith(now, {}, 1).calendar.now).toBeNull();
    expect(weekWith(now, {}, -1).calendar.now).toBeNull();
    expect(weekWith(now, {}, 1).calendar.days.some((d) => d.isToday)).toBe(false);
    // Heure d'été : 29 mars 2026, 03:15 à Paris = 01:15 UTC.
    const summer = new Date("2026-03-29T01:15:00Z");
    expect(weekWith(summer, {}).calendar.now).toEqual({ day: "2026-03-29", minute: 195 });
  });

  it("légende : une entrée par source présente, dans l'ordre reçu, textes courts ; vide sinon", () => {
    const now = new Date("2026-12-03T09:30:00Z");
    const frame = planningWeekFrame(now);
    const sources: PlanningSource[] = [
      campaignSource("a", base, frame, { colorIndex: 3 }),
      campaignSource("absente", { ...base, startDate: "2027-01-01" }, frame, { colorIndex: 4 }),
      campaignSource("b", { ...base, mode: "rotation" }, frame, { colorIndex: 5 }),
      {
        kind: "express",
        sourceId: "e",
        name: "Diffusion express\u00a0: Promo",
        mode: null,
        colorIndex: EXPRESS_COLOR_INDEX,
        intervals: [{ start: new Date("2026-12-01T13:00:00Z"), end: new Date("2026-12-01T14:00:00Z") }],
        screenNames: ["Vitrine", "Comptoir"],
        otherScreenCount: 2,
      },
    ];
    const calendar = buildPlanningCalendar(frame, sources, now);
    expect(calendar.empty).toBe(false);
    expect(calendar.legend).toEqual([
      { key: "campaign:a", kind: "campaign", sourceId: "a", name: "Campagne a", mode: "replace", colorIndex: 3, description: LEGEND_TEXTS.replace },
      { key: "campaign:b", kind: "campaign", sourceId: "b", name: "Campagne b", mode: "rotation", colorIndex: 5, description: LEGEND_TEXTS.rotation },
      { key: "express:e", kind: "express", sourceId: "e", name: "Diffusion express\u00a0: Promo", mode: null, colorIndex: EXPRESS_COLOR_INDEX, description: LEGEND_TEXTS.express },
    ]);
    expect(LEGEND_TEXTS).toEqual({
      replace: "Remplace le contenu habituel",
      rotation: "Dans la rotation",
      express: "Diffusion express — passe devant tout",
    });
    const express = calendar.days[1]!.blocks.find((b) => b.kind === "express")!;
    expect(express).toMatchObject({ from: 840, to: 900, startText: "14:00", endText: "15:00", screenCount: 2, otherScreenCount: 2, mode: null });
    const empty = buildPlanningCalendar(frame, [sources[1]!], now);
    expect(empty).toMatchObject({ empty: true, legend: [], range: { from: 480, to: 1440 } });
  });
});
