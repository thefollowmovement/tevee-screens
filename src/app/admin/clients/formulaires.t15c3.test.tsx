// @vitest-environment jsdom
// T15c3 (tour 2) : formulaires d'accès dans un navigateur simulé. Après un
// envoi, les cases montrent l'accès enregistré (et non celui du premier
// affichage) ; un second envoi sans rien toucher ne change pas l'accès. Après
// une création réussie, « Nouvel utilisateur » repart sur « Accès à tous les
// restaurants ». Les actions serveur sont simulées.
import "@testing-library/jest-dom/vitest";
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NewUserForm, UserRestaurantsForm } from "./formulaires";

const actions = vi.hoisted(() => ({
  creerClient: vi.fn(),
  creerRestaurant: vi.fn(),
  creerUtilisateur: vi.fn(),
  reglerRestaurantsUtilisateur: vi.fn(),
}));
vi.mock("../gestion-actions", () => actions);

const restaurants = [
  { id: "r-bastille", name: "Le Comptoir Bastille" },
  { id: "r-montmartre", name: "Le Comptoir Montmartre" },
];

beforeEach(() => {
  for (const fn of Object.values(actions)) fn.mockReset();
});
afterEach(cleanup);

const sent = (fn: typeof actions.reglerRestaurantsUtilisateur, call: number) => {
  const fd = fn.mock.calls[call]![1] as FormData;
  return { acces: fd.get("acces"), restaurantIds: fd.getAll("restaurantIds") };
};

function accessForm(props: { limited: boolean; restaurantIds: string[] }) {
  return (
    <UserRestaurantsForm
      clientId="client-a"
      user={{ id: "u-1", name: "Léa" }}
      restaurants={restaurants}
      limited={props.limited}
      restaurantIds={props.restaurantIds}
    />
  );
}

describe("Restaurants de ce compte", () => {
  it("limiter à Bastille → enregistrer → Bastille reste coché → réenregistrer sans rien toucher → toujours limité à Bastille", async () => {
    const user = userEvent.setup();
    actions.reglerRestaurantsUtilisateur.mockResolvedValue({
      status: "ok",
      message: "Accès de Léa enregistré : limité à Le Comptoir Bastille.",
    });
    const view = render(accessForm({ limited: false, restaurantIds: [] }));
    await user.click(screen.getByText("Restaurants de ce compte"));
    const form = screen.getByRole("form", { name: "Restaurants de Léa" });
    await user.click(within(form).getByRole("checkbox", { name: "Le Comptoir Bastille" }));
    await user.click(within(form).getByRole("button", { name: "Enregistrer l'accès" }));
    await waitFor(() => expect(actions.reglerRestaurantsUtilisateur).toHaveBeenCalledTimes(1));
    expect(sent(actions.reglerRestaurantsUtilisateur, 0)).toEqual({ acces: "limite", restaurantIds: ["r-bastille"] });
    expect(await within(form).findByRole("status")).toHaveTextContent("limité à Le Comptoir Bastille");
    // La page est rechargée par le serveur avec l'accès enregistré.
    view.rerender(accessForm({ limited: true, restaurantIds: ["r-bastille"] }));

    const current = screen.getByRole("form", { name: "Restaurants de Léa" });
    expect(within(current).getByRole("radio", { name: "Seulement ces restaurants\u00a0:" })).toBeChecked();
    expect(within(current).getByRole("radio", { name: "Accès à tous les restaurants" })).not.toBeChecked();
    expect(within(current).getByRole("checkbox", { name: "Le Comptoir Bastille" })).toBeChecked();
    expect(within(current).getByRole("checkbox", { name: "Le Comptoir Montmartre" })).not.toBeChecked();

    await user.click(within(current).getByRole("button", { name: "Enregistrer l'accès" }));
    await waitFor(() => expect(actions.reglerRestaurantsUtilisateur).toHaveBeenCalledTimes(2));
    expect(sent(actions.reglerRestaurantsUtilisateur, 1)).toEqual({ acces: "limite", restaurantIds: ["r-bastille"] });
    await waitFor(() =>
      expect(within(current).getByRole("checkbox", { name: "Le Comptoir Bastille" })).toBeChecked(),
    );
  });

  it("même sans rechargement de la page, le formulaire garde le choix envoyé", async () => {
    const user = userEvent.setup();
    actions.reglerRestaurantsUtilisateur.mockResolvedValue({ status: "ok", message: "Accès de Léa enregistré." });
    render(accessForm({ limited: false, restaurantIds: [] }));
    await user.click(screen.getByText("Restaurants de ce compte"));
    const form = screen.getByRole("form", { name: "Restaurants de Léa" });
    await user.click(within(form).getByRole("checkbox", { name: "Le Comptoir Montmartre" }));
    await user.click(within(form).getByRole("button", { name: "Enregistrer l'accès" }));
    expect(await within(form).findByRole("status")).toHaveTextContent("enregistré");
    expect(within(form).getByRole("radio", { name: "Seulement ces restaurants\u00a0:" })).toBeChecked();
    expect(within(form).getByRole("checkbox", { name: "Le Comptoir Montmartre" })).toBeChecked();
  });

  it("erreur (aucune case) : le choix reste affiché tel quel, cocher puis renvoyer limite bien", async () => {
    const user = userEvent.setup();
    actions.reglerRestaurantsUtilisateur
      .mockResolvedValueOnce({ status: "error", message: "Cochez au moins un restaurant." })
      .mockResolvedValueOnce({ status: "ok", message: "Accès de Léa enregistré." });
    render(accessForm({ limited: false, restaurantIds: [] }));
    await user.click(screen.getByText("Restaurants de ce compte"));
    const form = screen.getByRole("form", { name: "Restaurants de Léa" });
    await user.click(within(form).getByRole("radio", { name: "Seulement ces restaurants\u00a0:" }));
    await user.click(within(form).getByRole("button", { name: "Enregistrer l'accès" }));
    expect(await within(form).findByRole("alert")).toHaveTextContent("Cochez au moins un restaurant.");
    expect(within(form).getByRole("radio", { name: "Seulement ces restaurants\u00a0:" })).toBeChecked();
    await user.click(within(form).getByRole("checkbox", { name: "Le Comptoir Bastille" }));
    await user.click(within(form).getByRole("button", { name: "Enregistrer l'accès" }));
    await waitFor(() => expect(actions.reglerRestaurantsUtilisateur).toHaveBeenCalledTimes(2));
    expect(sent(actions.reglerRestaurantsUtilisateur, 1)).toEqual({ acces: "limite", restaurantIds: ["r-bastille"] });
  });
});

describe("Nouvel utilisateur", () => {
  it("après une création limitée à Bastille : « Accès à tous » et rien de coché ; le compte suivant n'a que sa case", async () => {
    const user = userEvent.setup();
    actions.creerUtilisateur.mockImplementation(async (_prev: unknown, fd: FormData) => ({
      status: "created",
      email: fd.get("email"),
      name: fd.get("nom"),
      initialPassword: "mot-de-passe-test",
      access: "Limité à\u00a0: …",
    }));
    render(<NewUserForm clientId="client-a" clientName="Le Comptoir" restaurants={restaurants} />);
    const form = screen.getByRole("form", { name: "Nouvel utilisateur pour Le Comptoir" });
    const acces = () => within(form).getByRole("group", { name: "Accès du compte" });

    await user.type(within(form).getByLabelText("Nom"), "Premier");
    await user.type(within(form).getByLabelText("E-mail"), "premier@example.com");
    await user.click(within(acces()).getByRole("checkbox", { name: "Le Comptoir Bastille" }));
    await user.click(within(form).getByRole("button", { name: "Créer l'utilisateur" }));
    expect(await screen.findByTestId("mot-de-passe-initial")).toHaveTextContent("premier@example.com");
    expect(sent(actions.creerUtilisateur, 0)).toEqual({ acces: "limite", restaurantIds: ["r-bastille"] });

    await waitFor(() => expect(within(acces()).getByRole("radio", { name: "Accès à tous les restaurants" })).toBeChecked());
    expect(within(acces()).getByRole("radio", { name: "Seulement ces restaurants\u00a0:" })).not.toBeChecked();
    expect(within(acces()).getByRole("checkbox", { name: "Le Comptoir Bastille" })).not.toBeChecked();
    expect(within(acces()).getByRole("checkbox", { name: "Le Comptoir Montmartre" })).not.toBeChecked();

    // (Le navigateur vide les champs texte ; le navigateur simulé ne le fait pas toujours.)
    await user.clear(within(form).getByLabelText("Nom"));
    await user.clear(within(form).getByLabelText("E-mail"));
    await user.type(within(form).getByLabelText("Nom"), "Second");
    await user.type(within(form).getByLabelText("E-mail"), "second@example.com");
    await user.click(within(acces()).getByRole("checkbox", { name: "Le Comptoir Montmartre" }));
    expect(within(acces()).getByRole("radio", { name: "Seulement ces restaurants\u00a0:" })).toBeChecked();
    expect(within(acces()).getByRole("checkbox", { name: "Le Comptoir Bastille" })).not.toBeChecked();
    await user.click(within(form).getByRole("button", { name: "Créer l'utilisateur" }));
    await waitFor(() => expect(actions.creerUtilisateur).toHaveBeenCalledTimes(2));
    expect(sent(actions.creerUtilisateur, 1)).toEqual({ acces: "limite", restaurantIds: ["r-montmartre"] });
  });
});
