// @vitest-environment jsdom
// T51 : « Jusqu'à la fermeture » grisé → la raison est toujours écrite sous
// l'option et reliée à elle (aria-describedby), avec le lien vers les réglages
// quand il manque une heure de fermeture.
import "@testing-library/jest-dom/vitest";
import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ExpressForm, type ExpressFormProps, type ExpressFormScreen } from "./express-form";

vi.mock("./actions", () => ({ lancerDiffusion: vi.fn(), annulerDiffusion: vi.fn() }));
afterEach(cleanup);

type Restaurant = ExpressFormProps["restaurants"][number];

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

function form(restaurants: Restaurant[], overrides: Partial<ExpressFormProps> = {}) {
  return (
    <ExpressForm
      espaceClientId="espace-a"
      media={[{ id: "m-promo", name: "Promo café", type: "image", thumbnailUrl: null }]}
      screens={restaurants.map((r) => scr(`s-${r.id}`, `Écran ${r.name}`, r.id))}
      restaurants={restaurants}
      multiRestaurant={restaurants.length > 1}
      replacements={[]}
      defaults={{ heureFin: "19:00", dateFin: "2026-11-26T19:00", dateMin: "2026-11-26T18:00", dateMax: "2026-12-03T18:00" }}
      nowIso="2026-11-26T17:00:00.000Z" // 18:00 à Paris
      {...overrides}
    />
  );
}

const option = (name = /^Jusqu'à la fermeture/) => screen.getByRole("radio", { name });
const settingsLink = () => screen.queryByRole("link", { name: "Indiquer l'heure de fermeture" });
const bastille = (over: Partial<Restaurant> = {}): Restaurant => ({ id: "b", name: "Bastille", closingTime: null, ...over });
const montmartre = (over: Partial<Restaurant> = {}): Restaurant => ({ id: "m", name: "Montmartre", closingTime: null, ...over });

describe("T51 — raison sous « Jusqu'à la fermeture »", () => {
  it.each<[string, Restaurant[], string, boolean]>([
    ["un commerce sans heure", [bastille()], "Indiquez d'abord l'heure de fermeture de votre commerce.", true],
    ["un commerce déjà fermé", [bastille({ closingTime: "17:00" })], "Le commerce est déjà fermé", false],
    ["un commerce 24 h/24", [bastille({ openAllDay: true })], "Ouvert 24 h/24", false],
    ["plusieurs, sans heure", [bastille(), montmartre()], "Bastille et Montmartre n'ont pas d'heure de fermeture.", true],
    ["plusieurs, déjà fermés", [bastille({ closingTime: "17:00" }), montmartre({ closingTime: "16:00" })], "Bastille et Montmartre sont déjà fermés.", false],
    ["plusieurs, 24 h/24", [bastille({ openAllDay: true }), montmartre({ openAllDay: true })], "Bastille et Montmartre sont ouverts 24 h/24.", false],
    [
      "plusieurs, raisons différentes",
      [bastille(), montmartre({ closingTime: "17:00" })],
      "Bastille n'a pas d'heure de fermeture. Montmartre est déjà fermé.",
      true,
    ],
  ])("%s", (_case, restaurants, reason, link) => {
    render(form(restaurants));
    expect(option()).toBeDisabled();
    expect(option()).toHaveAccessibleDescription(reason);
    expect(screen.getByTestId("raison-fermeture")).toHaveTextContent(reason);
    if (link) expect(settingsLink()).toHaveAttribute("href", "/reglages");
    else expect(settingsLink()).toBeNull();
    if (restaurants.length === 1) expect(document.body.textContent).not.toMatch(/restaurant/i);
  });

  it("plusieurs restaurants, aucun écran coché : « Cochez d'abord… » ; cocher propose l'option ; tout décocher garde le choix sans en imposer un autre", async () => {
    const user = userEvent.setup();
    const list = [bastille({ closingTime: "23:30" }), montmartre({ closingTime: "01:30" })];
    render(form(list));
    // Fermetures différentes : l'option reste proposée, chaque écran suit son restaurant.
    expect(option()).toBeEnabled();
    expect(option()).not.toHaveAttribute("aria-describedby");
    expect(screen.queryByTestId("raison-fermeture")).toBeNull();
    await user.click(option());

    const boxes = () => list.map((r) => screen.getByRole("checkbox", { name: new RegExp(`Écran ${r.name}`) }));
    for (const box of boxes()) await user.click(box);
    expect(option()).toBeDisabled();
    expect(option()).toHaveAccessibleDescription("Cochez d'abord au moins un écran.");
    expect(settingsLink()).toBeNull();
    for (const radio of screen.getAllByRole("radio").filter((r) => r.getAttribute("name") === "fin")) expect(radio).not.toBeChecked();

    await user.click(boxes()[0]!);
    expect(option()).toBeEnabled();
    expect(option()).toBeChecked();
  });

  it("aucun écran relié : la vraie raison, jamais « déjà fermé »", () => {
    render(form([], { screens: [], multiRestaurant: false }));
    expect(option()).toBeDisabled();
    expect(option()).toHaveAccessibleDescription(/Aucun écran n'est encore relié/);
    expect(screen.queryByText("Le commerce est déjà fermé")).toBeNull();
  });

  it("anglais", () => {
    render(form([bastille(), montmartre()], { locale: "en", screens: [{ ...scr("s-b", "Window", "b"), checkedByDefault: false }] }));
    expect(option(/^Until closing/)).toHaveAccessibleDescription("Check at least one screen first.");
  });
});
