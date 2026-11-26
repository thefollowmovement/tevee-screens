import "server-only";

/** L'utilisateur n'a pas le droit de faire cette action (rôle insuffisant, mauvais client…). */
export class AccessDeniedError extends Error {
  override name = "AccessDeniedError";
  constructor(message = "Vous n'avez pas accès à cette action.") {
    super(message);
  }
}

/** Message quand une action vise un autre espace que celui de la session. */
export const OTHER_TAB_ERROR = "Vous avez changé d'espace dans un autre onglet. Rechargez la page.";

/** L'espace ouvert a changé entre-temps dans un autre onglet (session toujours valide). */
export class OtherTabError extends AccessDeniedError {
  override name = "OtherTabError";
  constructor() {
    super(OTHER_TAB_ERROR);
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
  constructor(what = "élément") {
    super(`${what.charAt(0).toUpperCase()}${what.slice(1)} introuvable.`);
    this.what = what;
  }
}

/** Données invalides (champ obligatoire manquant, doublon…). */
export class ValidationError extends Error {
  override name = "ValidationError";
}
