// @vitest-environment jsdom
// T151b — formulaire « Modifier l'adresse e-mail » dans le navigateur (actions
// simulées) : vrais <label>, champ du mot de passe actuel seulement pour son
// propre compte, refus relié au champ (aria-describedby) et focus sur le
// message après l'envoi (T79b), jamais deux envois, message de réussite selon
// le cas (invitation repartie ou à renvoyer, envoi d'e-mails réglé ou non),
// renvoi au bouton « Renvoyer l'invitation » de la fiche (T201 : plus de second
// bouton dans le formulaire), FR + EN.
import "@testing-library/jest-dom/vitest";
import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
// `toHaveTextContent` ramène l'espace insécable à une espace ordinaire ; le nom accessible la retire
// (« Modifier l'adresse e-mail: Camille »).
import { adminTranslator } from "@/i18n/admin";
import type { EmailChangeFormState } from "../gestion-actions";

const actions = vi.hoisted(() => ({
  change: vi.fn<(prev: unknown, data: FormData) => Promise<unknown>>(),
  resend: vi.fn<(prev: unknown, data: FormData) => Promise<unknown>>(),
}));
vi.mock("../gestion-actions", () => ({
  modifierAdresseEmail: (prev: unknown, data: FormData) => actions.change(prev, data),
  renvoyerInvitation: (prev: unknown, data: FormData) => actions.resend(prev, data),
}));

import { ChangeEmailButton, emailChangeLines } from "./adresse-email";

type Changed = Extract<EmailChangeFormState, { status: "changed" }>;
const USER = { id: "u-1", name: "Camille" };
const changed = (over: Partial<Changed> = {}): Changed => ({
  status: "changed",
  userId: USER.id,
  name: "Camille",
  email: "camille@example.com",
  active: true,
  own: false,
  invitation: null,
  needsInvitation: false,
  notices: "queued",
  ...over,
});

beforeEach(() => {
  actions.change.mockReset();
  actions.resend.mockReset();
});
afterEach(() => cleanup());

async function openForm(user = userEvent.setup()) {
  await user.click(screen.getByRole("button", { name: /Modifier l'adresse e-mail/ }));
  return user;
}

describe("T151b — formulaire", () => {
  it("fermé au départ ; le bouton l'ouvre (aria-expanded) ; vrais <label> ; pas de mot de passe pour le compte d'un autre", async () => {
    render(<ChangeEmailButton user={USER} />);
    const toggle = screen.getByRole("button", { name: "Modifier l'adresse e-mail: Camille" });
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByRole("form")).toBeNull();
    await openForm();
    expect(toggle).toHaveAttribute("aria-expanded", "true");
    const formEl = screen.getByRole("form", { name: "Nouvelle adresse e-mail pour Camille" });
    expect(toggle).toHaveAttribute("aria-controls", formEl.id);
    const input = within(formEl).getByLabelText("Nouvelle adresse e-mail");
    expect(input).toHaveAttribute("type", "email");
    expect(input).toHaveAttribute("name", "email");
    expect(input).toHaveAccessibleDescription(/La personne sera déconnectée/);
    expect(within(formEl).queryByLabelText("Votre mot de passe actuel")).toBeNull();
    expect(formEl.querySelector('input[type="hidden"][name="userId"]')).toHaveValue(USER.id);
    // Seul l'identifiant du compte est caché : aucun client, aucun rôle, aucune « propriété » envoyée.
    expect([...formEl.querySelectorAll('input[type="hidden"]')].map((i) => i.getAttribute("name"))).toEqual(["userId"]);
    // Zones cliquables d'au moins 44 px (classes communes des pages admin).
    for (const b of within(formEl).getAllByRole("button")) expect(b.className).toMatch(/min-h-1[12]/);
    expect(input.className).toContain("min-h-11");
    // « Annuler » referme et rend le focus au bouton.
    await userEvent.setup().click(within(formEl).getByRole("button", { name: "Annuler" }));
    expect(screen.queryByRole("form")).toBeNull();
    expect(toggle).toHaveFocus();
  });

  it("son propre compte : champ « Votre mot de passe actuel » (password, current-password), envoyé à l'action", async () => {
    actions.change.mockResolvedValue(changed({ own: true, name: "Admin" }));
    render(<ChangeEmailButton own user={USER} />);
    const user = await openForm();
    const password = screen.getByLabelText("Votre mot de passe actuel");
    expect(password).toHaveAttribute("type", "password");
    expect(password).toHaveAttribute("autocomplete", "current-password");
    expect(password).toHaveAttribute("name", "motDePasseActuel");
    expect(screen.getByLabelText("Nouvelle adresse e-mail")).toHaveAccessibleDescription(/Vous restez connecté ici/);
    await user.type(screen.getByLabelText("Nouvelle adresse e-mail"), "moi@example.com");
    await user.type(password, "mon-mot-de-passe");
    await user.click(screen.getByRole("button", { name: "Enregistrer la nouvelle adresse" }));
    await waitFor(() => expect(actions.change).toHaveBeenCalledTimes(1));
    const sent = actions.change.mock.calls[0]![1];
    expect(Object.fromEntries(sent.entries())).toEqual({ userId: USER.id, email: "moi@example.com", motDePasseActuel: "mon-mot-de-passe" });
    const status = await screen.findByRole("status");
    expect(status).toHaveFocus();
    expect(status).toHaveTextContent("Votre adresse e-mail est maintenant camille@example.com.");
    expect(status).toHaveTextContent("Vous restez connecté ici");
  });

  it("refus sur l'adresse : message relié au champ (aria-describedby, aria-invalid), il prend le focus, la saisie reste", async () => {
    actions.change.mockResolvedValue({ status: "error", message: "Cette adresse e-mail est déjà utilisée par un autre compte.", field: "email" });
    render(<ChangeEmailButton user={USER} />);
    const user = await openForm();
    const input = screen.getByLabelText("Nouvelle adresse e-mail");
    await user.type(input, "PRISE@example.com");
    await user.click(screen.getByRole("button", { name: "Enregistrer la nouvelle adresse" }));
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("Cette adresse e-mail est déjà utilisée par un autre compte.");
    expect(alert).toHaveFocus();
    expect(input).toHaveAttribute("aria-invalid", "true");
    expect(input.getAttribute("aria-describedby")?.split(" ")).toContain(alert.id);
    expect(input).toHaveValue("PRISE@example.com");
  });

  it("refus sur le mot de passe : relié au champ du mot de passe, pas à celui de l'adresse", async () => {
    actions.change.mockResolvedValue({ status: "error", message: "Ce n'est pas votre mot de passe actuel.", field: "password" });
    render(<ChangeEmailButton own user={USER} />);
    const user = await openForm();
    await user.type(screen.getByLabelText("Nouvelle adresse e-mail"), "moi@example.com");
    await user.type(screen.getByLabelText("Votre mot de passe actuel"), "faux");
    await user.click(screen.getByRole("button", { name: "Enregistrer la nouvelle adresse" }));
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveFocus();
    expect(screen.getByLabelText("Votre mot de passe actuel")).toHaveAttribute("aria-describedby", alert.id);
    expect(screen.getByLabelText("Votre mot de passe actuel")).toHaveAttribute("aria-invalid", "true");
    expect(screen.getByLabelText("Nouvelle adresse e-mail")).not.toHaveAttribute("aria-invalid");
  });

  it("pas de double envoi : bouton désactivé pendant l'envoi, un seul appel même avec Entrée répétée", async () => {
    let finish: (value: unknown) => void = () => undefined;
    actions.change.mockImplementation(() => new Promise((resolve) => (finish = resolve)));
    render(<ChangeEmailButton user={USER} />);
    const user = await openForm();
    await user.type(screen.getByLabelText("Nouvelle adresse e-mail"), "camille@example.com");
    await user.click(screen.getByRole("button", { name: "Enregistrer la nouvelle adresse" }));
    const pendingButton = await screen.findByRole("button", { name: "Enregistrement…" });
    expect(pendingButton).toBeDisabled();
    await user.type(screen.getByLabelText("Nouvelle adresse e-mail"), "{Enter}");
    await user.click(pendingButton);
    expect(actions.change).toHaveBeenCalledTimes(1);
    await act(async () => finish(changed()));
    expect(await screen.findByRole("status")).toHaveFocus();
    expect(screen.queryByRole("form")).toBeNull();
  });
});

describe("T151b — message de réussite", () => {
  async function succeed(result: Changed, props: { locale?: "fr" | "en" } = {}) {
    actions.change.mockResolvedValue(result);
    render(<ChangeEmailButton user={USER} {...props} />);
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: props.locale === "en" ? /Change email address/ : /Modifier l'adresse e-mail/ }));
    await user.type(screen.getByRole("textbox"), "camille@example.com");
    await user.click(screen.getByRole("button", { name: props.locale === "en" ? "Save the new address" : "Enregistrer la nouvelle adresse" }));
    const status = await screen.findByRole("status");
    expect(status).toHaveFocus();
    return { status, user };
  }

  it("compte avec mot de passe, envoi réglé : nouvelle adresse, personne déconnectée, deux e-mails d'information", async () => {
    const { status } = await succeed(changed());
    expect(status).toHaveTextContent("Adresse e-mail de Camille changée : c'est maintenant camille@example.com.");
    expect(status).toHaveTextContent("Cette personne a été déconnectée : elle doit se reconnecter avec la nouvelle adresse.");
    expect(status).toHaveTextContent("Un e-mail d'information part à l'ancienne et à la nouvelle adresse.");
    expect(screen.queryByRole("button", { name: /Renvoyer l'invitation/ })).toBeNull();
  });

  it("envoi d'e-mails pas réglé : ne prétend pas qu'un e-mail est parti", async () => {
    const { status } = await succeed(changed({ notices: "emailOff" }));
    expect(status).not.toHaveTextContent(/e-mail d'information part/);
    expect(status).toHaveTextContent("aucun e-mail n'est parti. Prévenez vous-même la personne de sa nouvelle adresse.");
  });

  it("compte désactivé : le message dit qu'il le reste", async () => {
    const { status } = await succeed(changed({ active: false }));
    expect(status).toHaveTextContent("Le compte reste désactivé.");
  });

  it("invitation en attente : elle repart vers la nouvelle adresse ; sans envoi réglé, elle attend (mot de passe initial proposé)", async () => {
    const { status } = await succeed(changed({ invitation: { emailSending: true } }));
    expect(status).toHaveTextContent("une nouvelle invitation part vers la nouvelle adresse, l'ancien lien ne marche plus.");
    expect(status).toHaveTextContent("Un e-mail d'information part aussi à l'ancienne adresse.");
    expect(status).not.toHaveTextContent("a été déconnectée");
    cleanup();
    const off = await succeed(changed({ invitation: { emailSending: false }, notices: "emailOff" }));
    expect(off.status).toHaveTextContent("une nouvelle invitation a été préparée pour la nouvelle adresse, l'ancien lien ne marche plus.");
    expect(off.status).not.toHaveTextContent("invitation part vers");
    expect(off.status).toHaveTextContent("aucun e-mail n'est parti, et cette invitation attend et ne partira que s'il est réglé dans les 72 heures.");
    expect(off.status).toHaveTextContent("« Nouveau mot de passe initial »");
    expect(off.status).not.toHaveTextContent(/e-mail d'information part/);
  });

  it("invitation expirée : « il faut une nouvelle invitation », et le message renvoie au bouton « Renvoyer l'invitation » de la fiche (T201 : aucun second bouton ici)", async () => {
    const { status } = await succeed(changed({ needsInvitation: true }));
    expect(status).toHaveTextContent("son invitation n'est plus valable : elle doit recevoir une nouvelle invitation pour se connecter.");
    expect(status).toHaveTextContent("Pour la lui envoyer, utilisez le bouton « Renvoyer l'invitation » de son compte, sur cette fiche.");
    expect(screen.queryByRole("button", { name: /Renvoyer l'invitation/ })).toBeNull();
    expect(actions.resend).not.toHaveBeenCalled();
  });

  it("invitation expirée, envoi pas réglé (ou client désactivé) : pas de bouton de renvoi, mot de passe initial proposé", async () => {
    const { status } = await succeed(changed({ needsInvitation: true, notices: "emailOff" }));
    expect(status).toHaveTextContent("aucune invitation ne peut partir. Donnez-lui plutôt un mot de passe initial");
    expect(screen.queryByRole("button", { name: /Renvoyer l'invitation/ })).toBeNull();
    cleanup();
    await succeed(changed({ needsInvitation: true }));
    expect(screen.queryByRole("button", { name: /Renvoyer l'invitation/ })).toBeNull();
  });

  it("en anglais", async () => {
    const { status } = await succeed(changed({ needsInvitation: true }), { locale: "en" });
    expect(status).toHaveTextContent("Email address of Camille changed: it is now camille@example.com.");
    expect(status).toHaveTextContent("they need a new invitation to sign in.");
    expect(status).toHaveTextContent("To send it, use the “Send the invitation again” button on their account, on this page.");
    expect(status).toHaveTextContent("An information email goes to the old and the new address.");
    expect(screen.queryByRole("button", { name: /Send the invitation again/ })).toBeNull();
  });

  it("rouvrir le formulaire cache l'ancien message", async () => {
    const { user } = await succeed(changed());
    await user.click(screen.getByRole("button", { name: /Modifier l'adresse e-mail/ }));
    expect(screen.queryByRole("status")).toBeNull();
    await user.click(screen.getByRole("button", { name: "Annuler" }));
    expect(screen.queryByRole("status")).toBeNull();
  });
});

describe("T151b — phrases du message (toutes les combinaisons)", () => {
  // T201 : la mention « pas réglé », comptée dans chaque message ; chaque phrase qui la porte commence par elle.
  const EMAIL_OFF_SENTENCE = { fr: "L'envoi d'e-mails n'est pas réglé", en: "Email sending is not set up" } as const;

  it("chaque phrase « envoi pas réglé » commence par la même mention (FR et EN)", () => {
    const keys = [
      "admin.emailChange.noticesOff",
      "admin.emailChange.noticesOffTell",
      "admin.emailChange.invitationWaiting",
      "admin.emailChange.invitationWaitingHeld",
      "admin.emailChange.needsInvitationEmailOff",
      "admin.emailChange.teamNeedsInvitationEmailOff",
      "admin.emailChange.teamNeedsInvitationEmailOffDeactivated",
    ] as const;
    for (const locale of ["fr", "en"] as const) {
      const t = adminTranslator(locale);
      for (const key of keys) expect(t(key).startsWith(EMAIL_OFF_SENTENCE[locale]), `${key} ${locale}`).toBe(true);
    }
  });

  it("jamais « e-mail d'information part » sans envoi réglé ; jamais « déconnectée » pour un invité ; une seule phrase principale", () => {
    for (const own of [false, true])
      for (const active of [false, true])
        for (const notices of ["queued", "emailOff"] as const)
          for (const kind of ["password", "pending", "expired"] as const)
            for (const emailSending of [true, false]) {
              if (own && kind !== "password") continue;
              if (kind !== "pending" && !emailSending) continue;
              const lines = emailChangeLines(
                changed({
                  own,
                  active,
                  notices,
                  invitation: kind === "pending" ? { emailSending } : null,
                  needsInvitation: kind === "expired",
                }),
              );
              const label = JSON.stringify({ own, active, notices, kind, emailSending });
              if (notices === "emailOff") expect(lines.filter((l) => l.startsWith("admin.emailChange.noticesQueued")), label).toEqual([]);
              else expect(lines.filter((l) => l.startsWith("admin.emailChange.noticesOff")), label).toEqual([]);
              // « Une nouvelle invitation part » seulement si elle part vraiment.
              if (notices === "emailOff" || !emailSending) expect(lines, label).not.toContain("admin.emailChange.invitationResent");
              const main = lines.filter((l) =>
                ["ownSignedIn", "needsInvitation", "invitationResent", "invitationPrepared", "signedOut"].some((k) => l === `admin.emailChange.${k}`),
              );
              expect(main, label).toHaveLength(1);
              if (kind !== "password") expect(lines, label).not.toContain("admin.emailChange.signedOut");
              // T201 : invitation retenue, sa phrase dit déjà « Le compte reste désactivé ».
              expect(lines.includes("admin.emailChange.stillDeactivated"), label).toBe(!active && kind !== "pending");
              if (!active && kind === "pending") expect(lines, label).toContain("admin.emailChange.invitationHeldAccount");
              // Envoi pas réglé : dit une seule fois, en français comme en anglais.
              for (const locale of ["fr", "en"] as const) {
                const t = adminTranslator(locale);
                const said = lines.map((k) => t(k)).join(" ").split(EMAIL_OFF_SENTENCE[locale]).length - 1;
                expect(said, `${label} ${locale}`).toBe(notices === "emailOff" ? 1 : 0);
              }
            }
  });
});

describe("T151b — invitation retenue par un compte ou un client désactivé", () => {
  it("« part / goes » seulement si compte et client sont actifs ; sinon « préparée » et ce qui la retient, une seule fois", () => {
    const fr = adminTranslator("fr");
    for (const active of [true, false])
      for (const clientActive of [true, false])
        for (const notices of ["queued", "emailOff"] as const) {
          const lines = emailChangeLines(
            changed({ active, notices, invitation: { emailSending: notices === "queued" }, ...(clientActive ? {} : { clientDeactivated: true as const }) }),
          );
          const label = JSON.stringify({ active, clientActive, notices });
          const goes = notices === "queued" && active && clientActive;
          expect(lines.includes("admin.emailChange.invitationResent"), label).toBe(goes);
          expect(lines.includes("admin.emailChange.invitationPrepared"), label).toBe(!goes);
          const held = lines.filter((l) => l.startsWith("admin.emailChange.invitationHeld"));
          const expected = !active && !clientActive ? "Both" : !active ? "Account" : !clientActive ? "Client" : null;
          expect(held, label).toEqual(expected === null ? [] : [`admin.emailChange.invitationHeld${expected}`]);
          expect(lines.map((k) => fr(k)).join(" "), label).toMatch(goes ? /part vers/ : /^(?!.*part vers)/);
        }
    expect(fr("admin.emailChange.invitationHeldClient")).toBe("Elle ne partira que si le client est réactivé dans les 72\u00a0heures.");
    // T201 : la phrase dit aussi que le compte reste désactivé (plus de seconde phrase).
    expect(adminTranslator("en")("admin.emailChange.invitationHeldAccount")).toBe(
      "The account stays deactivated: the invitation will only be sent if it is reactivated within 72 hours.",
    );
  });
});
