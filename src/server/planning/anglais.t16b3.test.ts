// T16b3 : planning de la semaine en anglais (calcul pur). Heure de Paris
// explicite : instants en UTC, attentes en heure murale de Paris, semaines des
// changements d'heure (29 mars et 25 octobre 2026). Français par défaut inchangé.
import { describe, expect, it } from "vitest";
import { buildPlanningCalendar, EXPRESS_COLOR_INDEX, LEGEND_TEXTS, planningWeekFrame, type PlanningSource } from "./week";

const plain = (text: string) => text.replace(/[  ]/g, " ");

function source(id: string, intervals: [string, string][], over: Partial<PlanningSource> = {}): PlanningSource {
  return {
    kind: "campaign",
    sourceId: id,
    name: id,
    mode: "replace",
    colorIndex: 0,
    intervals: intervals.map(([start, end]) => ({ start: new Date(start), end: new Date(end) })),
    screenNames: ["Vitrine"],
    otherScreenCount: 0,
    ...over,
  };
}

describe("planning en anglais", () => {
  const now = new Date("2026-11-26T10:00:00Z"); // jeudi 26 novembre 2026, 11:00 à Paris

  it("titre, jours, heures, minuit, légende", () => {
    const frame = planningWeekFrame(now, 0, "en");
    expect(frame.title).toBe("Week of November 23, 2026");
    expect(planningWeekFrame(now).title).toBe("Semaine du 23 novembre 2026");
    const sources = [
      source("Happy hour", [["2026-11-24T17:00:00Z", "2026-11-24T19:00:00Z"]]), // mar. 18:00 → 20:00
      source("Nuit", [["2026-11-27T21:00:00Z", "2026-11-28T01:00:00Z"]], { mode: "rotation" }), // ven. 22:00 → sam. 02:00
      source("Express: Promo", [["2026-11-26T10:00:00Z", "2026-11-26T11:00:00Z"]], {
        kind: "express",
        mode: null,
        colorIndex: EXPRESS_COLOR_INDEX,
      }),
    ];
    const calendar = buildPlanningCalendar(frame, sources, now, "en");
    expect(calendar.days.map((d) => d.label)).toEqual([
      "Mon, Nov 23",
      "Tue, Nov 24",
      "Wed, Nov 25",
      "Thu, Nov 26",
      "Fri, Nov 27",
      "Sat, Nov 28",
      "Sun, Nov 29",
    ]);
    const tuesday = calendar.days[1]!.blocks[0]!;
    expect([plain(tuesday.startText), plain(tuesday.endText)]).toEqual(["6:00 PM", "8:00 PM"]);
    const friday = calendar.days[4]!.blocks[0]!;
    expect([plain(friday.startText), friday.endText]).toEqual(["10:00 PM", "midnight"]);
    const saturday = calendar.days[5]!.blocks[0]!;
    expect([plain(saturday.startText), plain(saturday.endText)]).toEqual(["12:00 AM", "2:00 AM"]);
    expect(calendar.legend.map((l) => l.description)).toEqual([
      "Replaces the usual content",
      "In the rotation",
      "Express broadcast — plays ahead of everything",
    ]);
    // Positions identiques dans les deux langues (seul le texte change).
    const french = buildPlanningCalendar(planningWeekFrame(now), sources, now);
    expect(french.days.map((d) => d.blocks.map((b) => [b.from, b.to, b.lane, b.laneCount]))).toEqual(
      calendar.days.map((d) => d.blocks.map((b) => [b.from, b.to, b.lane, b.laneCount])),
    );
    expect(french.days[4]!.blocks[0]!.endText).toBe("minuit");
    expect(french.days[1]!.label).toBe("mar. 24 nov.");
    expect(french.legend.map((l) => l.description)).toEqual([LEGEND_TEXTS.replace, LEGEND_TEXTS.rotation, LEGEND_TEXTS.express]);
  });

  it("29 mars 2026 : 01:30 → 03:30 (le saut d'une heure ne crée pas d'heure fantôme)", () => {
    const sunday = new Date("2026-03-29T10:00:00Z");
    const frame = planningWeekFrame(sunday, 0, "en");
    expect(frame.title).toBe("Week of March 23, 2026");
    const calendar = buildPlanningCalendar(frame, [source("Nuit", [["2026-03-29T00:30:00Z", "2026-03-29T01:30:00Z"]])], sunday, "en");
    const block = calendar.days[6]!.blocks[0]!;
    expect(calendar.days[6]!.label).toBe("Sun, Mar 29");
    expect([plain(block.startText), plain(block.endText)]).toEqual(["1:30 AM", "3:30 AM"]);
    const fr = buildPlanningCalendar(planningWeekFrame(sunday), [source("Nuit", [["2026-03-29T00:30:00Z", "2026-03-29T01:30:00Z"]])], sunday);
    expect([fr.days[6]!.blocks[0]!.startText, fr.days[6]!.blocks[0]!.endText]).toEqual(["01:30", "03:30"]);
    expect(calendar.now).toEqual({ day: "2026-03-29", minute: 12 * 60 }); // 10:00 UTC = 12:00 à Paris (heure d'été)
  });

  it("25 octobre 2026 : 02:00 → 04:00 sur trois heures réelles, heure répétée", () => {
    const sunday = new Date("2026-10-25T10:00:00Z");
    const frame = planningWeekFrame(sunday, 0, "en");
    expect(frame.title).toBe("Week of October 19, 2026");
    // 02:00 (heure d'été, 00:00 UTC) → 04:00 (heure d'hiver, 03:00 UTC).
    const calendar = buildPlanningCalendar(
      frame,
      [
        source("Long", [["2026-10-25T00:00:00Z", "2026-10-25T03:00:00Z"]]),
        // 02:30 heure d'été → 02:30 heure d'hiver : durée murale nulle.
        source("Repetee", [["2026-10-25T00:30:00Z", "2026-10-25T01:30:00Z"]]),
      ],
      sunday,
      "en",
    );
    const [long, repeated] = calendar.days[6]!.blocks;
    expect([plain(long!.startText), plain(long!.endText)]).toEqual(["2:00 AM", "4:00 AM"]);
    expect(plain(repeated!.startText)).toBe("2:30 AM");
    expect(repeated!.from).toBe(repeated!.to);
    expect(calendar.now).toEqual({ day: "2026-10-25", minute: 11 * 60 }); // 10:00 UTC = 11:00 à Paris (heure d'hiver)
  });
});
