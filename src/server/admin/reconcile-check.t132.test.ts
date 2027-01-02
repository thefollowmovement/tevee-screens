// T132 : le texte « vérification partielle » cite les trois raisons possibles
// (dernière publication en échec, dernière mise à jour d'une campagne en
// échec — depuis T51 —, élément manquant), en français et en anglais. Rien
// d'autre ne change : noms des campagnes arrêtées (T103), « aucun écart »,
// « écarts ». Date du jour du passage à l'heure d'hiver (25 octobre 2026) :
// 09:32 UTC = 10:32 à Paris (heure d'hiver, UTC+1).
import { describe, expect, it } from "vitest";
import { NBSP } from "@/test-utils/espaces";
import { reconcileCheckView } from "./reconcile-check";

const NOW = new Date("2026-10-25T12:00:00Z");
const FINISHED = new Date("2026-10-25T09:32:00Z");

function done(result: unknown) {
  return {
    id: "tache-reconcile-t132",
    status: "succeeded" as const,
    payload: { result },
    error: null,
    finishedAt: FINISHED,
    updatedAt: FINISHED,
  };
}

const FR_PARTIAL =
  "Revérifié à 10:32\u00a0: vérification partielle, une partie de l'écran n'a pas pu être comparée (dernière publication ou mise à jour d'une campagne en échec, ou élément manquant).";
const EN_PARTIAL = `Checked again at 10:32${NBSP}AM: partial check, part of the screen couldn't be compared (last publish or campaign update failed, or an item is missing).`;

describe("vérification partielle (campagne en cours dont la dernière mise à jour a échoué) : les trois raisons", () => {
  it("français : nouvelle phrase, puis le reste comme avant", () => {
    const clean = reconcileCheckView(done({ outcome: "checked", drifts: 0, partial: true }), NOW, "fr", { showCampaigns: true });
    expect(clean).toMatchObject({ state: "partial", active: false });
    expect(clean.text).toBe(`${FR_PARTIAL} Aucun écart sur la partie comparée.`);
    expect(reconcileCheckView(done({ outcome: "checked", drifts: 1, partial: true }), NOW, "fr", { showCampaigns: true }).text).toBe(
      `${FR_PARTIAL} 1 écart toujours présent.`,
    );
    expect(reconcileCheckView(done({ outcome: "checked", drifts: 3, partial: true }), NOW, "fr", { showCampaigns: true }).text).toBe(
      `${FR_PARTIAL} 3 écarts toujours présents.`,
    );
  });

  it("anglais : nouvelle phrase, puis le reste comme avant", () => {
    const clean = reconcileCheckView(done({ outcome: "checked", drifts: 0, partial: true }), NOW, "en", { showCampaigns: true });
    expect(clean).toMatchObject({ state: "partial", active: false });
    expect(clean.text).toBe(`${EN_PARTIAL} No differences on the compared part.`);
    expect(reconcileCheckView(done({ outcome: "checked", drifts: 1, partial: true }), NOW, "en", { showCampaigns: true }).text).toBe(
      `${EN_PARTIAL} 1 difference still there.`,
    );
    expect(reconcileCheckView(done({ outcome: "checked", drifts: 2, partial: true }), NOW, "en", { showCampaigns: true }).text).toBe(
      `${EN_PARTIAL} 2 differences still there.`,
    );
  });

  it("aucun terme technique de Xibo dans la phrase", () => {
    for (const text of [FR_PARTIAL, EN_PARTIAL]) {
      expect(text).not.toMatch(/xibo|layout|display|schedule|event|playlist|widget/i);
    }
  });
});

describe("vérification partielle avec campagnes arrêtées (T103) : nouvelle phrase suivie des noms, comme avant", () => {
  it("une campagne, français et anglais", () => {
    const result = { outcome: "checked", drifts: 0, partial: true, campaigns: ["Soldes d'hiver"] };
    expect(reconcileCheckView(done(result), NOW, "fr", { showCampaigns: true }).text).toBe(
      `${FR_PARTIAL} Aucun écart sur la partie comparée. La campagne «\u00a0Soldes d'hiver\u00a0» n'est plus prévue sur cet écran, mais sa dernière mise à jour a échoué\u00a0: elle passe peut-être encore.`,
    );
    expect(reconcileCheckView(done(result), NOW, "en", { showCampaigns: true }).text).toBe(
      `${EN_PARTIAL} No differences on the compared part. Campaign “Soldes d'hiver” is no longer scheduled on this screen, but its last update failed: it may still be showing.`,
    );
  });

  it("deux campagnes, français et anglais", () => {
    const result = { outcome: "checked", drifts: 1, partial: true, campaigns: ["Brunch", "Menu du midi"] };
    expect(reconcileCheckView(done(result), NOW, "fr", { showCampaigns: true }).text).toBe(
      `${FR_PARTIAL} 1 écart toujours présent. Les campagnes «\u00a0Brunch\u00a0», «\u00a0Menu du midi\u00a0» ne sont plus prévues sur cet écran, mais leur dernière mise à jour a échoué\u00a0: elles passent peut-être encore.`,
    );
    expect(reconcileCheckView(done(result), NOW, "en", { showCampaigns: true }).text).toBe(
      `${EN_PARTIAL} 1 difference still there. Campaigns “Brunch”, “Menu du midi” are no longer scheduled on this screen, but their last update failed: they may still be showing.`,
    );
  });

  it("noms masqués (vérification faite pour un autre client) : la nouvelle phrase seule", () => {
    const result = { outcome: "checked", drifts: 0, partial: true, campaigns: ["Soldes d'hiver"] };
    for (const [locale, sentence, rest] of [
      ["fr", FR_PARTIAL, "Aucun écart sur la partie comparée."],
      ["en", EN_PARTIAL, "No differences on the compared part."],
    ] as const) {
      const view = reconcileCheckView(done(result), NOW, locale, { showCampaigns: false });
      expect(view.state).toBe("partial");
      expect(view.text).toBe(`${sentence} ${rest}`);
    }
  });
});

describe("résultats complets : inchangés", () => {
  it("aucun écart", () => {
    const fr = reconcileCheckView(done({ outcome: "checked", drifts: 0 }), NOW, "fr", { showCampaigns: true });
    expect(fr).toMatchObject({ state: "clean", text: "Revérifié à 10:32\u00a0: aucun écart." });
    expect(reconcileCheckView(done({ outcome: "checked", drifts: 0 }), NOW, "en", { showCampaigns: true })).toMatchObject({
      state: "clean",
      text: `Checked again at 10:32${NBSP}AM: no differences.`,
    });
  });

  it("écarts", () => {
    expect(reconcileCheckView(done({ outcome: "checked", drifts: 1 }), NOW, "fr", { showCampaigns: true })).toMatchObject({
      state: "drifts",
      text: "Revérifié à 10:32\u00a0: 1 écart toujours présent.",
    });
    expect(reconcileCheckView(done({ outcome: "checked", drifts: 2 }), NOW, "fr", { showCampaigns: true }).text).toBe(
      "Revérifié à 10:32\u00a0: 2 écarts toujours présents.",
    );
    expect(reconcileCheckView(done({ outcome: "checked", drifts: 2 }), NOW, "en", { showCampaigns: true })).toMatchObject({
      state: "drifts",
      text: `Checked again at 10:32${NBSP}AM: 2 differences still there.`,
    });
  });

  it("des noms de campagnes sans « partiel » ne sont jamais cités (lecture du résultat inchangée)", () => {
    const view = reconcileCheckView(done({ outcome: "checked", drifts: 0, campaigns: ["Soldes d'hiver"] }), NOW, "fr", { showCampaigns: true });
    expect(view).toMatchObject({ state: "clean", text: "Revérifié à 10:32\u00a0: aucun écart." });
  });
});
