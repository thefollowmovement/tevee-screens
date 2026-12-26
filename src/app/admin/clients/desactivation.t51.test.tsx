// @vitest-environment jsdom
// T51 : « Désactiver » un client ou un utilisateur demande une confirmation
// dans une vraie boîte <dialog> ; rien n'est envoyé avant « Oui, désactiver ».
import "@testing-library/jest-dom/vitest";
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { adminTranslator } from "@/i18n/admin";
import { DeactivateButton } from "./desactivation";

const action = vi.fn<(formData: FormData) => Promise<void>>();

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
  action.mockResolvedValue(undefined);
});
afterEach(cleanup);

function clientButton(locale: "fr" | "en" = "fr") {
  const t = adminTranslator(locale);
  return (
    <>
      <DeactivateButton
        action={action}
        fields={{ clientId: "client-a" }}
        label={t("admin.client.deactivate")}
        title={t("admin.deactivate.title", { name: "Le Comptoir" })}
        text={t("admin.deactivate.clientText")}
        describedBy="etat-client-aide"
        locale={locale}
      />
      <p id="etat-client-aide">Aide</p>
    </>
  );
}

describe("T51 — confirmation avant de désactiver", () => {
  it("client : la fenêtre dit l'effet réel ; « Annuler » n'envoie rien ; « Oui, désactiver » envoie une fois", async () => {
    const user = userEvent.setup();
    render(clientButton());
    const open = screen.getByRole("button", { name: "Désactiver le client" });
    expect(open).toHaveAccessibleDescription("Aide");
    expect(screen.queryByRole("dialog")).toBeNull();

    await user.click(open);
    const dialog = screen.getByRole("dialog", { name: "Désactiver Le Comptoir\u00a0?" });
    expect(dialog).toHaveAccessibleDescription(/liste habituelle, ses campagnes et sa diffusion express s'arrêtent/);
    expect(dialog).toHaveAccessibleDescription(/ne pourront plus se connecter/);
    expect(action).not.toHaveBeenCalled();
    await user.click(within(dialog).getByRole("button", { name: "Annuler" }));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(action).not.toHaveBeenCalled();

    await user.click(open);
    await user.click(screen.getByRole("button", { name: "Oui, désactiver" }));
    await waitFor(() => expect(action).toHaveBeenCalledTimes(1));
    expect([...action.mock.calls[0]![0].entries()]).toEqual([["clientId", "client-a"]]);
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("utilisateur : son nom est dans le bouton et le titre, ses identifiants sont envoyés ; pendant l'envoi le bouton est désactivé", async () => {
    const user = userEvent.setup();
    let release = () => {};
    action.mockImplementation(() => new Promise<void>((resolve) => (release = resolve)));
    const t = adminTranslator("fr");
    render(
      <DeactivateButton
        action={action}
        fields={{ clientId: "client-a", userId: "u-lea" }}
        label={t("admin.client.deactivateUser")}
        srLabelName="Léa"
        title={t("admin.deactivate.title", { name: "Léa" })}
        text={t("admin.deactivate.userText")}
      />,
    );
    await user.click(screen.getByRole("button", { name: /^Désactiver.*Léa/ }));
    const dialog = screen.getByRole("dialog", { name: "Désactiver Léa\u00a0?" });
    expect(dialog).toHaveAccessibleDescription(/ne pourra plus se connecter\. Rien ne change sur les écrans\./);
    await user.click(within(dialog).getByRole("button", { name: "Oui, désactiver" }));
    expect(await screen.findByRole("button", { name: /^Désactivation….*Léa/ })).toBeDisabled();
    expect(Object.fromEntries(action.mock.calls[0]![0])).toEqual({ clientId: "client-a", userId: "u-lea" });
    release();
    await waitFor(() => expect(screen.getByRole("button", { name: /^Désactiver.*Léa/ })).toBeEnabled());
  });

  it("anglais", async () => {
    render(clientButton("en"));
    await userEvent.click(screen.getByRole("button", { name: "Deactivate client" }));
    const dialog = screen.getByRole("dialog", { name: "Deactivate Le Comptoir?" });
    expect(dialog).toHaveAccessibleDescription(/can no longer sign in/);
    expect(within(dialog).getByRole("button", { name: "Cancel" })).toBeVisible();
    expect(within(dialog).getByRole("button", { name: "Yes, deactivate" })).toBeVisible();
  });
});
