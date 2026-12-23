// @vitest-environment jsdom
// QA T15d : option « Jusqu'à la fermeture » du formulaire express avec des
// restaurants ouverts 24 h/24 (un seul commerce, plusieurs restaurants, cas
// mixte, cases d'écrans cochées / décochées au fil de la saisie).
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
    restaurants: [{ id: "r-1", name: "Le Comptoir", closingTime: "23:30", openAllDay: true }],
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

describe("QA T15d — un seul commerce ouvert 24 h/24", () => {
  it("heure gardée 23:30 : grisé, libellé sans heure, raison « Ouvert 24 h/24 », ni lien ni « déjà fermé », jamais « restaurant »", () => {
    render(<ExpressForm {...props()} />);
    expect(closingRadio()).toBeDisabled();
    expect(screen.getByRole("radio", { name: "Jusqu'à la fermeture" })).toBeInTheDocument();
    expect(screen.getByText("Ouvert 24 h/24")).toBeInTheDocument();
    expect(screen.queryByRole("link", { name: "Indiquer l'heure de fermeture" })).toBeNull();
    expect(screen.queryByText("Le commerce est déjà fermé")).toBeNull();
    expect(document.body.textContent).not.toMatch(/restaurant/i);
  });

  it("24 h/24 sans heure : grisé « Ouvert 24 h/24 », pas le lien « Indiquer l'heure »", () => {
    render(<ExpressForm {...props({ restaurants: [{ id: "r-1", name: "Le Comptoir", closingTime: null, openAllDay: true }] })} />);
    expect(closingRadio()).toBeDisabled();
    expect(screen.getByText("Ouvert 24 h/24")).toBeInTheDocument();
    expect(screen.queryByRole("link", { name: "Indiquer l'heure de fermeture" })).toBeNull();
  });

  it("`openAllDay` faux explicite : l'heure s'applique (23:30)", () => {
    render(<ExpressForm {...props({ restaurants: [{ id: "r-1", name: "Le Comptoir", closingTime: "23:30", openAllDay: false }] })} />);
    expect(screen.getByRole("radio", { name: "Jusqu'à la fermeture (23:30)" })).toBeEnabled();
  });
});

describe("QA T15d — plusieurs restaurants", () => {
  const multi = (restaurants: ExpressFormProps["restaurants"]) =>
    props({
      multiRestaurant: true,
      restaurants,
      screens: [scr("s-b", "Bastille vitrine", "r-b"), scr("s-m", "Montmartre salle", "r-m")],
    });

  it("cas mixte (Bastille 24 h/24, Montmartre 01:30) : proposé, le récapitulatif annonce le refus ; décocher Montmartre → grisé avec la raison", async () => {
    render(
      <ExpressForm
        {...multi([
          { id: "r-b", name: "Bastille", closingTime: "23:30", openAllDay: true },
          { id: "r-m", name: "Montmartre", closingTime: "01:30" },
        ])}
      />,
    );
    expect(closingRadio()).toBeEnabled();
    await userEvent.click(closingRadio());
    expect(screen.getByTestId("recap-fin").textContent).toContain("Montmartre\u00a0: jusqu'à demain 01:30");
    expect(screen.getByTestId("recap-fin")).not.toHaveTextContent("Bastille");
    expect(screen.getByTestId("recap-fermeture")).toHaveTextContent("Bastille est ouvert 24 h/24.");
    await userEvent.click(screen.getByRole("checkbox", { name: /Montmartre salle/ }));
    expect(closingRadio()).toBeDisabled();
    expect(closingRadio()).not.toBeChecked();
    // Raison sous l'option (et rappelée dans le récapitulatif, la fin choisie restant « fermeture »).
    expect(closingRadio().closest("div")).toHaveTextContent("Bastille est ouvert 24 h/24.");
    expect(screen.getByTestId("recap-fin")).toHaveTextContent("à préciser");
    // Recocher Montmartre : de nouveau proposé.
    await userEvent.click(screen.getByRole("checkbox", { name: /Montmartre salle/ }));
    expect(closingRadio()).toBeEnabled();
  });

  it("tous 24 h/24 : grisé, les deux noms sous l'option", () => {
    render(
      <ExpressForm
        {...multi([
          { id: "r-b", name: "Bastille", closingTime: null, openAllDay: true },
          { id: "r-m", name: "Montmartre", closingTime: "01:30", openAllDay: true },
        ])}
      />,
    );
    expect(closingRadio()).toBeDisabled();
    expect(screen.getByText("Bastille et Montmartre sont ouverts 24 h/24.")).toBeInTheDocument();
  });

  it("un restaurant 24 h/24 non coché ne compte pas : seul Montmartre coché → proposé, aucun refus annoncé", async () => {
    render(
      <ExpressForm
        {...multi([
          { id: "r-b", name: "Bastille", closingTime: "23:30", openAllDay: true },
          { id: "r-m", name: "Montmartre", closingTime: "01:30" },
        ])}
      />,
    );
    await userEvent.click(screen.getByRole("checkbox", { name: /Bastille vitrine/ }));
    expect(closingRadio()).toBeEnabled();
    await userEvent.click(closingRadio());
    expect(screen.queryByTestId("recap-fermeture")).toBeNull();
    expect(screen.getByTestId("recap-fin").textContent).toContain("Montmartre\u00a0: jusqu'à demain 01:30");
  });
});
