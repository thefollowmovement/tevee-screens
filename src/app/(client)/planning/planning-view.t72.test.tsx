// T72 : sur téléphone, un jour sans créneau n'est « Rien de programmé » que si
// toute la semaine a pu être calculée.
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { buildPlanningCalendar, planningWeekFrame, type PlanningSource } from "@/server/planning/week";
import type { PlanningWeek } from "@/server/planning/load";
import { WeekList } from "./planning-view";

const NOW = new Date("2026-11-26T09:30:00Z");
const source: PlanningSource = {
  kind: "campaign",
  sourceId: "c",
  name: "Midi",
  mode: "replace",
  colorIndex: 0,
  intervals: [{ start: new Date("2026-11-26T11:00:00Z"), end: new Date("2026-11-26T13:00:00Z") }],
  screenNames: ["Vitrine"],
  otherScreenCount: 0,
};

it.each([
  ["fr", false, "Rien de programmé", "peut-être incomplet"],
  ["fr", true, "Programme de ce jour peut-être incomplet", "Rien de programmé"],
  ["en", false, "Nothing planned", "may be incomplete"],
  ["en", true, "This day&#x27;s schedule may be incomplete", "Nothing planned"],
] as const)("%s, semaine incomplète : %s", (locale, incomplete, expected, absent) => {
  const calendar = buildPlanningCalendar(planningWeekFrame(NOW, 0, locale), [source], NOW, locale);
  const html = renderToStaticMarkup(<WeekList week={{ ...calendar, incomplete } as PlanningWeek} locale={locale} editHref={() => null} />);
  expect(html.split(expected)).toHaveLength(7); // les six jours sans créneau
  expect(html).not.toContain(absent);
  expect(html).toContain("Midi");
});
