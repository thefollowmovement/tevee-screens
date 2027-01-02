// @vitest-environment jsdom
// QA T74 : la grille du planning au clavier et au toucher, plusieurs créneaux, en
// français et en anglais.
import { cleanup, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it } from "vitest";
import type { PlanningWeek } from "@/server/planning/load";
import { buildPlanningCalendar, planningWeekFrame, type PlanningSource } from "@/server/planning/week";
import { gridBlockStyle } from "./planning-block";
import { WeekGrid } from "./planning-view";

afterEach(cleanup);
const NOW = new Date("2026-11-26T09:30:00Z");
const LONG = "Soirée d'anniversaire <b>très</b> longue " + "Ab".repeat(60);
const source = (name: string, start: string, end: string, colorIndex: number): PlanningSource => ({
  kind: "campaign",
  sourceId: `${name}-${start}`,
  name,
  mode: "replace",
  colorIndex,
  intervals: [{ start: new Date(start), end: new Date(end) }],
  screenNames: ["Vitrine"],
  otherScreenCount: 0,
});
const show = (locale: "fr" | "en", sources: PlanningSource[]) =>
  render(
    <WeekGrid locale={locale} week={{ ...buildPlanningCalendar(planningWeekFrame(NOW, 0, locale), sources, NOW, locale), incomplete: false } as PlanningWeek} />,
  );
const overlapping = [
  source(LONG, "2026-11-26T11:00:00Z", "2026-11-26T13:00:00Z", 0),
  source("Midi", "2026-11-26T11:30:00Z", "2026-11-26T11:45:00Z", 1),
  source("Soir", "2026-11-26T11:00:00Z", "2026-11-26T22:59:00Z", 2),
];

describe.each(["fr", "en"] as const)("%s", (locale) => {
  it("Tab, Entrée, Espace, Échap : un seul créneau ouvert à la fois, le focus reste dessus, tous atteignables", async () => {
    const user = userEvent.setup();
    show(locale, overlapping);
    const buttons = screen.getAllByRole("button");
    expect(buttons).toHaveLength(3);
    const opened = () => buttons.filter((b) => b.getAttribute("aria-expanded") === "true");
    const reached = new Set<Element>();
    for (let i = 0; i < 3; i++) {
      await user.tab();
      const here = document.activeElement!;
      reached.add(here);
      expect(opened()).toEqual([]); // le précédent s'est refermé en le quittant
      await user.keyboard(i % 2 ? " " : "{Enter}");
      expect(opened()).toEqual([here]);
      if (i === 1) {
        await user.keyboard("{Escape}");
        expect(opened()).toEqual([]);
        expect(document.activeElement).toBe(here);
      }
    }
    expect(reached).toEqual(new Set(buttons));
    await user.tab({ shift: true });
    expect(opened()).toEqual([]);
  });

  it("appui sur un autre créneau : le premier se referme ; nom entier lisible et lu, jamais du HTML", async () => {
    const user = userEvent.setup();
    const { container } = show(locale, overlapping);
    const long = screen.getByRole("button", { name: (n) => n.includes(LONG) });
    const other = screen.getByRole("button", { name: /Midi/ });
    await user.click(long);
    expect(long.getAttribute("aria-expanded")).toBe("true");
    expect(within(long).getByText(LONG)).toBeTruthy();
    const block = long.closest<HTMLElement>('[data-testid="bloc-planning"]')!;
    expect(block.style.height).toBe(""); // la hauteur suit le texte
    expect(block.style.width).toBe("calc(100% - 2px)");
    await user.click(other);
    expect([long, other].map((b) => b.getAttribute("aria-expanded"))).toEqual(["false", "true"]);
    expect(container.querySelector("b")).toBeNull();
    // Un bouton dans un `listitem`, pas l'inverse : la liste du jour reste une liste.
    for (const item of screen.getAllByRole("listitem")) expect(within(item).getAllByRole("button")).toHaveLength(1);
  });
});

it("créneau ouvert près du bas, du haut ou sur toute la journée : toujours dans sa colonne", () => {
  for (let top = 0; top < 48; top += 0.75) {
    for (const height of [0, 0.75, 3, 48 - top]) {
      if (top + height > 48) continue;
      const s = gridBlockStyle({ top, height, lane: 2, laneCount: 3, columnHeight: 48 }, true);
      // Ancré d'un seul côté, et du côté où il reste le plus de place.
      expect([s.top, s.bottom].filter((v) => v !== undefined)).toHaveLength(1);
      const anchor = Number.parseFloat(String(s.top ?? s.bottom));
      expect(anchor).toBeGreaterThanOrEqual(0);
      expect(anchor).toBeLessThanOrEqual(24);
    }
  }
});
