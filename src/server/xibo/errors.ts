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
  /**
   * true quand on ne sait pas si Xibo a exécuté l'opération (POST/DELETE sans
   * réponse exploitable : délai dépassé, coupure après envoi, 5xx). Vérifier
   * l'état dans Xibo avant de recommencer.
   */
  resultatIncertain?: boolean;
  /**
   * T29 : la réponse d'erreur porte le corps JSON d'erreur de Xibo
   * `{ "error": { "message": "…", … } }`. Faux pour une page HTML, un corps
   * vide ou autre (proxy, route inconnue du serveur web…).
   */
  corpsErreurXibo?: boolean;
  /**
   * T87a : explication en français simple pour l'alerte de l'équipe Tevee, à
   * la place du message de la tâche. Jamais montrée au commerçant.
   */
  teamDetail?: string;
}

export class XiboError extends Error {
  readonly operation?: string;
  readonly status?: number;
  readonly xiboMessage?: string;
  readonly property?: string;
  readonly resultatIncertain: boolean;
  readonly corpsErreurXibo: boolean;
  readonly teamDetail?: string;

  constructor(message: string, details: XiboErrorDetails = {}) {
    super(message);
    this.name = new.target.name;
    this.operation = details.operation;
    this.status = details.status;
    this.xiboMessage = details.xiboMessage;
    this.property = details.property;
    this.resultatIncertain = details.resultatIncertain ?? false;
    this.corpsErreurXibo = details.corpsErreurXibo ?? false;
    this.teamDetail = details.teamDetail;
  }
}

/** Configuration absente ou invalide (variables d'environnement). */
export class XiboConfigError extends XiboError {}

/** Xibo répond par une redirection (3xx) : l'adresse XIBO_URL est à corriger. */
export class XiboRedirectError extends XiboConfigError {}

/** Identifiants refusés, token refusé même après renouvellement, ou droits insuffisants. */
export class XiboAuthError extends XiboError {}

/** L'objet demandé n'existe pas (ou plus) dans Xibo. */
export class XiboNotFoundError extends XiboError {}

/** Xibo a refusé les données envoyées (champ manquant, format de date, fichier refusé…). */
export class XiboValidationError extends XiboError {}

/** Xibo signale un doublon (ex. un nom déjà utilisé). */
export class XiboConflictError extends XiboValidationError {}

/** Xibo a répondu non : l'écriture n'a pas eu lieu (à l'inverse d'une panne ou d'une réponse perdue). */
export const isXiboRefusal = (error: unknown): boolean =>
  // Un doublon (`XiboConflictError`) est une `XiboValidationError`.
  error instanceof XiboValidationError || error instanceof XiboNotFoundError || error instanceof XiboAuthError;

/** Xibo injoignable, en erreur (5xx) ou trop lent, après les nouvelles tentatives. */
export class XiboUnavailableError extends XiboError {}

/** Cas particulier d'indisponibilité : pas de réponse dans le délai imparti. */
export class XiboTimeoutError extends XiboUnavailableError {}

/** Réponse inattendue (format illisible, code HTTP non prévu). */
export class XiboUnexpectedResponseError extends XiboError {}

/**
 * Réponse plus lourde que la limite demandée par l'appelant (`maxBytes`) :
 * refusée d'après `Content-Length`, ou coupée pendant la lecture dès que la
 * limite est dépassée (le reste n'est pas téléchargé). Pas de nouvel essai.
 */
export class XiboResponseTooLargeError extends XiboUnexpectedResponseError {}

/**
 * Cas particulier (T14s) : c'est la réponse à la demande de token qui est trop
 * lourde (`MAX_TOKEN_BODY_BYTES`), pas la réponse de l'appel demandé. Un
 * appelant qui traduit `XiboResponseTooLargeError` en message métier (ex.
 * « capture trop lourde ») doit laisser passer celle-ci telle quelle.
 */
export class XiboTokenResponseTooLargeError extends XiboResponseTooLargeError {}
