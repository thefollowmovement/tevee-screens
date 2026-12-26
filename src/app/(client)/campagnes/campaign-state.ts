// États et messages des actions de la page « Campagnes » (un fichier
// "use server" ne peut exporter que des fonctions asynchrones).
// T16b2 : les constantes françaises sont fabriquées depuis le dictionnaire
// (texte identique) ; les actions répondent dans la langue de la personne.
import { translate } from "@/i18n";
import type { CampaignRuleErrors } from "@/server/campaigns/validate";

export interface CampaignActionState {
  status: "idle" | "ok" | "error";
  message: string | null;
}

export interface CampaignFormState extends CampaignActionState {
  /** Un message par champ (refus du service). */
  errors: CampaignRuleErrors;
}

export const ACTION_IDLE: CampaignActionState = { status: "idle", message: null };
export const FORM_IDLE: CampaignFormState = { status: "idle", message: null, errors: {} };

export const CAMPAIGN_NOT_FOUND = translate("fr", "campaignActions.notFound");
export const CHOICE_NOT_FOUND = translate("fr", "campaignActions.choiceNotFound");
export const FORM_INVALID = translate("fr", "campaignActions.formInvalid");
export const PAUSED = translate("fr", "campaignActions.paused");
export const RESUMED = translate("fr", "campaignActions.resumed");
export const DUPLICATED = (name: string) => translate("fr", "campaignActions.duplicated", { name });
export const DELETION_REQUESTED = translate("fr", "campaignActions.deletionRequested");

/** Bandeau affiché sur la liste après un enregistrement (`?enregistree=…`), en français. */
export const SAVED_NOTICE = {
  creee: translate("fr", "campaigns.saved.created"),
  modifiee: translate("fr", "campaigns.saved.updated"),
  "modifiee-en-pause": translate("fr", "campaigns.saved.updatedPaused"),
  "modifiee-diffusee": translate("fr", "campaigns.saved.updatedResumed"),
} as const;

/** Clés du bandeau après un enregistrement (traduit par la page dans la langue de la personne). */
export const SAVED_NOTICE_KEYS = {
  creee: "campaigns.saved.created",
  modifiee: "campaigns.saved.updated",
  // T26 : campagne en pause (état lu en base après l'enregistrement), puis
  // « Enregistrer et diffuser » réussi.
  "modifiee-en-pause": "campaigns.saved.updatedPaused",
  "modifiee-diffusee": "campaigns.saved.updatedResumed",
} as const;

export type SavedNotice = keyof typeof SAVED_NOTICE_KEYS;

export function isSavedNotice(value: unknown): value is SavedNotice {
  return typeof value === "string" && Object.hasOwn(SAVED_NOTICE_KEYS, value);
}
