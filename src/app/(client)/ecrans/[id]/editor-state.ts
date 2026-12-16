// État et messages des actions de la page « Modifier un écran » (un fichier
// "use server" ne peut exporter que des fonctions asynchrones).
import { translate, type Locale } from "@/i18n";

// Traductions ré-exportées pour le composant client de la page (il n'importe
// que ses actions et ce fichier de messages ; module pur, sans réseau).
export { translate, translatePlural, translator, type Locale } from "@/i18n";
// De même pour la protection contre les doubles clics (T55, module pur, sans réseau).
export { ignoreRestOfDoubleClick } from "@/components/double-click";

export interface EditorActionState {
  status: "idle" | "ok" | "error";
  message: string | null;
}

/**
 * Durée d'une image sans durée choisie : 10 s (même valeur que
 * DEFAULT_IMAGE_DURATION_SECONDS du worker, vérifiée par un test).
 */
export const AUTO_IMAGE_SECONDS = 10;

/** Suivi d'un fichier déposé sur la page : `waiting` tant que le média part vers les écrans. */
export type DropState = EditorActionState & { waiting?: boolean };

export const EDITOR_IDLE: EditorActionState = { status: "idle", message: null };

// Textes en français (tests, historique) ; les actions et composants
// utilisent les mêmes clés dans la langue de la personne (T16b1).
export const NOT_FOUND_MESSAGE = translate("fr", "editor.notFound");
export const MEDIA_NOT_READY = (name: string) => translate("fr", "editor.mediaNotReady", { name });
export const DURATION_INVALID = translate("fr", "editor.durationInvalid");
export const PERIOD_ENDED = translate("fr", "editor.periodEnded");
export const PUBLISH_REQUESTED = translate("fr", "editor.publishRequested");
export const PUBLISH_ALREADY = translate("fr", "editor.publishAlready");
export const SAVED = translate("fr", "editor.saved");
export const REMOVED = (name: string) => translate("fr", "editor.removed", { name });
export const ADDED = (name: string) => translate("fr", "editor.added", { name });
export const ALREADY_ADDED = (name: string) => translate("fr", "editor.alreadyAdded", { name });
export const MOVED = (name: string, position: number, total: number) =>
  translate("fr", "editor.moved", { name, position, total });
export const DISCARDED = translate("fr", "editor.discarded");
export const DISCARDED_NEVER_PUBLISHED = translate("fr", "editor.discardedNeverPublished");

/** Phrase pour les médias publiés qui n'ont pas pu être remis par « Annuler ». */
export function unavailableNote(names: readonly (string | null)[], locale: Locale = "fr"): string {
  const named = names.filter((n): n is string => n !== null);
  const deleted = names.length - named.length;
  const parts = [
    ...named.map((name) => translate(locale, "editor.unavailable.beingDeleted", { name })),
    ...(deleted === 0
      ? []
      : [
          deleted === 1
            ? translate(locale, "editor.unavailable.deletedSingle")
            : translate(locale, "editor.unavailable.deletedMany", { count: deleted }),
        ]),
  ];
  const list = parts.join(", ");
  return names.length > 1
    ? translate(locale, "editor.unavailable.sentenceMany", { list })
    : translate(locale, "editor.unavailable.sentenceSingle", { list });
}

/** Dépôt d'un fichier sur la page (T08d). */
export const DROP_WAITING = translate("fr", "drop.preparing");
export const DROP_NOT_SENT = translate("fr", "drop.notSent");
export const DROP_TIMEOUT = translate("fr", "drop.timeout");
