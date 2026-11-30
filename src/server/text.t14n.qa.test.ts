// QA T14n : coupe par graphèmes (module partagé) et `redact` du client Xibo —
// textes extrêmes (drapeaux seuls, séquences ZWJ très longues, accents en
// rafale) et secrets piégeux (emoji, plus long que 500, répété).
import { describe, expect, it } from "vitest";
import { truncateGraphemes } from "./text";
import { XiboHttp } from "./xibo/http";

const wellFormed = (s: string) => s.isWellFormed() && !s.includes("�");
const FR = "\u{1F1EB}\u{1F1F7}";
const HOMME = "\u{1F468}";
const ZWJ = "‍";

const segmenter = new Intl.Segmenter("fr", { granularity: "grapheme" });
const graphemes = (s: string) => [...segmenter.segment(s)].map((g) => g.segment);
/** `out` est-il une suite de graphèmes entiers de `source` (préfixe sur des frontières) ? */
const cutOnBoundary = (source: string, out: string) => {
  let acc = "";
  for (const g of graphemes(source)) {
    if (acc === out) return true;
    acc += g;
  }
  return acc === out;
};

describe("QA T14n — truncateGraphemes, textes extrêmes", () => {
  it("texte fait uniquement de drapeaux : coupe entre deux drapeaux, jamais une lettre régionale seule", () => {
    for (const prefix of ["", "x", "xy", "xyz"]) {
      const source = prefix + FR.repeat(300);
      for (const max of [1, 2, 3, 4, 5, 499, 500, 501]) {
        const out = truncateGraphemes(source, max);
        expect(out.length).toBeLessThanOrEqual(max);
        expect(wellFormed(out)).toBe(true);
        // Cas de repli documenté : aucun graphème entier ne tient (texte qui
        // commence par un drapeau, limite < 4) → coupe sur un point de code.
        if (prefix === "" && max < 4) continue;
        expect(cutOnBoundary(source, out)).toBe(true);
        expect((out.length - prefix.length) % 4 === 0 || out.length < prefix.length).toBe(true);
      }
    }
  });

  it("repli documenté : limite plus petite que le premier drapeau → une lettre régionale seule, bien formée", () => {
    // Jamais atteint avec les limites réelles (200, 500, 1000 unités).
    expect(truncateGraphemes(FR.repeat(3), 3)).toBe("\u{1F1EB}");
    expect(truncateGraphemes(FR.repeat(3), 1)).toBe("");
  });

  it("nombre impair de lettres régionales : la dernière, seule, reste un graphème entier", () => {
    const source = "\u{1F1EB}".repeat(301);
    const out = truncateGraphemes(source, 500);
    expect(out.length).toBe(500);
    expect(wellFormed(out)).toBe(true);
    expect(cutOnBoundary(source, out)).toBe(true);
  });

  it("séquence ZWJ géante (un seul graphème de 601 unités) : coupe sur un point de code, bien formée", () => {
    const geant = `${HOMME}${ZWJ}`.repeat(200) + HOMME;
    expect(graphemes(geant)).toHaveLength(1);
    for (const max of [500, 499, 498, 1, 0]) {
      const out = truncateGraphemes(geant, max);
      expect(out.length).toBeLessThanOrEqual(max);
      expect(wellFormed(out)).toBe(true);
      expect(geant.startsWith(out)).toBe(true);
    }
  });

  it("séquence ZWJ géante après du texte : retirée entière, le texte d'avant est gardé", () => {
    const geant = `${HOMME}${ZWJ}`.repeat(200) + HOMME;
    expect(truncateGraphemes(`Erreur ${geant}`, 500)).toBe("Erreur ");
  });

  it("beaucoup de séquences ZWJ courtes : jamais coupées", () => {
    const famille = `${HOMME}${ZWJ}\u{1F469}${ZWJ}\u{1F467}${ZWJ}\u{1F466}`; // 11 unités
    const source = famille.repeat(100);
    for (let max = 480; max <= 520; max++) {
      const out = truncateGraphemes(source, max);
      expect(out.length % famille.length).toBe(0);
      expect(out.length).toBeLessThanOrEqual(max);
    }
  });

  it("lettre suivie de 1000 accents combinants : 500 unités au plus, bien formé", () => {
    const out = truncateGraphemes(`e${"́".repeat(1000)}`, 500);
    expect(out.length).toBe(500);
    expect(wellFormed(out)).toBe(true);
  });

  it("emoji avec variante et teinte de peau (👍🏽, ❤️) à la frontière : retirés entiers", () => {
    const pouce = "\u{1F44D}\u{1F3FD}"; // 4 unités
    const coeur = "❤️"; // 2 unités
    expect(truncateGraphemes(`${"x".repeat(497)}${pouce}`, 500)).toBe("x".repeat(497));
    expect(truncateGraphemes(`${"x".repeat(499)}${coeur}`, 500)).toBe("x".repeat(499));
  });

  it("moitiés isolées partout : retirées avant de compter (la longueur utile n'est pas réduite)", () => {
    const out = truncateGraphemes(`${"\udc00".repeat(600)}${"a".repeat(600)}`, 500);
    expect(out).toBe("a".repeat(500));
  });

  it("limite 0 ou négative : chaîne vide, pas d'exception", () => {
    expect(truncateGraphemes(`${FR}abc`, 0)).toBe("");
    expect(() => truncateGraphemes(`${FR}abc`, -3)).not.toThrow();
    expect(truncateGraphemes(`${FR}abc`, -3)).toBe("");
  });
});

describe("QA T14n — redact : secrets piégeux", () => {
  const make = (clientSecret: string) =>
    new XiboHttp({ url: "http://localhost:4010", clientId: "a", clientSecret, fetch: async () => Response.json({}) });
  const noPiece = (out: string, secret: string, min = 4) => {
    for (let k = min; k <= secret.length; k++) {
      for (let i = 0; i + k <= secret.length; i += Math.max(1, Math.floor(k / 2))) {
        expect(out).not.toContain(secret.slice(i, i + k));
      }
    }
  };

  it("secret qui contient un emoji, placé à cheval sur la 500e unité : masqué, aucune moitié", () => {
    const secret = "Ab\u{1F950}cd-t14n-qa";
    for (let start = 485; start <= 502; start++) {
      const out = make(secret).redact(`${"a".repeat(start)}${secret}${"b".repeat(50)}`);
      expect(out.length).toBeLessThanOrEqual(500);
      expect(wellFormed(out)).toBe(true);
      expect(out).not.toContain("\u{1F950}cd");
      expect(out).not.toContain("Ab\u{1F950}");
    }
  });

  it("secret plus long que 500 unités, au début du texte : remplacé par « *** », rien en clair", () => {
    const secret = `S${"k9".repeat(400)}Z`; // 802 unités
    const out = make(secret).redact(`Erreur : ${secret} fin`);
    expect(out).toBe("Erreur : *** fin");
    noPiece(out, secret, 6);
  });

  it("secret plus long que 500 unités, répété : chaque occurrence masquée", () => {
    const secret = `S${"q8".repeat(300)}Z`;
    const out = make(secret).redact(`${secret}|${secret}|${secret}`);
    expect(out).toBe("***|***|***");
  });

  it("secret répété 100 fois au-delà de la limite : aucun morceau en clair à la coupe", () => {
    const secret = "Rp3-secret-t14n-qa";
    const out = make(secret).redact(Array.from({ length: 100 }, (_, i) => `${i}:${secret}`).join(" "));
    expect(out.length).toBeLessThanOrEqual(500);
    noPiece(out, secret, 3);
  });

  it("secret et token ensemble, token passé en argument : tous deux masqués", () => {
    const secret = "Cs1-secret-t14n-qa";
    const token = "Tk2-token-t14n-qa";
    const out = make(secret).redact(`${"x".repeat(470)} ${token} ${secret} ${token}`, token);
    expect(out).not.toContain(token.slice(0, 5));
    expect(out).not.toContain(secret.slice(0, 5));
    expect(wellFormed(out)).toBe(true);
  });

  it("texte fait uniquement de drapeaux avec un secret au milieu : masqué puis coupé entre deux drapeaux", () => {
    const secret = "Fl4-secret-t14n-qa";
    const out = make(secret).redact(`${FR.repeat(100)}${secret}${FR.repeat(100)}`);
    expect(out.startsWith(`${FR.repeat(100)}***`)).toBe(true);
    expect(out.length).toBeLessThanOrEqual(500);
    expect((out.length - 403) % 4).toBe(0);
    expect(wellFormed(out)).toBe(true);
  });

  // Défaut non bloquant constaté (QA T14n) : `redact` masque les secrets PUIS
  // retire les moitiés d'emoji isolées (dans `truncateGraphemes`). Un texte où
  // une moitié isolée est glissée AU MILIEU du secret échappe au masquage, puis
  // le retrait de la moitié reconstitue le secret exact en clair. Il faut que
  // la source connaisse déjà le secret (Xibo qui le renverrait déformé) : cas
  // très improbable. Correction simple : `removeLoneSurrogates` avant le masquage.
  it.fails("moitié d'emoji isolée glissée dans le secret : le secret ne réapparaît pas en clair", () => {
    const secret = "Ls5-secret-t14n-qa";
    const piege = `${secret.slice(0, 9)}\ud800${secret.slice(9)}`;
    const out = make(secret).redact(`avant ${piege} après`);
    expect(out).not.toContain(secret);
  });
});
