// États et messages des actions de la page « Diffusion express » (T10b1). Un
// fichier "use server" ne peut exporter que des fonctions asynchrones.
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

export const EXPRESS_FORM_INVALID = "Vérifiez les champs signalés ci-dessous.";
export const EXPRESS_FORM_BROKEN = "Le formulaire n'est pas valide : rechargez la page puis recommencez.";
export const EXPRESS_CHOICE_NOT_FOUND =
  "Un visuel ou un écran choisi est introuvable : il a peut-être été supprimé entre-temps. Rechargez la page.";
/** Le même écran envoyé deux fois (formulaire forgé ou double clic d'un vieux navigateur). */
export const EXPRESS_SCREEN_TWICE = "Le même écran est coché deux fois : rechargez la page puis cochez vos écrans.";
export const EXPRESS_NOT_FOUND =
  "Cette diffusion est introuvable : elle a peut-être été supprimée entre-temps. Rechargez la page.";
export const EXPRESS_ALREADY_OVER_MESSAGE = "Cette diffusion est déjà terminée : il n'y a plus rien à arrêter.";
/** Jamais « c'est diffusé » : la tâche n'a pas encore tourné. */
export const EXPRESS_LAUNCH_REQUESTED =
  "Diffusion demandée : elle arrive sur vos écrans dans quelques instants. Suivez son état ci-dessous.";
export const EXPRESS_CANCEL_REQUESTED = "Arrêt demandé : la diffusion est en train d'être retirée de vos écrans.";
export const EXPRESS_UNEXPECTED_LAUNCH =
  "La diffusion n'a pas pu être lancée à cause d'une erreur inattendue. Rechargez la page pour vérifier, puis réessayez.";
export const EXPRESS_UNEXPECTED_CANCEL =
  "La diffusion n'a pas pu être arrêtée à cause d'une erreur inattendue. Rechargez la page pour vérifier, puis réessayez.";
