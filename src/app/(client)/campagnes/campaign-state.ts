// États et messages des actions de la page « Campagnes » (un fichier
// "use server" ne peut exporter que des fonctions asynchrones).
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

export const CAMPAIGN_NOT_FOUND =
  "Cette campagne est introuvable : elle a peut-être été supprimée entre-temps. Rechargez la page.";
export const CHOICE_NOT_FOUND =
  "Un design ou un écran choisi est introuvable : il a peut-être été supprimé entre-temps. Rechargez la page.";
export const FORM_INVALID = "Vérifiez les champs signalés ci-dessous.";
export const PAUSED = "Campagne mise en pause : elle est en train d'être retirée de vos écrans.";
export const RESUMED = "Campagne reprise : elle est en train d'être remise sur vos écrans.";
export const DUPLICATED = (name: string) =>
  `Copie créée en pause : « ${name} ». Modifiez-la, puis cliquez sur « Reprendre » pour la diffuser.`;
export const DELETION_REQUESTED = "Suppression demandée : la campagne est en train d'être retirée de vos écrans.";

/** Bandeau affiché sur la liste après un enregistrement (`?enregistree=…`). */
export const SAVED_NOTICE = {
  creee: "Campagne créée. Suivez ci-dessous la mise à jour de vos écrans.",
  modifiee: "Campagne enregistrée. Suivez ci-dessous la mise à jour de vos écrans.",
} as const;
