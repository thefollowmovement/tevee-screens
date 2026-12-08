// T32 : clé d'étape propre à l'arrêt (client désactivé) d'une tâche
// « prepare_screen » ; le worker l'écrit dès son premier passage. Module sans
// dépendance : lu par le worker et les pages admin (via `prepare-status`) et,
// T33d, par le suivi groupé de l'arrêt d'un client (une tâche réussie qui
// porte cette étape a retiré la liste du client de l'écran).

/** Clé de l'étape « Diffusion permanente retirée (client désactivé) ». */
export const SUSPEND_STEP_KEY = "unschedule";
