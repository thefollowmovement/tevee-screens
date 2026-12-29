// T138 : revérification en échec dont la raison se réduit au seul début
// « Vérification impossible : » (espace de fin rognée par `trim()`, ou rien
// après) → message générique, jamais le début écrit deux fois. Une raison avec
// du texte après le début est toujours citée une fois, début retiré.
//
// Raison absente ou faite d'espaces seulement : inchangé, message « Xibo n'a
// pas répondu » (comportement figé par `drifts.t13b` et `cas-limites.t16c1.qa`).
import { describe, expect, it } from "vitest";
import { RECONCILE_XIBO_FAILED, reconcileCheckView } from "./reconcile-check";

const NOW = new Date("2026-03-29T10:00:00Z");

const GENERIC_FR = "Vérification impossible pour le moment\u00a0: réessayez dans quelques minutes.";
const GENERIC_EN = "Check failed: try again in a few minutes.";
const XIBO_FR = "Vérification impossible\u00a0: Xibo n'a pas répondu, réessayez dans quelques minutes.";
const XIBO_EN = "Check failed: Xibo didn't respond, try again in a few minutes.";

function failed(error: string | null) {
  return {
    id: "tache-reconcile",
    status: "failed" as const,
    payload: {},
    error,
    // Nuit du passage à l'heure d'été (dimanche 29 mars 2026, Paris).
    finishedAt: new Date("2026-03-29T01:30:00Z"),
    updatedAt: new Date("2026-03-29T01:30:00Z"),
  };
}

/** Nombre d'apparitions de « Vérification impossible », quelle que soit la suite. */
function prefixCount(text: string): number {
  return text.split("Vérification impossible").length - 1;
}

describe("raison réduite au début « Vérification impossible : »", () => {
  const PREFIX_ONLY = [
    "Vérification impossible :",
    "Vérification impossible\u00a0:",
    "Vérification impossible\u202f:",
    "Vérification impossible\u202f: ",
    "Vérification impossible :   ",
    "Vérification impossible\u00a0:\u00a0",
    "  Vérification impossible :\n",
  ];

  it("français : message générique exact, le début n'apparaît qu'une fois", () => {
    for (const error of PREFIX_ONLY) {
      const view = reconcileCheckView(failed(error), NOW, "fr", { showCampaigns: true });
      expect(view, JSON.stringify(error)).toEqual({
        jobId: "tache-reconcile",
        active: false,
        state: "failed",
        text: GENERIC_FR,
      });
      expect(prefixCount(view.text)).toBe(1);
    }
  });

  it("anglais : message générique exact", () => {
    for (const error of PREFIX_ONLY) {
      const view = reconcileCheckView(failed(error), NOW, "en", { showCampaigns: true });
      expect(view, JSON.stringify(error)).toMatchObject({ active: false, state: "failed", text: GENERIC_EN });
    }
  });

  it("langue par défaut (français) : même résultat", () => {
    expect(reconcileCheckView(failed("Vérification impossible :"), NOW, "fr", { showCampaigns: true }).text).toBe(GENERIC_FR);
  });
});

describe("raison avec du texte après le début : inchangé", () => {
  it("début retiré, raison citée une fois, avec l'insécable du gabarit", () => {
    for (const error of ["Vérification impossible : Xibo a refusé", "Vérification impossible\u00a0: Xibo a refusé"]) {
      const view = reconcileCheckView(failed(error), NOW, "fr", { showCampaigns: true });
      expect(view, JSON.stringify(error)).toMatchObject({ active: false, state: "failed" });
      expect(view.text).toBe("Vérification impossible\u00a0: Xibo a refusé");
      expect(prefixCount(view.text)).toBe(1);
      expect(reconcileCheckView(failed(error), NOW, "en", { showCampaigns: true }).text).toBe(GENERIC_EN);
    }
  });

  it("raison sans le début : citée telle quelle après le début", () => {
    expect(reconcileCheckView(failed("écran absent."), NOW, "fr", { showCampaigns: true }).text).toBe("Vérification impossible\u00a0: écran absent.");
    expect(reconcileCheckView(failed("écran absent."), NOW, "en", { showCampaigns: true }).text).toBe(GENERIC_EN);
  });
});

describe("cas déjà traités : inchangés", () => {
  it("« Xibo n'a pas répondu » : son texte, dans chaque langue", () => {
    expect(reconcileCheckView(failed(RECONCILE_XIBO_FAILED), NOW, "fr", { showCampaigns: true }).text).toBe(XIBO_FR);
    expect(reconcileCheckView(failed(RECONCILE_XIBO_FAILED), NOW, "en", { showCampaigns: true }).text).toBe(XIBO_EN);
  });

  it("raison absente ou faite d'espaces seulement : message « Xibo n'a pas répondu », le début une seule fois", () => {
    for (const error of [null, "", "   "]) {
      for (const [locale, expected] of [["fr", XIBO_FR], ["en", XIBO_EN]] as const) {
        const view = reconcileCheckView(failed(error), NOW, locale, { showCampaigns: true });
        expect(view, `${locale} ${JSON.stringify(error)}`).toMatchObject({ active: false, state: "failed", text: expected });
        expect(prefixCount(view.text)).toBe(locale === "fr" ? 1 : 0);
      }
    }
  });
});
