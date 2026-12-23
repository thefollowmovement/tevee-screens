// @vitest-environment jsdom
// T98b : à 360 px, le « ; » de « Vous pourrez le réactiver ; » passait seul en
// début de ligne. Une espace insécable le garde collé au mot qui précède, dans
// la fenêtre de confirmation telle qu'elle est affichée.
import "@testing-library/jest-dom/vitest";
import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { adminTranslator, translateAdmin } from "@/i18n/admin";
import { DeactivateButton } from "./desactivation";

const NBSP = "\u00a0";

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
afterEach(cleanup);

describe("T98b — « ; » jamais seul en début de ligne", () => {
  it("texte français : espace insécable avant le « ; », aucune espace ordinaire", () => {
    const text = translateAdmin("fr", "admin.deactivate.clientText");
    expect(text).toContain(`Vous pourrez le réactiver${NBSP}; la diffusion express`);
    expect(text).not.toMatch(/ ;/);
  });

  it("anglais : inchangé, pas d'espace avant le « ; »", () => {
    expect(translateAdmin("en", "admin.deactivate.clientText")).not.toMatch(/[ \u00a0\u202f];/);
  });

  it("fenêtre affichée : l'espace insécable arrive bien dans la page", async () => {
    const user = userEvent.setup();
    const t = adminTranslator("fr");
    render(
      <DeactivateButton
        action={async () => undefined}
        fields={{ clientId: "client-a" }}
        label={t("admin.client.deactivate")}
        title={t("admin.deactivate.title", { name: "Le Comptoir" })}
        text={t("admin.deactivate.clientText")}
        locale="fr"
      />,
    );
    await user.click(screen.getByRole("button", { name: "Désactiver le client" }));
    const dialog = screen.getByRole("dialog", { name: "Désactiver Le Comptoir\u00a0?" });
    expect(dialog.textContent).toContain(`réactiver${NBSP};`);
    expect(dialog.textContent).not.toContain("réactiver ;");
  });
});
