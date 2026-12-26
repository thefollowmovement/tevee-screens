// @vitest-environment jsdom
// QA T101a : le récapitulatif « Jusqu'à la fermeture » affiché par le formulaire
// « Diffusion express » (plusieurs restaurants) garde le séparateur exact de
// closingRecap : « Bastille\u00a0: … » en français, « Bastille: … » en anglais
// (texte exact du nœud, pas une comparaison qui confond les espaces).
import "@testing-library/jest-dom/vitest";
import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ExpressForm, type ExpressFormProps, type ExpressFormScreen } from "./express-form";

const actions = vi.hoisted(() => ({ lancerDiffusion: vi.fn(), annulerDiffusion: vi.fn() }));
vi.mock("./actions", () => actions);

const NOW = "2026-11-26T17:00:00.000Z"; // jeudi 26 novembre 2026, 18:00 à Paris

const scr = (id: string, name: string, restaurantId: string): ExpressFormScreen => ({
  id,
  name,
  restaurantId,
  state: "online",
  stateLabel: "En ligne",
  ready: true,
  notReadyReason: null,
  checkedByDefault: true,
});

function props(overrides: Partial<ExpressFormProps> = {}): ExpressFormProps {
  return {
    espaceClientId: "espace-a",
    media: [{ id: "m-promo", name: "Promo café", type: "image", thumbnailUrl: null }],
    screens: [scr("s-b", "Bastille vitrine", "r-b"), scr("s-m", "Montmartre salle", "r-m")],
    restaurants: [
      { id: "r-b", name: "Bastille", closingTime: "23:30" },
      { id: "r-m", name: "Montmartre", closingTime: "01:30" },
    ],
    multiRestaurant: true,
    replacements: [],
    defaults: { heureFin: "19:00", dateFin: "2026-11-26T19:00", dateMin: "2026-11-26T18:00", dateMax: "2026-12-03T18:00" },
    nowIso: NOW,
    ...overrides,
  };
}

beforeEach(() => {
  for (const fn of Object.values(actions)) fn.mockReset();
});
afterEach(cleanup);

describe("QA T101a — récapitulatif de fin « Jusqu'à la fermeture », texte exact", () => {
  it("français : « Bastille\\u00a0: jusqu'à 23:30 · Montmartre\\u00a0: jusqu'à demain 01:30 »", async () => {
    render(<ExpressForm {...props()} />);
    await userEvent.click(screen.getByRole("radio", { name: /^Jusqu'à la fermeture/ }));
    expect(screen.getByTestId("recap-fin").textContent).toBe("Bastille\u00a0: jusqu'à 23:30 · Montmartre\u00a0: jusqu'à demain 01:30");
  });

  it("anglais : « Bastille: until 11:30\\u00a0PM · Montmartre: until tomorrow at 1:30\\u00a0AM », aucune espace avant « : »", async () => {
    render(<ExpressForm {...props({ locale: "en" })} />);
    await userEvent.click(screen.getByRole("radio", { name: /^Until closing/ }));
    const recap = screen.getByTestId("recap-fin").textContent ?? "";
    expect(recap).toBe("Bastille: until 11:30\u00a0PM · Montmartre: until tomorrow at 1:30\u00a0AM");
    expect(recap).not.toMatch(/[ \u00a0\u202f]:/);
  });
});
