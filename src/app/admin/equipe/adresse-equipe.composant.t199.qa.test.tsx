// @vitest-environment jsdom
// T199 (QA) — « Modifier l'adresse e-mail » sur la page « Équipe Tevee »
// (`teamMember`) dans le navigateur, action simulée :
// - adresse changée deux fois de suite : le second message remplace le premier,
//   une seule phrase « Renvoyer l'invitation », focus sur le nouveau message ;
// - les quatre cas d'un membre à réinviter (actif / désactivé × envoi réglé /
//   non réglé), FR et EN : textes exacts, aucun bouton de renvoi dans le message ;
// - son propre compte (`own`) : `teamMember` ne change rien.
// `toHaveTextContent` ramène l'espace insécable à une espace ordinaire.
import "@testing-library/jest-dom/vitest";
import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { adminEn } from "@/i18n/admin/en";
import { adminFr } from "@/i18n/admin/fr";
import type { EmailChangeFormState } from "../gestion-actions";

const actions = vi.hoisted(() => ({
  change: vi.fn<(prev: unknown, data: FormData) => Promise<unknown>>(),
  resend: vi.fn<(prev: unknown, data: FormData) => Promise<unknown>>(),
}));
vi.mock("../gestion-actions", () => ({
  modifierAdresseEmail: (prev: unknown, data: FormData) => actions.change(prev, data),
  renvoyerInvitation: (prev: unknown, data: FormData) => actions.resend(prev, data),
}));

import { ChangeEmailButton } from "../clients/adresse-email";

type Changed = Extract<EmailChangeFormState, { status: "changed" }>;
const USER = { id: "membre-qa", name: "Nina" };
const changed = (over: Partial<Changed> = {}): Changed => ({
  status: "changed",
  userId: USER.id,
  name: "Nina",
  email: "nina.qa@tevee.example.com",
  active: true,
  own: false,
  invitation: null,
  needsInvitation: true,
  notices: "queued",
  ...over,
});
const plain = (s: string) => s.replace(/\u00a0/g, " ");

beforeEach(() => {
  actions.change.mockReset();
  actions.resend.mockReset();
});
afterEach(() => cleanup());

async function submit(user: ReturnType<typeof userEvent.setup>, email: string, locale: "fr" | "en" = "fr") {
  await user.click(screen.getByRole("button", { name: locale === "en" ? /Change email address/ : /Modifier l'adresse e-mail/ }));
  await user.type(screen.getByRole("textbox"), email);
  await user.click(screen.getByRole("button", { name: locale === "en" ? "Save the new address" : "Enregistrer la nouvelle adresse" }));
  return screen.findByRole("status");
}

describe("T199 QA — page Équipe, message dans le navigateur", () => {
  it("adresse changée deux fois de suite : le second message remplace le premier, une seule indication de renvoi", async () => {
    actions.change.mockResolvedValueOnce(changed({ email: "nina.1@tevee.example.com" }));
    actions.change.mockResolvedValueOnce(changed({ email: "nina.2@tevee.example.com" }));
    render(<ChangeEmailButton user={USER} teamMember />);
    const user = userEvent.setup();
    const first = await submit(user, "nina.1@tevee.example.com");
    expect(first).toHaveTextContent("nina.1@tevee.example.com");
    await submit(user, "nina.2@tevee.example.com");
    await vi.waitFor(() => expect(screen.getByRole("status")).toHaveTextContent("nina.2@tevee.example.com"));
    expect(screen.getAllByRole("status")).toHaveLength(1);
    expect(screen.getByRole("status")).not.toHaveTextContent("nina.1@tevee.example.com");
    expect(screen.getByRole("status")).toHaveFocus();
    expect(screen.getByRole("status").textContent!.match(/Renvoyer l'invitation/g)).toHaveLength(1);
    expect(actions.change).toHaveBeenCalledTimes(2);
  });

  const CASES = [
    { active: true, notices: "queued", key: "admin.emailChange.teamResendHint" },
    { active: false, notices: "queued", key: "admin.emailChange.teamResendAfterReactivation" },
    { active: true, notices: "emailOff", key: "admin.emailChange.teamNeedsInvitationEmailOff" },
    { active: false, notices: "emailOff", key: "admin.emailChange.teamNeedsInvitationEmailOffDeactivated" },
  ] as const;

  for (const locale of ["fr", "en"] as const) {
    it.each(CASES)(`${locale} : actif=$active, envoi=$notices → $key, sans bouton dans le message`, async ({ active, notices, key }) => {
      const dict = locale === "fr" ? adminFr : adminEn;
      actions.change.mockResolvedValue(changed({ active, notices }));
      render(<ChangeEmailButton user={USER} teamMember locale={locale} />);
      const status = await submit(userEvent.setup(), "nina.qa@tevee.example.com", locale);
      expect(status).toHaveTextContent(plain(dict["admin.emailChange.needsInvitation"]));
      expect(status).toHaveTextContent(plain(dict[key]));
      expect(status.textContent).toContain(dict[key]);
      if (!active) expect(status).toHaveTextContent(plain(dict["admin.emailChange.stillDeactivated"]));
      if (notices === "emailOff") expect(status).not.toHaveTextContent(plain(dict["admin.emailChange.noticesQueued"]));
      expect(status).not.toHaveTextContent(plain(dict["admin.emailChange.signedOut"]));
      expect(status).not.toHaveTextContent(plain(dict["admin.emailChange.needsInvitationEmailOff"]));
      expect(screen.queryByTestId("renvoyer-apres-changement")).toBeNull();
      expect(screen.queryByRole("button", { name: new RegExp(dict["admin.invitation.resend"]) })).toBeNull();
    });
  }

  it("son propre compte (`own`) : `teamMember` ne change rien (« reste connecté »)", async () => {
    actions.change.mockResolvedValue(changed({ own: true, needsInvitation: false }));
    render(<ChangeEmailButton user={USER} own teamMember />);
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: /Modifier l'adresse e-mail/ }));
    await user.type(screen.getByRole("textbox"), "moi@tevee.example.com");
    await user.type(screen.getByLabelText(/mot de passe actuel/i), "un-mot-de-passe");
    await user.click(screen.getByRole("button", { name: "Enregistrer la nouvelle adresse" }));
    const status = await screen.findByRole("status");
    expect(status).toHaveTextContent(plain(adminFr["admin.emailChange.ownSignedIn"]));
    expect(status).not.toHaveTextContent(/sur cette page/);
  });
});
