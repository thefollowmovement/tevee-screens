// @vitest-environment jsdom
// QA T78, fiche d'un client : messages successifs, focus quand l'ordre des
// réponses change, et encadré de création quand plusieurs mots de passe se
// suivent. Actions simulées.
import "@testing-library/jest-dom/vitest";
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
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
  if (!HTMLDialogElement.prototype.showModal) {
    HTMLDialogElement.prototype.showModal = function showModal(this: HTMLDialogElement) {
      this.setAttribute("open", "");
    };
    HTMLDialogElement.prototype.close = function close(this: HTMLDialogElement) {
      this.removeAttribute("open");
    };
  }
});
afterEach(cleanup);

describe("QA T78 — focus", () => {
  it("deux désactivations de suite : le message, déjà affiché, reprend le focus la seconde fois", async () => {
    const user = userEvent.setup();
    const answers: (() => void)[] = [];
    const action = () => new Promise<void>((resolve) => answers.push(resolve));
    const page = (off: string[], message: string | null) => (
      <div>
        {message && (
          <ResultMessage role="status" className="">
            {message}
          </ResultMessage>
        )}
        {["Léa", "Tom"].map((name) =>
          off.includes(name) ? (
            <button key={name} type="button">{`Réactiver ${name}`}</button>
          ) : (
            <DeactivateButton key={name} action={action} fields={{ userId: name }} label={`Désactiver ${name}`} title={name} text="Effet." />
          ),
        )}
      </div>
    );
    const { rerender } = render(page([], null));
    for (const [index, name] of ["Léa", "Tom"].entries()) {
      await user.click(screen.getByRole("button", { name: `Désactiver ${name}` }));
      await user.click(screen.getByRole("button", { name: "Oui, désactiver" }));
      await waitFor(() => expect(answers).toHaveLength(index + 1));
      rerender(page(["Léa", "Tom"].slice(0, index + 1), "Utilisateur désactivé."));
      await act(async () => answers[index]!());
      expect(screen.getByRole("status")).toHaveFocus();
      // Le message se voit comme un message, pas comme un arrêt de la touche Tab.
      expect(screen.getByRole("status")).toHaveAttribute("tabindex", "-1");
    }
  });
});

describe("QA T78 — encadré de création", () => {
  const shown = () => screen.queryAllByTestId("mot-de-passe-initial").map((box) => box.textContent);

  it("deux nouveaux mots de passe de suite : un seul à l'écran, toujours le dernier", async () => {
    const user = userEvent.setup();
    const lea = { id: "lea", name: "Léa", email: "lea@example.com" };
    const renew = vi.fn();
    render(
      <>
        <NewPasswordButton action={renew} clientId="client-a" user={lea} />
        <NewUserForm clientId="client-a" clientName="Le Comptoir" />
      </>,
    );
    actions.creerUtilisateur.mockResolvedValueOnce({ status: "created", name: lea.name, email: lea.email, initialPassword: "mdp-creation" });
    await user.type(screen.getByLabelText("Nom"), lea.name);
    await user.type(screen.getByLabelText("E-mail"), lea.email);
    await user.click(screen.getByRole("button", { name: "Créer l'utilisateur" }));
    await screen.findByText("mdp-creation");
    for (const password of ["mdp-nouveau-1", "mdp-nouveau-2"]) {
      renew.mockResolvedValueOnce({ status: "created", name: lea.name, email: lea.email, initialPassword: password });
      await user.click(screen.getByRole("button", { name: /^Nouveau mot de passe initial/ }));
      await user.click(screen.getByRole("button", { name: "Oui, changer le mot de passe" }));
      await screen.findByText(password);
      expect(shown()).toHaveLength(1);
      expect(shown()[0]).toContain(password);
    }
  });
});
