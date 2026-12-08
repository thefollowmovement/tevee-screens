// Message écrit sur une tâche pas encore commencée quand l'écran qu'elle
// touche reçoit une nouvelle attribution (libération, ou autre client) : la
// tâche est annulée (« en échec » avec ce texte) et remplacée. Module sans
// dépendance : lu par l'attribution, le suivi groupé d'un changement d'état du
// client (T32/T33) et l'affichage du suivi d'un écran (pages admin).

/** Erreur d'une tâche annulée par une nouvelle attribution de son écran. */
export const JOB_REPLACED_BY_ASSIGNMENT = "Remplacée par une nouvelle attribution de l'écran.";
