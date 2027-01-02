// QA T14m : cas limites de `truncateGraphemes` (fonction partagée par le nom
// d'écran venu de Xibo et tous les messages d'alerte et d'écart du worker).
import { describe, expect, it } from "vitest";
import { cleanXiboScreenName } from "./sync";
import { ALERT_MESSAGE_MAX_LENGTH, removeLoneSurrogates, truncateGraphemes } from "./text";

const FLAG = "🇫🇷"; // 4 unités
const FAMILY = "👨‍👩‍👧‍👦"; // emoji composé (ZWJ), 11 unités
const ENGLAND = "🏴󠁧󠁢󠁥󠁮󠁧󠁿"; // drapeau à étiquettes, 14 unités
const KEYCAP = "1️⃣"; // 3 unités, aucune paire de substitution
const TONE = "👋🏿"; // 4 unités
const HIGH = "\ud83d";
const LOW = "\udc4d";

const segmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" });
const graphemesOf = (s: string) => [...segmenter.segment(s)].map((x) => x.segment);

/** Vérifie les invariants d'une coupe : bien formée, au plus `max`, préfixe du texte nettoyé, maximale. */
function expectValidCut(text: string, max: number) {
  const cut = truncateGraphemes(text, max);
  const clean = removeLoneSurrogates(text);
  expect(cut.isWellFormed()).toBe(true);
  expect(cut.length).toBeLessThanOrEqual(Math.max(0, max));
  expect(clean.startsWith(cut)).toBe(true);
  const parts = graphemesOf(clean);
  // Frontière de graphème (sauf si même le premier graphème ne tient pas).
  if (parts.length > 0 && parts[0]!.length <= max) {
    let acc = "";
    const boundaries = new Set<number>([0]);
    for (const p of parts) boundaries.add((acc += p).length);
    expect(boundaries.has(cut.length)).toBe(true);
    // Maximale : le graphème suivant ne tenait pas.
    if (cut.length < clean.length) {
      let pos = 0;
      for (const p of parts) {
        if (pos === cut.length) {
          expect(cut.length + p.length).toBeGreaterThan(max);
          break;
        }
        pos += p.length;
      }
    }
  }
  return cut;
}

describe("QA T14m — truncateGraphemes : textes faits uniquement d'emojis", () => {
  it("drapeaux seuls : 250 drapeaux (1000 unités) gardés, 251 → 250", () => {
    expect(truncateGraphemes(FLAG.repeat(250), 1000)).toBe(FLAG.repeat(250));
    expect(truncateGraphemes(FLAG.repeat(251), 1000)).toBe(FLAG.repeat(250));
    // Décalage d'une unité : 249 drapeaux + « a » = 997 ; le 250e drapeau déborde.
    expect(truncateGraphemes(`a${FLAG.repeat(251)}`, 1000)).toBe(`a${FLAG.repeat(249)}`);
  });

  it("familles (ZWJ, 11 unités) : 90 tiennent (990), la 91e (1001) est retirée entière", () => {
    const text = FAMILY.repeat(200);
    const cut = expectValidCut(text, 1000);
    expect(cut).toBe(FAMILY.repeat(90));
    // Aucune famille amputée (ex. « 👨‍👩‍ » sans enfants).
    expect(graphemesOf(cut).every((g) => g === FAMILY)).toBe(true);
  });

  it("drapeaux à étiquettes, keycaps, teintes, mélangés autour de 1000", () => {
    const mix = [ENGLAND, KEYCAP, TONE, FLAG, FAMILY, "é", "é"];
    for (let offset = 0; offset < 30; offset++) {
      let text = "x".repeat(offset);
      for (let i = 0; text.length < 1100; i++) text += mix[i % mix.length];
      const cut = expectValidCut(text, 1000);
      for (const g of graphemesOf(cut)) expect(mix.includes(g) || g === "x").toBe(true);
    }
  });

  it("drapeau à étiquettes à cheval sur 1000 : retiré entier (pas de drapeau noir seul)", () => {
    for (let start = 1000 - ENGLAND.length + 1; start <= 999; start++) {
      expect(truncateGraphemes(`${"x".repeat(start)}${ENGLAND}fin`, 1000)).toBe("x".repeat(start));
    }
  });
});

describe("QA T14m — truncateGraphemes : limites 0, 1 et petites", () => {
  it("limite 0 : toujours vide", () => {
    for (const s of ["", "a", FLAG, FAMILY, `${HIGH}`, "é"]) expect(truncateGraphemes(s, 0)).toBe("");
  });

  it("limite 1 : un caractère simple tient, un emoji jamais (pas de moitié de paire)", () => {
    expect(truncateGraphemes("ab", 1)).toBe("a");
    expect(truncateGraphemes("a", 1)).toBe("a");
    expect(truncateGraphemes(FLAG, 1)).toBe("");
    expect(truncateGraphemes(`${FLAG}a`, 1)).toBe("");
    expect(truncateGraphemes(FLAG, 1).isWellFormed()).toBe(true);
    expect(truncateGraphemes(KEYCAP, 1)).toBe("1"); // premier graphème trop long : coupe sur un point de code
    expect(truncateGraphemes(`${HIGH}a`, 1)).toBe("a");
  });

  it("limite 2, 3, 4 avec un drapeau en tête", () => {
    // Premier graphème plus long que la limite : coupe sur un point de code
    // (comportement documenté) ; une seule lettre régionale, mais bien formée.
    // Inatteignable pour les messages réels (ils commencent par du texte fixe).
    expect(truncateGraphemes(`${FLAG}b`, 2)).toBe("🇫");
    expect(truncateGraphemes(`${FLAG}b`, 3)).toBe("🇫");
    expect(truncateGraphemes(`${FLAG}b`, 4)).toBe(FLAG);
    expect(truncateGraphemes(`${FLAG}b`, 5)).toBe(`${FLAG}b`);
  });

  it("limite négative : vide, sans erreur", () => {
    expect(truncateGraphemes("abc", -1)).toBe("");
    expect(truncateGraphemes(FLAG, -10)).toBe("");
  });
});

describe("QA T14m — truncateGraphemes : moitiés isolées et textes déjà bien formés", () => {
  it("texte bien formé d'exactement 1000 unités : renvoyé tel quel (même objet logique)", () => {
    const exact = `${"y".repeat(996)}${FLAG}`;
    expect(exact).toHaveLength(1000);
    expect(truncateGraphemes(exact, ALERT_MESSAGE_MAX_LENGTH)).toBe(exact);
  });

  it("1000 unités bien formées + moitiés isolées : retirées, rien d'autre n'est coupé", () => {
    const exact = `${"y".repeat(996)}${FLAG}`;
    const text = `${HIGH}${exact.slice(0, 500)}${LOW}${exact.slice(500)}${HIGH}`;
    expect(text).toHaveLength(1003);
    expect(truncateGraphemes(text, 1000)).toBe(exact);
  });

  it("moitié haute isolée exactement en fin de texte (1001e unité) : retirée", () => {
    const text = `${"z".repeat(1000)}${HIGH}`;
    const cut = truncateGraphemes(text, 1000);
    expect(cut).toBe("z".repeat(1000));
    expect(cut.isWellFormed()).toBe(true);
  });

  it("moitiés dans le mauvais ordre (basse puis haute) : deux moitiés isolées, toutes deux retirées", () => {
    expect(truncateGraphemes(`a${LOW}${HIGH}b`, 1000)).toBe("ab");
    expect(removeLoneSurrogates(`${LOW}${HIGH}`)).toBe("");
  });

  it("emoji coupé en deux par une coupe en amont (ex. coupe à 500 du message Xibo) : la moitié restante est retirée", () => {
    const upstream = `${"m".repeat(499)}${FLAG}`.slice(0, 500); // finit par une moitié haute
    expect(upstream.isWellFormed()).toBe(false);
    const message = truncateGraphemes(`Détail : ${upstream}`, 1000);
    expect(message.isWellFormed()).toBe(true);
    expect(message).toBe(`Détail : ${"m".repeat(499)}`);
  });

  it("idempotente : couper une 2e fois ne change rien", () => {
    const samples = [FAMILY.repeat(300), `${"x".repeat(997)}${FLAG}${FLAG}`, `${HIGH}${"a".repeat(1200)}`, `e${"́".repeat(1500)}`];
    for (const s of samples) {
      const once = truncateGraphemes(s, 1000);
      expect(truncateGraphemes(once, 1000)).toBe(once);
    }
  });
});

describe("QA T14m — truncateGraphemes : textes aléatoires (graine fixe)", () => {
  it("2000 textes mêlant emojis, moitiés isolées, accents combinants : invariants respectés", () => {
    let seed = 0x14e;
    const rand = (n: number) => {
      seed = (seed * 1103515245 + 12345) & 0x7fffffff;
      return seed % n;
    };
    const pieces = ["a", "é", "é", " ", FLAG, FAMILY, ENGLAND, KEYCAP, TONE, "👍", HIGH, LOW, "‍", "\u{1F3FB}", "中"];
    for (let n = 0; n < 2000; n++) {
      const max = [0, 1, 2, 3, 4, 7, 11, 50, 200, 1000][rand(10)]!;
      let text = "";
      const target = rand(max * 2 + 20);
      while (text.length < target) text += pieces[rand(pieces.length)];
      expectValidCut(text, max);
    }
  });
});

describe("QA T14m — nom d'écran venu de Xibo (même fonction de coupe)", () => {
  it("nom fait seulement de familles (ZWJ) : 18 familles (198 unités), jamais une famille amputée", () => {
    const name = cleanXiboScreenName(FAMILY.repeat(40));
    expect(name).toBe(FAMILY.repeat(18));
  });

  it("nom avec moitiés isolées et drapeau à cheval sur 200 : bien formé, drapeau retiré", () => {
    const name = cleanXiboScreenName(`${HIGH}${"n".repeat(198)}${LOW}${FLAG}reste`);
    expect(name).toBe("n".repeat(198));
    expect(name.isWellFormed()).toBe(true);
  });
});
