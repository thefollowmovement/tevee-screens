// E-mail d'invitation d'un commerçant (T107a) ou d'un membre de l'équipe Tevee
// (T152a, sans nom de commerce) : français ou anglais (langue du compte), texte
// simple + HTML aux couleurs Tevee. Jamais de jargon Xibo.
// Le lien n'est écrit que dans l'e-mail, jamais dans un journal.
import type { Locale } from "@/i18n";

export interface InvitationEmailInput {
  locale: Locale;
  name: string;
  /** Commerce du compte invité ; nul : membre de l'équipe Tevee (T152a). */
  clientName: string | null;
  link: string;
}

const COLORS = { ink: "#0D060B", plum: "#23131E", pink: "#FF488B", cream: "#FBF4E8", background: "#F8F3F5" } as const;

const TEXTS = {
  fr: {
    subject: "Votre accès à Tevee Screens",
    hello: (name: string) => `Bonjour ${name},`,
    intro: (client: string) =>
      `L'équipe Tevee vous a créé un compte pour gérer les écrans de ${client}\u00a0: vos photos et vidéos, ce qui passe à l'écran et quand.`,
    action: "Pour commencer, choisissez votre mot de passe\u00a0:",
    button: "Choisir mon mot de passe",
    validity: "Ce lien est valable 72\u00a0heures et ne sert qu'une fois. Passé ce délai, demandez un nouveau lien à l'équipe Tevee.",
    ignore: "Si vous n'attendiez pas cet e-mail, ignorez-le\u00a0: aucun compte ne sera utilisable sans ce lien.",
    signature: "L'équipe Tevee",
  },
  en: {
    subject: "Your Tevee Screens access",
    hello: (name: string) => `Hello ${name},`,
    intro: (client: string) =>
      `The Tevee team has created an account for you to manage the screens of ${client}: your photos and videos, what plays on screen and when.`,
    action: "To get started, choose your password:",
    button: "Choose my password",
    validity: "This link is valid for 72 hours and works only once. After that, ask the Tevee team for a new link.",
    ignore: "If you were not expecting this email, you can ignore it: the account cannot be used without this link.",
    signature: "The Tevee team",
  },
} as const;

/** Membre de l'équipe Tevee (T152a) : accès à l'administration, aucun commerce nommé. */
const TEAM_TEXTS = {
  fr: {
    ...TEXTS.fr,
    subject: "Votre accès à l'administration Tevee Screens",
    intro: () =>
      "Un membre de l'équipe Tevee vous a créé un compte d'administration de Tevee Screens\u00a0: vous pourrez y gérer les comptes des commerçants et leurs écrans.",
    validity: "Ce lien est valable 72\u00a0heures et ne sert qu'une fois. Passé ce délai, demandez un nouveau lien à un membre de l'équipe Tevee.",
  },
  en: {
    ...TEXTS.en,
    subject: "Your Tevee Screens administration access",
    intro: () =>
      "A member of the Tevee team has created a Tevee Screens administration account for you: you will be able to manage the retailers' accounts and their screens.",
    validity: "This link is valid for 72 hours and works only once. After that, ask a member of the Tevee team for a new link.",
  },
} as const;

const escapeHtml = (text: string) =>
  text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");

/**
 * Retours à la ligne et caractères de contrôle d'un nom saisi : retirés (en-tête
 * et texte propres). C0, DEL et, depuis T191, C1 (U+0080 à U+009F, dont NEL
 * U+0085) et les séparateurs U+2028/U+2029 deviennent une espace, comme
 * `oneLine` de l'e-mail d'alerte (`notify.ts`).
 */
const oneLine = (text: string) => text.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, " ").trim();

export function buildInvitationEmail(input: InvitationEmailInput): { subject: string; text: string; html: string } {
  const t = input.clientName === null ? TEAM_TEXTS[input.locale] : TEXTS[input.locale];
  const name = oneLine(input.name);
  const intro = t.intro(oneLine(input.clientName ?? ""));
  const text = [t.hello(name), "", intro, "", t.action, input.link, "", t.validity, "", t.ignore, "", t.signature, ""].join("\n");
  const h = escapeHtml;
  const html = `<!doctype html>
<html lang="${input.locale}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>${h(t.subject)}</title></head>
<body style="margin:0;padding:0;background:${COLORS.background};font-family:'Albert Sans',Arial,sans-serif;color:${COLORS.ink};">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:${COLORS.background};padding:24px 0;"><tr><td align="center">
<table role="presentation" width="560" cellpadding="0" cellspacing="0" style="max-width:560px;width:100%;background:${COLORS.cream};border-radius:12px;overflow:hidden;">
<tr><td style="background:${COLORS.ink};color:${COLORS.cream};padding:20px 28px;font-size:20px;font-weight:700;">Tevee Screens</td></tr>
<tr><td style="padding:28px;font-size:16px;line-height:1.5;color:${COLORS.plum};">
<p style="margin:0 0 16px;">${h(t.hello(name))}</p>
<p style="margin:0 0 16px;">${h(intro)}</p>
<p style="margin:0 0 24px;">${h(t.action)}</p>
<p style="margin:0 0 24px;"><a href="${h(input.link)}" style="display:inline-block;background:${COLORS.pink};color:${COLORS.ink};font-weight:700;text-decoration:none;padding:14px 24px;border-radius:8px;min-height:44px;line-height:16px;">${h(t.button)}</a></p>
<p style="margin:0 0 16px;font-size:14px;word-break:break-all;"><a href="${h(input.link)}" style="color:${COLORS.plum};">${h(input.link)}</a></p>
<p style="margin:0 0 16px;font-size:14px;">${h(t.validity)}</p>
<p style="margin:0 0 16px;font-size:14px;">${h(t.ignore)}</p>
<p style="margin:0;">${h(t.signature)}</p>
</td></tr></table></td></tr></table>
</body></html>
`;
  return { subject: t.subject, text, html };
}
