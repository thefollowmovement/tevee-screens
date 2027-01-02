// QA T10b1, tour 2 : statut affiché aux limites (fin pile maintenant, tâche en
// attente après la fin, retrait après échec) et heures de Paris autour des
// changements d'heure 2026 / 2027, de minuit et du changement d'année.
import { describe, expect, it } from "vitest";
import {
  EXPRESS_STATUS_LABELS,
  expressDisplayStatus,
  formatExpressMoment,
  formatExpressUntil,
  type ExpressJobInput,
  type ExpressStatusInput,
} from "./display";
import { EXPRESS_MESSAGES } from "./rules";

const at = (iso: string) => new Date(iso);
const now = at("2026-12-02T09:15:00Z");
const b = (over: Partial<ExpressStatusInput>): ExpressStatusInput => ({
  status: "pending",
  endsAt: at("2026-12-02T17:30:00Z"),
  xiboEventId: null,
  ...over,
});
const job = (over: Partial<ExpressJobInput> & { status: string }): ExpressJobInput => ({ error: null, ...over });
const shown = (input: ExpressStatusInput, lastJob: ExpressJobInput | undefined, when = now) =>
  expressDisplayStatus(input, lastJob, when);

describe("QA T10b1 tour 2 — « Terminée » / « N'a pas pu être lancée » / « Annulée » aux limites", () => {
  const exact = now;
  const plus1 = new Date(now.getTime() + 1);
  const minus1 = new Date(now.getTime() - 1);

  it("fin pile maintenant : « Terminée » (en attente ou en cours) ; 1 ms plus tard : pas encore", () => {
    expect(shown(b({ endsAt: exact }), undefined).status).toBe("ended");
    expect(shown(b({ status: "active", endsAt: exact, xiboEventId: 7 }), job({ status: "succeeded" })).status).toBe("ended");
    expect(shown(b({ endsAt: plus1 }), undefined).status).toBe("preparing");
    expect(shown(b({ status: "active", endsAt: plus1, xiboEventId: 7 }), job({ status: "succeeded" })).status).toBe("live");
  });

  it("tâche de lancement encore en attente / en cours / en pause après la fin : « Terminée » (jamais « En préparation »)", () => {
    for (const status of ["pending", "running", "waiting"]) {
      for (const endsAt of [exact, minus1]) {
        expect(shown(b({ endsAt }), job({ status })).status).toBe("ended");
      }
    }
  });

  it("nouvel essai prévu après une erreur (tâche « en attente » avec un message) : « En préparation », aucun message d'échec", () => {
    const retry = job({ status: "pending", error: "Erreur interne\u00a0; nouvel essai prévu." });
    expect(shown(b({}), retry)).toEqual({ status: "preparing", label: "En préparation", message: null });
    expect(shown(b({}), { ...retry, requestStatus: "pending", failureError: EXPRESS_MESSAGES.mediaNotReady })).toMatchObject({
      status: "preparing",
      message: null,
    });
  });

  it("en attente, lancement en échec : « N'a pas pu être lancée » à la fin pile, avant et après", () => {
    for (const endsAt of [plus1, exact, minus1]) {
      const r = shown(b({ endsAt }), job({ status: "failed", error: EXPRESS_MESSAGES.screenNotReady }));
      expect(r).toEqual({ status: "failed", label: "N'a pas pu être lancée", message: EXPRESS_MESSAGES.screenNotReady });
    }
  });

  it("en attente, lancement en échec puis retrait après échec encore en attente : reste « N'a pas pu être lancée » (message du lancement)", () => {
    const r = shown(b({ endsAt: minus1 }), {
      status: "pending",
      error: null,
      requestStatus: "failed",
      failureError: EXPRESS_MESSAGES.mediaNotReady,
    });
    expect(r).toEqual({ status: "failed", label: "N'a pas pu être lancée", message: EXPRESS_MESSAGES.mediaNotReady });
  });

  it("en attente, seule une tâche de retrait après échec existe (aucune demande) : jamais « N'a pas pu être lancée » à cause d'elle", () => {
    const onlyAfterFailure = { status: "failed", error: EXPRESS_MESSAGES.failed, requestStatus: null, failureError: null };
    expect(shown(b({}), onlyAfterFailure).status).toBe("preparing");
    expect(shown(b({ endsAt: minus1 }), onlyAfterFailure).status).toBe("ended");
  });

  it("en échec : le message vient de la dernière vraie tentative, jamais de la tâche de retrait après échec", () => {
    // Retrait après échec en échec avec un message lisible différent : ignoré.
    expect(
      shown(b({ status: "failed" }), {
        status: "failed",
        error: EXPRESS_MESSAGES.screenNotReady,
        requestStatus: "failed",
        failureError: EXPRESS_MESSAGES.mediaNotReady,
      }).message,
    ).toBe(EXPRESS_MESSAGES.mediaNotReady);
    // Retrait après échec seul, avec un message lisible : message générique (pas le sien).
    expect(
      shown(b({ status: "failed" }), { status: "failed", error: EXPRESS_MESSAGES.screenNotReady, requestStatus: null, failureError: null })
        .message,
    ).toBe(EXPRESS_MESSAGES.failed);
    // Retrait après échec en cours : statut et message inchangés.
    expect(
      shown(b({ status: "failed" }), { status: "running", error: null, requestStatus: "failed", failureError: EXPRESS_MESSAGES.mediaNotReady }),
    ).toEqual({ status: "failed", label: "N'a pas pu être lancée", message: EXPRESS_MESSAGES.mediaNotReady });
    // « Nouvelle demande… » n'est pas un message d'échec.
    expect(
      shown(b({ status: "failed" }), { status: "succeeded", error: null, requestStatus: "failed", failureError: EXPRESS_MESSAGES.requestedAgain })
        .message,
    ).toBe(EXPRESS_MESSAGES.failed);
  });

  it("en échec, fin pile maintenant ou passée : toujours « N'a pas pu être lancée » (jamais « Terminée »)", () => {
    for (const endsAt of [plus1, exact, minus1]) {
      expect(shown(b({ status: "failed", endsAt }), job({ status: "failed", error: EXPRESS_MESSAGES.failed })).status).toBe("failed");
    }
  });

  it("annulée : « Annulée » seulement quand plus rien ne peut s'afficher, quelle que soit la fin", () => {
    for (const endsAt of [plus1, exact, minus1]) {
      expect(shown(b({ status: "cancelled", endsAt }), job({ status: "succeeded" })).status).toBe("cancelled");
      expect(shown(b({ status: "cancelled", endsAt, xiboEventId: 9 }), job({ status: "succeeded" })).status).toBe("stopping");
      expect(shown(b({ status: "cancelled", endsAt }), job({ status: "running" })).status).toBe("stopping");
      // Retrait après échec en cours (après un retrait raté) : toujours « Arrêt en cours », sans message.
      expect(
        shown(b({ status: "cancelled", endsAt }), { status: "pending", error: null, requestStatus: "failed", failureError: EXPRESS_MESSAGES.cancelFailed }),
      ).toEqual({ status: "stopping", label: "Arrêt en cours", message: null });
      // Retrait après échec raté : « Arrêt en cours » avec le message d'arrêt.
      expect(
        shown(b({ status: "cancelled", endsAt }), {
          status: "failed",
          error: EXPRESS_MESSAGES.cancelFailed,
          requestStatus: "failed",
          failureError: EXPRESS_MESSAGES.cancelFailed,
        }),
      ).toEqual({ status: "stopping", label: "Arrêt en cours", message: EXPRESS_MESSAGES.cancelFailed });
    }
  });

  it("annulée, nouvel essai d'arrêt réussi après un retrait raté : « Annulée », sans message", () => {
    expect(
      shown(b({ status: "cancelled" }), { status: "succeeded", error: null, requestStatus: "succeeded", failureError: EXPRESS_MESSAGES.cancelFailed }),
    ).toEqual({ status: "cancelled", label: "Annulée", message: null });
  });

  it("en cours, une resynchronisation a échoué (fin à venir) : reste « En cours », sans message d'échec de lancement", () => {
    expect(shown(b({ status: "active", xiboEventId: 3 }), job({ status: "failed", error: EXPRESS_MESSAGES.failed }))).toEqual({
      status: "live",
      label: "En cours",
      message: null,
    });
  });

  it("terminée : « Terminée » sans message, même si une tâche a échoué", () => {
    expect(shown(b({ status: "ended" }), job({ status: "failed", error: EXPRESS_MESSAGES.failed }))).toEqual({
      status: "ended",
      label: EXPRESS_STATUS_LABELS.ended,
      message: null,
    });
  });
});

describe("QA T10b1 tour 2 — heures de Paris : changements d'heure, minuit, nouvel an", () => {
  it.each([
    // Passage à l'heure d'été : 02:00 → 03:00.
    { now: "2026-03-29T00:30:00Z", end: "2026-03-29T01:00:00Z", label: "jusqu'à 03:00" },
    { now: "2026-03-29T00:59:00Z", end: "2026-03-29T01:04:00Z", label: "jusqu'à 03:04" },
    { now: "2027-03-28T00:59:00Z", end: "2027-03-28T01:04:00Z", label: "jusqu'à 03:04" },
    { now: "2026-03-28T23:30:00Z", end: "2026-03-29T00:59:00Z", label: "jusqu'à 01:59" },
    { now: "2027-03-27T22:30:00Z", end: "2027-03-28T05:00:00Z", label: "jusqu'à demain 07:00" },
    // Retour à l'heure d'hiver : 03:00 → 02:00 (02:xx existe deux fois).
    { now: "2026-10-24T22:30:00Z", end: "2026-10-25T00:00:00Z", label: "jusqu'à 02:00 (heure d'été)" },
    { now: "2026-10-24T22:30:00Z", end: "2026-10-25T01:00:00Z", label: "jusqu'à 02:00 (heure d'hiver)" },
    { now: "2026-10-24T22:30:00Z", end: "2026-10-25T00:59:00Z", label: "jusqu'à 02:59 (heure d'été)" },
    { now: "2026-10-24T22:30:00Z", end: "2026-10-25T01:59:00Z", label: "jusqu'à 02:59 (heure d'hiver)" },
    { now: "2026-10-24T22:30:00Z", end: "2026-10-25T02:00:00Z", label: "jusqu'à 03:00" },
    { now: "2027-10-30T20:00:00Z", end: "2027-10-31T00:15:00Z", label: "jusqu'à demain 02:15 (heure d'été)" },
    { now: "2027-10-30T20:00:00Z", end: "2027-10-31T01:15:00Z", label: "jusqu'à demain 02:15 (heure d'hiver)" },
    { now: "2027-10-30T23:00:00Z", end: "2027-10-30T23:59:00Z", label: "jusqu'à 01:59" },
    // Minuit (heure d'hiver puis d'été) et nouvel an.
    { now: "2026-12-02T22:59:00Z", end: "2026-12-02T23:00:00Z", label: "jusqu'à demain 00:00" },
    { now: "2026-12-02T23:00:00Z", end: "2026-12-02T23:00:00Z", label: "jusqu'à 00:00" },
    { now: "2026-07-01T21:59:00Z", end: "2026-07-01T22:00:00Z", label: "jusqu'à demain 00:00" },
    { now: "2026-12-31T22:30:00Z", end: "2026-12-31T23:30:00Z", label: "jusqu'à demain 00:30" },
    { now: "2026-12-31T22:30:00Z", end: "2027-01-07T22:30:00Z", label: "jusqu'au jeudi 7 janvier 2027 23:30" },
    // 7 jours à cheval sur un changement d'heure : jour et heure de Paris.
    { now: "2026-10-22T10:00:00Z", end: "2026-10-29T11:00:00Z", label: "jusqu'au jeudi 29 octobre 12:00" },
    { now: "2027-03-24T11:00:00Z", end: "2027-03-31T10:00:00Z", label: "jusqu'au mercredi 31 mars 12:00" },
  ])("maintenant $now, fin $end → « $label »", ({ now: n, end, label }) => {
    expect(formatExpressUntil(at(end), at(n))).toBe(label);
  });

  it("début dans l'heure répétée d'octobre : précisé été / hiver ; juste avant / après minuit : « hier » / « demain »", () => {
    expect(formatExpressMoment(at("2026-10-25T00:40:00Z"), at("2026-10-25T03:00:00Z"))).toBe("02:40 (heure d'été)");
    expect(formatExpressMoment(at("2027-10-31T01:40:00Z"), at("2027-10-31T03:00:00Z"))).toBe("02:40 (heure d'hiver)");
    expect(formatExpressMoment(at("2026-12-02T22:59:00Z"), at("2026-12-02T23:00:00Z"))).toBe("hier 23:59");
    expect(formatExpressMoment(at("2026-12-31T22:59:00Z"), at("2026-12-31T23:01:00Z"))).toBe("hier 23:59");
  });
});
