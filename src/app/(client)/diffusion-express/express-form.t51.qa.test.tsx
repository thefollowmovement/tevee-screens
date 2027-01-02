// @vitest-environment jsdom
// QA T51 — « Jusqu'à la fermeture » grisé : la raison suit ce qui est coché et
// l'heure qui passe ; jamais grisé sans raison, jamais de raison quand
// l'option est proposée ; le choix déjà fait n'est jamais remplacé.
import "@testing-library/jest-dom/vitest";
import { act, cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ExpressForm, type ExpressFormProps } from "./express-form";

vi.mock("./actions", () => ({ lancerDiffusion: vi.fn(), annulerDiffusion: vi.fn() }));
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

type Restaurant = ExpressFormProps["restaurants"][number];
const NOW = "2026-11-26T17:00:00.000Z"; // 18:00 à Paris

function form(restaurants: Restaurant[], locale: "fr" | "en" = "fr") {
  return (
    <ExpressForm
      espaceClientId="espace-a"
      media={[{ id: "m-promo", name: "Promo café", type: "image", thumbnailUrl: null }]}
      screens={restaurants.map((r) => ({
        id: `s-${r.id}`,
        name: `Écran ${r.name}`,
        restaurantId: r.id,
        state: "online",
        stateLabel: "En ligne",
        ready: true,
        notReadyReason: null,
        checkedByDefault: true,
      }))}
      restaurants={restaurants}
      multiRestaurant={restaurants.length > 1}
      replacements={[]}
      defaults={{ heureFin: "19:00", dateFin: "2026-11-26T19:00", dateMin: "2026-11-26T18:00", dateMax: "2026-12-03T18:00" }}
      nowIso={NOW}
      locale={locale}
    />
  );
}
const option = () => screen.getByRole<HTMLInputElement>("radio", { name: /^(Jusqu'à la fermeture|Until closing)/ });
const reason = () => screen.queryByTestId("raison-fermeture");
/** Invariant : grisée ⇔ raison écrite, reliée à l'option, une seule fois. */
function expectConsistent() {
  const text = reason();
  expect(text !== null).toBe(option().disabled);
  if (text === null) return expect(option()).not.toHaveAttribute("aria-describedby");
  expect(text.textContent?.trim()).not.toBe("");
  expect(option().getAttribute("aria-describedby")).toBe(text.id);
  expect(document.querySelectorAll(`[id="${text.id}"]`)).toHaveLength(1);
}

const A: Restaurant = { id: "a", name: "Sans heure", closingTime: null };
const B: Restaurant = { id: "b", name: "Tard", closingTime: "23:30" };
const C: Restaurant = { id: "c", name: "Fermé", closingTime: "17:00" };
const D: Restaurant = { id: "d", name: "Nuit et jour", closingTime: "20:00", openAllDay: true };

describe("QA T51 — raison de « Jusqu'à la fermeture »", () => {
  it("quatre restaurants, les 16 combinaisons de cases : raison et lien toujours justes", async () => {
    const user = userEvent.setup();
    const all = [A, B, C, D];
    render(form(all));
    const boxes = all.map((r) => screen.getByRole("checkbox", { name: new RegExp(`Écran ${r.name}`) }));
    for (let mask = 0; mask < 16; mask++) {
      for (const [i, box] of boxes.entries()) {
        if ((box as HTMLInputElement).checked !== Boolean(mask & (1 << i))) await user.click(box);
      }
      const [a, b, c, d] = all.map((_, i) => Boolean(mask & (1 << i)));
      expectConsistent();
      // « Tard » ferme plus tard : option proposée (le récapitulatif signale les autres).
      expect(option().disabled, `masque ${mask}`).toBe(!b);
      if (b) continue;
      const expected = [a && "Sans heure n'a pas d'heure de fermeture.", c && "Fermé est déjà fermé.", d && "Nuit et jour est ouvert 24 h/24."]
        .filter(Boolean)
        .join(" ");
      expect(reason(), `masque ${mask}`).toHaveTextContent(expected === "" ? "Cochez d'abord au moins un écran." : expected, {
        normalizeWhitespace: true,
      });
      expect(screen.queryByRole("link", { name: "Indiquer l'heure de fermeture" }) !== null, `masque ${mask}`).toBe(a);
    }
  });

  it("choix fait, puis l'heure de fermeture passe : grisée avec la raison, aucun autre choix imposé", () => {
    vi.useFakeTimers({ now: new Date(NOW) });
    render(form([{ ...B, closingTime: "18:30" }]));
    act(() => option().click());
    expect(option()).toBeChecked();
    expectConsistent();
    act(() => {
      vi.setSystemTime(new Date("2026-11-26T17:45:00.000Z"));
      vi.advanceTimersByTime(120_000);
    });
    expect(option()).toBeDisabled();
    expectConsistent();
    expect(reason()).toHaveTextContent("Le commerce est déjà fermé");
    for (const radio of screen.getAllByRole("radio").filter((r) => r.getAttribute("name") === "fin")) expect(radio).not.toBeChecked();
  });

  it.each<[string, Restaurant, RegExp]>([
    ["sans heure", A, /closing time/i],
    ["fermé", C, /already closed/i],
    ["24 h/24", D, /24\/7|24 hours/i],
  ])("anglais, un seul commerce %s : raison en anglais, sans mot français", (_case, restaurant, expected) => {
    render(form([restaurant], "en"));
    expect(option()).toBeDisabled();
    expectConsistent();
    expect(reason()!.textContent).toMatch(expected);
    expect(reason()!.textContent).not.toMatch(/fermeture|fermé|ouvert|commerce|restaurant/i);
  });
});
