// T100a : résultat d'une revérification en échec (page « Écarts avec Xibo »).
// La raison est écrite en français par le worker. « Xibo n'a pas répondu »
// est reconnu, et le début « Vérification impossible : » est retiré avant de
// citer une raison, que l'espace avant « : » soit ordinaire (tâche déjà en
// base), insécable ou fine insécable.
import { describe, expect, it } from "vitest";
import { translateAdmin } from "@/i18n/admin";
import { NBSP, NNBSP, spaceVariants } from "@/test-utils/espaces";
import { RECONCILE_XIBO_FAILED, reconcileCheckView } from "./reconcile-check";

const NOW = new Date("2026-03-29T10:00:00Z");

function failed(error: string | null) {
  return {
    id: "tache-reconcile",
    status: "failed" as const,
    payload: {},
    error,
    finishedAt: new Date("2026-03-29T01:30:00Z"),
    updatedAt: new Date("2026-03-29T01:30:00Z"),
  };
}

describe("« Xibo n'a pas répondu » reconnu sous les trois écritures", () => {
  it("français et anglais : le texte du dictionnaire, jamais « Vérification impossible : Vérification impossible : … »", () => {
    for (const error of spaceVariants(RECONCILE_XIBO_FAILED).all) {
      for (const locale of ["fr", "en"] as const) {
        const view = reconcileCheckView(failed(error), NOW, locale, { showCampaigns: true });
        expect(view, JSON.stringify(error)).toMatchObject({ state: "failed", active: false });
        expect(view.text).toBe(translateAdmin(locale, "admin.check.xiboFailed"));
      }
      // Espaces autour (texte relu de la base) : toujours reconnu.
      expect(reconcileCheckView(failed(`  ${error}\n`), NOW, "en", { showCampaigns: true }).text).toBe(translateAdmin("en", "admin.check.xiboFailed"));
    }
  });
});

describe("début « Vérification impossible : » retiré quelle que soit l'espace", () => {
  const REASON = "lecture des écrans à vérifier en échec.";

  it("raison déjà formulée par le worker : citée une seule fois, le reste tel qu'écrit", () => {
    for (const prefix of ["Vérification impossible : ", `Vérification impossible${NBSP}: `, `Vérification impossible${NNBSP}: `]) {
      const fr = reconcileCheckView(failed(`${prefix}${REASON}`), NOW, "fr", { showCampaigns: true }).text;
      expect(fr, JSON.stringify(prefix)).toBe(translateAdmin("fr", "admin.check.failed", { reason: REASON }));
      expect(fr.match(/Vérification impossible/g)).toHaveLength(1);
      // Anglais : jamais la raison française.
      expect(reconcileCheckView(failed(`${prefix}${REASON}`), NOW, "en", { showCampaigns: true }).text).toBe(translateAdmin("en", "admin.check.failedGeneric"));
    }
    // Reste à espace insécable : gardé tel quel (jamais réécrit).
    const rest = `Xibo indisponible${NBSP}; réessayez.`;
    expect(reconcileCheckView(failed(`Vérification impossible : ${rest}`), NOW, "fr", { showCampaigns: true }).text).toBe(
      translateAdmin("fr", "admin.check.failed", { reason: rest }),
    );
  });

  it("raison sans ce début : citée telle quelle", () => {
    for (const reason of ["Réconciliation\u00a0: lecture des écrans à vérifier en échec."]) {
      expect(reconcileCheckView(failed(reason), NOW, "fr", { showCampaigns: true }).text, JSON.stringify(reason)).toBe(
        translateAdmin("fr", "admin.check.failed", { reason }),
      );
    }
  });

  // T186 : un début voisin (autre casse, autres blancs avant « : ») est désormais reconnu et retiré.
  it("raison avec un début voisin : début retiré (T186)", () => {
    for (const reason of [
      `Vérification impossible: ${REASON}`,
      `vérification impossible : ${REASON}`,
      `Vérification impossible\t: ${REASON}`,
    ]) {
      expect(reconcileCheckView(failed(reason), NOW, "fr", { showCampaigns: true }).text, JSON.stringify(reason)).toBe(
        translateAdmin("fr", "admin.check.failed", { reason: REASON }),
      );
    }
  });

  it("texte voisin de « Xibo n'a pas répondu » : pas reconnu (début retiré et reste cité en français, T186 ; message générique en anglais)", () => {
    const near = RECONCILE_XIBO_FAILED.replace(/\s:/, ":");
    expect(reconcileCheckView(failed(near), NOW, "en", { showCampaigns: true }).text).toBe(translateAdmin("en", "admin.check.failedGeneric"));
    expect(reconcileCheckView(failed(near), NOW, "fr", { showCampaigns: true }).text).toBe(
      translateAdmin("fr", "admin.check.failed", { reason: near.replace(/^[^:]*: /, "") }),
    );
  });
});
