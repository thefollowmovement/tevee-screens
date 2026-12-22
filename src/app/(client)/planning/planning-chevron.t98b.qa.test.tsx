// @vitest-environment jsdom
// QA T98b (5) : sur téléphone, chaque ligne du planning qui ouvre « Modifier
// la campagne » porte le chevron décoratif, y compris une campagne qui passe
// minuit pendant le changement d'heure d'octobre (deux lignes) ; une campagne
// que ce compte ne peut pas modifier, ou une diffusion express, n'en a pas.
import "@testing-library/jest-dom/vitest";
import { cleanup, render, screen, within } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";
import type { Locale } from "@/i18n";
import { buildPlanningCalendar, planningWeekFrame, type PlanningSource } from "@/server/planning/week";
import type { PlanningWeek } from "@/server/planning/load";
import { WeekList } from "./planning-view";

afterEach(cleanup);

// Jeudi 22 octobre 2026 ; la nuit du samedi 24 au dimanche 25, 03:00 redevient 02:00 à Paris.
const NOW = new Date("2026-10-22T09:00:00Z");
const source = (kind: "campaign" | "express", sourceId: string, name: string, start: string, end: string): PlanningSource => ({
  kind,
  sourceId,
  name,
  mode: "replace",
  colorIndex: 0,
  intervals: [{ start: new Date(start), end: new Date(end) }],
  screenNames: ["Vitrine"],
  otherScreenCount: 0,
});

it.each<Locale>(["fr", "en"])("%s : campagne de nuit sur le changement d'heure, deux lignes avec chevron ; ni campagne non modifiable ni express", (locale) => {
  const calendar = buildPlanningCalendar(
    planningWeekFrame(NOW, 0, locale),
    [
      // Samedi 22:00 → dimanche 02:30 (heure d'hiver), à cheval sur minuit et sur le changement d'heure.
      source("campaign", "nuit", "Soirée", "2026-10-24T20:00:00Z", "2026-10-25T01:30:00Z"),
      source("campaign", "verrou", "Réservée au responsable", "2026-10-24T08:00:00Z", "2026-10-24T09:00:00Z"),
      source("express", "flash", "Flash", "2026-10-25T09:00:00Z", "2026-10-25T10:00:00Z"),
    ],
    NOW,
    locale,
  );
  render(
    <WeekList
      week={{ ...calendar, incomplete: false } as PlanningWeek}
      locale={locale}
      editHref={(block) => (block.kind === "campaign" && block.sourceId === "nuit" ? "/campagnes/nuit/modifier" : null)}
    />,
  );
  const links = screen.getAllByRole("link");
  expect(links).toHaveLength(2);
  for (const link of links) {
    expect(link).toHaveAttribute("href", "/campagnes/nuit/modifier");
    const chevron = within(link).getByTestId("chevron-ligne");
    expect(chevron).toHaveAttribute("aria-hidden", "true");
    expect(chevron.textContent).toBe("");
    // Dernier élément de la ligne, ne prend pas le focus, ne change pas le nom du lien.
    expect(link.lastElementChild).toBe(chevron);
    expect(chevron).not.toHaveAttribute("tabindex");
    expect(link).toHaveAccessibleName(/Soirée/);
    expect(link.textContent).not.toMatch(/[›>»]/);
  }
  expect(screen.getAllByTestId("chevron-ligne")).toHaveLength(2);
  const lines = screen.getAllByTestId("ligne-planning");
  expect(lines).toHaveLength(4);
  for (const line of lines.filter((l) => !l.querySelector("a"))) {
    expect(within(line).queryByTestId("chevron-ligne")).toBeNull();
  }
});
