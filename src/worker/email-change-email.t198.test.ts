// T198 : l'e-mail « adresse changée » est identique, à l'octet près, à celui
// d'avant la simplification de `email-change-email.ts` (une condition au lieu
// de `password.flatMap` / `password.map`). Copie figée calculée AVANT la
// modification : sujet et texte en clair, HTML par son empreinte SHA-256 (et en
// entier pour un cas), pour fr/en × ancienne/nouvelle adresse × avec/sans mot de
// passe. Le nom contient des caractères à échapper et un retour à la ligne.
import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { buildEmailChangeEmail } from "./email-change-email";

const NAME = "Zoé <b>&\"'\n";
const EMAIL = "zoe@exemple.fr";
const sha256 = (text: string) => createHash("sha256").update(text, "utf8").digest("hex");

/** Résultat de `buildEmailChangeEmail` avant T198 (HTML : empreinte SHA-256). */
const BEFORE: Record<string, { subject: string; text: string; html: string }> = {
  "fr-old-true": {
    subject: "L'adresse e-mail de votre compte Tevee Screens a changé",
    text: "Bonjour Zoé <b>&\"',\n\nL'équipe Tevee a remplacé l'adresse e-mail de votre compte Tevee Screens. Cette adresse-ci ne sert plus pour vous connecter.\n\nLe mot de passe du compte ne change pas.\n\nSi vous n'êtes pas au courant de ce changement, contactez l'équipe Tevee.\n\nL'équipe Tevee\n",
    html: "accd8e7e0fee0dad3e06e93dc645c67ee16afe9d856c82c64328f8440291653c",
  },
  "fr-old-false": {
    subject: "L'adresse e-mail de votre compte Tevee Screens a changé",
    text: "Bonjour Zoé <b>&\"',\n\nL'équipe Tevee a remplacé l'adresse e-mail de votre compte Tevee Screens. Cette adresse-ci ne sert plus pour vous connecter.\n\nSi vous n'êtes pas au courant de ce changement, contactez l'équipe Tevee.\n\nL'équipe Tevee\n",
    html: "16d21a16a555dddf05a6ebfaad6bc8df88d756b13c5a5121d66225df596cb37a",
  },
  "fr-new-true": {
    subject: "L'adresse e-mail de votre compte Tevee Screens a changé",
    text: "Bonjour Zoé <b>&\"',\n\nL'équipe Tevee a enregistré cette adresse (zoe@exemple.fr) pour votre compte Tevee Screens\u00a0: c'est désormais avec elle que vous vous connectez.\n\nLe mot de passe du compte ne change pas.\n\nSi vous n'êtes pas au courant de ce changement, contactez l'équipe Tevee.\n\nL'équipe Tevee\n",
    html: "a96f086dcbe5c3eabd4afcf4535ec02c94ac4cf7ec5c7138b025f70a02d67990",
  },
  "fr-new-false": {
    subject: "L'adresse e-mail de votre compte Tevee Screens a changé",
    text: "Bonjour Zoé <b>&\"',\n\nL'équipe Tevee a enregistré cette adresse (zoe@exemple.fr) pour votre compte Tevee Screens. Votre compte n'est pas encore activé\u00a0: pour vous connecter, il vous faut une nouvelle invitation de l'équipe Tevee.\n\nSi vous n'êtes pas au courant de ce changement, contactez l'équipe Tevee.\n\nL'équipe Tevee\n",
    html: "e097e824cc867adcf1e11edb288ed68f68533a6b2fdd9aab1d7900f52fd68aec",
  },
  "en-old-true": {
    subject: "The email address of your Tevee Screens account has changed",
    text: "Hello Zoé <b>&\"',\n\nThe Tevee team has replaced the email address of your Tevee Screens account. This address is no longer used to sign in.\n\nYour password has not changed.\n\nIf you weren't expecting this change, contact the Tevee team.\n\nThe Tevee team\n",
    html: "11e633bf7f10da8b91d6c0f0adac01ecac1420e22d0b0dc09ee024f54efcd224",
  },
  "en-old-false": {
    subject: "The email address of your Tevee Screens account has changed",
    text: "Hello Zoé <b>&\"',\n\nThe Tevee team has replaced the email address of your Tevee Screens account. This address is no longer used to sign in.\n\nIf you weren't expecting this change, contact the Tevee team.\n\nThe Tevee team\n",
    html: "776b418a921c2bcead05b9bbcc5bf60b314eaa409f15e3d822ef4bc499b1cf4a",
  },
  "en-new-true": {
    subject: "The email address of your Tevee Screens account has changed",
    text: "Hello Zoé <b>&\"',\n\nThe Tevee team has saved this address (zoe@exemple.fr) for your Tevee Screens account: from now on, you sign in with it.\n\nYour password has not changed.\n\nIf you weren't expecting this change, contact the Tevee team.\n\nThe Tevee team\n",
    html: "9423f8342f57344c8fe050c2d31cac6167e35969a1bd6e41d6b6e5aba55ebed6",
  },
  "en-new-false": {
    subject: "The email address of your Tevee Screens account has changed",
    text: "Hello Zoé <b>&\"',\n\nThe Tevee team has saved this address (zoe@exemple.fr) for your Tevee Screens account. Your account is not activated yet: to sign in, you need a new invitation from the Tevee team.\n\nIf you weren't expecting this change, contact the Tevee team.\n\nThe Tevee team\n",
    html: "c230a41bb16bf3c506a018e58b0696a749c2b17bc065b57ac45f333719503b0a",
  },
};

const HTML_FR_NEW_WITH_PASSWORD =
  "<!doctype html>\n" +
  "<html lang=\"fr\"><head><meta charset=\"utf-8\"><meta name=\"viewport\" content=\"width=device-width\"><title>L&#39;adresse e-mail de votre compte Tevee Screens a changé</title></head>\n" +
  "<body style=\"margin:0;padding:0;background:#F8F3F5;font-family:'Albert Sans',Arial,sans-serif;color:#0D060B;\">\n" +
  "<table role=\"presentation\" width=\"100%\" cellpadding=\"0\" cellspacing=\"0\" style=\"background:#F8F3F5;padding:24px 0;\"><tr><td align=\"center\">\n" +
  "<table role=\"presentation\" width=\"560\" cellpadding=\"0\" cellspacing=\"0\" style=\"max-width:560px;width:100%;background:#FBF4E8;border-radius:12px;overflow:hidden;\">\n" +
  "<tr><td style=\"background:#0D060B;color:#FBF4E8;padding:20px 28px;font-size:20px;font-weight:700;\">Tevee Screens</td></tr>\n" +
  "<tr><td style=\"padding:28px;font-size:16px;line-height:1.5;color:#23131E;\">\n" +
  "<p style=\"margin:0 0 16px;\">Bonjour Zoé &lt;b&gt;&amp;&quot;&#39;,</p>\n" +
  "<p style=\"margin:0 0 16px;\">L&#39;équipe Tevee a enregistré cette adresse (zoe@exemple.fr) pour votre compte Tevee Screens\u00a0: c&#39;est désormais avec elle que vous vous connectez.</p>\n" +
  "<p style=\"margin:0 0 16px;\">Le mot de passe du compte ne change pas.</p>\n" +
  "<p style=\"margin:0 0 16px;font-size:14px;\">Si vous n&#39;êtes pas au courant de ce changement, contactez l&#39;équipe Tevee.</p>\n" +
  "<p style=\"margin:0;\">L&#39;équipe Tevee</p>\n" +
  "</td></tr></table></td></tr></table>\n" +
  "</body></html>\n";

describe("T198 — e-mail « adresse changée » identique à celui d'avant", () => {
  for (const locale of ["fr", "en"] as const) {
    for (const kind of ["old", "new"] as const) {
      for (const hasPassword of [true, false]) {
        it(`${locale}, ${kind === "old" ? "ancienne" : "nouvelle"} adresse, ${hasPassword ? "avec" : "sans"} mot de passe`, () => {
          const mail = buildEmailChangeEmail({ locale, kind, name: NAME, email: EMAIL, hasPassword });
          const before = BEFORE[`${locale}-${kind}-${hasPassword}`]!;
          expect(mail.subject).toBe(before.subject);
          expect(mail.text).toBe(before.text);
          expect(sha256(mail.html)).toBe(before.html);
          // Sans précision : comme avec mot de passe (vrai par défaut).
          if (hasPassword) expect(buildEmailChangeEmail({ locale, kind, name: NAME, email: EMAIL })).toEqual(mail);
        });
      }
    }
  }

  it("HTML complet, français, nouvelle adresse, avec mot de passe", () => {
    const { html } = buildEmailChangeEmail({ locale: "fr", kind: "new", name: NAME, email: EMAIL, hasPassword: true });
    expect(html).toBe(HTML_FR_NEW_WITH_PASSWORD);
    expect(sha256(HTML_FR_NEW_WITH_PASSWORD)).toBe(BEFORE["fr-new-true"]!.html);
  });

  it("la ligne sur le mot de passe : présente une fois avec, absente sans (texte et HTML)", () => {
    for (const locale of ["fr", "en"] as const) {
      const line = locale === "fr" ? "Le mot de passe du compte ne change pas." : "Your password has not changed.";
      for (const kind of ["old", "new"] as const) {
        const with_ = buildEmailChangeEmail({ locale, kind, name: NAME, email: EMAIL, hasPassword: true });
        const without = buildEmailChangeEmail({ locale, kind, name: NAME, email: EMAIL, hasPassword: false });
        expect(with_.text.split(line)).toHaveLength(2);
        expect(with_.html.split(line)).toHaveLength(2);
        expect(without.text).not.toContain(line);
        expect(without.html).not.toContain(line);
      }
    }
  });
});
