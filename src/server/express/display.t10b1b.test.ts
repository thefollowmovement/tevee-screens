// T10b1b : statut affiché d'une diffusion remplacée par une plus récente (module pur).
import { describe, expect, it } from "vitest";
import { expressDisplayStatus, type ExpressStatusInput } from "./display";
import { EXPRESS_MESSAGES } from "./rules";

const now = new Date("2026-12-02T09:15:00Z");
const replaced = (over: Partial<ExpressStatusInput> = {}): ExpressStatusInput => ({
  status: "cancelled",
  cancelReason: "replaced",
  endsAt: new Date(now.getTime() + 3_600_000),
  xiboEventId: null,
  ...over,
});

describe("diffusion remplacée par une plus récente", () => {
  it("retirée des écrans → « Remplacée » (pas « Annulée »)", () => {
    expect(expressDisplayStatus(replaced(), { status: "succeeded", error: null }, now)).toEqual({
      status: "replaced",
      label: "Remplacée",
      message: null,
    });
    // Après un retrait après échec réussi, aussi.
    expect(
      expressDisplayStatus(replaced(), { status: "succeeded", error: null, requestStatus: "failed", failureError: null }, now)
        .label,
    ).toBe("Remplacée");
    // Fin passée entre-temps : toujours « Remplacée ».
    expect(expressDisplayStatus(replaced({ endsAt: new Date(now.getTime() - 1) }), undefined, now).label).toBe("Remplacée");
  });

  it("encore dans Xibo, retrait en cours ou en échec → « Arrêt en cours » (jamais « Remplacée » avant)", () => {
    expect(expressDisplayStatus(replaced({ xiboEventId: 12 }), { status: "succeeded", error: null }, now).label).toBe(
      "Arrêt en cours",
    );
    expect(expressDisplayStatus(replaced(), { status: "running", error: null }, now).label).toBe("Arrêt en cours");
    expect(expressDisplayStatus(replaced({ xiboEventId: 12 }), { status: "failed", error: "boom" }, now)).toEqual({
      status: "stopping",
      label: "Arrêt en cours",
      message: EXPRESS_MESSAGES.cancelFailed,
    });
  });

  it("la raison ne compte que pour une diffusion annulée ; sans raison, « Annulée »", () => {
    expect(expressDisplayStatus(replaced({ cancelReason: null }), undefined, now).label).toBe("Annulée");
    expect(expressDisplayStatus(replaced({ status: "active" }), undefined, now).label).toBe("En cours");
    expect(expressDisplayStatus(replaced({ status: "ended" }), undefined, now).label).toBe("Terminée");
  });
});
