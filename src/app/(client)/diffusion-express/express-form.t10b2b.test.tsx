// @vitest-environment jsdom
// T10b2b : option « Jusqu'à la fermeture » du formulaire « Diffusion express »
// (un seul restaurant : heure affichée, grisée sans heure ou si fermé ;
// plusieurs restaurants : récapitulatif par restaurant et restaurants à régler).
import "@testing-library/jest-dom/vitest";
import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ExpressForm, type ExpressFormProps, type ExpressFormScreen } from "./express-form";

const actions = vi.hoisted(() => ({ lancerDiffusion: vi.fn(), annulerDiffusion: vi.fn() }));
vi.mock("./actions", () => actions);

const NOW = "2026-11-26T17:00:00.000Z"; // 18:00 à Paris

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
    screens: [scr("s-vitrine", "Vitrine", "r-1")],
    restaurants: [{ id: "r-1", name: "Le Comptoir", closingTime: "23:30" }],
    multiRestaurant: false,
    replacements: [],
    defaults: { heureFin: "19:00", dateFin: "2026-11-26T19:00", dateMin: "2026-11-26T18:00", dateMax: "2026-12-03T18:00" },
    nowIso: NOW,
    ...overrides,
  };
}

const closingRadio = () => screen.getByRole("radio", { name: /^Jusqu'à la fermeture/ });

beforeEach(() => {
  for (const fn of Object.values(actions)) fn.mockReset();
});
afterEach(cleanup);

describe("« Jusqu'à la fermeture »", () => {
  it("un seul restaurant : « Jusqu'à la fermeture (23:30) », récapitulatif « jusqu'à 23:30 », valeur envoyée « fermeture »", async () => {
    render(<ExpressForm {...props()} />);
    expect(screen.getByRole("radio", { name: "Jusqu'à la fermeture (23:30)" })).toBeEnabled();
    await userEvent.click(closingRadio());
    expect(screen.getByTestId("recap-fin")).toHaveTextContent("jusqu'à 23:30");
    expect(closingRadio()).toHaveAttribute("value", "fermeture");
    expect(document.body.textContent).not.toMatch(/restaurant/i);
  });

  it("un seul restaurant sans heure : grisé, avec le lien vers les réglages", () => {
    render(<ExpressForm {...props({ restaurants: [{ id: "r-1", name: "Le Comptoir", closingTime: null }] })} />);
    expect(closingRadio()).toBeDisabled();
    expect(screen.getByRole("link", { name: "Indiquer l'heure de fermeture" })).toHaveAttribute("href", "/reglages");
  });

  it("un seul restaurant déjà fermé : grisé « Le commerce est déjà fermé »", () => {
    render(<ExpressForm {...props({ restaurants: [{ id: "r-1", name: "Le Comptoir", closingTime: "17:00" }] })} />);
    expect(closingRadio()).toBeDisabled();
    expect(screen.getByText("Le commerce est déjà fermé")).toBeInTheDocument();
  });

  it("plusieurs restaurants : fin par restaurant et restaurants cochés sans heure signalés", async () => {
    render(
      <ExpressForm
        {...props({
          multiRestaurant: true,
          restaurants: [
            { id: "r-b", name: "Bastille", closingTime: "23:30" },
            { id: "r-m", name: "Montmartre", closingTime: "01:30" },
            { id: "r-n", name: "Nation", closingTime: null },
          ],
          screens: [scr("s-b", "Bastille vitrine", "r-b"), scr("s-m", "Montmartre salle", "r-m"), scr("s-n", "Nation bar", "r-n")],
        })}
      />,
    );
    expect(closingRadio()).toBeEnabled();
    await userEvent.click(closingRadio());
    expect(screen.getByTestId("recap-fin").textContent).toContain("Bastille\u00a0: jusqu'à 23:30 · Montmartre\u00a0: jusqu'à demain 01:30");
    expect(screen.getByTestId("recap-fermeture")).toHaveTextContent("Nation n'a pas d'heure de fermeture.");
  });

  it("plusieurs restaurants, aucun coché ne ferme plus tard : option grisée", () => {
    render(
      <ExpressForm
        {...props({
          multiRestaurant: true,
          restaurants: [
            { id: "r-b", name: "Bastille", closingTime: null },
            { id: "r-m", name: "Montmartre", closingTime: "17:00" },
          ],
          screens: [scr("s-b", "Bastille vitrine", "r-b"), scr("s-m", "Montmartre salle", "r-m")],
        })}
      />,
    );
    expect(closingRadio()).toBeDisabled();
  });
});
