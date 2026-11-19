// Erreurs typées du client Xibo. Les messages sont en français, lisibles par
// un humain, et ne contiennent JAMAIS le secret de l'application ni le token.

export interface XiboErrorDetails {
  /** Méthode et route appelées, ex. « POST /schedule ». */
  operation?: string;
  /** Code HTTP renvoyé par Xibo, s'il y en a un. */
  status?: number;
  /** Message d'origine renvoyé par Xibo (en anglais), nettoyé des secrets. */
  xiboMessage?: string;
  /** Champ mis en cause par Xibo (erreurs de validation). */
  property?: string;
}

export class XiboError extends Error {
  readonly operation?: string;
  readonly status?: number;
  readonly xiboMessage?: string;
  readonly property?: string;

  constructor(message: string, details: XiboErrorDetails = {}) {
    super(message);
    this.name = new.target.name;
    this.operation = details.operation;
    this.status = details.status;
    this.xiboMessage = details.xiboMessage;
    this.property = details.property;
  }
}

/** Configuration absente ou invalide (variables d'environnement). */
export class XiboConfigError extends XiboError {}

/** Identifiants refusés, token refusé même après renouvellement, ou droits insuffisants. */
export class XiboAuthError extends XiboError {}

/** L'objet demandé n'existe pas (ou plus) dans Xibo. */
export class XiboNotFoundError extends XiboError {}

/** Xibo a refusé les données envoyées (champ manquant, format de date, fichier refusé…). */
export class XiboValidationError extends XiboError {}

/** Xibo signale un doublon (ex. un nom déjà utilisé). */
export class XiboConflictError extends XiboValidationError {}

/** Xibo injoignable, en erreur (5xx) ou trop lent, après les nouvelles tentatives. */
export class XiboUnavailableError extends XiboError {}

/** Cas particulier d'indisponibilité : pas de réponse dans le délai imparti. */
export class XiboTimeoutError extends XiboUnavailableError {}

/** Réponse inattendue (format illisible, code HTTP non prévu). */
export class XiboUnexpectedResponseError extends XiboError {}
