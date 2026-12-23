// @vitest-environment jsdom
// T52 : « Nouveau mot de passe initial » demande une confirmation ; le mot de
// passe n'est montré qu'après, une seule fois.
import "@testing-library/jest-dom/vitest";
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { UserFormState } from "../gestion-actions";
import { NewPasswordButton } from "./mot-de-passe";

const action = vi.fn<(previous: UserFormState, formData: FormData) => Promise<UserFormState>>();
const LEA = { id: "u-lea", name: "Léa", email: "lea@example.com" };
const created = (initialPassword: string): UserFormState => ({ status: "created", name: LEA.name, email: LEA.email, initialPassword });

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
  action.mockReset();
});
afterEach(cleanup);

const show = (locale: "fr" | "en" = "fr") =>
  render(<NewPasswordButton action={action} clientId="client-a" user={LEA} locale={locale} />);
const openButton = () => screen.getByRole("button", { name: /^Nouveau mot de passe initial.*Léa/ });

describe("T52 — fenêtre « Nouveau mot de passe initial »", () => {
  it("nomme la personne et dit l'effet réel ; « Annuler » n'envoie rien", async () => {
    const user = userEvent.setup();
    show();
    expect(screen.queryByRole("dialog")).toBeNull();
    await user.click(openButton());
    const dialog = screen.getByRole("dialog", { name: "Nouveau mot de passe pour Léa\u00a0?" });
    expect(dialog).toHaveAccessibleDescription(/lea@example\.com.*l'ancien mot de passe ne marchera plus.*déconnectée partout/);
    await user.click(within(dialog).getByRole("button", { name: "Annuler" }));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(action).not.toHaveBeenCalled();
    expect(screen.queryByTestId("mot-de-passe-initial")).toBeNull();
  });

  it("confirmé : un envoi avec les deux identifiants, le mot de passe s'affiche avec l'avertissement ; démonté, il a disparu", async () => {
    const user = userEvent.setup();
    let release: (result: UserFormState) => void = () => {};
    action.mockImplementation(() => new Promise((resolve) => (release = resolve)));
    const { unmount } = show();
    await user.click(openButton());
    await user.click(screen.getByRole("button", { name: "Oui, changer le mot de passe" }));
    expect(await screen.findByRole("button", { name: /^Changement….*Léa/ })).toBeDisabled();
    // Pendant l'envoi : la fenêtre est encore là, ses deux boutons sont inactifs.
    const dialog = screen.getByRole("dialog", { name: "Nouveau mot de passe pour Léa\u00a0?" });
    expect(within(dialog).getByRole("button", { name: "Changement…" })).toBeDisabled();
    expect(within(dialog).getByRole("button", { name: "Annuler" })).toBeDisabled();
    expect(Object.fromEntries(action.mock.calls[0]![1])).toEqual({ clientId: "client-a", userId: "u-lea" });
    release(created("abcde-fghjk-mnpqr-stuvw"));
    const notice = await screen.findByTestId("mot-de-passe-initial");
    expect(notice).toHaveAttribute("role", "status");
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(notice).toHaveTextContent("Nouveau mot de passe pour Léa (lea@example.com). L'ancien ne marche plus.");
    expect(notice).toHaveTextContent("Mot de passe initial : abcde-fghjk-mnpqr-stuvw");
    expect(notice).toHaveTextContent("il ne sera plus affiché");
    expect(openButton()).toBeEnabled();
    expect(action).toHaveBeenCalledTimes(1);
    unmount();
    show();
    expect(screen.queryByTestId("mot-de-passe-initial")).toBeNull();
  });

  it("double clic sur la confirmation : un seul envoi", async () => {
    const user = userEvent.setup();
    let release: (result: UserFormState) => void = () => {};
    action.mockImplementation(() => new Promise((resolve) => (release = resolve)));
    show();
    await user.click(openButton());
    await user.dblClick(screen.getByRole("button", { name: "Oui, changer le mot de passe" }));
    await waitFor(() => expect(action).toHaveBeenCalled());
    release(created("abcde-fghjk-mnpqr-stuvw"));
    await screen.findByTestId("mot-de-passe-initial");
    expect(action).toHaveBeenCalledTimes(1);
  });

  it("recommencé : l'ancien résultat disparaît pendant l'envoi, seul le dernier mot de passe reste ; erreur affichée", async () => {
    const user = userEvent.setup();
    const ask = async () => {
      await user.click(openButton());
      await user.click(screen.getByRole("button", { name: "Oui, changer le mot de passe" }));
    };
    action.mockResolvedValueOnce(created("premier-mot-de-passe"));
    show();
    await ask();
    await screen.findByText("premier-mot-de-passe");

    let release: (result: UserFormState) => void = () => {};
    action.mockImplementationOnce(() => new Promise((resolve) => (release = resolve)));
    await ask();
    await waitFor(() => expect(screen.queryByTestId("mot-de-passe-initial")).toBeNull());
    release(created("second-mot-de-passe"));
    await screen.findByText("second-mot-de-passe");
    expect(screen.queryByText("premier-mot-de-passe")).toBeNull();

    action.mockResolvedValueOnce({ status: "error", message: "Ce compte est introuvable. Rechargez la page." });
    await ask();
    expect(await screen.findByRole("alert")).toHaveTextContent("Ce compte est introuvable. Rechargez la page.");
    expect(screen.queryByTestId("mot-de-passe-initial")).toBeNull();
  });

  it("anglais", async () => {
    const user = userEvent.setup();
    action.mockResolvedValueOnce(created("abcde-fghjk-mnpqr-stuvw"));
    show("en");
    await user.click(screen.getByRole("button", { name: /^New initial password.*Léa/ }));
    const dialog = screen.getByRole("dialog", { name: "New password for Léa?" });
    expect(dialog).toHaveAccessibleDescription(/old password will stop working.*signed out everywhere/);
    expect(within(dialog).getByRole("button", { name: "Cancel" })).toBeVisible();
    await user.click(within(dialog).getByRole("button", { name: "Yes, change the password" }));
    const notice = await screen.findByTestId("mot-de-passe-initial");
    expect(notice).toHaveTextContent("New password for Léa (lea@example.com). The old one no longer works.");
    expect(notice).toHaveTextContent("it won't be shown again");
  });
});
