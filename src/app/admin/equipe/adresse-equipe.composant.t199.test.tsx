// @vitest-environment jsdom
// T199 — message de « Modifier l'adresse e-mail » sur la page « Équipe Tevee »
// (`teamMember`) dans le navigateur (action simulée) : membre sans mot de passe
// dont l'invitation a expiré → comment lui renvoyer l'invitation depuis cette
// page, jamais « déconnectée » ni « Nouveau mot de passe initial » ; aucun
// bouton de renvoi dans le message (celui de sa carte suffit). FR + EN.
// `toHaveTextContent` ramène l'espace insécable à une espace ordinaire.
import "@testing-library/jest-dom/vitest";
import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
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
const USER = { id: "membre-1", name: "Nina" };
const changed = (over: Partial<Changed> = {}): Changed => ({
  status: "changed",
  userId: USER.id,
  name: "Nina",
  email: "nina@tevee.example.com",
  active: true,
  own: false,
  invitation: null,
  needsInvitation: true,
  notices: "queued",
  ...over,
});

beforeEach(() => {
  actions.change.mockReset();
  actions.resend.mockReset();
});
afterEach(() => cleanup());

async function succeed(result: Changed, props: { teamMember?: boolean; locale?: "fr" | "en" } = {}) {
  actions.change.mockResolvedValue(result);
  render(<ChangeEmailButton user={USER} {...props} />);
  const user = userEvent.setup();
  await user.click(screen.getByRole("button", { name: props.locale === "en" ? /Change email address/ : /Modifier l'adresse e-mail/ }));
  await user.type(screen.getByRole("textbox"), "nina@tevee.example.com");
  await user.click(screen.getByRole("button", { name: props.locale === "en" ? "Save the new address" : "Enregistrer la nouvelle adresse" }));
  const status = await screen.findByRole("status");
  expect(status).toHaveFocus();
  return status;
}

describe("T199 — page Équipe, invitation expirée", () => {
  it("envoi réglé (FR) : « nouvelle invitation » et le bouton de sa carte ; aucun bouton dans le message", async () => {
    const status = await succeed(changed(), { teamMember: true });
    expect(status).toHaveTextContent("Adresse e-mail de Nina changée : c'est maintenant nina@tevee.example.com.");
    expect(status).toHaveTextContent("elle doit recevoir une nouvelle invitation pour se connecter.");
    expect(status).toHaveTextContent("Pour la lui envoyer, utilisez le bouton « Renvoyer l'invitation » de son compte, sur cette page.");
    expect(status).toHaveTextContent("Un e-mail d'information part à l'ancienne et à la nouvelle adresse.");
    expect(status).not.toHaveTextContent(/déconnectée|Nouveau mot de passe initial/);
    expect(screen.queryByRole("button", { name: /Renvoyer l'invitation/ })).toBeNull();
  });

  it("envoi réglé (EN)", async () => {
    const status = await succeed(changed(), { teamMember: true, locale: "en" });
    expect(status).toHaveTextContent("they need a new invitation to sign in.");
    expect(status).toHaveTextContent("To send it, use the “Send the invitation again” button on their account, on this page.");
    expect(status).not.toHaveTextContent(/signed out|New initial password/);
  });

  it("envoi d'e-mails non réglé : texte propre à l'équipe, sans « Nouveau mot de passe initial »", async () => {
    const status = await succeed(changed({ notices: "emailOff" }), { teamMember: true });
    expect(status).toHaveTextContent("aucune invitation ne peut partir. Une fois l'envoi d'e-mails réglé, utilisez le bouton « Renvoyer l'invitation » de son compte");
    expect(status).toHaveTextContent("Prévenez-la vous-même de sa nouvelle adresse.");
    expect(status).not.toHaveTextContent(/Nouveau mot de passe initial|e-mail d'information part/);
  });

  it("compte désactivé : le réactiver d'abord", async () => {
    const status = await succeed(changed({ active: false }), { teamMember: true });
    expect(status).toHaveTextContent("Le compte reste désactivé.");
    expect(status).toHaveTextContent("réactivez d'abord son compte (« Réactiver »)");
  });

  it("sans `teamMember` (fiche d'un client) : mêmes textes qu'avant T199", async () => {
    const status = await succeed(changed({ notices: "emailOff" }));
    expect(status).toHaveTextContent("Donnez-lui plutôt un mot de passe initial avec « Nouveau mot de passe initial »");
    expect(status).not.toHaveTextContent(/sur cette page/);
  });

  it("membre avec mot de passe ou invitation repartie : `teamMember` ne change rien", async () => {
    const withPassword = await succeed(changed({ needsInvitation: false }), { teamMember: true });
    expect(withPassword).toHaveTextContent("Cette personne a été déconnectée");
    expect(withPassword).not.toHaveTextContent(/sur cette page/);
    cleanup();
    const resent = await succeed(changed({ needsInvitation: false, invitation: { emailSending: true } }), { teamMember: true });
    expect(resent).toHaveTextContent("une nouvelle invitation part vers la nouvelle adresse");
    expect(resent).not.toHaveTextContent(/sur cette page/);
  });
});
