// @vitest-environment jsdom
// T78 : sur téléphone, une ligne du planning qui s'ouvre porte un chevron,
// purement décoratif ; une ligne qui ne s'ouvre pas n'en a pas.
import "@testing-library/jest-dom/vitest";
import { cleanup, render, screen, within } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";
import { buildPlanningCalendar, planningWeekFrame, type PlanningSource } from "@/server/planning/week";
import type { PlanningWeek } from "@/server/planning/load";
import { WeekList } from "./planning-view";

afterEach(cleanup);

const NOW = new Date("2026-11-26T09:30:00Z");
const source = (kind: "campaign" | "express", sourceId: string, name: string): PlanningSource => ({
  kind,
  sourceId,
  name,
  mode: "replace",
  colorIndex: 0,
  intervals: [{ start: new Date("2026-11-26T11:00:00Z"), end: new Date("2026-11-26T13:00:00Z") }],
  screenNames: ["Vitrine"],
  otherScreenCount: 0,
});
const LONG = "Promotion".repeat(12);

// Nom tel que jsdom le calcule, sans feuille de style (aucune espace entre les deux lignes) : comme avant T78.
it.each([
  ["fr", `12:00 – 14:00 · ${LONG} · Remplace le contenu habituelÉcrans : Vitrine`],
  ["en", `12:00 PM – 2:00 PM · ${LONG} · Replaces the usual contentScreens: Vitrine`],
] as const)("%s : chevron seulement sur la ligne qui s'ouvre, sans changer son nom ni sa largeur", (locale, name) => {
  const calendar = buildPlanningCalendar(
    planningWeekFrame(NOW, 0, locale),
    [source("campaign", "c", LONG), source("express", "e", "Flash")],
    NOW,
    locale,
  );
  render(
    <WeekList
      week={{ ...calendar, incomplete: false } as PlanningWeek}
      locale={locale}
      editHref={(block) => (block.kind === "campaign" ? "/campagnes/c/modifier" : null)}
    />,
  );
  const link = screen.getByRole("link");
  const chevron = within(link).getByTestId("chevron-ligne");
  expect(chevron).toHaveAttribute("aria-hidden", "true");
  expect(chevron.textContent).toBe("");
  expect(link).toHaveAccessibleName(new RegExp(`^${name.replaceAll(" ", "\\s")}$`));
  // 360 px : le chevron garde sa place, c'est le texte qui se replie, même un nom sans espace.
  expect(chevron).toHaveClass("shrink-0");
  expect(chevron.previousElementSibling).toHaveClass("min-w-0", "wrap-anywhere");
  expect(screen.getAllByTestId("ligne-planning")).toHaveLength(2);
  expect(screen.getAllByTestId("chevron-ligne")).toHaveLength(1);
});
