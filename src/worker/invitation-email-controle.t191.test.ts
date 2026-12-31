// T191 : `oneLine` de l'e-mail d'invitation retire aussi les caractères de
// contrôle C1 (U+0080 à U+009F, dont NEL U+0085) et les séparateurs U+2028 /
// U+2029, comme `oneLine` de l'e-mail d'alerte (`notify.ts`, T144). Texte sans
// ces caractères : identique à avant. Lien example.com, aucun envoi.
import { describe, expect, it } from "vitest";
import { buildInvitationEmail } from "./invitation-email";

const LINK = `https://app.example.com/invitation/${"A".repeat(43)}`;
/** Caractères retirés depuis T191 (en plus de C0 et DEL, déjà retirés). */
const NEW_CONTROLS = ["\u0080", "\u0085", "\u009b", "\u009f", "\u2028", "\u2029"];

const mail = (name: string, clientName: string | null, locale: "fr" | "en" = "fr") =>
  buildInvitationEmail({ locale, name, clientName, link: LINK });

describe("e-mail d'invitation : C1 (NEL…), U+2028 et U+2029 → une espace", () => {
  it("nom et nom du client avec NEL, U+009F, U+2028 : une espace dans le texte et le HTML, objet propre", () => {
    const out = mail("Lou\u0085Bcc: x@example.com\u009fFin\u2028Z", "Chez\u2029Lou\u0085\u0085!");
    expect(out.text).toContain("Bonjour Lou Bcc: x@example.com Fin Z,\n");
    expect(out.text).toContain("les écrans de Chez Lou !\u00a0:");
    expect(out.html).toContain("Bonjour Lou Bcc: x@example.com Fin Z,</p>");
    expect(out.html).toContain("les écrans de Chez Lou !\u00a0:");
    expect(out.subject).toBe("Votre accès à Tevee Screens");
    for (const part of [out.subject, out.text, out.html]) {
      for (const c of NEW_CONTROLS) expect(part, `U+${c.charCodeAt(0).toString(16)}`).not.toContain(c);
    }
  });

  it("suite mélangée (C0, C1, U+2028) : une seule espace ; au bord du nom : retirée", () => {
    const out = mail("\u0085\u2028Lou\n\u0085\u2028\tMartin\u009f\u2029", "\u0080Chez Lou\u009b");
    expect(out.text.split("\n")[0]).toBe("Bonjour Lou Martin,");
    expect(out.text).toContain("les écrans de Chez Lou\u00a0:");
  });

  it("membre de l'équipe Tevee (sans commerce), en anglais : nom nettoyé de même", () => {
    const out = mail("Sam\u0085Lee\u2028", null, "en");
    expect(out.text.split("\n")[0]).toBe("Hello Sam Lee,");
    expect(out.html).toContain("Hello Sam Lee,</p>");
    expect(out.subject).toBe("Your Tevee Screens administration access");
  });

  it("chaque caractère de U+0000 à U+00FF et de U+2000 à U+206F : retiré seulement s'il est de contrôle (C0, DEL, C1) ou U+2028/U+2029", () => {
    const codes = [...Array(0x100).keys(), ...Array.from({ length: 0x70 }, (_, i) => 0x2000 + i)];
    for (const code of codes) {
      const c = String.fromCharCode(code);
      const removed = code <= 0x1f || (code >= 0x7f && code <= 0x9f) || code === 0x2028 || code === 0x2029;
      const first = mail(`a${c}b`, "Chez Lou").text.split("\n")[0];
      expect(first, `U+${code.toString(16).padStart(4, "0")}`).toBe(removed ? "Bonjour a b," : `Bonjour a${c}b,`);
    }
  });
});

describe("e-mail d'invitation : texte sans ces caractères identique à avant", () => {
  it("texte exact d'un nom ordinaire (insécable, accents, tabulation et retour à la ligne déjà retirés avant)", () => {
    const out = mail("  Léa\u00a0Dupont\t\n", "Café\u202fdes Amis");
    expect(out.subject).toBe("Votre accès à Tevee Screens");
    expect(out.text).toBe(
      [
        "Bonjour Léa\u00a0Dupont,",
        "",
        "L'équipe Tevee vous a créé un compte pour gérer les écrans de Café\u202fdes Amis\u00a0: vos photos et vidéos, ce qui passe à l'écran et quand.",
        "",
        "Pour commencer, choisissez votre mot de passe\u00a0:",
        LINK,
        "",
        "Ce lien est valable 72\u00a0heures et ne sert qu'une fois. Passé ce délai, demandez un nouveau lien à l'équipe Tevee.",
        "",
        "Si vous n'attendiez pas cet e-mail, ignorez-le\u00a0: aucun compte ne sera utilisable sans ce lien.",
        "",
        "L'équipe Tevee",
        "",
      ].join("\n"),
    );
    expect(out.html).toContain('<p style="margin:0 0 16px;">Bonjour Léa\u00a0Dupont,</p>');
  });

  it("emoji et caractères voisins (U+00A0, U+2027, U+202A) : gardés tels quels", () => {
    const out = mail("Lou\u00a0\u2027\u202a\u{1f600}", "Chez \u{1f600}");
    expect(out.text.split("\n")[0]).toBe("Bonjour Lou\u00a0\u2027\u202a\u{1f600},");
    expect(out.text).toContain("les écrans de Chez \u{1f600}\u00a0:");
  });
});
