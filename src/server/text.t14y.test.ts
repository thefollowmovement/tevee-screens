// T14y : graphèmes d'un texte, lus un à un (`splitGraphemes`), pour la coupe
// du journal du worker. Même découpe que `truncateGraphemes` (segmenteur
// partagé, langue « fr »).
import { describe, expect, it } from "vitest";
import { splitGraphemes } from "./text";

const DRAPEAU = "\u{1F1EB}\u{1F1F7}";
const FAMILLE = "\u{1F468}\u200d\u{1F469}\u200d\u{1F467}";
const E_ACCENT_COMBINANT = "e\u0301";

describe("splitGraphemes (T14y)", () => {
  it("rend un graphème à la fois : drapeau, emoji composé, lettre et accent combinant entiers", () => {
    expect([...splitGraphemes(`a${DRAPEAU}b${FAMILLE}${E_ACCENT_COMBINANT}`)]).toEqual([
      "a",
      DRAPEAU,
      "b",
      FAMILLE,
      E_ACCENT_COMBINANT,
    ]);
  });

  it("rend rien pour un texte vide", () => {
    expect([...splitGraphemes("")]).toEqual([]);
  });

  it("rend le texte tel quel, moitié d'emoji isolée comprise", () => {
    const parts = [...splitGraphemes("x\ud800y\r\n")];
    expect(parts.join("")).toBe("x\ud800y\r\n");
    expect(parts).toContain("\ud800");
    expect(parts).toContain("\r\n");
  });

  it("s'arrête dès que l'appelant cesse de lire", () => {
    const iterator = splitGraphemes("ab".repeat(1_000_000));
    expect(iterator.next()).toEqual({ value: "a", done: false });
    expect(iterator.next()).toEqual({ value: "b", done: false });
    expect(iterator.return(undefined)).toEqual({ value: undefined, done: true });
  });
});
