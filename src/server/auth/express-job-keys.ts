// Marqueurs du payload des tâches `sync_express`, à part pour être lus par le
// dépôt des écrans (T53) sans dépendance circulaire avec celui des diffusions.

/** Compteur de demandes de la tâche `sync_express` (même principe que les campagnes, T09b). */
export const EXPRESS_SYNC_REQUESTS_KEY = "syncRequests";
/** Marqueur du payload : tâche de retrait créée par le worker après l'échec d'une diffusion (une seule fois). */
export const EXPRESS_AFTER_FAILURE_KEY = "afterFailure";
