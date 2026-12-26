// T74 : un nom long coupé par un chevauchement se lit en ouvrant le créneau, un
// vrai bouton. L'appui lui-même est vérifié dans un navigateur
// (e2e/lisibilite.t74.spec.ts).
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { buildPlanningCalendar, planningWeekFrame, type PlanningSource } from "@/server/planning/week";
import type { PlanningWeek } from "@/server/planning/load";
import { gridBlockStyle } from "./planning-block";
import { WeekGrid } from "./planning-view";

const NOW = new Date("2026-11-26T09:30:00Z");
const source = (name: string, from: string, to: string, colorIndex: number): PlanningSource => ({
  kind: "campaign",
  sourceId: name,
  name,
  mode: "replace",
  colorIndex,
  intervals: [{ start: new Date(`2026-11-26T${from}:00Z`), end: new Date(`2026-11-26T${to}:00Z`) }],
  screenNames: ["Vitrine"],
  otherScreenCount: 0,
});

it.each(["fr", "en"] as const)("%s : chaque créneau est un bouton fermé, nom entier lu par les lecteurs d'écran", (locale) => {
  const long = "Grande soirée d'anniversaire et concert de fin d'année";
  const calendar = buildPlanningCalendar(
    planningWeekFrame(NOW, 0, locale),
    [source(long, "11:00", "13:00", 0), source("Formule du midi à emporter", "11:30", "14:00", 1)],
    NOW,
    locale,
  );
  const html = renderToStaticMarkup(<WeekGrid week={{ ...calendar, incomplete: false } as PlanningWeek} locale={locale} />).replace(/&#x27;/g, "'");
  const buttons = [...html.matchAll(/<button type="button" aria-expanded="false"[^>]*><span class="sr-only">([^<]*)<\/span>/g)].map((m) => m[1]!);
  expect(buttons).toHaveLength(2);
  expect(buttons[0]).toContain(long);
  expect(buttons[1]).toContain("Formule du midi à emporter");
  // Deux couloirs côte à côte, comme avant.
  expect(html).toContain("left:calc(0% + 1px);width:calc(50% - 2px)");
  expect(html).toContain("left:calc(50% + 1px);width:calc(50% - 2px)");
});

it("ouvert : toute la largeur de son jour et la hauteur du texte ; en bas de la grille, il s'agrandit vers le haut", () => {
  const block = { top: 3, height: 6, lane: 1, laneCount: 2, columnHeight: 48 };
  expect(gridBlockStyle(block, false)).toEqual({ top: "3rem", height: "max(6rem, 1.25rem)", left: "calc(50% + 1px)", width: "calc(50% - 2px)" });
  expect(gridBlockStyle(block, true)).toEqual({ top: "3rem", minHeight: "max(6rem, 1.25rem)", left: "1px", width: "calc(100% - 2px)" });
  expect(gridBlockStyle({ ...block, top: 40 }, true)).toEqual({ bottom: "2rem", minHeight: "max(6rem, 1.25rem)", left: "1px", width: "calc(100% - 2px)" });
});
