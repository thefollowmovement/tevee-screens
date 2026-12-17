// T14o : zones cliquables du planning ≥ 44 × 44 px. Le lien « Edit » de la
// légende (anglais, texte court) ne faisait que 26 px de large à 360 px : il a
// désormais une largeur minimale de 44 px (min-w-11), comme sa hauteur (min-h-11).
// Vérifié aussi en vrai navigateur par e2e/telephone-donnees.spec.ts.
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import {
  buildPlanningCalendar,
  planningWeekFrame,
  type PlanningCalendar,
  type PlanningSource,
  type PlanningWeekFrame,
} from "@/server/planning/week";
import type { PlanningWeek } from "@/server/planning/load";
import { Legend } from "./planning-view";

vi.mock("next/navigation", () => ({ usePathname: () => "/planning", useRouter: () => ({ refresh: () => undefined, push: () => undefined }) }));

function week(locale: "en" | "fr"): PlanningWeek {
  // Jeudi 26 novembre 2026, 10:30 à Paris.
  const now = new Date("2026-11-26T09:30:00Z");
  const source: PlanningSource = {
    kind: "campaign",
    sourceId: "c1",
    name: "Formule midi",
    mode: "rotation",
    colorIndex: 0,
    intervals: [{ start: new Date("2026-11-26T11:00:00Z"), end: new Date("2026-11-26T13:00:00Z") }],
    screenNames: ["Comptoir"],
    otherScreenCount: 0,
  };
  const frame = planningWeekFrame(now, 0, locale);
  return planningWeekOf(frame, buildPlanningCalendar(frame, [source], now, locale));
}

/** Semaine telle que la page la reçoit : le cadre sans ses bornes internes, le calendrier, aucun filtre. */
function planningWeekOf(frame: PlanningWeekFrame, calendar: PlanningCalendar): PlanningWeek {
  return {
    monday: frame.monday,
    title: frame.title,
    current: frame.current,
    canGoBack: frame.canGoBack,
    canGoForward: frame.canGoForward,
    weekOffset: frame.weekOffset,
    ...calendar,
    screens: [],
    restaurants: [],
    activeScreenId: null,
    activeRestaurantId: null,
    incomplete: false,
    nowByScreen: {},
  };
}

describe("T14o — légende du planning : lien « Modifier » assez grand pour un doigt", () => {
  it.each(["fr", "en"] as const)("%s : le lien de la légende a une hauteur ET une largeur minimales de 44 px", (locale) => {
    const html = renderToStaticMarkup(<Legend week={week(locale)} locale={locale} editHref={() => "/campagnes/c1/modifier"} />);
    const link = html.match(/<a [^>]*href="\/campagnes\/c1\/modifier"[^>]*>/)?.[0];
    expect(link, html).toBeDefined();
    const classes = link!.match(/class="([^"]*)"/)![1]!.split(/\s+/);
    expect(classes).toEqual(expect.arrayContaining(["min-h-11", "min-w-11"]));
    expect(html).toContain(locale === "en" ? ">Edit<" : ">Modifier<");
  });
});
