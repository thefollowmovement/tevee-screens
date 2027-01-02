// Calculs purs de la publication (T08a) : modifications pas encore publiées
// et état de la dernière publication en 3 étapes, en français simple (jamais
// de jargon Xibo ni de code HTTP : le message de la tâche n'est pas montré).
import { normalizeSpaces, sameText, translate, translateRef, type MessageKey, type MessageRef } from "@/i18n";
import { JOB_REPLACED_BY_ASSIGNMENT } from "@/server/auth/job-replaced";
import type { JobStep, PublishedItem } from "@/server/db/schema";

/**
 * Message (commerçant) : l'écran n'est pas encore préparé dans Xibo par
 * l'équipe Tevee. Partagé par le dépôt (refus de « Publier ») et le worker
 * (refus d'une publication déjà demandée).
 */
export const SCREEN_NOT_READY = translate("fr", "publication.screenNotReady");

/** Refus du worker : un média de la liste est passé « en cours de suppression » après la demande. */
export const PUBLISH_MEDIA_DELETING = (name: string) => translate("fr", "publication.mediaDeleting", { name });

/** Refus du worker : un média de la liste n'est pas (ou plus) envoyé au serveur des écrans. */
export const PUBLISH_MEDIA_NOT_READY = (name: string) => translate("fr", "publication.mediaNotReady", { name });

/** T20 : refus du worker : image trop grande pour Xibo (`released` = 2). */
export const PUBLISH_MEDIA_TOO_LARGE = (name: string) => translate("fr", "publication.mediaTooLarge", { name });

/** T20 : refus du worker : média toujours en préparation dans Xibo après l'attente maximale. */
export const PUBLISH_MEDIA_PREPARING_TIMEOUT = (name: string) =>
  translate("fr", "publication.mediaPreparingTimeout", { name });

/** T20 : message d'une tâche en attente parce qu'un média est en préparation dans Xibo. */
export const PUBLISH_WAITING_MEDIA = translate("fr", "publication.waitingMedia");

/** T50 : erreur d'une tâche arrêtée parce que l'équipe Tevee a désactivé le client (jamais montrée telle quelle). */
export const PUBLISH_CLIENT_INACTIVE = "Le client a été désactivé pendant la publication\u00a0: elle a été arrêtée.";

/**
 * T59 : publications arrêtées par une action de l'équipe Tevee (client
 * désactivé, ou écran préparé de nouveau). Elles n'ouvrent aucune alerte : le
 * message ne doit pas dire « l'équipe Tevee est prévenue ».
 */
const STOPPED_WITHOUT_ALERT: readonly string[] = [PUBLISH_CLIENT_INACTIVE, JOB_REPLACED_BY_ASSIGNMENT];

/** Gabarits des refus métier du worker, montrés tels quels au commerçant (le reste ne l'est jamais). */
const NAMED_REFUSALS = (
  [
    // Texte d'avant T73, encore enregistré dans d'anciennes tâches : reconnu, montré avec le texte actuel.
    [
      (name: string) =>
        `Le média « ${name} » n'a pas pu être préparé à temps : publiez à nouveau dans quelques minutes. L'équipe Tevee est prévenue si le problème persiste.`,
      "publication.mediaPreparingTimeout",
    ],
    [PUBLISH_MEDIA_DELETING, "publication.mediaDeleting"],
    [PUBLISH_MEDIA_NOT_READY, "publication.mediaNotReady"],
    [PUBLISH_MEDIA_TOO_LARGE, "publication.mediaTooLarge"],
    [PUBLISH_MEDIA_PREPARING_TIMEOUT, "publication.mediaPreparingTimeout"],
  ] as const
).map(([build, key]) => {
  const [before, after] = build("\u0000").split("\u0000") as [string, string];
  // T100a : comparés sur le texte normalisé (sorte d'espace indifférente).
  return { before: normalizeSpaces(before), after: normalizeSpaces(after), key };
});

/**
 * Code (clé + nom du média) d'un refus métier connu du worker, pour le
 * traduire dans la langue du commerçant (T16b1) ; null sinon. Le texte
 * enregistré dans la tâche reste en français. T100a : reconnu quelle que soit
 * l'espace (ordinaire ou insécable) ; le nom du média est repris tel qu'écrit
 * (le texte normalisé a la même longueur).
 */
export function refusalRef(error: string | null | undefined): MessageRef | null {
  if (!error) return null;
  if (sameText(error, SCREEN_NOT_READY)) return { key: "publication.screenNotReady" };
  const normalized = normalizeSpaces(error);
  for (const { before, after, key } of NAMED_REFUSALS) {
    if (normalized.length > before.length + after.length && normalized.startsWith(before) && normalized.endsWith(after)) {
      return { key, params: { name: error.slice(before.length, error.length - after.length) } };
    }
  }
  return null;
}

/**
 * Raison lisible d'une publication refusée par le worker (média en cours de
 * suppression, pas prêt, écran pas prêt), ou null si l'erreur de la tâche
 * n'est pas l'un de ces refus connus (elle peut alors contenir du jargon
 * technique et n'est jamais montrée).
 */
export function readableRefusal(error: string | null | undefined): string | null {
  // Même reconnaissance que `refusalRef` : refus connu → son texte actuel (T73 : un ancien texte n'est plus montré).
  const ref = refusalRef(error);
  return ref && translateRef("fr", ref);
}

/** Clés et libellés des 3 étapes, partagés avec le worker. */
export const PUBLISH_STEPS = [
  { key: "sent", label: "Envoyée au serveur" },
  { key: "downloaded", label: "Téléchargée par l'écran" },
  { key: "confirmed", label: "Affichage confirmé par capture" },
] as const;
export type PublishStepKey = (typeof PUBLISH_STEPS)[number]["key"];

interface ItemLike {
  id: string;
  mediaId: string;
  durationSeconds: number | null;
  fromAt: Date | null;
  toAt: Date | null;
}

/** Instantané d'un élément, tel qu'enregistré après une publication. */
export function toPublishedItem(item: ItemLike): PublishedItem {
  return {
    itemId: item.id,
    mediaId: item.mediaId,
    durationSeconds: item.durationSeconds,
    fromAt: item.fromAt ? item.fromAt.toISOString() : null,
    toAt: item.toAt ? item.toAt.toISOString() : null,
  };
}

const sameInstant = (a: string | null, b: string | null) =>
  a === b || (a !== null && b !== null && new Date(a).getTime() === new Date(b).getTime());

/**
 * Nombre de modifications pas encore publiées : chaque élément ajouté,
 * retiré ou modifié (durée, période) compte pour 1 ; un changement d'ordre
 * des éléments communs compte pour 1. `published` nul = rien publié : chaque
 * élément actuel est une modification.
 */
export function countPendingChanges(items: readonly ItemLike[], published: readonly PublishedItem[] | null): number {
  const before = published ?? [];
  const now = items.map(toPublishedItem);
  const beforeById = new Map(before.map((p) => [p.itemId, p]));
  const nowIds = new Set(now.map((p) => p.itemId));
  let count = 0;
  for (const item of now) {
    const old = beforeById.get(item.itemId);
    if (!old) count += 1;
    else if (
      old.mediaId !== item.mediaId ||
      old.durationSeconds !== item.durationSeconds ||
      !sameInstant(old.fromAt, item.fromAt) ||
      !sameInstant(old.toAt, item.toAt)
    ) {
      count += 1;
    }
  }
  count += before.filter((p) => !nowIds.has(p.itemId)).length;
  const commonNow = now.filter((p) => beforeById.has(p.itemId)).map((p) => p.itemId);
  const commonBefore = before.filter((p) => nowIds.has(p.itemId)).map((p) => p.itemId);
  if (commonNow.join(",") !== commonBefore.join(",")) count += 1;
  return count;
}

export type PublicationStatus = "none" | "in_progress" | "waiting" | "succeeded" | "failed";
export type PublicationStepState = "todo" | "in_progress" | "done" | "waiting" | "failed";

export interface PublicationState {
  status: PublicationStatus;
  /** Phrase pour le commerçant (en français). */
  message: string;
  /** La même phrase par code, à traduire dans la langue du commerçant (T16b1). */
  messageRef: MessageRef;
  steps: { key: PublishStepKey; label: string; state: PublicationStepState }[];
  /** « Réessayer » proposé (dernière publication en échec). */
  canRetry: boolean;
  jobId: string | null;
  requestedAt: Date | null;
  finishedAt: Date | null;
  /**
   * Le worker a déjà pris cette publication au moins une fois (une partie du
   * contenu a pu partir vers l'écran). Faux pour une publication seulement
   * « à faire », jamais essayée : elle lira la liste au moment de partir.
   */
  started: boolean;
}

interface JobLike {
  id: string;
  status: "pending" | "running" | "succeeded" | "failed" | "waiting";
  steps: JobStep[];
  createdAt: Date;
  finishedAt: Date | null;
  /** Première prise par le worker (null : jamais essayée). */
  startedAt?: Date | null;
  /** Dernier message de la tâche (jamais montré tel quel, sauf refus métier connu). */
  error?: string | null;
}

const STEP_STATE: Record<JobStep["status"], PublicationStepState> = {
  pending: "todo",
  running: "in_progress",
  succeeded: "done",
  failed: "failed",
  waiting: "waiting",
  skipped: "todo",
};

const FAILED_MESSAGES: Record<PublishStepKey, MessageKey> = {
  sent: "publication.failed.sent",
  downloaded: "publication.failed.downloaded",
  confirmed: "publication.failed.confirmed",
};

/** E-mail de l'alerte pas parti (T73, T75b) : sans « l'équipe Tevee est prévenue ». */
const FAILED_MESSAGES_NO_EMAIL: Record<PublishStepKey, MessageKey> = {
  sent: "publication.failedNoEmail.sent",
  downloaded: "publication.failedNoEmail.downloaded",
  confirmed: "publication.failedNoEmail.confirmed",
};

/**
 * État affichable de la dernière publication (`job` nul : jamais publié).
 * `teamNotified` : l'e-mail de l'alerte de cette tâche est parti (`alerts.jobAlertEmailed`).
 * Sans cette information, rien n'est promis.
 */
export function publicationState(job: JobLike | null | undefined, teamNotified = false): PublicationState {
  if (!job) {
    return {
      status: "none",
      message: translate("fr", "publication.none"),
      messageRef: { key: "publication.none" },
      steps: PUBLISH_STEPS.map((s) => ({ ...s, state: "todo" })),
      canRetry: false,
      jobId: null,
      requestedAt: null,
      finishedAt: null,
      started: false,
    };
  }
  const byKey = new Map(job.steps.map((s) => [s.key, s.status]));
  const steps = PUBLISH_STEPS.map((s) => {
    const raw = byKey.get(s.key);
    let state: PublicationStepState = raw ? STEP_STATE[raw] : "todo";
    if (job.status === "succeeded") state = "done";
    // Tâche repassée « à faire » (nouvel essai, nouvelle demande pendant
    // l'envoi…) : les étapes du précédent essai ne valent plus, tout est à
    // refaire. Le worker les réécrit dès qu'il reprend la tâche.
    if (job.status === "pending") state = "todo";
    // T50 : tâche close pendant qu'elle attendait l'écran (ex. préparation
    // relancée par l'équipe Tevee) : plus rien n'est « en cours ».
    if (job.status === "failed" && state === "in_progress") state = "failed";
    return { key: s.key, label: s.label, state };
  });
  let status: PublicationStatus;
  let messageRef: MessageRef;
  switch (job.status) {
    case "succeeded":
      status = "succeeded";
      messageRef = { key: "publication.succeeded" };
      break;
    case "waiting":
      // « Hors ligne » seulement si c'est bien le téléchargement par l'écran
      // qui attend ; une tâche mise en pause pour une autre raison (ex.
      // republications répétées, reprise immédiate) est « en cours ».
      if (byKey.get("downloaded") === "waiting") {
        status = "waiting";
        messageRef = { key: "publication.waitingOffline" };
      } else if (sameText(job.error?.trim(), PUBLISH_WAITING_MEDIA)) {
        // T20 : un média est encore en préparation dans Xibo : la publication continue ensuite.
        status = "in_progress";
        messageRef = { key: "publication.waitingMedia" };
      } else {
        status = "in_progress";
        messageRef = { key: "publication.inProgress" };
      }
      break;
    case "failed": {
      status = "failed";
      const failed = steps.find((s) => s.state === "failed") ?? steps.find((s) => s.state !== "done") ?? steps[0]!;
      messageRef =
        refusalRef(job.error) ??
        {
          key: STOPPED_WITHOUT_ALERT.some((text) => sameText(text, job.error))
            ? "publication.interrupted"
            : (teamNotified ? FAILED_MESSAGES : FAILED_MESSAGES_NO_EMAIL)[failed.key],
        };
      break;
    }
    default:
      status = "in_progress";
      messageRef = { key: "publication.inProgress" };
  }
  return {
    status,
    message: translateRef("fr", messageRef),
    messageRef,
    steps,
    canRetry: status === "failed",
    jobId: job.id,
    requestedAt: job.createdAt,
    finishedAt: job.finishedAt,
    // Seule une tâche « à faire » peut n'avoir jamais été prise (en cours / en pause : déjà prise).
    started: job.status !== "pending" || (job.startedAt !== null && job.startedAt !== undefined),
  };
}
