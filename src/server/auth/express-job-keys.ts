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
 * T135 : nombre maximal de diffusions suivies « de proche en proche » au-delà
 * du `replacedBy` d'une tâche (lecture transitive des reprises,
 * `expressReplacementChain`), et de diffusions reprises remontées au réveil
 * (`wakeExpressJobsWaitingForChain`). Borne aussi la profondeur (au plus une
 * requête par niveau, chaque niveau ajoute au moins une diffusion). Une vraie
 * chaîne de reprises dépasse rarement deux ou trois diffusions.
 */
export const EXPRESS_REPLACEMENT_CHAIN_MAX = 20;

/** `replacedBy` du payload d'une tâche, seulement s'il est un tableau (valeur abîmée : ignorée). */
const replacedByList = sql`(${jobs.payload} -> ${EXPRESS_REPLACED_BY_KEY}::text)`;
const replacedByIsArray = sql`jsonb_typeof(${replacedByList}) = 'array'`;
const textArray = (ids: readonly string[]) => sql`array[${sql.join(ids.map((id) => sql`${id}::text`), sql`, `)}]::text[]`;

/**
 * T135 : tâches `sync_express` (tous statuts) du client `clientId` dont la
 * diffusion du payload existe ET appartient à ce même client (un payload qui
 * nomme la diffusion d'un autre client n'est jamais suivi), et qui remplissent
 * `condition`. Le type et le client sont filtrés ici, pas par les appelants :
 * l'isolation ne dépend pas d'eux.
 */
const chainJobs = (db: Executor, clientId: string, select: { value: SQL<unknown> }, condition: SQL | undefined) =>
  db
    .selectDistinct(select)
    .from(jobs)
    .innerJoin(
      expressBroadcasts,
      and(
        eq(expressBroadcasts.id, sql`${jobs.payload} ->> 'broadcastId'`),
        eq(expressBroadcasts.clientId, clientId),
      ),
    )
    .where(and(eq(jobs.type, "sync_express"), eq(jobs.clientId, clientId), condition));

/**
 * T135 : diffusions qui ont repris, de proche en proche, des écrans aux
 * diffusions `direct` (le `replacedBy` de la tâche de `ownId`). Source : le
 * `replacedBy` de TOUTES les tâches `sync_express` (quel qu'en soit le statut)
 * de chaque diffusion de la liste, du client `clientId` seulement. C'est là
 * que chaque reprise écrit la nouvelle, dans la transaction même de la reprise
 * (`requestExpressSync` sur la diffusion reprise : sa tâche active, ou une
 * nouvelle tâche). Toutes les tâches et pas seulement la dernière : une tâche
 * suivante (fin naturelle, nouvelle demande) ne reprend pas `replacedBy`.
 * Renvoie `direct` (inchangé, dans l'ordre) suivi des diffusions trouvées,
 * sans `ownId` ni doublon (cycle impossible en pratique, mais sans boucle), au
 * plus `EXPRESS_REPLACEMENT_CHAIN_MAX` diffusions ajoutées. Lecture seule :
 * aucune tâche (en cours ou non) n'est modifiée. Les identifiants rendus
 * restent à relire via la garde.
 */
export async function expressReplacementChain(
  db: Executor,
  clientId: string,
  ownId: string,
  direct: readonly string[],
): Promise<string[]> {
  const seen = new Set<string>([ownId, ...direct]);
  const result = direct.filter((id) => id !== ownId);
  let frontier = [...new Set(result)];
  let added = 0;
  while (frontier.length > 0 && added < EXPRESS_REPLACEMENT_CHAIN_MAX) {
    const rows = await chainJobs(
      db,
      clientId,
      { value: replacedByList },
      and(sql`${jobs.payload} ->> 'broadcastId' = ANY(${textArray(frontier)})`, replacedByIsArray),
    );
    const next: string[] = [];
    for (const { value } of rows) {
      for (const id of Array.isArray(value) ? value : []) {
        if (typeof id !== "string" || seen.has(id) || added >= EXPRESS_REPLACEMENT_CHAIN_MAX) continue;
        seen.add(id);
        result.push(id);
        next.push(id);
        added++;
      }
    }
    frontier = next;
  }
  return result;
}

/**
 * T135 : réveil de fin de la tâche de la diffusion `broadcastId` (worker) :
 * comme `wakeExpressJobsWaitingFor` sans `addReplacedBy` (seulement les tâches
 * « en attente » de remplacement, `run_after` effacé, jamais une tâche en
 * cours), mais pour les tâches qui attendent `broadcastId` OU une diffusion
 * qu'elle a reprise, de proche en proche (lecture inverse de
 * `expressReplacementChain` : diffusions du client dont une tâche a
 * `broadcastId`, puis l'une d'elles, dans son `replacedBy` ; au plus
 * `EXPRESS_REPLACEMENT_CHAIN_MAX`). Une tâche de A qui n'a connu que B (en
 * plein passage quand C a repris B) revérifie donc dès que C démarre, et voit
 * C par la lecture transitive. Client `clientId` seulement.
 */
export async function wakeExpressJobsWaitingForChain(db: Executor, clientId: string, broadcastId: string): Promise<void> {
  const ids = [broadcastId];
  const seen = new Set(ids);
  let frontier = [broadcastId];
  let added = 0;
  while (frontier.length > 0 && added < EXPRESS_REPLACEMENT_CHAIN_MAX) {
    const rows = await chainJobs(
      db,
      clientId,
      { value: sql<unknown>`${jobs.payload} ->> 'broadcastId'` },
      and(replacedByIsArray, sql`jsonb_exists_any(${replacedByList}, ${textArray(frontier)})`),
    );
    const next: string[] = [];
    for (const { value } of rows) {
      if (typeof value !== "string" || seen.has(value) || added >= EXPRESS_REPLACEMENT_CHAIN_MAX) continue;
      seen.add(value);
      ids.push(value);
      next.push(value);
      added++;
    }
    frontier = next;
  }
  await db
    .update(jobs)
    .set({ runAfter: null })
    .where(
      and(
        eq(jobs.type, "sync_express"),
        eq(jobs.clientId, clientId),
        waitingForReplacement,
        replacedByIsArray,
        sql`jsonb_exists_any(${replacedByList}, ${textArray(ids)})`,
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
