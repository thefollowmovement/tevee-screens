// État et messages des actions de la page « Modifier un écran » (un fichier
// "use server" ne peut exporter que des fonctions asynchrones).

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

export const NOT_FOUND_MESSAGE =
  "Cet élément est introuvable : il a peut-être été modifié ailleurs entre-temps. Rechargez la page.";
export const MEDIA_NOT_READY = (name: string) =>
  `« ${name} » n'est pas encore prêt : attendez la fin de son envoi dans la médiathèque.`;
export const DURATION_INVALID =
  "La durée doit être un nombre entier de secondes (ou laissez vide pour une durée automatique).";
export const PERIOD_ENDED = "Cette période est terminée : ce média ne passera plus.";
export const PUBLISH_REQUESTED = "Publication demandée : suivez les étapes ci-dessous.";
export const PUBLISH_ALREADY =
  "Une publication est déjà en cours : vos dernières modifications y seront ajoutées.";
export const SAVED = "Enregistré. Pensez à publier pour mettre l'écran à jour.";
export const REMOVED = (name: string) => `« ${name} » a été retiré de la liste.`;
export const ADDED = (name: string) => `« ${name} » a été ajouté à la fin de la liste.`;
export const ALREADY_ADDED = (name: string) => `« ${name} » est déjà dans la liste.`;
export const MOVED = (name: string, position: number, total: number) =>
  `« ${name} » est maintenant en position ${position} sur ${total}.`;
export const DISCARDED = "Modifications annulées : la liste est revenue à la dernière publication.";
export const DISCARDED_NEVER_PUBLISHED =
  "Modifications annulées : rien n'avait encore été publié sur cet écran, la liste est vide.";

/** Phrase pour les médias publiés qui n'ont pas pu être remis par « Annuler ». */
export function unavailableNote(names: readonly (string | null)[]): string {
  const named = names.filter((n): n is string => n !== null);
  const deleted = names.length - named.length;
  const parts = [
    ...named.map((n) => `« ${n} » est en cours de suppression`),
    ...(deleted === 0
      ? []
      : [deleted === 1 ? "un média a été supprimé de la médiathèque" : `${deleted} médias ont été supprimés de la médiathèque`]),
  ];
  return `Attention : ${parts.join(", ")} ; ${names.length > 1 ? "ils n'ont" : "il n'a"} pas pu être remis. Publiez pour mettre l'écran à jour.`;
}

/** Dépôt d'un fichier sur la page (T08d). */
export const DROP_WAITING = "Préparation pour l'écran…";
export const DROP_NOT_SENT =
  "Ce fichier n'a pas pu être préparé pour vos écrans. Ouvrez la médiathèque pour réessayer l'envoi.";
export const DROP_TIMEOUT =
  "La préparation prend plus de temps que prévu. Le fichier est dans votre médiathèque : ajoutez-le depuis « Ajouter depuis la médiathèque » quand il sera prêt.";
