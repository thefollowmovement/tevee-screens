// T32 : un client désactivé n'a plus rien sur ses écrans. Chaque tâche qui
// pourrait remettre quelque chose à l'écran (préparation, campagne, diffusion
// express) relit l'état du client AU DÉBUT de son passage, via la garde
// (contexte limité au client de la tâche). Une désactivation arrivée pendant
// le passage incrémente le compteur de la tâche active (campagne, express) :
// la tâche recommence alors avec l'état à jour ; pour les écrans, la tâche de
// retrait est créée après et passe après (un seul worker ; toutes les tâches
// qui écrivent sur un écran sont dans la même file, en série).
// Publication (T50) : relu à la reprise d'une attente de téléchargement ; client
// désactivé entre-temps → ni nouvel envoi, ni capture. T54 : relu aussi pendant
// et après un passage par la file vidéo (l'arrêt des écrans a pu se faire pendant
// ce temps dans la file générale), sauf si la liste demandée est déjà dans
// Xibo (T58a, marque `PUBLISH_SENT_KEY`) : la publication attend alors l'écran,
// sans rien fabriquer.
// T117 : relu aussi au début de CHAQUE envoi (`publishOnce` : avant toute écriture
// de la liste et avant collectNow), même sans attente enregistrée (attente effacée
// par un écran hors ligne, 15 min dépassées, écran hors ligne dès l'envoi), et juste
// avant la capture d'un passage qui a envoyé. Désactivé → ni écriture dans Xibo, ni
// capture ; échec sans alerte. Même exception T58a : liste demandée déjà dans Xibo →
// rien n'est renvoyé, la publication suit l'écran.
import type { JobRun } from "./runner";

/** Le client de la tâche est-il actif ? (tâche sans client : non concerné, vrai). */
export async function isJobClientActive(run: JobRun): Promise<boolean> {
  const clientId = run.job.clientId;
  if (!clientId) return true;
  return (await run.data.clients.get(run.access, clientId)).active;
}
