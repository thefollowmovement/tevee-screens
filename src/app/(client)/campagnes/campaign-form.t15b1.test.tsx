// @vitest-environment jsdom
// T15b1 : étape « Sur quels écrans ? » du formulaire des campagnes avec le choix
// par restaurant (composant partagé avec la diffusion express). Un restaurant :
// liste simple, jamais le mot « restaurant ». Deux restaurants : « Tous les
// restaurants », « Tout le restaurant » (partiel visible), compteur, résumé
// « En clair ». Modification : écrans déjà choisis cochés, cases de restaurant
// dans le bon état. L'action serveur est simulée.
import "@testing-library/jest-dom/vitest";
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CampaignForm, type FormChoices, type FormValues } from "./campaign-form";

const actions = vi.hoisted(() => ({
  enregistrerCampagne: vi.fn(),
  mettreEnPause: vi.fn(),
  reprendre: vi.fn(),
  dupliquer: vi.fn(),
  supprimer: vi.fn(),
}));
vi.mock("./actions", () => actions);

const SPACE = "espace-a";
const MEDIA: FormChoices["media"] = [{ id: "m-menu", name: "Menu du midi", type: "image", thumbnailUrl: null, ready: true }];

const ONE_RESTAURANT: FormChoices = {
  media: MEDIA,
  screens: [
    { id: "s-terrasse", name: "Terrasse", restaurantId: "r-comptoir" },
    { id: "s-vitrine", name: "Vitrine", restaurantId: "r-comptoir" },
  ],
  restaurants: [{ id: "r-comptoir", name: "Le Comptoir" }],
  multiRestaurant: false,
};

const TWO_RESTAURANTS: FormChoices = {
  media: MEDIA,
  screens: [
    { id: "s-bar", name: "Bar", restaurantId: "r-nation" },
    { id: "s-caisse", name: "Caisse", restaurantId: "r-bastille" },
    { id: "s-salle", name: "Salle", restaurantId: "r-nation" },
    { id: "s-vitrine", name: "Vitrine", restaurantId: "r-bastille" },
    { id: "s-terrasse", name: "Terrasse", restaurantId: "r-bastille" },
  ],
  restaurants: [
    { id: "r-bastille", name: "Bastille" },
    { id: "r-nation", name: "Nation" },
  ],
  multiRestaurant: true,
};

const EMPTY: FormValues = {
  name: "",
  mediaIds: [],
  screenIds: [],
  frequency: "daily",
  weekdays: [],
  allDay: true,
  startTime: "",
  endTime: "",
  startDate: "2037-01-01",
  endDate: "",
  mode: "replace",
};

const box = (name: string) => screen.getByRole("checkbox", { name }) as HTMLInputElement;
const group = (restaurant: string) =>
  within(screen.getAllByTestId("restaurant").find((g) => g.dataset.restaurant === restaurant)!).getByTestId("tout-le-restaurant") as HTMLInputElement;
const step3 = () => screen.getByRole("group", { name: "Écrans de la campagne" });

beforeEach(() => {
  for (const fn of Object.values(actions)) fn.mockReset();
  actions.enregistrerCampagne.mockResolvedValue({ status: "idle", message: null, errors: {} });
});
afterEach(cleanup);

describe("T15b1 — campagnes : écrans par restaurant", () => {
  it("un seul restaurant : « Tous les écrans » et la liste, aucun mot « restaurant », rien coché à la création", async () => {
    const user = userEvent.setup();
    render(<CampaignForm espaceClientId={SPACE} initial={EMPTY} choices={ONE_RESTAURANT} />);
    expect(step3().textContent).not.toMatch(/restaurant/i);
    expect(screen.queryByTestId("tous-restaurants")).toBeNull();
    expect(box("Terrasse")).not.toBeChecked();
    expect(box("Vitrine")).not.toBeChecked();
    expect(screen.getByTestId("compteur-ecrans")).toHaveTextContent("0 écran sélectionné");
    expect(screen.queryByTestId("en-clair-ecrans")).toBeNull();

    await user.click(screen.getByTestId("tous-ecrans"));
    expect(box("Terrasse")).toBeChecked();
    expect(box("Vitrine")).toBeChecked();
    expect(screen.getByTestId("compteur-ecrans")).toHaveTextContent("2 écrans sélectionnés");
    expect(screen.getByTestId("en-clair-ecrans").textContent).toContain("Écrans\u00a0: 2 écrans");
    expect(screen.getByTestId("en-clair")).toHaveTextContent("sur Terrasse et Vitrine");
    expect(document.body.textContent).not.toMatch(/restaurant/i);

    // Les cases sont de vrais champs `screenIds` dans des `<label>` ; la case de groupe n'est pas envoyée.
    for (const name of ["Terrasse", "Vitrine"]) {
      expect(box(name)).toHaveAttribute("name", "screenIds");
      expect(box(name).closest("label")).not.toBeNull();
    }
    expect(screen.getByTestId("tous-ecrans")).not.toHaveAttribute("name");
    await user.click(screen.getByRole("button", { name: "Créer la campagne" }));
    await waitFor(() => expect(actions.enregistrerCampagne).toHaveBeenCalledTimes(1));
    const fd = actions.enregistrerCampagne.mock.calls[0]![1] as FormData;
    expect(fd.getAll("screenIds")).toEqual(["s-terrasse", "s-vitrine"]);
  });

  it("deux restaurants : « Tous les restaurants », « Tout le restaurant » coche et décoche, état partiel, compteur juste", async () => {
    const user = userEvent.setup();
    render(<CampaignForm espaceClientId={SPACE} initial={EMPTY} choices={TWO_RESTAURANTS} />);
    expect(screen.queryByTestId("tous-ecrans")).toBeNull();
    expect(screen.getAllByTestId("restaurant").map((g) => g.dataset.restaurant)).toEqual(["Bastille", "Nation"]);
    const counter = screen.getByTestId("compteur-ecrans");
    expect(counter).toHaveTextContent("0 écran sélectionné");

    await user.click(group("Bastille"));
    for (const name of ["Caisse", "Terrasse", "Vitrine"]) expect(box(name)).toBeChecked();
    for (const name of ["Bar", "Salle"]) expect(box(name)).not.toBeChecked();
    expect(group("Bastille")).toBeChecked();
    expect(group("Nation").checked).toBe(false);
    expect(counter).toHaveTextContent("3 écrans dans 1 restaurant sélectionnés");
    expect(screen.getByTestId("en-clair-ecrans").textContent).toContain("Écrans\u00a0: 3 écrans dans 1 restaurant (tout le restaurant Bastille)");
    const all = screen.getByTestId("tous-restaurants") as HTMLInputElement;
    expect(all.indeterminate).toBe(true);
    expect(all.checked).toBe(false);

    // Un écran de Nation : Nation devient partiel (« 1 sur 2 »).
    await user.click(box("Bar"));
    expect(group("Nation").indeterminate).toBe(true);
    expect(group("Nation").closest("label")).toHaveTextContent("1 sur 2");
    expect(counter).toHaveTextContent("4 écrans dans 2 restaurants sélectionnés");
    expect(screen.getByTestId("en-clair-ecrans")).toHaveTextContent("4 écrans dans 2 restaurants (tout le restaurant Bastille)");

    await user.click(all);
    for (const name of ["Bar", "Caisse", "Salle", "Terrasse", "Vitrine"]) expect(box(name)).toBeChecked();
    expect(all.checked).toBe(true);
    expect(all.indeterminate).toBe(false);
    expect(counter).toHaveTextContent("5 écrans dans 2 restaurants sélectionnés");
    expect(screen.getByTestId("en-clair-ecrans")).toHaveTextContent("(tout le restaurant Bastille et tout le restaurant Nation)");

    await user.click(group("Bastille"));
    for (const name of ["Caisse", "Terrasse", "Vitrine"]) expect(box(name)).not.toBeChecked();
    expect(counter).toHaveTextContent("2 écrans dans 1 restaurant sélectionnés");

    await user.click(all); // partiel → tout cocher
    await user.click(all); // tout → tout décocher
    for (const name of ["Bar", "Caisse", "Salle", "Terrasse", "Vitrine"]) expect(box(name)).not.toBeChecked();
    expect(counter).toHaveTextContent("0 écran sélectionné");
  });

  it("modification : écrans déjà choisis cochés, restaurant entier coché, restaurant partiel, envoi des seuls écrans cochés", async () => {
    const user = userEvent.setup();
    render(
      <CampaignForm
        espaceClientId={SPACE}
        campaignId="c-1"
        choices={TWO_RESTAURANTS}
        initial={{ ...EMPTY, name: "Soirée", mediaIds: ["m-menu"], screenIds: ["s-caisse", "s-vitrine", "s-terrasse", "s-salle"] }}
      />,
    );
    expect(group("Bastille").checked).toBe(true);
    expect(group("Bastille").indeterminate).toBe(false);
    expect(group("Nation").checked).toBe(false);
    expect(group("Nation").indeterminate).toBe(true);
    expect((screen.getByTestId("tous-restaurants") as HTMLInputElement).indeterminate).toBe(true);
    expect(box("Salle")).toBeChecked();
    expect(box("Bar")).not.toBeChecked();
    expect(screen.getByTestId("compteur-ecrans")).toHaveTextContent("4 écrans dans 2 restaurants sélectionnés");

    await user.click(box("Vitrine"));
    expect(group("Bastille").indeterminate).toBe(true);
    expect(group("Bastille").closest("label")).toHaveTextContent("2 sur 3");
    await user.click(screen.getByRole("button", { name: "Enregistrer la campagne" }));
    await waitFor(() => expect(actions.enregistrerCampagne).toHaveBeenCalledTimes(1));
    const fd = actions.enregistrerCampagne.mock.calls[0]![1] as FormData;
    expect(fd.get("campaignId")).toBe("c-1");
    expect([...fd.getAll("screenIds")].sort()).toEqual(["s-caisse", "s-salle", "s-terrasse"]);
  });

  it("modification avec un restaurant sans aucun écran coché : case vide (ni cochée ni partielle)", () => {
    render(
      <CampaignForm espaceClientId={SPACE} campaignId="c-2" choices={TWO_RESTAURANTS} initial={{ ...EMPTY, screenIds: ["s-bar", "s-salle"] }} />,
    );
    expect(group("Nation").checked).toBe(true);
    expect(group("Bastille").checked).toBe(false);
    expect(group("Bastille").indeterminate).toBe(false);
  });

  it("deux restaurants : un écran sans restaurant visible est listé à part et cochable", async () => {
    const user = userEvent.setup();
    const choices: FormChoices = { ...TWO_RESTAURANTS, screens: [...TWO_RESTAURANTS.screens, { id: "s-reserve", name: "Réserve", restaurantId: null }] };
    render(<CampaignForm espaceClientId={SPACE} initial={EMPTY} choices={choices} />);
    const others = screen.getByRole("list", { name: "Autres écrans" });
    expect(within(others).getByRole("checkbox", { name: "Réserve" })).toBeInTheDocument();
    await user.click(box("Réserve"));
    expect(screen.getByTestId("compteur-ecrans")).toHaveTextContent(/^1 écran/);
  });
});
