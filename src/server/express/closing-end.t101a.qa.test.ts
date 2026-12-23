// QA T101a : séparateur « : » du récapitulatif « Jusqu'à la fermeture »
// (closing-end.ts, nom du restaurant puis fin). Complète closing-end.test :
// autant de séparateurs que de restaurants, toujours l'insécable en français,
// jamais d'espace en anglais, y compris la nuit du changement d'heure et à minuit.
import { describe, expect, it } from "vitest";
import { closingPlan, closingRecap } from "./closing-end";

const r = (name: string, closingTime: string | null) => ({ id: name.toLowerCase(), name, closingTime });
const count = (text: string, part: string) => text.split(part).length - 1;

/** Espace ordinaire ou fine insécable juste avant « : » (le français veut U+00A0). */
const WRONG_SPACE_FR = /[ \u202f]:/;
/** Toute espace juste avant « : » (l'anglais n'en met pas). */
const ANY_SPACE_EN = /[ \u00a0\u202f]:/;

describe("QA T101a — récapitulatif « Jusqu'à la fermeture » : un séparateur par restaurant", () => {
  // Jeudi 26 novembre 2026, 18:00 à Paris.
  const now = new Date("2026-11-26T17:00:00Z");
  const restaurants = [r("Bastille", "23:30"), r("Montmartre", "01:30"), r("Nation", "00:00")];

  it("français : trois restaurants, trois « \\u00a0: », aucune autre espace avant « : »", () => {
    const recap = closingRecap(closingPlan(restaurants, now), now, false)!;
    expect(count(recap, "\u00a0: ")).toBe(3);
    expect(recap).not.toMatch(WRONG_SPACE_FR);
    expect(recap.split(" · ").map((part) => part.split("\u00a0: ")[0])).toEqual(["Bastille", "Montmartre", "Nation"]);
  });

  it("anglais : trois « : » collés au nom, aucune espace avant", () => {
    const recap = closingRecap(closingPlan(restaurants, now), now, false, "en")!;
    expect(count(recap, ": ")).toBe(3);
    expect(recap).not.toMatch(ANY_SPACE_EN);
    expect(recap.split(" · ").map((part) => part.split(": ")[0])).toEqual(["Bastille", "Montmartre", "Nation"]);
  });

  it("restaurants sans heure ou déjà fermés : absents du récapitulatif, pas de séparateur en trop", () => {
    const plan = closingPlan([r("Bastille", "23:30"), r("Opéra", null), r("Pigalle", "17:00")], now);
    expect(closingRecap(plan, now, false)).toBe("Bastille\u00a0: jusqu'à 23:30");
    expect(closingRecap(plan, now, false, "en")).toBe("Bastille: until 11:30\u00a0PM");
  });

  it("nom saisi qui contient lui-même « : » : gardé tel quel, séparateur ajouté une seule fois", () => {
    const plan = closingPlan([r("Bar : Nord", "23:30"), r("Sud", "23:00")], now);
    expect(closingRecap(plan, now, false)).toBe("Bar : Nord\u00a0: jusqu'à 23:30 · Sud\u00a0: jusqu'à 23:00");
    expect(closingRecap(plan, now, false, "en")).toBe("Bar : Nord: until 11:30\u00a0PM · Sud: until 11:00\u00a0PM");
  });
});

describe("QA T101a — séparateur la nuit du changement d'heure (Europe/Paris)", () => {
  it("samedi 24 octobre 2026, 22:00 : fermeture à 02:30 (heure répétée) et à 01:00, séparateurs justes dans les deux langues", () => {
    const now = new Date("2026-10-24T20:00:00Z"); // 22:00 à Paris (été)
    const plan = closingPlan([r("Bastille", "02:30"), r("Montmartre", "01:00")], now);
    const fr = closingRecap(plan, now, false)!;
    const en = closingRecap(plan, now, false, "en")!;
    expect(count(fr, "\u00a0: ")).toBe(2);
    expect(fr).not.toMatch(WRONG_SPACE_FR);
    // Heure répétée : la première 02:30 (heure d'été) est précisée.
    expect(fr).toBe("Bastille\u00a0: jusqu'à demain 02:30 (heure d'été) · Montmartre\u00a0: jusqu'à demain 01:00");
    expect(count(en, ": ")).toBe(2);
    expect(en).not.toMatch(ANY_SPACE_EN);
  });

  it("samedi 28 mars 2026, 22:00 : fermeture à 02:30 (heure sautée), aucun séparateur cassé", () => {
    const now = new Date("2026-03-28T21:00:00Z"); // 22:00 à Paris (hiver)
    const plan = closingPlan([r("Bastille", "02:30"), r("Montmartre", "23:30")], now);
    const fr = closingRecap(plan, now, false);
    const en = closingRecap(plan, now, false, "en");
    expect(fr).not.toBeNull();
    expect(count(fr!, "\u00a0: ")).toBe(plan.ends.length);
    expect(fr!).not.toMatch(WRONG_SPACE_FR);
    expect(count(en!, ": ")).toBe(plan.ends.length);
    expect(en!).not.toMatch(ANY_SPACE_EN);
  });
});
