// E-mail d'information « l'adresse de votre compte a changé » (T151a) :
// français ou anglais (langue du compte), texte simple + HTML aux couleurs
// Tevee. AUCUN lien (ni connexion, ni réinitialisation) et aucun mot de passe :
// il n'y a rien à cliquer, donc rien à piéger. L'e-mail envoyé à l'ancienne
// adresse ne donne pas la nouvelle (l'ancienne était peut-être celle d'une
// autre personne, saisie par erreur).
import type { Locale } from "@/i18n";

export interface EmailChangeEmailInput {
  locale: Locale;
  /** « old » : envoyé à l'ancienne adresse ; « new » : à la nouvelle (`email`). */
  kind: "old" | "new";
  name: string;
  /** Adresse du destinataire (affichée seulement dans l'e-mail à la nouvelle adresse). */
  email: string;
  /**
   * Le compte a un mot de passe (vrai par défaut). Faux : invité qui ne l'a pas
   * encore choisi, l'e-mail ne parle pas de mot de passe (T151a, tour 2).
   */
  hasPassword?: boolean;
}

const COLORS = { ink: "#0D060B", plum: "#23131E", cream: "#FBF4E8", background: "#F8F3F5" } as const;

const TEXTS = {
  fr: {
    subject: "L'adresse e-mail de votre compte Tevee Screens a changé",
    hello: (name: string) => `Bonjour ${name},`,
    old: "L'équipe Tevee a remplacé l'adresse e-mail de votre compte Tevee Screens. Cette adresse-ci ne sert plus pour vous connecter.",
    new: (email: string) =>
      `L'équipe Tevee a enregistré cette adresse (${email}) pour votre compte Tevee Screens\u00a0: c'est désormais avec elle que vous vous connectez.`,
    // T151b : compte sans mot de passe et sans invitation encore valable (expirée).
    newNoPassword: (email: string) =>
      `L'équipe Tevee a enregistré cette adresse (${email}) pour votre compte Tevee Screens. Votre compte n'est pas encore activé\u00a0: pour vous connecter, il vous faut une nouvelle invitation de l'équipe Tevee.`,
    password: "Le mot de passe du compte ne change pas.",
    contact: "Si vous n'êtes pas au courant de ce changement, contactez l'équipe Tevee.",
    signature: "L'équipe Tevee",
  },
  en: {
    subject: "The email address of your Tevee Screens account has changed",
    hello: (name: string) => `Hello ${name},`,
    old: "The Tevee team has replaced the email address of your Tevee Screens account. This address is no longer used to sign in.",
    new: (email: string) =>
      `The Tevee team has saved this address (${email}) for your Tevee Screens account: from now on, you sign in with it.`,
    newNoPassword: (email: string) =>
      `The Tevee team has saved this address (${email}) for your Tevee Screens account. Your account is not activated yet: to sign in, you need a new invitation from the Tevee team.`,
    password: "Your password has not changed.",
    contact: "If you weren't expecting this change, contact the Tevee team.",
    signature: "The Tevee team",
  },
} as const;

const escapeHtml = (text: string) =>
  text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");

/** Retours à la ligne et caractères de contrôle (C0 et C1) d'un nom saisi : retirés (en-tête et texte propres). */
const oneLine = (text: string) => text.replace(/[\u0000-\u001f\u007f-\u009f]+/g, " ").trim();

export function buildEmailChangeEmail(input: EmailChangeEmailInput): { subject: string; text: string; html: string } {
  const t = TEXTS[input.locale];
  const name = oneLine(input.name);
  // Sans mot de passe, l'information « nouvelle adresse » ne part que si aucune
  // invitation n'y repart (T151a) : « c'est avec elle que vous vous connectez »
  // serait faux, la personne doit d'abord recevoir une nouvelle invitation (T151b).
  const hasPassword = input.hasPassword !== false;
  const main = input.kind === "old" ? t.old : hasPassword ? t.new(oneLine(input.email)) : t.newNoPassword(oneLine(input.email));
  // Sans mot de passe : pas de ligne sur le mot de passe.
  const text = [t.hello(name), "", main, "", ...(hasPassword ? [t.password, ""] : []), t.contact, "", t.signature, ""].join("\n");
  const h = escapeHtml;
  const passwordHtml = hasPassword ? `<p style="margin:0 0 16px;">${h(t.password)}</p>\n` : "";
  const html = `<!doctype html>
<html lang="${input.locale}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>${h(t.subject)}</title></head>
<body style="margin:0;padding:0;background:${COLORS.background};font-family:'Albert Sans',Arial,sans-serif;color:${COLORS.ink};">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:${COLORS.background};padding:24px 0;"><tr><td align="center">
<table role="presentation" width="560" cellpadding="0" cellspacing="0" style="max-width:560px;width:100%;background:${COLORS.cream};border-radius:12px;overflow:hidden;">
<tr><td style="background:${COLORS.ink};color:${COLORS.cream};padding:20px 28px;font-size:20px;font-weight:700;">Tevee Screens</td></tr>
<tr><td style="padding:28px;font-size:16px;line-height:1.5;color:${COLORS.plum};">
<p style="margin:0 0 16px;">${h(t.hello(name))}</p>
<p style="margin:0 0 16px;">${h(main)}</p>
${passwordHtml}<p style="margin:0 0 16px;font-size:14px;">${h(t.contact)}</p>
<p style="margin:0;">${h(t.signature)}</p>
</td></tr></table></td></tr></table>
</body></html>
`;
  return { subject: t.subject, text, html };
}
