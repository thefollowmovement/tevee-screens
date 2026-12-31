// QA T191 : `oneLine` de l'e-mail d'invitation retire aussi C1 (U+0080 à
// U+009F) et U+2028/U+2029. Chaque caractère un par un, au milieu et aux bords,
// dans le nom et le nom du commerce, en français et en anglais, membre de
// l'équipe ; mélange avec insécables ; nom vide après nettoyage ; et
// comparaison différentielle avec l'ancienne règle (`[\u0000-\u001f\u007f]`,
// develop avant T191) : un nom sans ces caractères donne exactement le même
// e-mail qu'avant. Lien example.com, aucun envoi.
import { describe, expect, it } from "vitest";
import type { Locale } from "@/i18n";
import { NBSP, NNBSP } from "@/test-utils/espaces";
import { buildInvitationEmail } from "./invitation-email";

const LINK = `https://app.example.com/invitation/${"B".repeat(43)}`;

/** Ancienne règle (develop avant T191), recopiée. */
const oldOneLine = (text: string) => text.replace(/[\u0000-\u001f\u007f]+/g, " ").trim();
const oldEscapeHtml = (text: string) =>
  text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");

/** Caractères retirés depuis T191. */
const NEW_CODES = [...Array.from({ length: 0x20 }, (_, i) => 0x80 + i), 0x2028, 0x2029];
const NEW_CHARS = NEW_CODES.map((code) => String.fromCharCode(code));
const hex = (code: number) => `U+${code.toString(16).padStart(4, "0")}`;

const mail = (name: string, clientName: string | null, locale: Locale = "fr") =>
  buildInvitationEmail({ locale, name, clientName, link: LINK });

/**
 * E-mail que l'ancien code aurait écrit : même gabarit, noms passés par
 * l'ancienne règle. Construit en remplaçant deux repères dans l'e-mail d'un nom
 * témoin (le gabarit n'a pas changé avec T191).
 */
function oldMail(name: string, clientName: string | null, locale: Locale = "fr") {
  const N = "QQNOMQQ";
  const C = "QQCOMMERCEQQ";
  const base = mail(N, clientName === null ? null : C, locale);
  const fill = (text: string, esc: (s: string) => string) =>
    text.split(N).join(esc(oldOneLine(name))).split(C).join(esc(oldOneLine(clientName ?? "")));
  return { subject: base.subject, text: fill(base.text, (s) => s), html: fill(base.html, oldEscapeHtml) };
}

const LOCALES: Locale[] = ["fr", "en"];

describe("chaque caractère C1, U+2028 et U+2029 : une espace (au milieu), retiré (au bord)", () => {
  it.each(NEW_CODES.map((code) => [hex(code), code]))("%s", (_label, code) => {
    const c = String.fromCharCode(code);
    for (const locale of LOCALES) {
      for (const clientName of [`Chez${c}Lou`, null]) {
        const out = mail(`Lou${c}Martin`, clientName, locale);
        const hello = locale === "fr" ? "Bonjour" : "Hello";
        expect(out.text.split("\n")[0]).toBe(`${hello} Lou Martin,`);
        expect(out.html).toContain(`${hello} Lou Martin,</p>`);
        if (clientName !== null) {
          expect(out.text).toContain(locale === "fr" ? "les écrans de Chez Lou\u00a0:" : "the screens of Chez Lou:");
          expect(out.html).toContain(locale === "fr" ? "les écrans de Chez Lou\u00a0:" : "the screens of Chez Lou:");
        }
        for (const part of [out.subject, out.text, out.html]) expect(part).not.toContain(c);
        // Aux bords et répété : retiré.
        const edges = mail(`${c}${c}Lou${c}`, clientName === null ? null : `${c}Chez Lou${c}${c}`, locale);
        expect(edges.text.split("\n")[0]).toBe(`${hello} Lou,`);
        if (clientName !== null) expect(edges.text).toContain(locale === "fr" ? "de Chez Lou\u00a0:" : "of Chez Lou:");
      }
    }
  });

  it("objet : toujours le texte fixe, quel que soit le nom", () => {
    for (const c of NEW_CHARS) {
      expect(mail(`Lou${c}Bcc: x@example.com`, "Chez Lou").subject).toBe("Votre accès à Tevee Screens");
      expect(mail(`Lou${c}`, null, "en").subject).toBe("Your Tevee Screens administration access");
    }
  });

  it("tous les C1, U+2028, U+2029 d'affilée avec des C0 : une seule espace", () => {
    const run = `${NEW_CHARS.join("")}\n\t\u0000\u007f${NEW_CHARS.join("")}`;
    const out = mail(`Lou${run}Martin`, `Chez${run}Lou`);
    expect(out.text.split("\n")[0]).toBe("Bonjour Lou Martin,");
    expect(out.text).toContain("les écrans de Chez Lou\u00a0:");
  });
});

describe("mélange avec insécables", () => {
  it("insécable et fine insécable gardées, le caractère C1 voisin devient une espace ordinaire", () => {
    const out = mail(`Léa${NBSP}\u0085${NNBSP}Dupont`, `Café\u2028${NBSP}des Amis`);
    expect(out.text.split("\n")[0]).toBe(`Bonjour Léa${NBSP} ${NNBSP}Dupont,`);
    expect(out.text).toContain(`les écrans de Café ${NBSP}des Amis\u00a0:`);
  });

  it("insécables au bord : gardées par l'ancienne règle comme par la nouvelle si aucun C1 ; un C1 au bord derrière une insécable est rogné avec elle", () => {
    // `trim` retire aussi les insécables : comportement d'avant, inchangé.
    expect(mail(`${NBSP}Léa${NBSP}`, "X").text.split("\n")[0]).toBe(oldMail(`${NBSP}Léa${NBSP}`, "X").text.split("\n")[0]);
    expect(mail(`${NBSP}\u0085Léa\u2029${NNBSP}`, "X").text.split("\n")[0]).toBe("Bonjour Léa,");
  });
});

describe("nom vide après nettoyage : même e-mail que pour un nom fait seulement de C0 (comme avant)", () => {
  it.each([["\u0085"], ["\u2028\u2029"], [NEW_CHARS.join("")], [`\u0085 ${NBSP}\u009f`]])("%j", (name) => {
    for (const locale of LOCALES) {
      const out = mail(name, name, locale);
      const reference = mail("\n", "\t", locale);
      expect(out).toEqual(reference);
      expect(out.text.split("\n")[0]).toBe(locale === "fr" ? "Bonjour ," : "Hello ,");
    }
  });
});

describe("comparaison différentielle avec l'ancienne règle", () => {
  /** Générateur pseudo-aléatoire à graine fixe (mulberry32). */
  function rng(seed: number): () => number {
    let a = seed >>> 0;
    return () => {
      a = (a + 0x6d2b79f5) >>> 0;
      let t = a;
      t = Math.imul(t ^ (t >>> 15), t | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  const BASE = ["Léa", "Dupont", "Chez", "Lou", " ", NBSP, NNBSP, "\t", "\n", "\r", "\u0000", "\u007f", "\u00a0", "\u00a1", "\u00ff", "\u2027", "\u202a", "\u202e", "\u200b", "\ufeff", "\u3000", "<b>", "&", '"', "'", "\u{1f600}", "\ud800", "$&", "$1"];

  const names = (random: () => number, alphabet: readonly string[]) =>
    Array.from({ length: 400 }, () =>
      Array.from({ length: Math.floor(random() * 8) }, () => alphabet[Math.floor(random() * alphabet.length)]!).join(""),
    );

  it("nom et commerce sans C1 ni U+2028/U+2029 : e-mail exactement identique à avant (objet, texte, HTML)", () => {
    const random = rng(191);
    const list = names(random, BASE);
    for (const [k, name] of list.entries()) {
      const clientName = k % 5 === 0 ? null : list[(k * 7) % list.length]!;
      const locale = LOCALES[k % 2]!;
      expect(mail(name, clientName, locale), JSON.stringify([name, clientName])).toEqual(oldMail(name, clientName, locale));
    }
  });

  it("chaque caractère de U+0000 à U+FFFF hors C1 et U+2028/U+2029 : même e-mail qu'avant", () => {
    for (let code = 0; code <= 0xffff; code++) {
      if (NEW_CODES.includes(code)) continue;
      const c = String.fromCharCode(code);
      expect(mail(`a${c}b`, `C${c}d`).text, hex(code)).toBe(oldMail(`a${c}b`, `C${c}d`).text);
    }
  });

  it("avec C1 et U+2028/U+2029 : comme avant si ces caractères avaient été des retours à la ligne", () => {
    const random = rng(2028);
    const list = names(random, [...BASE, ...NEW_CHARS, ...NEW_CHARS]);
    const asNewline = (s: string) => s.replace(/[\u0080-\u009f\u2028\u2029]/g, "\n");
    for (const [k, name] of list.entries()) {
      const clientName = k % 5 === 0 ? null : list[(k * 3) % list.length]!;
      const locale = LOCALES[k % 2]!;
      const out = mail(name, clientName, locale);
      expect(out, JSON.stringify([name, clientName])).toEqual(oldMail(asNewline(name), clientName === null ? null : asNewline(clientName), locale));
      for (const part of [out.text, out.html]) for (const c of NEW_CHARS) expect(part).not.toContain(c);
    }
  });
});
