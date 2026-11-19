import "server-only";

/** L'utilisateur n'a pas le droit de faire cette action (rôle insuffisant, mauvais client…). */
export class AccessDeniedError extends Error {
  override name = "AccessDeniedError";
  constructor(message = "Vous n'avez pas accès à cette action.") {
    super(message);
  }
}

/**
 * Élément introuvable. Renvoyé aussi quand l'élément existe mais appartient à
 * un autre client : on ne révèle pas son existence.
 */
export class NotFoundError extends Error {
  override name = "NotFoundError";
  constructor(what = "élément") {
    super(`${what.charAt(0).toUpperCase()}${what.slice(1)} introuvable.`);
  }
}

/** Données invalides (champ obligatoire manquant, doublon…). */
export class ValidationError extends Error {
  override name = "ValidationError";
}
