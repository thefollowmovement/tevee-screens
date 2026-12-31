// Exécution générique des jobs (base pour T06 à T10).
//
// - Prise d'un job avec verrouillage : `UPDATE … WHERE id IN (SELECT … FOR
//   UPDATE SKIP LOCKED LIMIT 1)` en une seule requête ; deux workers ne
//   prennent jamais le même job (PostgreSQL : SKIP LOCKED ; PGlite : les
//   requêtes d'un même processus sont exécutées l'une après l'autre).
// - Un job pris reçoit un bail (`run_after` = fin du bail). Passé ce délai,
//   un job resté « running » est considéré comme abandonné (worker arrêté) :
//   il est repris avec `result_uncertain = true`. Pendant une étape longue
//   (recompression, envoi), le handler renouvelle le bail
//   (`run.withLeaseHeartbeat`, ou `run.extendLease()` à la main).
// - Statut, étapes, tentatives : écrits ici uniquement (accès système).
// - Sécurité (docs/decisions.md) : un type réservé (`SYSTEM_JOB_TYPES`) créé
//   par un client n'est jamais exécuté ; le handler relit chaque identifiant
//   du payload via la garde avec un contexte limité à `job.clientId`.
// - Résultat incertain (Xibo a peut-être fait l'action) : on ne rejoue que si
//   le handler sait vérifier (`verifyUncertain`), sinon échec explicite.
//   T146 : tant que la vérification n'a pas conclu (pas encore revenue, ou
//   elle a levé une erreur), l'incertitude est gardée : nouvel essai et échec
//   définitif écrivent `result_uncertain = true` (l'essai suivant revérifie),
//   et l'alerte d'une erreur interne le dit. Seuls les refus de données
//   (`JobRefusedError`, introuvable, accès refusé, données invalides) écrivent
//   faux, comme avant.
// - Deux files (T54, ./queues.ts) : la boucle prend les tâches longues de vidéo
//   à part. Sans file précisée, toutes les tâches sont prises.
import { and, asc, eq, inArray, isNull, lte, or, sql, type SQL } from "drizzle-orm";
import type { PgUpdateSetSource } from "drizzle-orm/pg-core";
import {
  AccessDeniedError,
  createDataAccess,
  NotFoundError,
  ValidationError,
  type AccessContext,
  type DataAccess,
  type Job,
} from "@/server/auth";
import { SYSTEM_JOB_TYPES, jobs, type JobStep, type JobType } from "@/server/db/schema";
import { XiboError, XiboUnavailableError, XiboUnexpectedResponseError } from "@/server/xibo";
import { openJobFailedAlert, resolveJobAlerts } from "../alerts";
import { errorMessage, jobAccessContext, type WorkerDeps } from "../deps";
import { logNamedError } from "../log-text";
import { queueCondition, type JobQueue } from "./queues";

export type JobOutcome =
  | {
      status: "succeeded";
      /**
       * Réussite conditionnelle : la tâche n'est déclarée réussie que si
       * `payload[key]` vaut toujours `value` (comparaison faite dans la même
       * écriture que le passage à « réussi », donc atomique). Sinon (une demande
       * a modifié la tâche entre-temps), elle repasse aussitôt « à faire » avec
       * le message `requeueMessage`.
       *
       * ATTENTION : `payload[key]` ne doit JAMAIS valoir un JSON `null`. La
       * comparaison se fait en SQL : `value` nul (ou absent) attend une clé
       * ABSENTE du payload ; une clé présente valant `null` en JSON n'est pas
       * « la même chose » pour PostgreSQL, la condition serait toujours fausse
       * et la tâche reprise sans fin. Utiliser un nombre ou une chaîne (ex. le
       * compteur `publishRequests`, toujours un nombre). Voir
       * src/worker/publish.t08c.test.ts.
       */
      onlyIfPayload?: { key: string; value: unknown; requeueMessage: string };
    }
  /** À refaire tout de suite (statut « à faire », sans compter un essai) : ex. nouvelle demande arrivée pendant la tâche. */
  | { status: "requeue"; message: string }
  /**
   * Rien n'est en échec, mais il faut attendre (ex. écran hors ligne) ; revérifié plus tard.
   * `payloadKey` (T54) : cette seule clé du payload est remplacée, dans la même
   * écriture que le passage « en attente » (changement de file atomique).
   * `recheckNowIfPayloadChanged` (T135) : si `payload[key]` ne vaut plus
   * `value` (une demande est arrivée pendant le passage), la tâche est revue
   * tout de suite (`run_after` = maintenant) au lieu d'attendre `retryInMs`.
   * Comparaison faite dans la même écriture (atomique). Même précaution que
   * `onlyIfPayload` : `payload[key]` ne doit jamais valoir un JSON `null`.
   */
  | {
      status: "waiting";
      message: string;
      retryInMs?: number;
      payloadKey?: { key: string; value: unknown };
      recheckNowIfPayloadChanged?: { key: string; value: unknown };
    }
  /**
   * Échec définitif décidé par le handler, avec un message lisible. `alert: false` :
   * arrêt voulu par l'équipe Tevee (ex. client désactivé), donc sans alerte.
   */
  | { status: "failed"; message: string; alert?: false };

/** Erreur définitive (pas de nouvelle tentative), message lisible par l'utilisateur. */
export class JobRefusedError extends Error {
  override name = "JobRefusedError";
}

/**
 * T125 : le worker ne détient plus le bail de la tâche (reprise par un autre
 * worker, close ou retirée entre-temps) : une marque n'a pas été écrite
 * (`JobRun.writePayloadKey`). La tâche s'arrête là, sans rien écrire de plus ;
 * la ligne de journal est déjà écrite.
 */
export class JobLeaseLostError extends Error {
  override name = "JobLeaseLostError";
}

/** Base où écrire une marque : celle du worker, ou une transaction en cours (`tx`). */
export type JobWriteDb = Pick<WorkerDeps["db"], "update" | "select">;

/** Erreur passagère : nouvelle tentative plus tard (dans la limite des essais). */
export class JobRetryableError extends Error {
  override name = "JobRetryableError";
}

export interface JobRun {
  job: Job;
  /** File d'où vient la tâche (T54) ; absent : toutes les tâches sont prises par la même boucle. */
  queue?: JobQueue;
  /** Contexte d'accès limité au client du job : toute relecture passe par `data` avec lui. */
  access: AccessContext;
  data: DataAccess;
  deps: WorkerDeps;
  /** Met à jour les étapes affichées (et l'étape en cours). */
  setSteps(steps: JobStep[], currentStep?: string | null): Promise<void>;
  /**
   * Renouvelle le bail du job (nouvelle fin = maintenant + `jobLeaseMs`).
   * Renvoie false si le bail est perdu (job repris par un autre worker) :
   * plus rien de ce worker ne sera écrit dans le job.
   */
  extendLease(): Promise<boolean>;
  /**
   * Exécute une étape longue en renouvelant le bail à intervalles réguliers
   * (un tiers du bail), pour qu'aucun autre worker ne reprenne le job pendant
   * ce temps.
   */
  withLeaseHeartbeat<T>(work: () => Promise<T>): Promise<T>;
  /**
   * T125 : écrit une seule clé de `payload` (`null` écrit un JSON `null`,
   * `undefined` retire la clé), seulement si ce
   * worker détient encore le bail. Bail perdu : rien n'est écrit, une ligne de
   * journal, le bail est marqué perdu et `JobLeaseLostError` est levée (la
   * tâche s'arrête). `tx` : écriture faite dans cette transaction (atomique
   * avec le reste), sans attendre la file des écritures du job. Avec `tx`, la
   * marque est déjà écrite quand `JobLeaseLostError` est levée : l'appelant
   * doit la laisser sortir de la transaction (jamais de `try/catch` dedans),
   * sinon la marque reste ; c'est l'annulation qui la défait (T175).
   * Seule façon d'écrire une marque dans la tâche en cours (test
   * src/worker/jobs/bail-marques.t125.test.ts).
   */
  writePayloadKey(key: string, value: unknown, tx?: JobWriteDb): Promise<void>;
}

export interface JobHandler {
  run(run: JobRun): Promise<JobOutcome>;
  /**
   * Appelé avant de relancer un job dont la tentative précédente a un
   * résultat incertain. « done » : l'action a déjà eu lieu (job réussi) ;
   * « retry » : on peut la refaire. Sans cette fonction, le job échoue.
   */
  verifyUncertain?(run: JobRun): Promise<"done" | "retry">;
}

export type JobHandlers = Partial<Record<JobType, JobHandler>>;

const ACTIVE = ["pending", "waiting", "running"] as const;

/**
 * T135 / T184 : une issue « en attente » porte la garde `recheckNowIfPayloadChanged`
 * sur le compteur de demandes `key` ; `requests` : sa valeur lue AU DÉBUT du passage
 * (`run.job.payload`). Une demande (arrêt, client désactivé, reprise, nouvelle
 * publication) arrivée pendant le passage fait revoir la tâche tout de suite.
 * Les autres issues sont rendues telles quelles.
 */
export function recheckIfRequested(outcome: JobOutcome, key: string, requests: unknown): JobOutcome {
  if (outcome.status !== "waiting") return outcome;
  return { ...outcome, recheckNowIfPayloadChanged: { key, value: requests } };
}

/** `payload[key]` vaut toujours `value` (valeur nulle ou absente : clé absente). */
function payloadUnchanged({ key, value }: { key: string; value: unknown }): SQL {
  const expected = value === undefined || value === null ? null : JSON.stringify(value);
  return sql`(${jobs.payload} -> ${key}::text) IS NOT DISTINCT FROM ${expected}::jsonb`;
}

export const INTERRUPTED_TOO_OFTEN =
  "La tâche a été interrompue plusieurs fois\u00a0; vérifier dans Xibo avant de la relancer.";
export const INTERNAL_ERROR_RETRY = "Erreur interne\u00a0; nouvel essai prévu.";
/** T125 : message de `JobLeaseLostError` (jamais montré : la tâche n'est plus à ce worker). */
const LEASE_LOST_MARK = "Bail perdu\u00a0: marque non écrite.";
export const INTERNAL_ERROR_FINAL = "Erreur interne\u00a0: l'équipe Tevee a été alertée.";
/**
 * T146, T193 : fin du détail de l'alerte (équipe Tevee) d'un échec définitif
 * au résultat incertain, sur une erreur interne comme sur une erreur Xibo.
 * Jamais dans le texte de la tâche (ce que voit le commerçant).
 */
const UNCERTAIN_ALERT_SUFFIX = " (résultat incertain\u00a0: vérifier dans Xibo)";
/** Ajoute `UNCERTAIN_ALERT_SUFFIX`, sauf si le texte se termine déjà par lui. */
function withUncertainSuffix(text: string): string {
  return text.endsWith(UNCERTAIN_ALERT_SUFFIX) ? text : `${text}${UNCERTAIN_ALERT_SUFFIX}`;
}

/**
 * Prend le prochain job disponible (ou null). Ordre : date de création ; une
 * tâche « en attente » passe selon l'heure prévue de sa reprise (T50). Sinon,
 * des tâches anciennes qui rendent la main toutes les 10 s (écrans en
 * téléchargement) passeraient toujours devant une demande plus récente.
 * `queue` (T54) : seulement les tâches de cette file ; absent : toutes.
 */
export async function claimNextJob(
  deps: Pick<WorkerDeps, "db" | "now" | "config">,
  queue?: JobQueue,
): Promise<Job | null> {
  const now = deps.now();
  const leaseUntil = new Date(now.getTime() + deps.config.jobLeaseMs);
  const candidate = deps.db
    .select({ id: jobs.id })
    .from(jobs)
    .where(
      and(inArray(jobs.status, [...ACTIVE]), or(isNull(jobs.runAfter), lte(jobs.runAfter, now)), queueCondition(queue)),
    )
    .orderBy(
      sql`date_trunc('milliseconds', CASE WHEN ${jobs.status} = 'waiting' THEN coalesce(${jobs.runAfter}, ${jobs.createdAt}) ELSE ${jobs.createdAt} END)`,
      // Créées dans la même transaction (même date, à quelques microsecondes près) : la moins
      // essayée d'abord (T72 : une panne courte ne tombe pas toujours sur la même), puis dans
      // l'ordre de leur création (T74, `insertJob`), jamais selon leur identifiant.
      sql`date_trunc('milliseconds', ${jobs.createdAt})`,
      asc(jobs.attempts),
      asc(jobs.createdAt),
      asc(jobs.id),
    )
    .limit(1)
    .for("update", { skipLocked: true });
  const [job] = await deps.db
    .update(jobs)
    .set({
      status: "running",
      runAfter: leaseUntil,
      startedAt: sql`coalesce(${jobs.startedAt}, ${now.toISOString()}::timestamptz)`,
      // Un job « running » dont le bail a expiré : son worker s'est arrêté en cours de route.
      resultUncertain: sql`(${jobs.resultUncertain} OR ${jobs.status} = 'running')`,
      // Plafonné : un job qui fait tomber le worker à chaque prise n'est pas compté sans fin.
      attempts: sql`least(${jobs.attempts} + (CASE WHEN ${jobs.status} = 'running' THEN 1 ELSE 0 END), ${deps.config.jobMaxAttempts}::integer)`,
    })
    .where(inArray(jobs.id, candidate))
    .returning();
  return job ?? null;
}

/** Raison pour laquelle un job ne doit pas être exécuté du tout (sinon null). */
function refusal(job: Job, handlers: JobHandlers): string | null {
  if ((SYSTEM_JOB_TYPES as readonly string[]).includes(job.type) && job.createdByRole === "client") {
    return "Tâche réservée à l'équipe Tevee, créée depuis un compte client\u00a0: elle n'a pas été exécutée.";
  }
  if (job.createdByRole === "client" && !job.clientId) {
    return "Tâche incohérente (créée par un client sans commerce)\u00a0: elle n'a pas été exécutée.";
  }
  if (!handlers[job.type]) {
    return "Ce type de tâche n'est pas encore pris en charge par le worker.";
  }
  return null;
}

/**
 * Prend un job et l'exécute. Renvoie false s'il n'y avait rien à faire.
 * Ne lève pas d'erreur (sauf base de données indisponible).
 * `options.queue` (T54) : file où prendre la tâche ; absent : toutes les tâches.
 */
export async function runNextJob(
  deps: WorkerDeps,
  handlers: JobHandlers,
  options: { queue?: JobQueue } = {},
): Promise<boolean> {
  const job = await claimNextJob(deps, options.queue);
  if (!job) return false;
  let lease = job.runAfter!;
  /** T125 : fin de bail en cours d'écriture par `extendLease` (peut-être déjà en base, pas encore dans `lease`). */
  let renewing: Date | null = null;
  let leaseLost = false;
  const { logger } = deps;

  // Écritures du job l'une après l'autre : un renouvellement du bail (qui
  // change `run_after`) ne croise jamais une écriture qui vérifie l'ancien.
  let queue: Promise<unknown> = Promise.resolve();
  const serial = <T>(work: () => Promise<T>): Promise<T> => {
    const next = queue.then(work);
    queue = next.catch(() => undefined);
    return next;
  };

  /** Pour le journal (T77a) : la ligne n'est plus à nous. Retirée (vignette d'un média supprimé, T75b), ou reprise ? */
  const whyLost = async (db: JobWriteDb = deps.db): Promise<string> => {
    try {
      const [row] = await db.select({ status: jobs.status }).from(jobs).where(eq(jobs.id, job.id));
      if (!row) return "retirée entre-temps";
      return row.status === "succeeded" || row.status === "failed" ? "déjà close entre-temps" : "reprise par un autre worker";
    } catch {
      return "plus à ce worker"; // Le journal ne doit jamais faire échouer la tâche.
    }
  };

  /**
   * Écrit l'état du job, seulement si on détient toujours son bail (et si la
   * condition `extra` est vraie). Renvoie true si la ligne a été écrite.
   */
  const writeIf = (patch: PgUpdateSetSource<typeof jobs>, extra?: SQL) =>
    serial(async () => {
      const rows = await deps.db
        .update(jobs)
        .set(patch)
        .where(and(eq(jobs.id, job.id), eq(jobs.status, "running"), eq(jobs.runAfter, lease), extra))
        .returning({ id: jobs.id });
      if (rows.length > 0) return true;
      // Avec une condition supplémentaire, 0 ligne ne prouve pas la perte du bail : à l'appelant de voir.
      if (!extra) {
        leaseLost = true;
        logger.warn(`Tâche ${job.id}\u00a0: ${await whyLost()}, résultat non écrit.`);
      }
      return false;
    });
  const write = async (patch: PgUpdateSetSource<typeof jobs>) => {
    await writeIf(patch);
  };

  const extendLease = () =>
    serial(async () => {
      if (leaseLost) return false;
      const next = new Date(deps.now().getTime() + deps.config.jobLeaseMs);
      // Horloge figée (tests) : rien à renouveler.
      if (next.getTime() <= lease.getTime()) return true;
      renewing = next;
      try {
        const rows = await deps.db
          .update(jobs)
          .set({ runAfter: next })
          .where(and(eq(jobs.id, job.id), eq(jobs.status, "running"), eq(jobs.runAfter, lease)))
          .returning({ id: jobs.id });
        if (rows.length === 0) {
          leaseLost = true;
          logger.warn(`Tâche ${job.id}\u00a0: bail perdu (${await whyLost()}).`);
          return false;
        }
        lease = next;
        return true;
      } finally {
        renewing = null;
      }
    });

  /**
   * T125 : marque d'une clé du payload, seulement si le bail est à nous.
   * Hors transaction : dans la file `serial` (jamais en même temps qu'un
   * renouvellement), condition « bail détenu » dans l'UPDATE.
   * Dans une transaction (T175) : pas de file (le renouvellement en attente de
   * la base attendrait la transaction, qui attendrait la file). L'UPDATE ne
   * filtre que sur `id` + `running` : il prend le verrou de la ligne, tenu
   * jusqu'à la fin de la transaction (aucun renouvellement ne peut plus changer
   * `run_after` d'ici là). La valeur qu'il rend est ensuite comparée à `lease`
   * et `renewing` lus APRÈS lui : un renouvellement validé entre-temps sur une
   * autre connexion y est déjà rangé (dans `renewing`, ou dans `lease` s'il a
   * fini). Pas à nous → `JobLeaseLostError` levée dans la transaction : la
   * marque, déjà écrite par l'UPDATE, est défaite par l'annulation de la
   * transaction. L'appelant doit donc laisser l'erreur sortir de la
   * transaction (c'est le cas de `savePublishedSnapshot`, `publish.ts` :
   * `saveSentMark(run, counter, tx)` est son dernier appel, sans `try`).
   */
  const writePayloadKey = async (key: string, value: unknown, tx?: JobWriteDb): Promise<void> => {
    const payload =
      value === undefined
        ? sql`${jobs.payload} - ${key}::text`
        : sql`${jobs.payload} || jsonb_build_object(${key}::text, ${JSON.stringify(value)}::jsonb)`;
    const attempt = async (db: JobWriteDb): Promise<boolean> => {
      if (!leaseLost) {
        const mine = renewing ? [lease, renewing] : [lease];
        const rows = await db
          .update(jobs)
          .set({ payload })
          .where(and(eq(jobs.id, job.id), eq(jobs.status, "running"), inArray(jobs.runAfter, mine)))
          .returning({ id: jobs.id });
        if (rows.length > 0) return true;
        leaseLost = true;
      }
      logger.warn(`Tâche ${job.id}\u00a0: ${await whyLost(db)}, marque « ${key} » non écrite.`);
      return false;
    };
    const attemptInTransaction = async (db: JobWriteDb): Promise<boolean> => {
      if (!leaseLost) {
        const [row] = await db
          .update(jobs)
          .set({ payload })
          .where(and(eq(jobs.id, job.id), eq(jobs.status, "running")))
          .returning({ runAfter: jobs.runAfter });
        // Lus après l'UPDATE (jamais avant) : voir le commentaire de la fonction.
        const held = row?.runAfter?.getTime();
        if (held !== undefined && (held === lease.getTime() || held === renewing?.getTime())) return true;
        leaseLost = true;
      }
      logger.warn(`Tâche ${job.id}\u00a0: ${await whyLost(db)}, marque « ${key} » non écrite.`);
      return false;
    };
    const written = tx ? await attemptInTransaction(tx) : await serial(() => attempt(deps.db));
    if (!written) throw new JobLeaseLostError(LEASE_LOST_MARK);
  };

  const withLeaseHeartbeat = async <T>(work: () => Promise<T>): Promise<T> => {
    const every = Math.max(10, Math.floor(deps.config.jobLeaseMs / 3));
    const timer = setInterval(() => {
      extendLease()
        .then((kept) => {
          if (!kept) clearInterval(timer);
        })
        .catch((error: unknown) => logger.warn(`Tâche ${job.id}\u00a0: bail non renouvelé (${logNamedError(error)}).`));
    }, every);
    try {
      return await work();
    } finally {
      clearInterval(timer);
    }
  };
  /**
   * Échec définitif : écrit le job puis ouvre son alerte (une seule par tâche,
   * T12). `internalError` : détail d'une erreur imprévue, pour l'équipe Tevee.
   * `teamDetail` (T87a) : texte de l'alerte à la place de `message`, que voit le commerçant.
   * Suffixe « résultat incertain » (T146, T193) : ajouté ici à `internalError`, et par
   * `handleError` à `teamDetail` ; les textes du runner gardés incertains
   * (`INTERRUPTED_TOO_OFTEN`, tâche sans vérification) disent déjà « vérifier dans Xibo ».
   */
  const fail = async (message: string, uncertain = false, internalError?: string, alert = true, teamDetail = message) => {
    await write({
      status: "failed",
      error: message,
      resultUncertain: uncertain,
      finishedAt: deps.now(),
      runAfter: null,
    });
    if (leaseLost || !alert) return;
    await openJobFailedAlert(
      deps,
      job,
      internalError ? (uncertain ? withUncertainSuffix(internalError) : internalError) : teamDetail,
      { internal: internalError !== undefined },
    );
  };
  const succeed = async (onlyIf?: Extract<JobOutcome, { status: "succeeded" }>["onlyIfPayload"]) => {
    const patch = { status: "succeeded" as const, error: null, resultUncertain: false, finishedAt: deps.now(), runAfter: null };
    if (onlyIf) {
      if (!(await writeIf(patch, payloadUnchanged(onlyIf)))) {
        // Condition fausse (ou bail perdu : `write` le détecte) : la tâche est reprise tout de suite.
        await write({ status: "pending", error: onlyIf.requeueMessage, runAfter: deps.now() });
        return;
      }
    } else {
      await write(patch);
    }
    if (!leaseLost) await resolveJobAlerts(deps, job);
  };

  const refused = refusal(job, handlers);
  if (refused) {
    logger.warn(`Tâche ${job.id} (${job.type}) refusée\u00a0: ${refused}`);
    await fail(refused);
    return true;
  }

  if (job.attempts >= deps.config.jobMaxAttempts) {
    logger.warn(`Tâche ${job.id} (${job.type})\u00a0: nombre maximal de tentatives atteint, non relancée.`);
    await fail(INTERRUPTED_TOO_OFTEN, true);
    return true;
  }

  const handler = handlers[job.type]!;
  let steps = job.steps;
  /** T146 : la vérification d'un résultat incertain n'a pas (encore) conclu « on peut refaire ». */
  let uncertaintyOpen = job.resultUncertain;
  const run: JobRun = {
    job,
    queue: options.queue,
    access: jobAccessContext(job),
    data: createDataAccess(deps.db),
    deps,
    async setSteps(next, currentStep = null) {
      steps = next;
      await write({ steps: next, currentStep });
    },
    extendLease,
    withLeaseHeartbeat,
    writePayloadKey,
  };

  try {
    if (job.resultUncertain) {
      if (!handler.verifyUncertain) {
        await fail(
          "La tâche s'est arrêtée sans savoir si Xibo a fait l'action\u00a0: vérifier dans Xibo avant de la relancer.",
          true,
        );
        return true;
      }
      if ((await handler.verifyUncertain(run)) === "done") {
        await succeed();
        return true;
      }
      await write({ resultUncertain: false });
      uncertaintyOpen = false;
    }

    const outcome = await handler.run(run);
    const now = deps.now();
    if (outcome.status === "succeeded") {
      await succeed(outcome.onlyIfPayload);
    } else if (outcome.status === "requeue") {
      await write({ status: "pending", error: outcome.message, runAfter: now });
    } else if (outcome.status === "waiting") {
      const { payloadKey, recheckNowIfPayloadChanged: guard } = outcome;
      const later = new Date(now.getTime() + (outcome.retryInMs ?? deps.config.waitingRecheckMs));
      await write({
        ...(payloadKey && {
          payload: sql`${jobs.payload} || jsonb_build_object(${payloadKey.key}::text, ${JSON.stringify(payloadKey.value)}::jsonb)`,
        }),
        status: "waiting",
        error: outcome.message,
        // T135 : demande arrivée pendant le passage (payload d'avant l'écriture) → revue tout de suite.
        runAfter: guard
          ? sql`(CASE WHEN ${payloadUnchanged(guard)} THEN ${later.toISOString()}::timestamptz ELSE ${now.toISOString()}::timestamptz END)`
          : later,
      });
    } else {
      await fail(outcome.message, false, undefined, outcome.alert !== false);
    }
  } catch (error) {
    // T125 : bail perdu pendant une marque, déjà dit au journal ; plus rien à écrire.
    if (error instanceof JobLeaseLostError && leaseLost) return true;
    await handleError(deps, job, steps, error, write, fail, uncertaintyOpen);
  }
  return true;
}

async function handleError(
  deps: WorkerDeps,
  job: Job,
  steps: JobStep[],
  error: unknown,
  write: (patch: Partial<typeof jobs.$inferInsert>) => Promise<void>,
  fail: (message: string, uncertain?: boolean, internalError?: string, alert?: boolean, teamDetail?: string) => Promise<void>,
  uncertaintyOpen: boolean,
): Promise<void> {
  const { logger } = deps;
  logger.warn(`Tâche ${job.id} (${job.type}) en erreur\u00a0: ${logNamedError(error)}`);
  const failedSteps = steps.map((s) => (s.status === "running" ? { ...s, status: "failed" as const } : s));

  // Données refusées par la garde ou par le handler : définitif.
  if (
    error instanceof JobRefusedError ||
    error instanceof NotFoundError ||
    error instanceof AccessDeniedError ||
    error instanceof ValidationError
  ) {
    await write({ steps: failedSteps });
    await fail(error.message);
    return;
  }

  // T146 : résultat incertain si l'erreur elle-même le dit, ou si une incertitude
  // d'un essai précédent est encore ouverte (la vérification n'a pas pu conclure).
  const uncertain = uncertaintyOpen || (error instanceof XiboError && error.resultatIncertain);
  // Erreur imprévue (bug, base…) : ni une erreur Xibo, ni une erreur prévue par le handler.
  const unexpected = !(error instanceof XiboError) && !(error instanceof JobRetryableError);
  const retryable =
    unexpected ||
    error instanceof JobRetryableError ||
    error instanceof XiboUnavailableError ||
    error instanceof XiboUnexpectedResponseError;

  const attempts = job.attempts + 1;
  if (!retryable || attempts >= deps.config.jobMaxAttempts) {
    await write({ steps: failedSteps, attempts });
    if (unexpected) {
      // Le détail de l'erreur interne va dans l'alerte (équipe Tevee), pas dans la tâche.
      await fail(INTERNAL_ERROR_FINAL, uncertain, errorMessage(error));
    } else {
      // T193 : résultat incertain → l'alerte (équipe Tevee) le dit aussi, après `teamDetail` (T87a)
      // ou le message ; le texte de la tâche reste le message de l'erreur.
      const detail = (error instanceof XiboError ? error.teamDetail : undefined) ?? (error as Error).message;
      await fail((error as Error).message, uncertain, undefined, true, uncertain ? withUncertainSuffix(detail) : detail);
    }
    return;
  }
  await write({
    status: "pending",
    steps: failedSteps,
    attempts,
    error: unexpected ? INTERNAL_ERROR_RETRY : (error as Error).message,
    resultUncertain: uncertain,
    runAfter: new Date(deps.now().getTime() + deps.config.jobRetryBaseMs * 2 ** (attempts - 1)),
  });
}
