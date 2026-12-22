// @vitest-environment jsdom
// T15c3 tour 2 — QA des formulaires d'accès dans un navigateur simulé (actions
// serveur simulées) : envois successifs avec l'accès relu par la page, erreur
// serveur puis renvoi, deux comptes côte à côte, restaurant renommé ou supprimé
// entre deux affichages, client à un seul restaurant.
import "@testing-library/jest-dom/vitest";
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { UserRestaurantsForm, type RestaurantOption } from "./formulaires";

const actions = vi.hoisted(() => ({
  creerClient: vi.fn(),
  creerRestaurant: vi.fn(),
  creerUtilisateur: vi.fn(),
  reglerRestaurantsUtilisateur: vi.fn(),
}));
vi.mock("../gestion-actions", () => actions);

const BASTILLE = "Le Comptoir Bastille";
const MONTMARTRE = "Le Comptoir Montmartre";
const restaurants: RestaurantOption[] = [
  { id: "r-bastille", name: BASTILLE },
  { id: "r-montmartre", name: MONTMARTRE },
];

beforeEach(() => {
  for (const fn of Object.values(actions)) fn.mockReset();
  actions.reglerRestaurantsUtilisateur.mockResolvedValue({ status: "ok", message: "Accès enregistré." });
});
afterEach(cleanup);

const sent = (call: number) => {
  const fd = actions.reglerRestaurantsUtilisateur.mock.calls[call]![1] as FormData;
  return { userId: fd.get("userId"), acces: fd.get("acces"), restaurantIds: fd.getAll("restaurantIds") };
};

interface Saved {
  limited: boolean;
  restaurantIds: string[];
}

function accessForm(user: { id: string; name: string }, saved: Saved, list: readonly RestaurantOption[] = restaurants) {
  return (
    <UserRestaurantsForm
      key={user.id}
      clientId="client-a"
      user={user}
      restaurants={list}
      limited={saved.limited}
      restaurantIds={saved.restaurantIds}
    />
  );
}

const LEA = { id: "u-lea", name: "Léa" };
const MARC = { id: "u-marc", name: "Marc" };

function boxes(form: HTMLElement) {
  return {
    tous: within(form).getByRole("radio", { name: "Accès à tous les restaurants" }),
    limite: within(form).getByRole("radio", { name: "Seulement ces restaurants\u00a0:" }),
    bastille: within(form).getByRole("checkbox", { name: BASTILLE }),
    montmartre: within(form).getByRole("checkbox", { name: MONTMARTRE }),
    save: within(form).getByRole("button", { name: "Enregistrer l'accès" }),
  };
}

describe("QA tour 2 — envois successifs", () => {
  it("limiter à Bastille → tout rétablir → limiter à Montmartre : chaque envoi part avec le bon choix, Bastille ne revient jamais", async () => {
    const user = userEvent.setup();
    const view = render(accessForm(LEA, { limited: false, restaurantIds: [] }));
    await user.click(screen.getByText("Restaurants de ce compte"));
    const form = () => screen.getByRole("form", { name: "Restaurants de Léa" });

    await user.click(boxes(form()).bastille);
    await user.click(boxes(form()).save);
    await waitFor(() => expect(actions.reglerRestaurantsUtilisateur).toHaveBeenCalledTimes(1));
    expect(sent(0)).toEqual({ userId: "u-lea", acces: "limite", restaurantIds: ["r-bastille"] });
    view.rerender(accessForm(LEA, { limited: true, restaurantIds: ["r-bastille"] }));

    await user.click(boxes(form()).tous);
    expect(boxes(form()).bastille).not.toBeChecked();
    await user.click(boxes(form()).save);
    await waitFor(() => expect(actions.reglerRestaurantsUtilisateur).toHaveBeenCalledTimes(2));
    expect(sent(1)).toEqual({ userId: "u-lea", acces: "tous", restaurantIds: [] });
    view.rerender(accessForm(LEA, { limited: false, restaurantIds: [] }));
    expect(boxes(form()).tous).toBeChecked();
    expect(boxes(form()).bastille).not.toBeChecked();

    await user.click(boxes(form()).montmartre);
    expect(boxes(form()).limite).toBeChecked();
    expect(boxes(form()).bastille).not.toBeChecked();
    await user.click(boxes(form()).save);
    await waitFor(() => expect(actions.reglerRestaurantsUtilisateur).toHaveBeenCalledTimes(3));
    expect(sent(2)).toEqual({ userId: "u-lea", acces: "limite", restaurantIds: ["r-montmartre"] });
    view.rerender(accessForm(LEA, { limited: true, restaurantIds: ["r-montmartre"] }));

    // Renvoi sans rien toucher, deux fois.
    await user.click(boxes(form()).save);
    await waitFor(() => expect(actions.reglerRestaurantsUtilisateur).toHaveBeenCalledTimes(4));
    await waitFor(() => expect(boxes(form()).save).toBeEnabled());
    await user.click(boxes(form()).save);
    await waitFor(() => expect(actions.reglerRestaurantsUtilisateur).toHaveBeenCalledTimes(5));
    expect(sent(3)).toEqual({ userId: "u-lea", acces: "limite", restaurantIds: ["r-montmartre"] });
    expect(sent(4)).toEqual({ userId: "u-lea", acces: "limite", restaurantIds: ["r-montmartre"] });
  });

  it("l'accès enregistré change ailleurs (autre onglet) : le formulaire repart de l'accès relu par la page", async () => {
    const user = userEvent.setup();
    const view = render(accessForm(LEA, { limited: true, restaurantIds: ["r-bastille"] }));
    await user.click(screen.getByText("Restaurants de ce compte"));
    view.rerender(accessForm(LEA, { limited: true, restaurantIds: ["r-montmartre"] }));
    const form = screen.getByRole("form", { name: "Restaurants de Léa" });
    expect(boxes(form).bastille).not.toBeChecked();
    expect(boxes(form).montmartre).toBeChecked();
    await user.click(boxes(form).save);
    await waitFor(() => expect(actions.reglerRestaurantsUtilisateur).toHaveBeenCalledTimes(1));
    expect(sent(0).restaurantIds).toEqual(["r-montmartre"]);
  });
});

describe("QA tour 2 — erreur serveur puis renvoi", () => {
  it("restaurant introuvable (supprimé entre-temps) : le choix reste affiché, l'erreur est lue, le renvoi corrigé part seul", async () => {
    const user = userEvent.setup();
    actions.reglerRestaurantsUtilisateur
      .mockResolvedValueOnce({ status: "error", message: "Ce restaurant est introuvable." })
      .mockResolvedValueOnce({ status: "ok", message: "Accès de Léa enregistré : limité à Le Comptoir Bastille." });
    render(accessForm(LEA, { limited: false, restaurantIds: [] }));
    await user.click(screen.getByText("Restaurants de ce compte"));
    const form = screen.getByRole("form", { name: "Restaurants de Léa" });
    await user.click(boxes(form).bastille);
    await user.click(boxes(form).montmartre);
    await user.click(boxes(form).save);
    expect(await within(form).findByRole("alert")).toHaveTextContent("introuvable");
    expect(boxes(form).limite).toBeChecked();
    expect(boxes(form).bastille).toBeChecked();
    expect(boxes(form).montmartre).toBeChecked();
    await user.click(boxes(form).montmartre);
    await user.click(boxes(form).save);
    await waitFor(() => expect(actions.reglerRestaurantsUtilisateur).toHaveBeenCalledTimes(2));
    expect(sent(1)).toEqual({ userId: "u-lea", acces: "limite", restaurantIds: ["r-bastille"] });
    expect(await within(form).findByRole("status")).toHaveTextContent("limité à Le Comptoir Bastille");
  });

  it("pendant l'envoi le bouton est désactivé (pas de double envoi)", async () => {
    const user = userEvent.setup();
    let release: (v: unknown) => void = () => undefined;
    actions.reglerRestaurantsUtilisateur.mockImplementationOnce(
      () => new Promise((resolve) => (release = () => resolve({ status: "ok", message: "Accès enregistré." }))),
    );
    render(accessForm(LEA, { limited: false, restaurantIds: [] }));
    await user.click(screen.getByText("Restaurants de ce compte"));
    const form = screen.getByRole("form", { name: "Restaurants de Léa" });
    await user.click(boxes(form).bastille);
    await user.click(within(form).getByRole("button", { name: "Enregistrer l'accès" }));
    const busy = await within(form).findByRole("button", { name: "Enregistrement…" });
    expect(busy).toBeDisabled();
    await user.click(busy);
    release(undefined);
    await waitFor(() => expect(within(form).getByRole("button", { name: "Enregistrer l'accès" })).toBeEnabled());
    expect(actions.reglerRestaurantsUtilisateur).toHaveBeenCalledTimes(1);
  });
});

describe("QA tour 2 — deux comptes sur la même page", () => {
  it("enregistrer Léa ne touche ni les cases ni le message de Marc ; Marc part avec son seul choix", async () => {
    const user = userEvent.setup();
    const page = (lea: Saved, marc: Saved) => (
      <>
        {accessForm(LEA, lea)}
        {accessForm(MARC, marc)}
      </>
    );
    const view = render(page({ limited: false, restaurantIds: [] }, { limited: false, restaurantIds: [] }));
    for (const summary of screen.getAllByText("Restaurants de ce compte")) await user.click(summary);
    const lea = () => screen.getByRole("form", { name: "Restaurants de Léa" });
    const marc = () => screen.getByRole("form", { name: "Restaurants de Marc" });

    await user.click(boxes(marc()).montmartre); // non enregistré
    await user.click(boxes(lea()).bastille);
    await user.click(boxes(lea()).save);
    await waitFor(() => expect(actions.reglerRestaurantsUtilisateur).toHaveBeenCalledTimes(1));
    expect(sent(0)).toEqual({ userId: "u-lea", acces: "limite", restaurantIds: ["r-bastille"] });
    view.rerender(page({ limited: true, restaurantIds: ["r-bastille"] }, { limited: false, restaurantIds: [] }));

    expect(await within(lea()).findByRole("status")).toBeInTheDocument();
    expect(within(marc()).queryByRole("status")).toBeNull();
    expect(boxes(marc()).bastille).not.toBeChecked();
    expect(boxes(marc()).montmartre).toBeChecked(); // son choix en cours est gardé
    await user.click(boxes(marc()).save);
    await waitFor(() => expect(actions.reglerRestaurantsUtilisateur).toHaveBeenCalledTimes(2));
    expect(sent(1)).toEqual({ userId: "u-marc", acces: "limite", restaurantIds: ["r-montmartre"] });
    view.rerender(page({ limited: true, restaurantIds: ["r-bastille"] }, { limited: true, restaurantIds: ["r-montmartre"] }));
    expect(boxes(lea()).bastille).toBeChecked();
    expect(boxes(lea()).montmartre).not.toBeChecked();
  });
});

describe("QA tour 2 — restaurant renommé ou supprimé entre deux affichages", () => {
  it("renommé : le choix est gardé, le nouveau nom est affiché", async () => {
    const user = userEvent.setup();
    const view = render(accessForm(LEA, { limited: true, restaurantIds: ["r-bastille"] }));
    await user.click(screen.getByText("Restaurants de ce compte"));
    view.rerender(
      accessForm(LEA, { limited: true, restaurantIds: ["r-bastille"] }, [
        { id: "r-bastille", name: "Bastille (rénové)" },
        { id: "r-montmartre", name: MONTMARTRE },
      ]),
    );
    const form = screen.getByRole("form", { name: "Restaurants de Léa" });
    expect(within(form).getByRole("checkbox", { name: "Bastille (rénové)" })).toBeChecked();
    expect(within(form).queryByText(BASTILLE)).toBeNull();
  });

  it("supprimé de la liste : sa case disparaît et son identifiant n'est plus envoyé", async () => {
    const user = userEvent.setup();
    const three = [...restaurants, { id: "r-opera", name: "Le Comptoir Opéra" }];
    const view = render(accessForm(LEA, { limited: true, restaurantIds: ["r-bastille", "r-opera"] }, three));
    await user.click(screen.getByText("Restaurants de ce compte"));
    view.rerender(accessForm(LEA, { limited: true, restaurantIds: ["r-bastille", "r-opera"] }, restaurants));
    const form = screen.getByRole("form", { name: "Restaurants de Léa" });
    expect(within(form).queryByRole("checkbox", { name: "Le Comptoir Opéra" })).toBeNull();
    await user.click(boxes(form).save);
    await waitFor(() => expect(actions.reglerRestaurantsUtilisateur).toHaveBeenCalledTimes(1));
    expect(sent(0)).toEqual({ userId: "u-lea", acces: "limite", restaurantIds: ["r-bastille"] });
  });
});

describe("QA tour 2 — client à un seul restaurant", () => {
  const single = [{ id: "r-martin", name: "Boulangerie Martin" }];

  it("compte non limité : aucun formulaire", () => {
    const { container } = render(accessForm(LEA, { limited: false, restaurantIds: [] }, single));
    expect(container).toBeEmptyDOMElement();
  });

  it("compte limité : « Rétablir l'accès complet » envoie « tous », sans jamais le mot « restaurant »", async () => {
    const user = userEvent.setup();
    actions.reglerRestaurantsUtilisateur.mockResolvedValue({ status: "ok", message: "Accès de Léa enregistré : accès complet." });
    const { container } = render(accessForm(LEA, { limited: true, restaurantIds: [] }, single));
    expect(container.textContent ?? "").not.toMatch(/restaurant/i);
    await user.click(screen.getByRole("button", { name: /Rétablir l'accès complet/ }));
    await waitFor(() => expect(actions.reglerRestaurantsUtilisateur).toHaveBeenCalledTimes(1));
    expect(sent(0)).toEqual({ userId: "u-lea", acces: "tous", restaurantIds: [] });
    expect(await screen.findByRole("status")).toHaveTextContent("accès complet");
    expect(container.textContent ?? "").not.toMatch(/restaurant/i);
  });
});
