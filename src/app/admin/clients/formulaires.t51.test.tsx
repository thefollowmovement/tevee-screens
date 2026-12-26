// @vitest-environment jsdom
// T51 : « Créer l'utilisateur » et « Créer le client » refusés gardent la
// saisie ; après une création réussie, le formulaire repart à vide.
import "@testing-library/jest-dom/vitest";
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NewClientForm, NewUserForm } from "./formulaires";

const actions = vi.hoisted(() => ({
  creerClient: vi.fn(),
  creerRestaurant: vi.fn(),
  creerUtilisateur: vi.fn(),
  reglerRestaurantsUtilisateur: vi.fn(),
}));
vi.mock("../gestion-actions", () => actions);

beforeEach(() => {
  for (const fn of Object.values(actions)) fn.mockReset();
});
afterEach(cleanup);

const restaurants = [
  { id: "r-bastille", name: "Bastille" },
  { id: "r-montmartre", name: "Montmartre" },
];

describe("T51 — saisie gardée après un refus", () => {
  it("nouvel utilisateur : nom, e-mail, accès et cases restent ; corrigé puis créé → tout repart à vide", async () => {
    const user = userEvent.setup();
    actions.creerUtilisateur
      .mockResolvedValueOnce({ status: "error", message: "Cette adresse est déjà utilisée." })
      .mockResolvedValueOnce({ status: "created", email: "lea2@example.com", name: "Léa", initialPassword: "mot-de-passe-test" });
    render(<NewUserForm clientId="client-a" clientName="Le Comptoir" restaurants={restaurants} />);
    const form = screen.getByRole("form", { name: "Nouvel utilisateur pour Le Comptoir" });
    const nom = () => within(form).getByLabelText("Nom");
    const email = () => within(form).getByLabelText("E-mail");
    const limite = () => within(form).getByRole("radio", { name: "Seulement ces restaurants\u00a0:" });
    const bastille = () => within(form).getByRole("checkbox", { name: "Bastille" });
    const montmartre = () => within(form).getByRole("checkbox", { name: "Montmartre" });
    const submit = () => user.click(within(form).getByRole("button", { name: "Créer l'utilisateur" }));

    await user.type(nom(), "Léa");
    await user.type(email(), "lea@example.com");
    await user.click(bastille());
    await submit();
    expect(await within(form).findByRole("alert")).toHaveTextContent("déjà utilisée");
    expect(nom()).toHaveValue("Léa");
    expect(email()).toHaveValue("lea@example.com");
    expect(limite()).toBeChecked();
    expect(bastille()).toBeChecked();
    expect(montmartre()).not.toBeChecked();

    await user.clear(email());
    await user.type(email(), "lea2@example.com");
    await submit();
    const created = await screen.findByTestId("mot-de-passe-initial");
    expect(created).toHaveTextContent("Compte créé pour Léa (lea2@example.com).");
    const second = actions.creerUtilisateur.mock.calls[1]![1] as FormData;
    expect([...second.entries()]).toEqual([
      ["clientId", "client-a"],
      ["nom", "Léa"],
      ["email", "lea2@example.com"],
      ["acces", "limite"],
      ["restaurantIds", "r-bastille"],
    ]);
    expect(nom()).toHaveValue("");
    expect(email()).toHaveValue("");
    expect(within(form).getByRole("radio", { name: "Accès à tous les restaurants" })).toBeChecked();
    expect(bastille()).not.toBeChecked();
  });

  it("un refus après une création : l'ancien mot de passe n'est plus affiché, la nouvelle saisie reste", async () => {
    const user = userEvent.setup();
    actions.creerUtilisateur
      .mockResolvedValueOnce({ status: "created", email: "a@example.com", name: "A", initialPassword: "mot-de-passe-test" })
      .mockResolvedValueOnce({ status: "error", message: "Cette adresse est déjà utilisée." });
    const { container } = render(<NewUserForm clientId="client-a" clientName="Le Comptoir" />);
    const send = async (name: string, email: string) => {
      await user.type(screen.getByLabelText("Nom"), name);
      await user.type(screen.getByLabelText("E-mail"), email);
      await user.click(screen.getByRole("button", { name: "Créer l'utilisateur" }));
    };
    await send("A", "a@example.com");
    await screen.findByTestId("mot-de-passe-initial");
    await send("B", "a@example.com");
    await screen.findByRole("alert");
    expect(container).not.toHaveTextContent("mot-de-passe-test");
    expect(screen.getByLabelText("Nom")).toHaveValue("B");
    expect(screen.getByLabelText("E-mail")).toHaveValue("a@example.com");
    expect(JSON.stringify([...(actions.creerUtilisateur.mock.calls[1]![1] as FormData).entries()])).not.toContain("mot-de-passe-test");
  });

  it("nouveau client : nom et ville restent, le second envoi part avec", async () => {
    const user = userEvent.setup();
    actions.creerClient.mockResolvedValue({ status: "error", message: "Nom refusé." });
    render(<NewClientForm />);
    await user.type(screen.getByLabelText("Nom du commerce"), "Le Comptoir");
    await user.type(screen.getByLabelText("Ville (facultatif)"), "Lyon");
    await user.click(screen.getByRole("button", { name: "Créer le client" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Nom refusé.");
    expect(screen.getByLabelText("Nom du commerce")).toHaveValue("Le Comptoir");
    expect(screen.getByLabelText("Ville (facultatif)")).toHaveValue("Lyon");
    await user.click(screen.getByRole("button", { name: "Créer le client" }));
    await waitFor(() => expect(actions.creerClient).toHaveBeenCalledTimes(2));
    expect(Object.fromEntries(actions.creerClient.mock.calls[1]![1] as FormData)).toEqual({ nom: "Le Comptoir", ville: "Lyon" });
  });
});
