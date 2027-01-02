// @vitest-environment jsdom
// QA T51 — saisie gardée : plusieurs refus de suite, saisie modifiée entre
// deux, deux créations de suite, double envoi, caractères spéciaux.
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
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
const PASSWORD = "mot-de-passe-test";
const refused = (message: string) => ({ status: "error", message });
const created = (email: string, initialPassword = PASSWORD) => ({ status: "created", email, name: "Léa", initialPassword });
const box = (name: string) => screen.getByRole("checkbox", { name });
const sent = (n: number) => [...(actions.creerUtilisateur.mock.calls[n]![1] as FormData).entries()];

describe("QA T51 — nouvel utilisateur", () => {
  it("trois refus (dont le même message deux fois), cases changées entre deux : chaque envoi part avec ce qui est affiché", async () => {
    const user = userEvent.setup();
    actions.creerUtilisateur
      .mockResolvedValueOnce(refused("Refus A"))
      .mockResolvedValueOnce(refused("Refus A"))
      .mockResolvedValueOnce(refused("Refus B"))
      .mockResolvedValueOnce(created("lea@example.com"))
      .mockResolvedValueOnce(created("max@example.com", "autre-mot-de-passe"));
    const { container } = render(<NewUserForm clientId="client-a" clientName="Le Comptoir" restaurants={restaurants} />);
    const submit = async (n: number) => {
      await user.click(screen.getByRole("button", { name: "Créer l'utilisateur" }));
      await waitFor(() => expect(actions.creerUtilisateur).toHaveBeenCalledTimes(n));
      await waitFor(() => expect(screen.getByRole("button", { name: "Créer l'utilisateur" })).toBeEnabled());
    };
    await user.type(screen.getByLabelText("Nom"), `Léa <b>"O'Neil"</b>`);
    await user.type(screen.getByLabelText("E-mail"), "lea@example.com");
    await user.click(box("Bastille"));
    await submit(1);
    await submit(2);
    expect(sent(1)).toEqual(sent(0));
    // La case change : l'envoi suivant suit l'affichage, pas le premier envoi.
    await user.click(box("Bastille"));
    await user.click(box("Montmartre"));
    await submit(3);
    expect(screen.getByRole("alert")).toHaveTextContent("Refus B");
    expect(sent(2)).toEqual([
      ["clientId", "client-a"],
      ["nom", `Léa <b>"O'Neil"</b>`],
      ["email", "lea@example.com"],
      ["acces", "limite"],
      ["restaurantIds", "r-montmartre"],
    ]);
    expect(box("Montmartre")).toBeChecked();
    // Refus puis « tous » choisi : le compte créé a bien l'accès complet.
    await user.click(screen.getByRole("radio", { name: "Accès à tous les restaurants" }));
    await submit(4);
    expect(sent(3).filter(([k]) => k === "acces")).toEqual([["acces", "tous"]]);
    expect(screen.getByLabelText("Nom")).toHaveValue("");
    expect(screen.queryByRole("alert")).toBeNull();

    // Deux créations de suite : le formulaire se vide aussi la deuxième fois, un seul mot de passe à l'écran.
    await user.type(screen.getByLabelText("Nom"), "Max");
    await user.type(screen.getByLabelText("E-mail"), "max@example.com");
    await user.click(box("Bastille"));
    await submit(5);
    expect(screen.getByLabelText("Nom")).toHaveValue("");
    expect(screen.getByLabelText("E-mail")).toHaveValue("");
    expect(box("Bastille")).not.toBeChecked();
    expect(screen.getByRole("radio", { name: "Accès à tous les restaurants" })).toBeChecked();
    expect(container).not.toHaveTextContent(PASSWORD);
    expect(container).toHaveTextContent("autre-mot-de-passe");
    for (const call of [0, 1, 2, 3, 4]) expect(JSON.stringify(sent(call))).not.toMatch(/mot-de-passe/);
    expect([...container.querySelectorAll("input")].map((i) => i.value).join()).not.toMatch(/mot-de-passe/);
  });

  it("envoi en cours : bouton désactivé, la saisie reste à l'écran", async () => {
    let release: (v: unknown) => void = () => {};
    actions.creerUtilisateur.mockImplementation(() => new Promise((resolve) => (release = resolve)));
    render(<NewUserForm clientId="client-a" clientName="Le Comptoir" />);
    fireEvent.change(screen.getByLabelText("Nom"), { target: { value: "Léa" } });
    fireEvent.change(screen.getByLabelText("E-mail"), { target: { value: "lea@example.com" } });
    await userEvent.dblClick(screen.getByRole("button", { name: "Créer l'utilisateur" }));
    expect(screen.getByRole("button", { name: "Création…" })).toBeDisabled();
    expect(screen.getByLabelText("Nom")).toHaveValue("Léa");
    expect(actions.creerUtilisateur).toHaveBeenCalledTimes(1);
    release(refused("Refus"));
    expect(await screen.findByRole("alert")).toHaveTextContent("Refus");
    expect(screen.getByLabelText("Nom")).toHaveValue("Léa");
  });
});

it("QA T51 — nouveau client, en anglais : deux refus, nom corrigé, ville gardée", async () => {
  const user = userEvent.setup();
  actions.creerClient.mockResolvedValue(refused("Please enter a name."));
  render(<NewClientForm locale="en" />);
  await user.type(screen.getByLabelText("Business name"), "   ");
  await user.type(screen.getByLabelText("City (optional)"), "Sète");
  for (const n of [1, 2]) {
    await user.click(screen.getByRole("button", { name: "Create client" }));
    await waitFor(() => expect(actions.creerClient).toHaveBeenCalledTimes(n));
    expect(await screen.findByRole("alert")).toHaveTextContent("Please enter a name.");
    expect(screen.getByLabelText("City (optional)")).toHaveValue("Sète");
  }
  await user.clear(screen.getByLabelText("Business name"));
  await user.type(screen.getByLabelText("Business name"), "Chez Max");
  await user.click(screen.getByRole("button", { name: "Create client" }));
  await waitFor(() => expect(actions.creerClient).toHaveBeenCalledTimes(3));
  expect(Object.fromEntries(actions.creerClient.mock.calls[2]![1] as FormData)).toEqual({ nom: "Chez Max", ville: "Sète" });
});
