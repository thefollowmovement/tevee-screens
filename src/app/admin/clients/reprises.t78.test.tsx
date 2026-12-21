// @vitest-environment jsdom
// T78, fiche d'un client : (4) après « Oui, désactiver », le focus clavier va
// sur le message de résultat ; (7) après un nouveau mot de passe, l'encadré de
// création du même utilisateur ne montre plus l'ancien. Actions simulées.
import "@testing-library/jest-dom/vitest";
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactNode } from "react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { DeactivateButton } from "./desactivation";
import { NewUserForm } from "./formulaires";
import { NewPasswordButton } from "./mot-de-passe";
import { ResultMessage } from "./resultat";

const actions = vi.hoisted(() => ({
  creerClient: vi.fn(),
  creerRestaurant: vi.fn(),
  creerUtilisateur: vi.fn(),
  reglerRestaurantsUtilisateur: vi.fn(),
}));
vi.mock("../gestion-actions", () => actions);

beforeAll(() => {
  // jsdom ne gère pas toujours la boîte de dialogue modale.
  if (!HTMLDialogElement.prototype.showModal) {
    HTMLDialogElement.prototype.showModal = function showModal(this: HTMLDialogElement) {
      this.setAttribute("open", "");
    };
    HTMLDialogElement.prototype.close = function close(this: HTMLDialogElement) {
      this.removeAttribute("open");
    };
  }
});
beforeEach(() => {
  for (const fn of Object.values(actions)) fn.mockReset();
});
afterEach(cleanup);

describe("T78 — focus après « Oui, désactiver »", () => {
  let answer: () => void;
  const action = vi.fn(() => new Promise<void>((resolve) => (answer = resolve)));

  /** Fiche réduite : ce que la redirection change vraiment (message, bouton). `version` : page recréée par Next. */
  const page = (active: boolean, result: ReactNode, version = 0) => (
    <div key={version}>
      <a href="#retour">Tous les clients</a>
      {active ? (
        <DeactivateButton action={action} fields={{ userId: "u" }} label="Désactiver" title="Désactiver Léa ?" text="Effet." />
      ) : (
        <button type="button">Réactiver</button>
      )}
      {result}
    </div>
  );
  const done = (
    <ResultMessage role="status" className="">
      Utilisateur désactivé.
    </ResultMessage>
  );
  const refused = (
    <ResultMessage role="alert" className="">
      Utilisateur introuvable.
    </ResultMessage>
  );

  async function deactivateWithKeyboard(user: ReturnType<typeof userEvent.setup>) {
    screen.getByRole("button", { name: "Désactiver" }).focus();
    await user.keyboard("{Enter}");
    screen.getByRole("button", { name: "Oui, désactiver" }).focus();
    await user.keyboard("{Enter}");
    await waitFor(() => expect(screen.getAllByRole("button", { name: "Désactivation…" })).not.toHaveLength(0));
  }
  const respond = async () => act(async () => answer());

  it("page d'arrivée : le message a le focus, même si Next recrée la page juste après ; Tab repart de là", async () => {
    const user = userEvent.setup();
    const { rerender } = render(page(true, null));
    await deactivateWithKeyboard(user);
    rerender(page(false, done, 1));
    await respond();
    expect(screen.getByRole("status")).toHaveFocus();
    rerender(page(false, done, 2));
    expect(screen.getByRole("status")).toHaveFocus();
    // Dès que la personne a fait quelque chose, le focus n'est plus jamais déplacé.
    await user.tab({ shift: true });
    expect(screen.getByRole("button", { name: "Réactiver" })).toHaveFocus();
    rerender(page(false, done, 2));
    expect(screen.getByRole("button", { name: "Réactiver" })).toHaveFocus();
    rerender(page(false, done, 3));
    expect(document.body).toHaveFocus();
  });

  it("refus : le message d'erreur a le focus", async () => {
    const user = userEvent.setup();
    const { rerender } = render(page(true, null));
    await deactivateWithKeyboard(user);
    rerender(page(true, refused, 1));
    await respond();
    expect(screen.getByRole("alert")).toHaveFocus();
    await user.keyboard("{Escape}"); // geste : la suite ne déplace plus le focus
  });

  it("sans désactivation (page ouverte, autre action) : le focus ne bouge pas", () => {
    render(page(false, done));
    expect(screen.getByRole("status")).toHaveTextContent("Utilisateur désactivé.");
    expect(document.body).toHaveFocus();
  });
});

describe("T78 — encadré de création après un nouveau mot de passe", () => {
  const FIRST = "premier-mot-de-passe";
  const SECOND = "second-mot-de-passe";
  const LEA = { id: "u-lea", name: "Léa", email: "lea@example.com" };
  const TOM = { id: "u-tom", name: "Tom", email: "tom@example.com" };
  const renew = vi.fn();

  async function createLea(user: ReturnType<typeof userEvent.setup>) {
    actions.creerUtilisateur.mockResolvedValue({ status: "created", name: LEA.name, email: LEA.email, initialPassword: FIRST });
    await user.type(screen.getByLabelText("Nom"), LEA.name);
    await user.type(screen.getByLabelText("E-mail"), LEA.email);
    await user.click(screen.getByRole("button", { name: "Créer l'utilisateur" }));
    expect(await screen.findByText(FIRST)).toBeInTheDocument();
  }
  async function newPassword(user: ReturnType<typeof userEvent.setup>, name: string) {
    await user.click(screen.getByRole("button", { name: new RegExp(`^Nouveau mot de passe initial.*${name}`) }));
    await user.click(screen.getByRole("button", { name: "Oui, changer le mot de passe" }));
  }
  const show = () =>
    render(
      <>
        <NewPasswordButton action={renew} clientId="client-a" user={LEA} />
        <NewPasswordButton action={renew} clientId="client-a" user={TOM} />
        <NewUserForm clientId="client-a" clientName="Le Comptoir" />
      </>,
    );

  it("même utilisateur : seul le nouveau mot de passe reste à l'écran ; l'utilisateur suivant a bien son encadré", async () => {
    const user = userEvent.setup();
    renew.mockResolvedValue({ status: "created", name: LEA.name, email: LEA.email, initialPassword: SECOND });
    show();
    await createLea(user);
    await newPassword(user, "Léa");
    expect(await screen.findByText(SECOND)).toBeInTheDocument();
    // L'ancien disparaît par un événement envoyé juste après l'affichage du
    // nouveau (T80 : attendu, au lieu d'être vérifié dans le même instant).
    await waitFor(() => expect(screen.queryByText(FIRST)).toBeNull());
    expect(screen.getByText(SECOND)).toBeInTheDocument();
    expect(screen.getAllByTestId("mot-de-passe-initial")).toHaveLength(1);

    actions.creerUtilisateur.mockResolvedValue({ status: "created", name: "Zoé", email: "zoe@example.com", initialPassword: "celui-de-zoe" });
    await user.type(screen.getByLabelText("Nom"), "Zoé");
    await user.type(screen.getByLabelText("E-mail"), "zoe@example.com");
    await user.click(screen.getByRole("button", { name: "Créer l'utilisateur" }));
    expect(await screen.findByText("celui-de-zoe")).toBeInTheDocument();
  });

  it.each([
    ["autre utilisateur", "Tom", { status: "created", name: TOM.name, email: TOM.email, initialPassword: SECOND }, SECOND],
    ["demande refusée", "Léa", { status: "error", message: "Refusé." }, "Refusé."],
  ])("%s : l'encadré de création reste (son mot de passe marche toujours)", async (_case, name, answer, shown) => {
    const user = userEvent.setup();
    renew.mockResolvedValue(answer);
    show();
    await createLea(user);
    await newPassword(user, name);
    expect(await screen.findByText(shown)).toBeInTheDocument();
    expect(screen.getByText(FIRST)).toBeInTheDocument();
  });
});
