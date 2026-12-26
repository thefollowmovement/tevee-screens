// T54 : les deux files de tâches du worker (un seul processus, une tâche à la
// fois dans chacune).
//   - file VIDÉO : préparation des vidéos par ffmpeg (plusieurs minutes) :
//     (a) `upload_media` d'un média de type vidéo ;
//     (b) `publish` qui attend la fabrication d'une version longue (T19a),
//         marquée par `payload.publishVideo = { step: "build", requests }` —
//         T118 : même règle que (c), avec le compteur `publishRequests` : une
//         nouvelle demande (le commerçant a changé sa liste et republié)
//         arrivée pendant l'attente rend la tâche à la file générale aussitôt,
//         qui relit la liste ; une fabrication en cours n'est pas interrompue ;
//     (c) T19b1 : `sync_express` déjà lancée avec l'original, qui attend la
//         fabrication de la version longue de sa vidéo, marquée par
//         `payload.expressVideo = { step: "build", requests }` — seulement tant
//         qu'aucune nouvelle demande (annulation, remplacement…) n'est arrivée
//         (`requests` = `syncRequests`, compteur absent = JSON `null` des deux
//         côtés, d'où les `coalesce`) ou pendant qu'elle tourne : une demande
//         arrivée pendant l'attente rend la tâche à la file générale aussitôt ;
//     (d) T19b2 : `sync_campaign` déjà mise en place avec l'original (campagne
//         à une seule vidéo), même règle que (c) avec
//         `payload.campaignVideo = { step: "build", requests }` ;
//   - file GÉNÉRALE : tout le reste.
// PARTITION STRICTE : la condition de l'une est la négation de l'autre (jamais
// NULL, d'où le `coalesce`). Une tâche appartient donc toujours à exactement
// une file ; une tâche « en cours » dont le bail expire n'est jamais reprise
// par l'autre. Le changement de file d'une publication est écrit avec son
// passage « en attente », dans la même écriture (`runner.ts`, `payloadKey`).
import { not, sql, type SQL } from "drizzle-orm";
import { CAMPAIGN_SYNC_REQUESTS_KEY, PUBLISH_REQUESTS_KEY } from "@/server/auth";
import { EXPRESS_SYNC_REQUESTS_KEY } from "@/server/auth/express-job-keys";
import { jobs, media } from "@/server/db/schema";

export type JobQueue = "general" | "video";

/**
 * Clé du payload d'une tâche `publish` (écrite seule : le compteur
 * `publishRequests` n'est jamais écrasé) :
 * - `{ step: "build", requests }` : version longue à fabriquer, pour ces
 *   demandes (compteur `publishRequests` lu avant la liste, null si absent).
 *   Dans la file vidéo tant que le compteur n'a pas changé, ou pendant
 *   qu'elle y tourne (T118). Sinon la file générale la prend, efface la marque
 *   périmée dès le début (la tâche en cours ne change pas de file) et relit la
 *   liste : plus de vidéo seule → publiée tout de suite ; encore une → nouvelle
 *   marque avec le nouveau compteur (une fois par demande, jamais de boucle).
 *   Ancienne marque `{ step: "build" }` sans `requests` (écrite avant T118) :
 *   lue comme `requests: null`. Aucune demande depuis (compteur absent) → file
 *   vidéo, comme avant ; sinon → file générale, qui la traite comme une marque
 *   périmée : un seul détour, puis une marque à jour.
 * - `{ step: "done", mediaId, requests }` : passage par la file vidéo terminé
 *   (réussi ou non) pour ce média et ces demandes ; de retour dans la file générale.
 */
export const PUBLISH_VIDEO_KEY = "publishVideo";

/**
 * T58a : clé du payload d'une tâche `publish`, sans effet sur le choix de la
 * file : `{ requests }` = la liste envoyée par cette tâche est dans Xibo, et
 * elle répond à ces demandes (compteur `publishRequests`, null si absent).
 * Écrite à chaque envoi réussi, avec l'instantané publié ; effacée avant la
 * première écriture de l'envoi suivant, ou quand une autre vidéo demandée part
 * en fabrication. Elle reste donc pendant la fabrication d'une version longue
 * que personne n'a demandé de publier.
 */
export const PUBLISH_SENT_KEY = "publishSent";

/**
 * T19b1 : clé du payload d'une tâche `sync_express` (écrite seule : le compteur
 * `syncRequests` n'est jamais écrasé) :
 * - `{ step: "build", mediaId, requests }` : diffusion lancée avec l'original,
 *   version longue à fabriquer dans la file vidéo (pour ces demandes) ;
 * - `{ step: "done", mediaId, requests }` : passage par la file vidéo terminé
 *   (réussi ou non) ; de retour dans la file générale.
 */
export const EXPRESS_VIDEO_KEY = "expressVideo";

/**
 * T19b2 : clé du payload d'une tâche `sync_campaign` (campagne à une seule
 * vidéo), mêmes valeurs que `EXPRESS_VIDEO_KEY` : `{ step: "build" | "done",
 * mediaId, requests }` (compteur `syncRequests` jamais écrasé).
 */
export const CAMPAIGN_VIDEO_KEY = "campaignVideo";

/**
 * T19b1 / T19b2 : tâche `type` déjà mise en place avec l'original, qui attend
 * la fabrication d'une version longue (marque `key` « à fabriquer ») : pour
 * les demandes de la marque (compteur `requestsKey`), ou pendant qu'elle tourne.
 * T118 : même règle pour `publish` (rien n'est encore envoyé pour cette liste).
 * Constantes du code seulement (jamais une valeur reçue) dans `sql.raw`.
 */
const loopPass = (type: string, key: string, requestsKey: string) => sql`(${jobs.type} = ${sql.raw(`'${type}'`)}
    AND (${jobs.payload} -> ${sql.raw(`'${key}'`)} ->> 'step') = 'build'
    AND (${jobs.status} = 'running'
      OR coalesce(${jobs.payload} -> ${sql.raw(`'${key}'`)} -> 'requests', 'null'::jsonb)
        = coalesce(${jobs.payload} -> ${sql.raw(`'${requestsKey}'`)}, 'null'::jsonb)))`;

/** La tâche est-elle dans la file vidéo ? Toujours vrai ou faux (`mediaId` : simple comparaison de textes, sans conversion). */
const inVideoQueue = sql`coalesce(
  (${jobs.type} = 'upload_media' AND EXISTS (
    SELECT 1 FROM ${media} WHERE ${media.id} = (${jobs.payload} ->> 'mediaId') AND ${media.type} = 'video'
  ))
  OR ${loopPass("publish", PUBLISH_VIDEO_KEY, PUBLISH_REQUESTS_KEY)}
  OR ${loopPass("sync_express", EXPRESS_VIDEO_KEY, EXPRESS_SYNC_REQUESTS_KEY)}
  OR ${loopPass("sync_campaign", CAMPAIGN_VIDEO_KEY, CAMPAIGN_SYNC_REQUESTS_KEY)},
  false)`;

/** Condition SQL d'appartenance à une file ; sans file précisée : toutes les tâches. */
export function queueCondition(queue: JobQueue | undefined): SQL | undefined {
  if (queue === undefined) return undefined;
  return queue === "video" ? inVideoQueue : not(inVideoQueue);
}
