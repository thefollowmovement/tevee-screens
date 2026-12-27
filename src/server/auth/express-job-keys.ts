// Marqueurs du payload des tâches `sync_express` et conditions SQL sur ces
// tâches, à part pour être lus par le dépôt des écrans (T53) et par le worker
// sans dépendance circulaire avec le dépôt des diffusions.
import { and, eq, inArray, sql, type SQL } from "drizzle-orm";
import { translate } from "@/i18n";
import { expressBroadcasts, jobs } from "@/server/db/schema";
import type { Executor } from "./context";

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
 * en avoir reçu la confirmation ; la diffusion est peut-être à l'antenne. Lu
 * par l'affichage (« passe peut-être ») et, depuis T94, par la préparation
 * d'écran : seules les diffusions dont une tâche le porte (sans tâche réussie
 * depuis) sont reconnues comme ayant pu laisser un passage dans Xibo.
 */
export const EXPRESS_EVENT_MAYBE_KEY = "eventMaybe";

/**
 * Marqueur du payload (T133) : diffusions plus récentes qui ont repris des
 * écrans à celle de la tâche (tableau d'identifiants, ajoutés par chaque
 * reprise, y compris la reprise d'une d'elles par une plus récente encore). La
 * tâche ne retire pas la diffusion des écrans repris tant que TOUTES celles de
 * la liste encore vivantes sont en préparation ; une seule à l'antenne ou
 * prête suffit à la retirer (règles : `src/worker/jobs/express.ts`).
 * Retiré par un arrêt demandé par quelqu'un (plus d'attente). Propre à la
 * tâche : la suivante ne l'a pas.
 */
export const EXPRESS_REPLACED_BY_KEY = "replacedBy";

/**
 * T133 : texte (erreur) d'une tâche qui attend la diffusion qui la remplace.
 * Une nouvelle demande sur la diffusion, ou la réussite de la nouvelle, la
 * réveille tout de suite (`run_after` effacé).
 */
export const EXPRESS_WAITING_REPLACEMENT = translate("fr", "expressSync.waitingReplacement");

/**
 * T133 / T135 : seule expression qui ajoute la diffusion `by` au `replacedBy`
 * du payload d'une tâche (`jsonb_build_object` à concaténer au payload, dans
 * un `UPDATE` de `jobs`). Partagée par la demande sur la tâche de la diffusion
 * reprise (`requestExpressSync`) et par l'ajout aux tâches qui attendent une
 * diffusion reprise (`wakeExpressJobsWaitingFor`). Valeur absente ou abîmée
 * (pas un tableau) : repart d'un tableau vide (jamais `null`, qui effacerait
 * la liste) ; `by` déjà présente : liste inchangée (pas de doublon).
 */
export function replacedByWith(by: string): SQL {
  const current = sql`(${jobs.payload} -> ${EXPRESS_REPLACED_BY_KEY}::text)`;
  const list = sql`(CASE WHEN jsonb_typeof(${current}) = 'array' THEN ${current} ELSE '[]'::jsonb END)`;
  const added = sql`jsonb_build_array(${by}::text)`;
  return sql`jsonb_build_object(${EXPRESS_REPLACED_BY_KEY}::text, (CASE WHEN ${list} @> ${added} THEN ${list} ELSE ${list} || ${added} END))`;
}

/**
 * T133 : tâche qui attend la diffusion qui la remplace (« en attente » avec le
 * texte d'attente). Seules ces tâches ont leur `run_after` effacé par une
 * demande ou une reprise (`markActiveExpressJob`, `wakeExpressJobsWaitingFor`).
 */
export const waitingForReplacement = sql`(${jobs.status} = 'waiting' AND ${jobs.error} = ${EXPRESS_WAITING_REPLACEMENT})`;

/**
 * T133 : réveille (`run_after` effacé) les tâches `sync_express` du client
 * `clientId` qui attendent la diffusion `broadcastId` (texte d'attente,
 * `replacedBy` qui la contient). Seulement des tâches « en attente », jamais
 * une tâche en cours (son `run_after` est son bail, T125). Appelée quand la
 * tâche de la nouvelle finit (worker), et dans la transaction qui l'annule ou
 * la reprend avant son démarrage (dépôt) : la tâche réveillée revérifie.
 * `addReplacedBy` : diffusion plus récente qui reprend des écrans à
 * `broadcastId` ; ajoutée au `replacedBy` de ces tâches (elles la voient
 * aussi : prête ou à l'antenne, l'ancienne part avant son passage).
 * T135 : avec `addReplacedBy`, l'ajout vise toutes les tâches « à faire »
 * (`pending`) ou « en attente » (`waiting`, quel qu'en soit le motif : attente
 * de remplacement, version longue d'une vidéo, visuel en préparation) dont le
 * `replacedBy` contient `broadcastId` : elles relisent leur `replacedBy` à
 * leur prochain passage. Seul le `run_after` des tâches en attente de
 * remplacement est effacé ; celui des autres (délai d'un nouvel essai, retour
 * prévu d'une autre attente) est gardé. Toujours jamais une tâche en cours
 * (son `run_after` est son bail, ni lui ni le payload), finie ou échouée.
 * Sans `addReplacedBy` : seulement les tâches en attente de remplacement.
 */
export async function wakeExpressJobsWaitingFor(
  db: Executor,
  clientId: string,
  broadcastId: string,
  addReplacedBy?: string,
): Promise<void> {
  await db
    .update(jobs)
    .set(
      addReplacedBy === undefined
        ? { runAfter: null }
        : {
            runAfter: sql`(CASE WHEN ${waitingForReplacement} THEN NULL ELSE ${jobs.runAfter} END)`,
            payload: sql`${jobs.payload} || ${replacedByWith(addReplacedBy)}`,
          },
    )
    .where(
      and(
        eq(jobs.type, "sync_express"),
        eq(jobs.clientId, clientId),
        addReplacedBy === undefined
          ? waitingForReplacement
          : inArray(jobs.status, ["pending", "waiting"]),
        sql`(${jobs.payload} -> ${EXPRESS_REPLACED_BY_KEY}::text) @> jsonb_build_array(${broadcastId}::text)`,
      ),
    );
}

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

/**
 * T94 : une tâche de la diffusion a demandé la création de son passage sans en
 * recevoir la confirmation (marque T72), et aucune tâche n'a réussi depuis
 * (même règle que l'affichage « passe peut-être » : une tâche réussie a
 * enregistré le passage, ou tout retiré). Sans elle, la diffusion n'a laissé
 * aucun passage inconnu dans Xibo. Partagée par la préparation d'écran (T94)
 * et la suppression d'un média (T112).
 */
export const expressEventMaybeLeft = sql`EXISTS (
  SELECT 1 FROM ${jobs} j WHERE ${expressJobOfBroadcast} AND j.payload ->> ${EXPRESS_EVENT_MAYBE_KEY}::text = 'true'
    AND NOT EXISTS (
      SELECT 1 FROM ${jobs} k WHERE k.type = 'sync_express' AND k.client_id = j.client_id
        AND k.payload ->> 'broadcastId' = j.payload ->> 'broadcastId' AND k.status = 'succeeded'
        AND (k.created_at, k.id) >= (j.created_at, j.id)))`;

/**
 * T112 : la diffusion n'est pas encore finie ET retirée de Xibo : en attente ou
 * en cours (même fin passée : le worker va la retirer), événement encore
 * enregistré, tâche active, dernière tâche en échec (retrait peut-être pas
 * fait), ou passage peut-être créé sans confirmation. Fausse = son média peut
 * être supprimé (la diffusion reste dans l'historique). Même règle que
 * `hasLiveExpress` (changement de client d'un écran), plus le passage
 * incertain. `expressEventMaybeLeft` est gardée par prudence : un passage
 * incertain sans tâche réussie depuis implique déjà une dernière tâche active
 * ou en échec (`hasActiveExpressJob` / `lastExpressJobFailed`) ; aucun test ne
 * peut donc la distinguer.
 */
export const expressNotRemoved = sql`(
  ${expressBroadcasts.status} IN ('pending', 'active')
  OR ${expressBroadcasts.xiboEventId} IS NOT NULL
  OR ${hasActiveExpressJob}
  OR ${lastExpressJobFailed}
  OR ${expressEventMaybeLeft}
)`;

/**
 * T94 : `ON CONFLICT` qui vise `jobs_express_active_idx` (tâche active d'une
 * diffusion express) et lui seul : mêmes expressions et même condition que
 * l'index du schéma (`src/server/db/schema.ts`). PostgreSQL retrouve l'index
 * par sa définition ; s'il ne la reconnaît pas, il refuse la requête (aucun
 * conflit avalé en silence). Drizzle n'accepte que des colonnes comme cible.
 */
const EXPRESS_ACTIVE_CONFLICT = sql.raw(
  `on conflict ((coalesce(client_id, '')), ((payload ->> 'broadcastId'))) where type = 'sync_express' and status in ('pending', 'running', 'waiting') do nothing returning id`,
);

/**
 * T94 / T95 : insère une tâche `sync_express` préparée par Drizzle
 * (`db.insert(jobs).values(...)`), sauf si la diffusion a déjà une tâche active
 * (`EXPRESS_ACTIVE_CONFLICT`) : renvoie alors `undefined`. Tout autre refus
 * (autre index unique, clé) fait échouer l'insertion.
 */
export async function insertExpressJobUnlessActive(
  db: { execute: (query: SQL) => PromiseLike<unknown> },
  insert: { getSQL: () => SQL },
): Promise<string | undefined> {
  const result = await db.execute(sql`${insert.getSQL()} ${EXPRESS_ACTIVE_CONFLICT}`);
  // PGlite rend `{ rows }`, postgres.js (production) un tableau.
  const ids = (Array.isArray(result) ? result : (result as { rows: unknown[] }).rows) as { id: string }[];
  return ids[0]?.id;
}
