// T10b1 : statut lisible et heures de Paris d'une diffusion express (module pur).
import { describe, expect, it } from "vitest";
import {
  EXPRESS_STATUS_LABELS,
  expressDisplayStatus,
  formatExpressMoment,
  formatExpressUntil,
  type ExpressStatusInput,
} from "./display";
import { EXPRESS_MESSAGES } from "./rules";

const at = (iso: string) => new Date(iso);
const JARGON = /xibo|widget|playlist|layout|http|\b[1-5]\d\d\b|token|displaygroup|schedule|tâche|job/i;

describe("heures d'une diffusion express (heure de Paris)", () => {
  const now = at("2026-12-02T09:15:00Z"); // mercredi 2 décembre, 10:15 à Paris

  it("aujourd'hui, demain, hier, un autre jour, une autre année", () => {
    expect(formatExpressUntil(at("2026-12-02T17:30:00Z"), now)).toBe("jusqu'à 18:30");
    expect(formatExpressUntil(at("2026-12-03T01:00:00Z"), now)).toBe("jusqu'à demain 02:00");
    expect(formatExpressUntil(at("2026-12-03T17:30:00Z"), now)).toBe("jusqu'à demain 18:30");
    expect(formatExpressUntil(at("2026-12-01T17:30:00Z"), now)).toBe("jusqu'à hier 18:30");
    expect(formatExpressUntil(at("2026-12-05T17:30:00Z"), now)).toBe("jusqu'au samedi 5 décembre 18:30");
    expect(formatExpressUntil(at("2027-01-01T09:00:00Z"), now)).toBe("jusqu'au vendredi 1er janvier 2027 10:00");
    expect(formatExpressMoment(at("2026-12-02T09:05:00Z"), now)).toBe("10:05");
    expect(formatExpressMoment(at("2026-12-01T22:10:00Z"), now)).toBe("hier 23:10");
  });

  it("le jour est celui de Paris, pas celui d'UTC", () => {
    // 23:30 UTC le 2 = 00:30 le 3 à Paris.
    expect(formatExpressUntil(at("2026-12-02T23:30:00Z"), now)).toBe("jusqu'à demain 00:30");
    expect(formatExpressUntil(at("2026-12-02T23:30:00Z"), at("2026-12-02T23:10:00Z"))).toBe("jusqu'à 00:30");
  });

  it("changement d'heure de mars 2026 et 2027 : 03:30 juste après le saut", () => {
    expect(formatExpressUntil(at("2026-03-29T01:30:00Z"), at("2026-03-28T22:00:00Z"))).toBe("jusqu'à demain 03:30");
    expect(formatExpressUntil(at("2027-03-28T01:30:00Z"), at("2027-03-28T00:30:00Z"))).toBe("jusqu'à 03:30");
  });

  // T40 : un début de diffusion garde ses secondes (heure de la demande).
  it.each([
    ["2026-10-25T00:30:45Z", "02:30 (heure d'été)", "2:30 AM (summer time)"],
    ["2026-10-25T00:59:59.999Z", "02:59 (heure d'été)", "2:59 AM (summer time)"],
    ["2026-10-25T00:00:00.001Z", "02:00 (heure d'été)", "2:00 AM (summer time)"],
    ["2026-10-25T01:00:00.001Z", "02:00 (heure d'hiver)", "2:00 AM (winter time)"],
    ["2026-10-25T01:30:45.678Z", "02:30 (heure d'hiver)", "2:30 AM (winter time)"],
    ["2026-10-25T02:00:30Z", "03:00", "3:00 AM"],
  ])("heure répétée d'octobre avec des secondes : %s → « %s »", (iso, french, english) => {
    const instant = at(iso);
    const later = at("2026-10-25T04:00:00Z");
    expect(formatExpressMoment(instant, later)).toBe(french);
    expect(formatExpressMoment(instant, later, "en").replace(/\s/g, " ")).toBe(english);
    expect(formatExpressUntil(instant, later)).toBe(`jusqu'à ${french}`);
    // Affichage seulement : l'instant reçu n'est pas modifié.
    expect(instant.getTime()).toBe(at(iso).getTime());
  });

  it("changement d'heure d'octobre 2026 et 2027 : l'heure répétée précise été / hiver", () => {
    for (const day of ["2026-10-25", "2027-10-31"]) {
      const now = at(`${day}T00:10:00Z`);
      expect(formatExpressUntil(at(`${day}T00:30:00Z`), now)).toBe("jusqu'à 02:30 (heure d'été)");
      expect(formatExpressUntil(at(`${day}T01:30:00Z`), now)).toBe("jusqu'à 02:30 (heure d'hiver)");
      expect(formatExpressUntil(at(`${day}T02:30:00Z`), now)).toBe("jusqu'à 03:30");
    }
  });
});

describe("statut lisible d'une diffusion express", () => {
  const now = at("2026-12-02T09:15:00Z");
  const future = at("2026-12-02T17:30:00Z");
  const past = at("2026-12-02T09:00:00Z");
  const b = (over: Partial<ExpressStatusInput>): ExpressStatusInput => ({
    status: "pending",
    endsAt: future,
    xiboEventId: null,
    ...over,
  });
  const job = (status: string, error: string | null = null) => ({ status, error });

  it.each([
    ["en attente, tâche en cours", b({}), job("running"), "preparing", null],
    ["en attente, sans tâche", b({}), undefined, "preparing", null],
    ["en attente, tâche en échec (arrêtée par le worker)", b({}), job("failed", "boom 500"), "failed", EXPRESS_MESSAGES.failed],
    ["en cours", b({ status: "active", xiboEventId: 12 }), job("succeeded"), "live", null],
    ["en cours, fin passée (le worker n'a pas encore fini)", b({ status: "active", endsAt: past, xiboEventId: 12 }), job("succeeded"), "ended", null],
    ["en attente, fin passée", b({ endsAt: past }), job("pending"), "ended", null],
    ["terminée", b({ status: "ended", endsAt: past }), job("succeeded"), "ended", null],
    ["en échec", b({ status: "failed" }), job("failed", EXPRESS_MESSAGES.mediaNotReady), "failed", EXPRESS_MESSAGES.mediaNotReady],
    ["en échec, détail technique masqué", b({ status: "failed" }), job("failed", "HTTP 500 /api/schedule"), "failed", EXPRESS_MESSAGES.failed],
    ["annulée, encore dans le planning des écrans", b({ status: "cancelled", xiboEventId: 12 }), job("succeeded"), "stopping", null],
    ["annulée, retrait en cours", b({ status: "cancelled" }), job("pending"), "stopping", null],
    ["annulée, retrait en échec", b({ status: "cancelled" }), job("failed", EXPRESS_MESSAGES.cancelFailed), "stopping", EXPRESS_MESSAGES.cancelFailed],
    ["annulée, retirée", b({ status: "cancelled" }), job("succeeded"), "cancelled", null],
    [
      "annulée, arrêt en échec sans message lisible (tâche interrompue, erreur interne) : message d'arrêt",
      b({ status: "cancelled", xiboEventId: 12 }),
      job("failed", "Tâche interrompue trop souvent"),
      "stopping",
      EXPRESS_MESSAGES.cancelFailed,
    ],
    ["en attente, tâche en échec, fin passée : jamais « Terminée »", b({ endsAt: past }), job("failed", EXPRESS_MESSAGES.screenNotReady), "failed", EXPRESS_MESSAGES.screenNotReady],
    [
      "en attente, lancement en échec puis retrait après échec réussi, fin passée",
      b({ endsAt: past }),
      { ...job("succeeded"), requestStatus: "failed", failureError: EXPRESS_MESSAGES.mediaNotReady },
      "failed",
      EXPRESS_MESSAGES.mediaNotReady,
    ],
    [
      "en échec, retrait après échec réussi : le message du lancement reste",
      b({ status: "failed" }),
      { ...job("succeeded"), requestStatus: "failed", failureError: EXPRESS_MESSAGES.mediaNotReady },
      "failed",
      EXPRESS_MESSAGES.mediaNotReady,
    ],
    [
      "en échec, seul le retrait après échec a échoué : message générique",
      b({ status: "failed" }),
      { ...job("failed", "HTTP 500"), requestStatus: null, failureError: null },
      "failed",
      EXPRESS_MESSAGES.failed,
    ],
    [
      "annulée, retrait après échec réussi : « Annulée »",
      b({ status: "cancelled" }),
      { ...job("succeeded"), requestStatus: "failed", failureError: EXPRESS_MESSAGES.cancelFailed },
      "cancelled",
      null,
    ],
  ] as const)("%s", (_nom, input, lastJob, status, message) => {
    const shown = expressDisplayStatus(input, lastJob, now);
    expect(shown).toEqual({ status, label: EXPRESS_STATUS_LABELS[status], message });
  });

  it("libellés en français, sans jargon", () => {
    expect(Object.values(EXPRESS_STATUS_LABELS)).toEqual([
      "En cours",
      "En préparation",
      "Terminée",
      "Annulée",
      "Remplacée", // T10b1b
      "Arrêt en cours",
      "N'a pas pu être lancée",
      "Mise à jour", // T74
      "Peut-être en cours", // T74
    ]);
    for (const text of [...Object.values(EXPRESS_STATUS_LABELS), ...Object.values(EXPRESS_MESSAGES)]) {
      expect(text).not.toMatch(JARGON);
    }
  });
});
