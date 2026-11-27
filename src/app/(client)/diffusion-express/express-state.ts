// États et messages des actions de la page « Diffusion express » (T10b1). Un
// fichier "use server" ne peut exporter que des fonctions asynchrones.
import { translate } from "@/i18n";
import type { ExpressEndField } from "@/server/express/end-input";

/** Champs du formulaire de lancement qui peuvent porter un message. */
export type ExpressFormField = "mediaId" | "screenIds" | ExpressEndField;

export interface ExpressActionState {
  status: "idle" | "ok" | "error";
  message: string | null;
}

export interface ExpressFormState extends ExpressActionState {
  /** Un message par champ (refus de la saisie). */
  errors: Partial<Record<ExpressFormField, string>>;
}

export const EXPRESS_ACTION_IDLE: ExpressActionState = { status: "idle", message: null };
export const EXPRESS_FORM_IDLE: ExpressFormState = { status: "idle", message: null, errors: {} };

// Textes français (compatibilité : tests) ; les actions répondent dans la
// langue de la personne avec `translate(langue, "expressAction.…")` (T16b3).
export const EXPRESS_FORM_INVALID = translate("fr", "expressAction.formInvalid");
export const EXPRESS_FORM_BROKEN = translate("fr", "expressAction.formBroken");
export const EXPRESS_CHOICE_NOT_FOUND = translate("fr", "expressAction.choiceNotFound");
/** Le même écran envoyé deux fois (formulaire forgé ou double clic d'un vieux navigateur). */
export const EXPRESS_SCREEN_TWICE = translate("fr", "expressAction.screenTwice");
export const EXPRESS_NOT_FOUND = translate("fr", "expressAction.notFound");
export const EXPRESS_ALREADY_OVER_MESSAGE = translate("fr", "expressAction.alreadyOver");
/** Jamais « c'est diffusé » : la tâche n'a pas encore tourné. */
export const EXPRESS_LAUNCH_REQUESTED = translate("fr", "expressAction.launchRequested");
export const EXPRESS_CANCEL_REQUESTED = translate("fr", "expressAction.cancelRequested");
export const EXPRESS_UNEXPECTED_LAUNCH = translate("fr", "expressAction.unexpectedLaunch");
export const EXPRESS_UNEXPECTED_CANCEL = translate("fr", "expressAction.unexpectedCancel");
