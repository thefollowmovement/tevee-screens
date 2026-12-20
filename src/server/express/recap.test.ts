// T10b2a : récapitulatif de la diffusion express (module pur) et
// avertissement d'une diffusion en cours dont la mise à jour a échoué.
import { describe, expect, it } from "vitest";
import { EXPRESS_LIVE_WARNING, expressLiveWarning } from "./display";
import { durationLabel, endSummary, replacementParts, screensCountLabel } from "./recap";

const input = (fin: string, extra: Partial<{ dureeMinutes: string; heureFin: string; dateFin: string }> = {}) => ({
  fin,
  dureeMinutes: "",
  heureFin: "",
  dateFin: "",
  ...extra,
});

describe("récapitulatif", () => {
  it("compteur : singulier / pluriel, « dans M restaurants » seulement à plusieurs restaurants", () => {
    expect(screensCountLabel(0, 0, false)).toBe("0 écran");
    expect(screensCountLabel(1, 1, false)).toBe("1 écran");
    expect(screensCountLabel(3, 1, false)).toBe("3 écrans");
    expect(screensCountLabel(32, 8, true)).toBe("32 écrans dans 8 restaurants");
    expect(screensCountLabel(1, 1, true)).toBe("1 écran dans 1 restaurant");
    expect(screensCountLabel(0, 0, true)).toBe("0 écran");
  });

  it("durées", () => {
    expect(durationLabel(60)).toBe("1 heure");
    expect(durationLabel(120)).toBe("2 heures");
    expect(durationLabel(30)).toBe("30 minutes");
    expect(durationLabel(90)).toBe("1 h 30");
  });

  it("fin en clair : pendant, jusqu'à (aujourd'hui / demain), jusqu'au", () => {
    const now = new Date("2026-11-26T10:00:00Z"); // 11:00 à Paris
    expect(endSummary(input("duree", { dureeMinutes: "60" }), now)).toBe("pendant 1 heure");
    expect(endSummary(input("heure", { heureFin: "18:30" }), now)).toBe("jusqu'à 18:30");
    expect(endSummary(input("heure", { heureFin: "09:00" }), now)).toBe("jusqu'à demain 09:00");
    expect(endSummary(input("date", { dateFin: "2026-11-28T18:30" }), now)).toBe("jusqu'au samedi 28 novembre 18:30");
    expect(endSummary(input("heure", { heureFin: "" }), now)).toBeNull();
    expect(endSummary(input("date", { dateFin: "2026-11-20T18:30" }), now)).toBeNull();
    expect(endSummary(input("fermeture"), now)).toBeNull();
  });

  it("hors bornes du service (moins de 5 min, plus de 7 jours) : « à préciser » (null)", () => {
    const now = new Date("2026-11-26T10:00:00Z"); // 11:00 à Paris
    expect(endSummary(input("date", { dateFin: "2026-11-26T11:03" }), now)).toBeNull();
    expect(endSummary(input("heure", { heureFin: "11:04" }), now)).toBeNull();
    expect(endSummary(input("date", { dateFin: "2026-11-26T11:05" }), now)).toBe("jusqu'à 11:05");
    expect(endSummary(input("date", { dateFin: "2026-12-03T11:00" }), now)).toBe("jusqu'au jeudi 3 décembre 11:00");
    expect(endSummary(input("date", { dateFin: "2026-12-03T11:01" }), now)).toBeNull();
    expect(endSummary(input("duree", { dureeMinutes: "3" }), now)).toBeNull();
    expect(endSummary(input("duree", { dureeMinutes: "20000" }), now)).toBeNull();
  });

  it("changement d'heure : heure inexistante (mars) refusée, heure répétée (octobre) signalée", () => {
    // Samedi 28 mars 2026, 12:00 à Paris : 02:30 demain n'existe pas.
    expect(endSummary(input("heure", { heureFin: "02:30" }), new Date("2026-03-28T11:00:00Z"))).toBeNull();
    // Samedi 24 octobre 2026, 23:00 à Paris : 02:30 demain existe deux fois → la première.
    expect(endSummary(input("heure", { heureFin: "02:30" }), new Date("2026-10-24T21:00:00Z"))).toBe(
      "jusqu'à demain 02:30 (heure d'été)",
    );
  });

  it("« Remplacera … » : seulement les écrans cochés, noms triés, visuel de l'ancienne", () => {
    const names = new Map([
      ["v", "Vitrine"],
      ["t", "Terrasse"],
      ["c", "Cuisine"],
    ]);
    const replacements = [
      { mediaName: "Promo", screenIds: ["v", "t"] },
      { mediaName: "Menu", screenIds: ["c"] },
    ];
    expect(replacementParts(replacements, new Set(["v", "t"]), names)).toEqual(["Terrasse, Vitrine (« Promo »)"]);
    expect(replacementParts(replacements, new Set(["v", "c"]), names)).toEqual(["Vitrine (« Promo »)", "Cuisine (« Menu »)"]);
    expect(replacementParts(replacements, new Set(), names)).toEqual([]);
    // Un écran inconnu (pas dans la liste du client) n'est jamais nommé.
    expect(replacementParts([{ mediaName: "X", screenIds: ["zz"] }], new Set(["zz"]), names)).toEqual([]);
  });

  it("T78 : mêmes diffusions dans un autre ordre → un seul groupe ; l'ordre affiché ne change pas", () => {
    const names = new Map([["c", "Comptoir"], ["t", "Terrasse"], ["v", "Vitrine"]]);
    const all = new Set(names.keys());
    // « Promo » passe deux fois (Comptoir, puis Terrasse) : Comptoir a « Promo, Menu », Terrasse « Menu, Promo ».
    const list = [
      { mediaName: "Promo", screenIds: ["c"] },
      { mediaName: "Menu", screenIds: ["c", "t"] },
      { mediaName: "Promo", screenIds: ["t", "v"] },
    ];
    expect(replacementParts(list, all, names)).toEqual(["Comptoir, Terrasse (« Promo », « Menu »)", "Vitrine (« Promo »)"]);
    expect(replacementParts(list, all, names, "en")).toEqual(["Comptoir, Terrasse (“Promo”, “Menu”)", "Vitrine (“Promo”)"]);
  });

  it("T61 : plusieurs diffusions sur un écran → l'écran une seule fois, avec toutes ses diffusions", () => {
    const names = new Map([
      ["c", "Comptoir"],
      ["t", "Terrasse"],
      ["v", "Vitrine"],
      ["c2", "Comptoir"],
    ]);
    const parts = (list: [string, string[]][], locale?: "en") =>
      replacementParts(
        list.map(([mediaName, screenIds]) => ({ mediaName, screenIds })),
        new Set(list.flatMap(([, ids]) => ids)),
        names,
        locale,
      );
    const two: [string, string[]][] = [["Café minute", ["c"]], ["Cidre minute", ["c"]]];
    expect(parts(two)).toEqual(["Comptoir (« Café minute », « Cidre minute »)"]);
    expect(parts(two, "en")).toEqual(["Comptoir (“Café minute”, “Cidre minute”)"]);
    // Écrans avec les mêmes diffusions : toujours regroupés ; les autres à part.
    expect(parts([["Café minute", ["v", "t", "c"]], ["Cidre minute", ["c", "v"]]])).toEqual([
      "Comptoir, Vitrine (« Café minute », « Cidre minute »)",
      "Terrasse (« Café minute »)",
    ]);
    // Deux écrans différents du même nom restent deux écrans.
    expect(parts([["Café minute", ["c", "c2"]]])).toEqual(["Comptoir, Comptoir (« Café minute »)"]);
    expect(parts([["Café minute", ["c", "c2"]], ["Cidre minute", ["c2"]]])).toEqual([
      "Comptoir (« Café minute »)",
      "Comptoir (« Café minute », « Cidre minute »)",
    ]);
    // Deux diffusions du même visuel : son nom une seule fois.
    expect(parts([["Café minute", ["c"]], ["Café minute", ["c"]]])).toEqual(["Comptoir (« Café minute »)"]);
  });
});

describe("avertissement d'une diffusion en cours (reprise T10b1b)", () => {
  const now = new Date("2026-11-26T10:00:00Z");
  const live = { status: "active" as const, endsAt: new Date("2026-11-26T11:00:00Z"), xiboEventId: 5 };
  it("seulement « En cours » avec une dernière tâche en échec", () => {
    expect(expressLiveWarning(live, { status: "failed", error: "HTTP 500" }, now)).toBe(EXPRESS_LIVE_WARNING);
    expect(expressLiveWarning(live, { status: "succeeded", error: null }, now)).toBeNull();
    expect(expressLiveWarning(live, { status: "running", error: null }, now)).toBeNull();
    expect(expressLiveWarning(live, undefined, now)).toBeNull();
    // Fin passée → « Terminée » : pas d'avertissement.
    expect(expressLiveWarning({ ...live, endsAt: new Date("2026-11-26T09:00:00Z") }, { status: "failed", error: null }, now)).toBeNull();
    // Annulée (arrêt en échec) : c'est le message d'arrêt qui s'affiche, pas l'avertissement.
    expect(expressLiveWarning({ ...live, status: "cancelled" }, { status: "failed", error: null }, now)).toBeNull();
    expect(EXPRESS_LIVE_WARNING).not.toMatch(/xibo|http|tâche|\b[45]\d\d\b/i);
  });
});
