// T16b1 : refus de la garde (publication, éléments d'un écran, médias) rendus
// par CODE : le texte français est exactement celui d'avant, l'anglais est
// celui du dictionnaire.
import { describe, expect, it } from "vitest";
import { en } from "@/i18n/en";
import { interpolate, type MessageRef } from "@/i18n";
import { localizedErrorMessage, ValidationError } from "./errors";
import {
  MEDIA_BEING_DELETED,
  MEDIA_USED_ELSEWHERE,
} from "./repositories/media";
import {
  PERIOD_TOO_EARLY,
  PERIOD_TOO_LATE,
  periodDateRefusalRef,
} from "./period-limits";
import { SCREEN_NOT_READY } from "./repositories/publications";
import { UPLOAD_IN_PROGRESS } from "@/server/media/delete";

/** Textes français d'avant T16b1 (copiés tels quels du code d'origine ; espace insécable avant « ; : ? ! » depuis T100b). */
const CASES: [MessageRef, string][] = [
  [
    { key: "publication.screenNotReady" },
    "Cet écran n'est pas encore prêt\u00a0: l'équipe Tevee termine sa mise en service. Réessayez un peu plus tard.",
  ],
  [
    { key: "publication.itemBeingDeleted", params: { name: "Promo" } },
    "« Promo » est en cours de suppression\u00a0: retirez-le de l'écran avant de publier.",
  ],
  [
    { key: "publication.itemNotReady", params: { name: "Promo" } },
    "« Promo » n'est pas encore prêt (envoi en cours ou en échec)\u00a0: attendez la fin de l'envoi ou retirez-le de l'écran.",
  ],
  [
    { key: "editor.durationOutOfRange" },
    "La durée doit être un nombre entier de secondes, entre 1 seconde et 24 heures.",
  ],
  [{ key: "period.invalidDate" }, "Une date de la période d'affichage n'est pas valide\u00a0: choisissez de nouveau la date et l'heure."],
  [
    { key: "period.endBeforeStart" },
    "La fin de la période d'affichage doit être après son début.",
  ],
  [
    { key: "period.tooEarlyLimit" },
    "Les dates de la période d'affichage doivent être au plus tôt le 1er janvier 2000.",
  ],
  [
    { key: "period.tooLate" },
    "Les dates de la période d'affichage doivent être au plus tard le 31 décembre 2037.",
  ],
  [{ key: "mediaError.beingDeleted" }, "Ce média est en cours de suppression."],
  [
    { key: "mediaError.usedElsewhere" },
    "Ce visuel est aussi utilisé ailleurs (autres restaurants, campagnes ou diffusions)\u00a0: il ne peut pas être supprimé depuis votre compte.",
  ],
  [
    { key: "mediaError.stillUploading" },
    "Ce média est en cours d'envoi vers vos écrans\u00a0: réessayez quand l'envoi sera terminé.",
  ],
];

describe("T16b1 : refus de la garde par code", () => {
  it.each(CASES)(
    "%o : français inchangé, anglais du dictionnaire",
    (ref, french) => {
      const error = new ValidationError(ref);
      expect(error.message).toBe(french);
      expect(localizedErrorMessage("fr", error)).toBe(french);
      const english = localizedErrorMessage("en", error);
      expect(english).toBe(interpolate(en[ref.key], ref.params));
      expect(english).not.toMatch(/[àâçéèêëîïôûùü«»]/);
    },
  );

  it("constantes françaises historiques fabriquées depuis le dictionnaire, identiques", () => {
    expect(SCREEN_NOT_READY).toBe(CASES[0]![1]);
    expect(MEDIA_BEING_DELETED).toBe("Ce média est en cours de suppression.");
    expect(MEDIA_USED_ELSEWHERE).toBe(CASES[9]![1]);
    expect(UPLOAD_IN_PROGRESS).toBe(CASES[10]![1]);
    expect(PERIOD_TOO_EARLY).toBe(CASES[6]![1]);
    expect(PERIOD_TOO_LATE).toBe(CASES[7]![1]);
  });

  it("bornes des dates : code du refus", () => {
    expect(periodDateRefusalRef(new Date("1999-12-31T22:59:59Z"))).toEqual({
      key: "period.tooEarlyLimit",
    });
    expect(periodDateRefusalRef(new Date("2037-12-31T22:59:00Z"))).toBeNull();
    expect(periodDateRefusalRef(new Date("2037-12-31T23:00:00Z"))).toEqual({
      key: "period.tooLate",
    });
  });
});
