// @vitest-environment jsdom
// T201 — « Modifier l'adresse e-mail » : aides et messages justes dans les cas rares.
// - aide du formulaire pour un compte qui n'a pas encore de mot de passe (FR, EN) ;
// - compte ou client désactivé : « Nouveau mot de passe initial » et « Renvoyer
//   l'invitation » seulement avec « réactivez d'abord » ;
// - un seul « Renvoyer l'invitation » : celui de la fiche (le formulaire n'en ajoute plus) ;
// - commerçant jamais invité : ni « son invitation n'est plus valable », ni renvoi ;
// - invitation retenue : « Le compte reste désactivé » dit une fois, et « aussi » ne suit plus « a été préparée » ;
// - tous les autres cas : exactement les phrases d'avant T201 (copie figée ci-dessous).
// Aucune date dans ce fichier.
import "@testing-library/jest-dom/vitest";
import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { adminTranslator } from "@/i18n/admin";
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

import { ChangeEmailButton, emailChangeLines, type EmailChangeLine } from "./adresse-email";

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

/** `emailChangeLines` tel qu'il était sur `develop` avant T201 (référence figée). */
function linesBeforeT201(state: Changed, options: { team?: boolean } = {}): EmailChangeLine[] {
  const lines: EmailChangeLine[] = [];
  const sending = state.notices === "queued";
  const teamInvite = options.team === true && !state.own && state.needsInvitation;
  if (state.own) lines.push("admin.emailChange.ownSignedIn");
  else if (state.needsInvitation) lines.push("admin.emailChange.needsInvitation");
  else if (state.invitation) {
    const clientOff = state.clientDeactivated === true;
    const held = !state.active && clientOff ? "Both" : !state.active ? "Account" : clientOff ? "Client" : null;
    const goes = sending && state.invitation.emailSending && held === null;
    lines.push(goes ? "admin.emailChange.invitationResent" : "admin.emailChange.invitationPrepared");
    if (held !== null) lines.push(`admin.emailChange.invitationHeld${held}`);
  } else lines.push("admin.emailChange.signedOut");
  if (!state.active) lines.push("admin.emailChange.stillDeactivated");
  if (teamInvite && sending) lines.push(state.active ? "admin.emailChange.teamResendHint" : "admin.emailChange.teamResendAfterReactivation");
  if (sending) {
    lines.push(state.invitation ? "admin.emailChange.noticesQueuedOld" : "admin.emailChange.noticesQueued");
  } else if (state.invitation) {
    lines.push("admin.emailChange.invitationWaiting");
  } else if (teamInvite) {
    lines.push(state.active ? "admin.emailChange.teamNeedsInvitationEmailOff" : "admin.emailChange.teamNeedsInvitationEmailOffDeactivated");
  } else if (state.needsInvitation) {
    lines.push("admin.emailChange.needsInvitationEmailOff");
  } else {
    lines.push(state.own ? "admin.emailChange.noticesOff" : "admin.emailChange.noticesOffTell");
  }
  return lines;
}

/** Toutes les réponses possibles de l'action (et quelques impossibles : elles ne doivent pas changer non plus). */
function allStates(): Changed[] {
  const out: Changed[] = [];
  for (const own of [false, true])
    for (const active of [true, false])
      for (const clientDeactivated of [false, true])
        for (const notices of ["queued", "emailOff"] as const)
          for (const kind of ["password", "pending", "waiting", "expired", "never"] as const)
            out.push(
              changed({
                own,
                active,
                ...(clientDeactivated ? { clientDeactivated: true as const } : {}),
                notices,
                invitation: kind === "pending" ? { emailSending: true } : kind === "waiting" ? { emailSending: false } : null,
                needsInvitation: kind === "expired" || kind === "never",
                ...(kind === "never" ? { neverInvited: true as const } : {}),
              }),
            );
  return out;
}
const label = (s: Changed, team: boolean) =>
  JSON.stringify({ ...s, status: undefined, userId: undefined, name: undefined, email: undefined, team });
/** Cas que T201 change exprès : invitation à donner (fiche d'un client), invitation repartie mais retenue. */
const changedByT201 = (s: Changed, team: boolean) =>
  !s.own && ((s.needsInvitation && !team) || (!s.needsInvitation && s.invitation !== null && (!s.active || s.clientDeactivated === true)));

const fr = adminTranslator("fr");
const en = adminTranslator("en");
const textOf = (lines: EmailChangeLine[], locale: "fr" | "en") => lines.map((k) => (locale === "fr" ? fr(k) : en(k)));

describe("T201 — rien ne change hors des cas rares", () => {
  it("compte avec mot de passe, son propre compte, invitation qui repart, membre de l'équipe (T199) : mêmes phrases qu'avant T201", () => {
    let compared = 0;
    for (const s of allStates())
      for (const team of [false, true]) {
        // « jamais invité » n'existait pas avant T201 : pour l'équipe, il ne change rien (textes T199).
        const before = linesBeforeT201({ ...s, neverInvited: undefined }, { team });
        if (changedByT201(s, team)) continue;
        expect(emailChangeLines(s, { team }), label(s, team)).toEqual(before);
        compared += 1;
      }
    expect(compared).toBeGreaterThan(100);
  });

  it("compte actif avec mot de passe : textes exacts, FR et EN", () => {
    expect(textOf(emailChangeLines(changed()), "fr")).toEqual([
      "Cette personne a été déconnectée\u00a0: elle doit se reconnecter avec la nouvelle adresse. Son mot de passe ne change pas.",
      "Un e-mail d'information part à l'ancienne et à la nouvelle adresse.",
    ]);
    expect(textOf(emailChangeLines(changed({ notices: "emailOff" })), "en")).toEqual([
      "This person has been signed out: they must sign in again with the new address. Their password does not change.",
      "Email sending is not set up: no email was sent. Tell this person about their new address yourself.",
    ]);
  });
});

/** Textes exacts des phrases ajoutées ou changées par T201. */
const EXACT: Partial<Record<EmailChangeLine | "admin.emailChange.helpNoPassword", [string, string]>> = {
  "admin.emailChange.helpNoPassword": [
    "Cette personne n'a pas encore choisi de mot de passe. Si son invitation est encore valable, une nouvelle invitation sera préparée pour la nouvelle adresse et l'ancien lien ne marchera plus. Sinon, le message affiché après l'enregistrement vous dira comment lui permettre de se connecter.",
    "This person has not chosen a password yet. If their invitation is still valid, a new invitation will be prepared for the new address and the old link will stop working. Otherwise, the message shown after saving will tell you how to let them sign in.",
  ],
  "admin.emailChange.neverInvited": [
    "Cette personne n'a pas encore de mot de passe et n'a jamais reçu d'invitation\u00a0: elle ne peut pas encore se connecter.",
    "This person has no password yet and has never received an invitation: they cannot sign in yet.",
  ],
  "admin.emailChange.resendHint": [
    "Pour la lui envoyer, utilisez le bouton «\u00a0Renvoyer l'invitation\u00a0» de son compte, sur cette fiche.",
    "To send it, use the “Send the invitation again” button on their account, on this page.",
  ],
  "admin.emailChange.resendAfterReactivationAccount": [
    "Pour la lui envoyer, réactivez d'abord son compte («\u00a0Réactiver\u00a0»), puis utilisez le bouton «\u00a0Renvoyer l'invitation\u00a0» de son compte, sur cette fiche.",
    "To send it, first reactivate their account (“Reactivate”), then use the “Send the invitation again” button on their account, on this page.",
  ],
  "admin.emailChange.resendAfterReactivationClient": [
    "Pour la lui envoyer, réactivez d'abord le client («\u00a0Réactiver le client\u00a0»), puis utilisez le bouton «\u00a0Renvoyer l'invitation\u00a0» de son compte, sur cette fiche.",
    "To send it, first reactivate the client (“Reactivate client”), then use the “Send the invitation again” button on their account, on this page.",
  ],
  "admin.emailChange.resendAfterReactivationBoth": [
    "Pour la lui envoyer, réactivez d'abord le client («\u00a0Réactiver le client\u00a0») et son compte («\u00a0Réactiver\u00a0»), puis utilisez le bouton «\u00a0Renvoyer l'invitation\u00a0» de son compte, sur cette fiche.",
    "To send it, first reactivate the client (“Reactivate client”) and their account (“Reactivate”), then use the “Send the invitation again” button on their account, on this page.",
  ],
  "admin.emailChange.initialPasswordHint": [
    "Pour qu'elle puisse se connecter, donnez-lui un mot de passe initial avec «\u00a0Nouveau mot de passe initial\u00a0».",
    "To let them sign in, give them an initial password with “New initial password”.",
  ],
  "admin.emailChange.initialPasswordAfterReactivationAccount": [
    "Pour qu'elle puisse se connecter, réactivez d'abord son compte («\u00a0Réactiver\u00a0»), puis donnez-lui un mot de passe initial avec «\u00a0Nouveau mot de passe initial\u00a0».",
    "To let them sign in, first reactivate their account (“Reactivate”), then give them an initial password with “New initial password”.",
  ],
  "admin.emailChange.initialPasswordAfterReactivationClient": [
    "Pour qu'elle puisse se connecter, réactivez d'abord le client («\u00a0Réactiver le client\u00a0»), puis donnez-lui un mot de passe initial avec «\u00a0Nouveau mot de passe initial\u00a0».",
    "To let them sign in, first reactivate the client (“Reactivate client”), then give them an initial password with “New initial password”.",
  ],
  "admin.emailChange.initialPasswordAfterReactivationBoth": [
    "Pour qu'elle puisse se connecter, réactivez d'abord le client («\u00a0Réactiver le client\u00a0») et son compte («\u00a0Réactiver\u00a0»), puis donnez-lui un mot de passe initial avec «\u00a0Nouveau mot de passe initial\u00a0».",
    "To let them sign in, first reactivate the client (“Reactivate client”) and their account (“Reactivate”), then give them an initial password with “New initial password”.",
  ],
  "admin.emailChange.invitationHeldAccount": [
    "Le compte reste désactivé\u00a0: l'invitation ne partira que s'il est réactivé dans les 72\u00a0heures.",
    "The account stays deactivated: the invitation will only be sent if it is reactivated within 72 hours.",
  ],
  "admin.emailChange.invitationHeldBoth": [
    "Le compte reste désactivé, et le client aussi\u00a0: l'invitation ne partira que s'ils sont réactivés tous les deux dans les 72\u00a0heures.",
    "The account stays deactivated, and so does the client: the invitation will only be sent if both are reactivated within 72 hours.",
  ],
  "admin.emailChange.invitationWaitingHeld": [
    "L'envoi d'e-mails n'est pas réglé\u00a0: aucun e-mail n'est parti, et cette invitation attend aussi qu'il soit réglé dans ces 72\u00a0heures. Sinon, après la réactivation, donnez-lui un mot de passe initial avec «\u00a0Nouveau mot de passe initial\u00a0».",
    "Email sending is not set up: no email was sent, and this invitation is also waiting for sending to be set up within those 72 hours. Otherwise, after reactivation, give them an initial password with “New initial password”.",
  ],
  "admin.emailChange.noticesQueuedOldHeld": [
    "L'e-mail d'information à l'ancienne adresse, lui, part tout de suite.",
    "The information email to the old address, however, goes out right away.",
  ],
};

describe("T201 — textes exacts (FR et EN)", () => {
  it("chaque phrase ajoutée ou changée", () => {
    for (const [key, [textFr, textEn]] of Object.entries(EXACT) as [keyof typeof adminFr, [string, string]][]) {
      expect(adminFr[key], key).toBe(textFr);
      expect(adminEn[key], key).toBe(textEn);
    }
  });

  it("les phrases citent les vrais libellés des boutons de la fiche", () => {
    const quoted = (locale: "fr" | "en", key: keyof typeof adminFr) =>
      locale === "fr" ? `«\u00a0${adminFr[key]}\u00a0»` : `“${adminEn[key]}”`;
    for (const locale of ["fr", "en"] as const) {
      const dict = locale === "fr" ? adminFr : adminEn;
      for (const held of ["Account", "Client", "Both"] as const) {
        expect(dict[`admin.emailChange.resendAfterReactivation${held}`]).toContain(quoted(locale, "admin.invitation.resend"));
        expect(dict[`admin.emailChange.initialPasswordAfterReactivation${held}`]).toContain(quoted(locale, "admin.newPassword.button"));
        if (held !== "Client") expect(dict[`admin.emailChange.initialPasswordAfterReactivation${held}`]).toContain(quoted(locale, "admin.client.reactivateUser"));
        if (held !== "Account") expect(dict[`admin.emailChange.initialPasswordAfterReactivation${held}`]).toContain(quoted(locale, "admin.client.reactivate"));
      }
      expect(dict["admin.emailChange.resendHint"]).toContain(quoted(locale, "admin.invitation.resend"));
      expect(dict["admin.emailChange.initialPasswordHint"]).toContain(quoted(locale, "admin.newPassword.button"));
    }
  });
});

describe("T201 — fiche d'un client : messages des cas rares", () => {
  const expired = (over: Partial<Changed> = {}) => changed({ needsInvitation: true, ...over });
  const never = (over: Partial<Changed> = {}) => changed({ needsInvitation: true, neverInvited: true, ...over });
  const pending = (over: Partial<Changed> = {}) => changed({ invitation: { emailSending: true }, ...over });
  const off = { notices: "emailOff" } as const;
  const clientOff = { clientDeactivated: true } as const;
  const cases: [string, Changed, EmailChangeLine[]][] = [
    ["invitation expirée, envoi réglé", expired(), ["admin.emailChange.needsInvitation", "admin.emailChange.resendHint", "admin.emailChange.noticesQueued"]],
    ["invitation expirée, envoi pas réglé (inchangé)", expired(off), ["admin.emailChange.needsInvitation", "admin.emailChange.needsInvitationEmailOff"]],
    [
      "invitation expirée, compte désactivé, envoi réglé",
      expired({ active: false }),
      ["admin.emailChange.needsInvitation", "admin.emailChange.stillDeactivated", "admin.emailChange.resendAfterReactivationAccount", "admin.emailChange.noticesQueued"],
    ],
    [
      "invitation expirée, client désactivé, envoi réglé",
      expired(clientOff),
      ["admin.emailChange.needsInvitation", "admin.emailChange.resendAfterReactivationClient", "admin.emailChange.noticesQueued"],
    ],
    [
      "invitation expirée, compte et client désactivés, envoi réglé",
      expired({ active: false, ...clientOff }),
      ["admin.emailChange.needsInvitation", "admin.emailChange.stillDeactivated", "admin.emailChange.resendAfterReactivationBoth", "admin.emailChange.noticesQueued"],
    ],
    [
      "invitation expirée, compte désactivé, envoi pas réglé",
      expired({ active: false, ...off }),
      [
        "admin.emailChange.needsInvitation",
        "admin.emailChange.stillDeactivated",
        "admin.emailChange.noticesOffTell",
        "admin.emailChange.initialPasswordAfterReactivationAccount",
      ],
    ],
    [
      "invitation expirée, client désactivé, envoi pas réglé",
      expired({ ...clientOff, ...off }),
      ["admin.emailChange.needsInvitation", "admin.emailChange.noticesOffTell", "admin.emailChange.initialPasswordAfterReactivationClient"],
    ],
    ["jamais invité, envoi réglé", never(), ["admin.emailChange.neverInvited", "admin.emailChange.initialPasswordHint", "admin.emailChange.noticesQueued"]],
    ["jamais invité, envoi pas réglé", never(off), ["admin.emailChange.neverInvited", "admin.emailChange.noticesOffTell", "admin.emailChange.initialPasswordHint"]],
    [
      "jamais invité, compte désactivé, envoi réglé",
      never({ active: false }),
      [
        "admin.emailChange.neverInvited",
        "admin.emailChange.stillDeactivated",
        "admin.emailChange.initialPasswordAfterReactivationAccount",
        "admin.emailChange.noticesQueued",
      ],
    ],
    [
      "jamais invité, compte et client désactivés, envoi pas réglé",
      never({ active: false, ...clientOff, ...off }),
      ["admin.emailChange.neverInvited", "admin.emailChange.stillDeactivated", "admin.emailChange.noticesOffTell", "admin.emailChange.initialPasswordAfterReactivationBoth"],
    ],
    [
      "invitation retenue (compte désactivé), envoi réglé",
      pending({ active: false }),
      ["admin.emailChange.invitationPrepared", "admin.emailChange.invitationHeldAccount", "admin.emailChange.noticesQueuedOldHeld"],
    ],
    [
      "invitation retenue (client désactivé), envoi réglé",
      pending(clientOff),
      ["admin.emailChange.invitationPrepared", "admin.emailChange.invitationHeldClient", "admin.emailChange.noticesQueuedOldHeld"],
    ],
    [
      "invitation retenue (les deux), envoi pas réglé",
      changed({ invitation: { emailSending: false }, active: false, ...clientOff, ...off }),
      ["admin.emailChange.invitationPrepared", "admin.emailChange.invitationHeldBoth", "admin.emailChange.invitationWaitingHeld"],
    ],
    [
      "invitation qui repart (inchangé)",
      pending(),
      ["admin.emailChange.invitationResent", "admin.emailChange.noticesQueuedOld"],
    ],
  ];
  it.each(cases)("%s", (_label, state, expected) => {
    expect(emailChangeLines(state)).toEqual(expected);
  });

  it("textes complets, FR et EN : jamais invité, et invitation retenue par un compte désactivé", () => {
    expect(textOf(emailChangeLines(never()), "fr")).toEqual([
      "Cette personne n'a pas encore de mot de passe et n'a jamais reçu d'invitation\u00a0: elle ne peut pas encore se connecter.",
      "Pour qu'elle puisse se connecter, donnez-lui un mot de passe initial avec «\u00a0Nouveau mot de passe initial\u00a0».",
      "Un e-mail d'information part à l'ancienne et à la nouvelle adresse.",
    ]);
    expect(textOf(emailChangeLines(never()), "en")).toEqual([
      "This person has no password yet and has never received an invitation: they cannot sign in yet.",
      "To let them sign in, give them an initial password with “New initial password”.",
      "An information email goes to the old and the new address.",
    ]);
    expect(textOf(emailChangeLines(pending({ active: false })), "fr")).toEqual([
      "Elle n'avait pas encore accepté son invitation\u00a0: une nouvelle invitation a été préparée pour la nouvelle adresse, l'ancien lien ne marche plus.",
      "Le compte reste désactivé\u00a0: l'invitation ne partira que s'il est réactivé dans les 72\u00a0heures.",
      "L'e-mail d'information à l'ancienne adresse, lui, part tout de suite.",
    ]);
    expect(textOf(emailChangeLines(pending({ active: false })), "en")).toEqual([
      "They had not accepted their invitation yet: a new invitation has been prepared for the new address, the old link no longer works.",
      "The account stays deactivated: the invitation will only be sent if it is reactivated within 72 hours.",
      "The information email to the old address, however, goes out right away.",
    ]);
  });

  it("toutes les combinaisons : désactivé → chaque bouton conseillé l'est « d'abord réactiver » ; jamais invité → jamais « plus valable » ni « Renvoyer » ; « désactivé » dit une fois", () => {
    for (const s of allStates()) {
      // Son propre compte, ou état impossible (l'invitation et les informations suivent le même réglage).
      if (s.own || (s.invitation !== null && s.invitation.emailSending !== (s.notices === "queued"))) continue;
      const held = !s.active || s.clientDeactivated === true;
      for (const locale of ["fr", "en"] as const) {
        const lines = textOf(emailChangeLines(s), locale);
        const name = `${label(s, false)} ${locale}`;
        const buttons = locale === "fr" ? ["Nouveau mot de passe initial", "Renvoyer l'invitation"] : ["New initial password", "Send the invitation again"];
        const first = locale === "fr" ? /réactivez d'abord|après la réactivation/ : /first reactivate|after reactivation/;
        for (const line of lines)
          if (held && buttons.some((b) => line.includes(b))) expect(line, name).toMatch(first);
        const text = lines.join(" ");
        if (s.neverInvited) {
          expect(text, name).not.toMatch(/plus valable|no longer valid|Renvoyer l'invitation|Send the invitation again/);
          expect(text, name).toMatch(locale === "fr" ? /jamais reçu d'invitation/ : /never received an invitation/);
        }
        // « Le compte reste désactivé » : une seule fois, et seulement s'il l'est.
        const stays = text.split(locale === "fr" ? "Le compte reste désactivé" : "The account stays deactivated").length - 1;
        expect(stays, name).toBe(s.active ? 0 : 1);
        // « aussi / also » ne suit jamais une invitation seulement préparée.
        if (text.includes(locale === "fr" ? "a été préparée" : "has been prepared")) expect(text, name).not.toMatch(/part aussi|also goes/);
      }
    }
  });

  it("membre de l'équipe Tevee jamais invité : textes T199 inchangés (le conseil de la fiche ne s'applique pas)", () => {
    const s = never();
    expect(emailChangeLines(s, { team: true })).toEqual(linesBeforeT201({ ...s, neverInvited: undefined }, { team: true }));
    expect(emailChangeLines(s, { team: true })).toEqual(["admin.emailChange.needsInvitation", "admin.emailChange.teamResendHint", "admin.emailChange.noticesQueued"]);
  });
});

async function openForm(name: RegExp) {
  const user = userEvent.setup();
  await user.click(screen.getByRole("button", { name }));
  return user;
}

describe("T201 — formulaire : aide selon le mot de passe", () => {
  it("compte sans mot de passe : aide propre à ce cas (FR), jamais « Son mot de passe ne change pas »", async () => {
    render(<ChangeEmailButton user={USER} hasPassword={false} />);
    await openForm(/Modifier l'adresse e-mail/);
    const input = screen.getByLabelText("Nouvelle adresse e-mail");
    expect(input).toHaveAccessibleDescription(EXACT["admin.emailChange.helpNoPassword"]![0]);
    expect(input).not.toHaveAccessibleDescription(/mot de passe ne change pas/);
  });

  it("compte sans mot de passe, en anglais", async () => {
    render(<ChangeEmailButton user={USER} hasPassword={false} locale="en" />);
    await openForm(/Change email address/);
    expect(screen.getByLabelText("New email address")).toHaveAccessibleDescription(EXACT["admin.emailChange.helpNoPassword"]![1]);
  });

  it("compte avec mot de passe (par défaut, ou dit) : aide d'avant, FR et EN ; son propre compte : la sienne", async () => {
    for (const props of [{}, { hasPassword: true }]) {
      render(<ChangeEmailButton user={USER} {...props} />);
      await openForm(/Modifier l'adresse e-mail/);
      expect(screen.getByLabelText("Nouvelle adresse e-mail")).toHaveAccessibleDescription(
        "La personne sera déconnectée et devra se reconnecter avec la nouvelle adresse. Son mot de passe ne change pas.",
      );
      cleanup();
    }
    render(<ChangeEmailButton user={USER} locale="en" />);
    await openForm(/Change email address/);
    expect(screen.getByLabelText("New email address")).toHaveAccessibleDescription(
      "This person will be signed out and will have to sign in again with the new address. Their password does not change.",
    );
    cleanup();
    render(<ChangeEmailButton own user={USER} hasPassword={false} />);
    await openForm(/Modifier l'adresse e-mail/);
    expect(screen.getByLabelText("Nouvelle adresse e-mail")).toHaveAccessibleDescription(/^Vous restez connecté ici/);
  });
});

describe("T201 — formulaire : aucun second « Renvoyer l'invitation », message à jour à chaque changement", () => {
  async function submit(user: ReturnType<typeof userEvent.setup>, email: string) {
    await user.type(screen.getByLabelText("Nouvelle adresse e-mail"), email);
    await user.click(screen.getByRole("button", { name: "Enregistrer la nouvelle adresse" }));
    return screen.findByRole("status");
  }

  it("invitation expirée (envoi réglé, tout actif) : le message renvoie au bouton de la fiche, le formulaire n'en montre aucun", async () => {
    actions.change.mockResolvedValue(changed({ needsInvitation: true }));
    render(<ChangeEmailButton user={USER} hasPassword={false} />);
    const user = await openForm(/Modifier l'adresse e-mail/);
    const status = await submit(user, "a@example.com");
    expect(status).toHaveTextContent("Pour la lui envoyer, utilisez le bouton « Renvoyer l'invitation » de son compte, sur cette fiche.");
    expect(screen.queryByRole("button", { name: /Renvoyer l'invitation/ })).toBeNull();
    expect(document.querySelector('[data-testid="renvoyer-apres-changement"]')).toBeNull();
    expect(actions.resend).not.toHaveBeenCalled();
  });

  it("deux changements de suite dans la même page : le second message remplace le premier (rien de l'ancien ne reste)", async () => {
    actions.change.mockResolvedValueOnce(changed({ needsInvitation: true, email: "premiere@example.com" }));
    actions.change.mockResolvedValueOnce(changed({ needsInvitation: true, neverInvited: true, email: "seconde@example.com" }));
    render(<ChangeEmailButton user={USER} hasPassword={false} />);
    let user = await openForm(/Modifier l'adresse e-mail/);
    const first = await submit(user, "premiere@example.com");
    expect(first).toHaveTextContent("c'est maintenant premiere@example.com.");
    expect(first).toHaveTextContent("son invitation n'est plus valable");
    user = await openForm(/Modifier l'adresse e-mail/);
    const second = await submit(user, "seconde@example.com");
    expect(second).toHaveTextContent("c'est maintenant seconde@example.com.");
    expect(second).toHaveTextContent("n'a jamais reçu d'invitation");
    expect(second).not.toHaveTextContent("plus valable");
    expect(screen.getAllByRole("status")).toHaveLength(1);
    expect(screen.queryByRole("button", { name: /Renvoyer l'invitation/ })).toBeNull();
  });
});
