import "server-only";
import { translate, type Locale, type MessageKey, type MessageParams, type MessageRef } from "@/i18n";
import { isAdminKey, translateAnyRef, type AdminKey, type AdminMessageRef, type AdminParams } from "@/i18n/admin";

/**
 * Message d'une erreur : texte français (historique, encore utilisé par les
 * actions pas encore traduites) ou CODE du dictionnaire (T16a). Avec un code,
 * `message` vaut le texte français et `messageRef` garde le code pour le
 * traduire dans la langue de la personne (`localizedErrorMessage`).
 */
type ErrorText = string | MessageRef | AdminMessageRef;

/** Code d'un message : dictionnaire du commerçant, ou de l'équipe Tevee (refus réservés à l'équipe, T16c1). */
export type ErrorMessageRef = MessageRef | AdminMessageRef;

/**
 * Clé d'un message SANS paramètre `{…}` (dictionnaire du commerçant ou de
 * l'équipe Tevee) : un refus de caractère interdit n'a rien à compléter.
 */
export type ParamlessMessageKey =
  | { [K in MessageKey]: [MessageParams<K>] extends [never] ? K : never }[MessageKey]
  | { [K in AdminKey]: [AdminParams<K>] extends [never] ? K : never }[AdminKey];

/**
 * Code de message d'une clé sans paramètre. Les deux branches écrivent le
 * même objet `{ key }`, mais pas avec le même type : `isAdminKey` dit à
 * TypeScript de quel dictionnaire vient la clé (équipe Tevee → AdminMessageRef,
 * sinon commerçant → MessageRef), ce qui évite toute conversion forcée.
 * Vit ici et non dans `src/server/auth/context.ts` : ce dernier, partagé avec
 * le code du commerçant, ne doit pas importer `@/i18n/admin`.
 */
export function refFor(key: ParamlessMessageKey): ErrorMessageRef {
  return isAdminKey(key) ? { key } : { key };
}

function split(text: ErrorText): { message: string; ref?: ErrorMessageRef } {
  return typeof text === "string" ? { message: text } : { message: translateAnyRef("fr", text), ref: text };
}

/**
 * Code attaché à l'erreur, NON énumérable : deux erreurs de même classe et de
 * même message restent égales pour les tests (`toThrow(new ValidationError(…))`).
 */
function attachRef(error: Error, ref: ErrorMessageRef | undefined): void {
  if (ref) Object.defineProperty(error, "messageRef", { value: ref, enumerable: false, writable: false });
}

/** L'utilisateur n'a pas le droit de faire cette action (rôle insuffisant, mauvais client…). */
export class AccessDeniedError extends Error {
  override name = "AccessDeniedError";
  /** Code du message (T16a), s'il en a un. */
  declare readonly messageRef?: ErrorMessageRef;
  constructor(text: ErrorText = { key: "error.accessDenied" }) {
    const { message, ref } = split(text);
    super(message);
    attachRef(this, ref);
  }
}

/** Message quand une action vise un autre espace que celui de la session. */
export const OTHER_TAB_ERROR = translate("fr", "error.otherTab");

/** L'espace ouvert a changé entre-temps dans un autre onglet (session toujours valide). */
export class OtherTabError extends AccessDeniedError {
  override name = "OtherTabError";
  constructor() {
    super({ key: "error.otherTab" });
  }
}

/**
 * Élément introuvable. Renvoyé aussi quand l'élément existe mais appartient à
 * un autre client : on ne révèle pas son existence.
 */
export class NotFoundError extends Error {
  override name = "NotFoundError";
  /** Ce qui manque (« client », « restaurant », « utilisateur »…) : à tester plutôt que le message. */
  readonly what: string;
  /** Code du message (T16c2), s'il en a un : `message` reste « Écran introuvable. ». */
  declare readonly messageRef?: ErrorMessageRef;
  constructor(what = "élément", ref?: ErrorMessageRef) {
    super(`${what.charAt(0).toUpperCase()}${what.slice(1)} introuvable.`);
    this.what = what;
    attachRef(this, ref);
  }
}

/** Données invalides (champ obligatoire manquant, doublon…). */
export class ValidationError extends Error {
  override name = "ValidationError";
  /** Code du message (T16a), s'il en a un. */
  declare readonly messageRef?: ErrorMessageRef;
  constructor(text?: ErrorText) {
    const { message, ref } = text === undefined ? { message: "" } : split(text);
    super(message);
    attachRef(this, ref);
  }
}

/**
 * Texte d'une erreur de la garde à montrer à la personne, dans sa langue
 * (T16a). Erreur avec code → traduite. Sans code (messages pas encore
 * migrés) : le texte français en français ; en anglais, un message générique
 * plutôt qu'une phrase française.
 */
export function localizedErrorMessage(locale: Locale, error: AccessDeniedError | ValidationError | NotFoundError): string {
  if (error.messageRef) return translateAnyRef(locale, error.messageRef);
  if (locale === "fr") return error.message;
  return translate(locale, error instanceof AccessDeniedError ? "error.accessDenied" : "error.generic");
}
