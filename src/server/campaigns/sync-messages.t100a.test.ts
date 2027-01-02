// T100a : messages de la tâche `sync_campaign` reconnus par leur texte
// français quelle que soit l'espace avant « ; : ? ! » (tâche déjà en base
// avec une espace ordinaire, ou écrite après T100b avec une espace insécable).
import { describe, expect, it } from "vitest";
import { translate } from "@/i18n";
import { spaceVariants } from "@/test-utils/espaces";
import { CAMPAIGN_MESSAGES, campaignSyncFailureKey, campaignSyncFailureMessage, campaignSyncWaitingMessage } from "./sync-messages";
import { campaignSync } from "./sync-state";

const READABLE = [
  ["mediaNotReady", "campaignSync.mediaNotReady"],
  ["screenNotReady", "campaignSync.screenNotReady"],
  ["mediaTooLarge", "campaignSync.mediaTooLarge"],
  ["mediaPreparingTimeout", "campaignSync.mediaPreparingTimeout"],
] as const;

describe("échec d'une mise à jour de campagne : même message sous les trois écritures", () => {
  for (const [name, key] of READABLE) {
    it(name, () => {
      for (const error of spaceVariants(CAMPAIGN_MESSAGES[name]).all) {
        expect(campaignSyncFailureKey(error), JSON.stringify(error)).toBe(key);
        expect(campaignSyncFailureMessage(error, "en")).toBe(translate("en", key));
        expect(campaignSync({ status: "failed", error }, {}, "en")).toEqual({ kind: "failed", message: translate("en", key) });
      }
    });
  }

  it("ancien texte d'avant T73 (écrit en dur) : reconnu sous les trois écritures", () => {
    const former =
      "Un design de la campagne n'a pas pu être préparé à temps : réessayez dans quelques minutes. L'équipe Tevee est prévenue si le problème persiste.";
    for (const error of spaceVariants(former).all) {
      expect(campaignSyncFailureKey(error)).toBe("campaignSync.mediaPreparingTimeout");
    }
  });

  it("« écran pas prêt » d'un autre restaurant : caché (message général) sous les trois écritures", () => {
    for (const error of spaceVariants(CAMPAIGN_MESSAGES.screenNotReady).all) {
      expect(campaignSync({ status: "failed", error }, { elsewhere: true }, "en")).toEqual({
        kind: "failed",
        message: translate("en", "campaignSync.failed"),
      });
    }
  });

  it("design en préparation : message d'attente sous les trois écritures", () => {
    for (const error of spaceVariants(CAMPAIGN_MESSAGES.mediaPreparing).all) {
      expect(campaignSyncWaitingMessage({ status: "waiting", error }, "en")).toBe(translate("en", "campaignSync.mediaPreparing"));
      expect(campaignSync({ status: "waiting", error }, {}, "fr")).toEqual({
        kind: "running",
        note: translate("fr", "campaignSync.mediaPreparing"),
      });
    }
  });

  it("texte voisin : inconnu (message générique, pas de message d'attente)", () => {
    for (const known of [CAMPAIGN_MESSAGES.screenNotReady, CAMPAIGN_MESSAGES.mediaPreparing]) {
      for (const error of [known.replace(/\s:/, ":"), known.replace(/\s:/, "\t:"), known.replace(/\s:/, " ;"), known.toUpperCase()]) {
        expect(campaignSyncFailureKey(error), JSON.stringify(error)).toBe("campaignSync.failed");
        expect(campaignSyncWaitingMessage({ status: "waiting", error }, "fr")).toBeNull();
      }
    }
  });
});
