// T100a : messages de la tâche `sync_express` reconnus par leur texte
// français quelle que soit l'espace avant « ; : ? ! » (tâche déjà en base
// avec une espace ordinaire, ou écrite après T100b avec une espace insécable).
import { describe, expect, it } from "vitest";
import { translate } from "@/i18n";
import { spaceVariants } from "@/test-utils/espaces";
import { EXPRESS_MESSAGES, expressSyncFailureMessage } from "./rules";

const READABLE = ["mediaNotReady", "screenNotReady", "mediaTooLarge", "mediaPreparingTimeout"] as const;

describe("expressSyncFailureMessage : même message sous les trois écritures", () => {
  for (const code of READABLE) {
    it(code, () => {
      for (const error of spaceVariants(EXPRESS_MESSAGES[code]).all) {
        for (const locale of ["fr", "en"] as const) {
          expect(expressSyncFailureMessage(error, EXPRESS_MESSAGES.failed, locale), JSON.stringify(error)).toBe(
            translate(locale, `expressSync.${code}`),
          );
        }
      }
    });
  }

  it("ancien texte d'avant T73 (écrit en dur) : reconnu sous les trois écritures", () => {
    const former =
      "Votre visuel n'a pas pu être préparé à temps : lancez une nouvelle diffusion dans quelques minutes. L'équipe Tevee est prévenue si le problème persiste.";
    for (const error of spaceVariants(former).all) {
      expect(expressSyncFailureMessage(error, EXPRESS_MESSAGES.failed, "en")).toBe(translate("en", "expressSync.mediaPreparingTimeout"));
    }
  });

  it("« nouvelle demande » : jamais montrée comme un échec, quelle que soit l'espace", () => {
    for (const error of spaceVariants(EXPRESS_MESSAGES.requestedAgain).all) {
      expect(expressSyncFailureMessage(error, EXPRESS_MESSAGES.cancelFailed, "en")).toBe(translate("en", "expressSync.cancelFailed"));
    }
  });

  it("texte voisin : inconnu, message générique (jamais le texte de la tâche)", () => {
    const known = EXPRESS_MESSAGES.screenNotReady;
    for (const error of [known.replace(/\s:/, ":"), known.replace(/\s:/, "\t:"), known.replace(/\s:/, " ;"), known.toUpperCase()]) {
      expect(expressSyncFailureMessage(error, EXPRESS_MESSAGES.failed, "fr"), JSON.stringify(error)).toBe(translate("fr", "expressSync.failed"));
      expect(expressSyncFailureMessage(error, EXPRESS_MESSAGES.failed, "en")).toBe(translate("en", "expressSync.failed"));
    }
  });
});
