// T14m : coupe des textes du worker par graphèmes (fonction partagée par le
// nom d'écran venu de Xibo et par tous les messages d'alerte et d'écart).
import { describe, expect, it } from "vitest";
import { ALERT_MESSAGE_MAX_LENGTH, removeLoneSurrogates, truncateGraphemes } from "./text";

const FLAG = "🇫🇷"; // 2 points de code, 4 unités UTF-16
const THUMB_TONE = "👍🏽"; // emoji + teinte, 4 unités
const FAMILY = "👨‍👩‍👧"; // emoji composé (ZWJ), 8 unités
const THUMB = "👍"; // une paire de substitution, 2 unités

describe("T14m — truncateGraphemes", () => {
  it("limite des messages d'alerte : 1000 unités UTF-16", () => {
    expect(ALERT_MESSAGE_MAX_LENGTH).toBe(1000);
  });

  it("texte court ou exactement à la limite : inchangé", () => {
    expect(truncateGraphemes("Vitrine 🇫🇷 ok", 1000)).toBe("Vitrine 🇫🇷 ok");
    expect(truncateGraphemes("", 1000)).toBe("");
    const exact = `${"x".repeat(998)}${THUMB}`;
    expect(exact).toHaveLength(1000);
    expect(truncateGraphemes(exact, 1000)).toBe(exact);
  });

  it("texte trop long sans emoji : coupé à la limite exacte", () => {
    expect(truncateGraphemes("x".repeat(1001), 1000)).toBe("x".repeat(1000));
  });

  for (const [label, emoji] of [
    ["paire de substitution", THUMB],
    ["drapeau", FLAG],
    ["emoji avec teinte", THUMB_TONE],
    ["emoji composé (ZWJ)", FAMILY],
  ] as const) {
    it(`${label} à cheval sur la 1000e unité : retiré entier, texte bien formé`, () => {
      // Chaque position de départ où l'emoji déborde de la limite.
      for (let start = 1000 - emoji.length + 1; start <= 999; start++) {
        const text = `${"x".repeat(start)}${emoji} suite`;
        const cut = truncateGraphemes(text, 1000);
        expect(cut).toBe("x".repeat(start));
        expect(cut.isWellFormed()).toBe(true);
        expect(cut.length).toBeLessThanOrEqual(1000);
      }
    });
  }

  it("emoji qui tient entier juste avant la limite : gardé", () => {
    const text = `${"x".repeat(1000 - FAMILY.length)}${FAMILY}abc`;
    expect(truncateGraphemes(text, 1000)).toBe(`${"x".repeat(1000 - FAMILY.length)}${FAMILY}`);
  });

  it("moitié d'emoji isolée en entrée : retirée (jamais « � » en base)", () => {
    expect(removeLoneSurrogates("a\ud83db\udc4dc")).toBe("abc");
    expect(truncateGraphemes("a\ud83db", 1000)).toBe("ab");
    const cut = truncateGraphemes(`${"x".repeat(999)}\ud83d${"y".repeat(10)}`, 1000);
    expect(cut).toBe(`${"x".repeat(999)}y`);
    expect(cut.isWellFormed()).toBe(true);
    // Une paire complète n'est pas touchée.
    expect(removeLoneSurrogates(`a${THUMB}b`)).toBe(`a${THUMB}b`);
  });

  it("premier graphème plus long que la limite : coupé sur un point de code, jamais au milieu d'une paire", () => {
    const accents = `e${"́".repeat(2000)}`;
    const cut = truncateGraphemes(accents, 1000);
    expect(cut).toHaveLength(1000);
    expect(cut.isWellFormed()).toBe(true);
    // Sélecteur de variante hors BMP (paire de substitution) à cheval sur la limite.
    const pair = `e${"́".repeat(998)}\u{E0100}`;
    const cutPair = truncateGraphemes(pair, 1000);
    expect(cutPair).toHaveLength(999);
    expect(cutPair.isWellFormed()).toBe(true);
    expect(truncateGraphemes(THUMB, 1)).toBe("");
    expect(truncateGraphemes("abc", 0)).toBe("");
  });
});
