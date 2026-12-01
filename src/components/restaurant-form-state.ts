// État des formulaires de restaurant (T15a2), partagé par les actions serveur
// (un fichier "use server" ne peut exporter que des fonctions asynchrones) et
// les formulaires. Confirmation seulement après l'accord de la base ; en cas
// d'erreur, la saisie est renvoyée pour être conservée.
export type RestaurantFormState =
  | { status: "idle" }
  | { status: "ok"; message: string }
  | { status: "error"; message: string; values?: { nom?: string; fermeture?: string; ouvert24h?: boolean } };

export const RESTAURANT_FORM_IDLE: RestaurantFormState = { status: "idle" };
