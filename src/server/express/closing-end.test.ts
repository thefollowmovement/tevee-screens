import { describe, expect, it } from "vitest";
import { closingPlan, closingRecap, closingRefusal, joinNames } from "./closing-end";

// Jeudi 26 novembre 2026, 18:00 à Paris.
const now = new Date("2026-11-26T17:00:00Z");
const r = (name: string, closingTime: string | null) => ({ id: name.toLowerCase(), name, closingTime });

describe("« Jusqu'à la fermeture » : plan et message de refus", () => {
  it("fin de chaque restaurant, sans refus", () => {
    const plan = closingPlan([r("Bastille", "23:30"), r("Montmartre", "01:30")], now);
    expect(plan.ends.map((e) => e.endsAt.toISOString())).toEqual(["2026-11-26T22:30:00.000Z", "2026-11-27T00:30:00.000Z"]);
    expect(closingRefusal(plan, false)).toBeNull();
  });

  it("nomme les restaurants sans heure et déjà fermés", () => {
    const plan = closingPlan([r("Bastille", null), r("Nation", null), r("Montmartre", "17:00"), r("Opéra", "23:00")], now);
    expect(closingRefusal(plan, false)).toBe("Bastille et Nation n'ont pas d'heure de fermeture. Montmartre est déjà fermé.");
    expect(closingRefusal(closingPlan([r("Bastille", null)], now), false)).toBe("Bastille n'a pas d'heure de fermeture.");
    expect(closingRefusal(closingPlan([r("A", "17:00"), r("B", "18:04")], now), false)).toBe("A et B sont déjà fermés.");
  });

  it("client à un seul restaurant : « votre commerce », jamais « restaurant »", () => {
    expect(closingRefusal(closingPlan([r("Bastille", null)], now), true)).toBe(
      "Indiquez d'abord l'heure de fermeture de votre commerce.",
    );
    expect(closingRefusal(closingPlan([r("Bastille", "17:00")], now), true)).toBe("Le commerce est déjà fermé.");
  });

  it("récapitulatif : séparateur « : » précédé d'une espace insécable en français, sans espace en anglais (T101a)", () => {
    const plan = closingPlan([r("Bastille", "23:30"), r("Montmartre", "01:30")], now);
    // Texte exact : l'espace avant « : » est une espace insécable (U+00A0), jamais une espace ordinaire.
    expect(closingRecap(plan, now, false)).toBe("Bastille\u00a0: jusqu'à 23:30 · Montmartre\u00a0: jusqu'à demain 01:30");
    expect(closingRecap(plan, now, false, "fr")).toBe("Bastille\u00a0: jusqu'à 23:30 · Montmartre\u00a0: jusqu'à demain 01:30");
    // Anglais : « : » collé au nom ; l'espace avant AM/PM est insécable (formatWallTime).
    expect(closingRecap(plan, now, false, "en")).toBe("Bastille: until 11:30\u00a0PM · Montmartre: until tomorrow at 1:30\u00a0AM");
    // Un seul commerce : pas de nom, donc pas de séparateur.
    expect(closingRecap(plan, now, true)).toBe("jusqu'à 23:30");
    expect(closingRecap(closingPlan([r("Bastille", null)], now), now, false)).toBeNull();
  });

  it("joinNames", () => {
    expect(joinNames(["A", "B", "C"])).toBe("A, B et C");
    expect(joinNames([])).toBe("");
  });
});

describe("T15d — restaurants ouverts 24 h/24", () => {
  const allDay = (name: string, closingTime: string | null = "23:30") => ({ ...r(name, closingTime), openAllDay: true });

  it("jamais de fin calculée, même avec une heure gardée ; nommés dans le refus", () => {
    const plan = closingPlan([allDay("Bastille"), r("Montmartre", "01:30")], now);
    expect(plan.allDay).toEqual(["Bastille"]);
    expect(plan.ends.map((e) => e.name)).toEqual(["Montmartre"]);
    expect(closingRefusal(plan, false)).toBe("Bastille est ouvert 24 h/24.");
    expect(closingRefusal(closingPlan([allDay("A"), allDay("B", null), r("C", null)], now), false)).toBe(
      "C n'a pas d'heure de fermeture. A et B sont ouverts 24 h/24.",
    );
  });

  it("un seul commerce : raison sans le mot « restaurant »", () => {
    const message = closingRefusal(closingPlan([allDay("Bastille")], now), true);
    expect(message).toBe("Ouvert 24 h/24\u00a0: choisissez une autre fin.");
    expect(message).not.toMatch(/restaurant/i);
  });
});
