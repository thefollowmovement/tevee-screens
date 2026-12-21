// Marqueurs du payload des tâches `sync_express` et conditions SQL sur ces
// tâches, à part pour être lus par le dépôt des écrans (T53) et par le worker
// sans dépendance circulaire avec le dépôt des diffusions.
import { sql } from "drizzle-orm";
import { expressBroadcasts, jobs } from "@/server/db/schema";

/** Compteur de demandes de la tâche `sync_express` (même principe que les campagnes, T09b). */
export const EXPRESS_SYNC_REQUESTS_KEY = "syncRequests";
/**
 * Marqueur du payload : retrait d'une diffusion dont le lancement a échoué. Son
 * échec n'est jamais montré au commerçant à la place de celui du lancement.
 * Créé une seule fois par le worker, ou (T89) par l'arrêt d'un client désactivé.
 */
export const EXPRESS_AFTER_FAILURE_KEY = "afterFailure";
/**
 * Marqueur du payload : nouvel essai automatique d'un retrait échoué (T53).
 * N'ouvre pas d'alerte tant que celle du premier échec est ouverte ; T88 : si
 * l'équipe l'a marquée « traitée » il y a plus de 24 h, l'alerte revient. Laisse
 * sa place à l'essai suivant. Toujours avec `EXPRESS_AFTER_FAILURE_KEY` ; les
 * deux sont retirés si quelqu'un redemande le retrait entre-temps (la tâche
 * redevient une demande normale). T89 : pour une diffusion « en échec », seul
 * celui-ci est retiré.
 */
export const EXPRESS_AUTO_RETRY_KEY = "autoRetry";

/**
 * Marqueur du payload (T72) : le worker a demandé la création du passage sans
 * en avoir reçu la confirmation ; la diffusion est peut-être à l'antenne. Pour
 * l'affichage seulement.
 */
export const EXPRESS_EVENT_MAYBE_KEY = "eventMaybe";

/**
 * Tâche `j` (alias de `jobs`) de la diffusion de la requête extérieure, du
 * client de la diffusion seulement.
 */
export const expressJobOfBroadcast = sql`j.type = 'sync_express' AND j.client_id = ${expressBroadcasts.clientId}
  AND j.payload ->> 'broadcastId' = ${expressBroadcasts.id}`;

/** La diffusion a une tâche en attente ou en cours. */
export const hasActiveExpressJob = sql`EXISTS (
  SELECT 1 FROM ${jobs} j WHERE ${expressJobOfBroadcast} AND j.status IN ('pending', 'running', 'waiting'))`;

/** La DERNIÈRE tâche de la diffusion a échoué : son retrait n'est peut-être pas fait. Faux sans aucune tâche. */
export const lastExpressJobFailed = sql`coalesce((
  SELECT j.status FROM ${jobs} j WHERE ${expressJobOfBroadcast}
  ORDER BY j.created_at DESC, j.id DESC LIMIT 1) = 'failed', false)`;
