// Calculs purs de la publication (T08a) : modifications pas encore publiées
// et état de la dernière publication en 3 étapes, en français simple (jamais
// de jargon Xibo ni de code HTTP : le message de la tâche n'est pas montré).
import type { JobStep, PublishedItem } from "@/server/db/schema";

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
  /** Phrase pour le commerçant. */
  message: string;
  steps: { key: PublishStepKey; label: string; state: PublicationStepState }[];
  /** « Réessayer » proposé (dernière publication en échec). */
  canRetry: boolean;
  jobId: string | null;
  requestedAt: Date | null;
  finishedAt: Date | null;
}

interface JobLike {
  id: string;
  status: "pending" | "running" | "succeeded" | "failed" | "waiting";
  steps: JobStep[];
  createdAt: Date;
  finishedAt: Date | null;
}

const STEP_STATE: Record<JobStep["status"], PublicationStepState> = {
  pending: "todo",
  running: "in_progress",
  succeeded: "done",
  failed: "failed",
  waiting: "waiting",
  skipped: "todo",
};

const FAILED_MESSAGES: Record<PublishStepKey, string> = {
  sent: "Le contenu n'a pas pu être envoyé. Vous pouvez réessayer ; l'équipe Tevee est prévenue.",
  downloaded:
    "Le contenu est envoyé, mais l'écran ne l'a pas téléchargé à temps. Vous pouvez réessayer ; l'équipe Tevee est prévenue.",
  confirmed:
    "Le contenu est envoyé, mais l'affichage n'a pas pu être confirmé par une capture. Vous pouvez réessayer ; l'équipe Tevee est prévenue.",
};

/** État affichable de la dernière publication (`job` nul : jamais publié). */
export function publicationState(job: JobLike | null | undefined): PublicationState {
  if (!job) {
    return {
      status: "none",
      message: "Pas encore publié.",
      steps: PUBLISH_STEPS.map((s) => ({ ...s, state: "todo" })),
      canRetry: false,
      jobId: null,
      requestedAt: null,
      finishedAt: null,
    };
  }
  const byKey = new Map(job.steps.map((s) => [s.key, s.status]));
  const steps = PUBLISH_STEPS.map((s) => {
    const raw = byKey.get(s.key);
    let state: PublicationStepState = raw ? STEP_STATE[raw] : "todo";
    if (job.status === "succeeded") state = "done";
    return { key: s.key, label: s.label, state };
  });
  let status: PublicationStatus;
  let message: string;
  switch (job.status) {
    case "succeeded":
      status = "succeeded";
      message = "Publié : l'affichage est confirmé par une capture de l'écran.";
      break;
    case "waiting":
      // « Hors ligne » seulement si c'est bien le téléchargement par l'écran
      // qui attend ; une tâche mise en pause pour une autre raison (ex.
      // republications répétées, reprise immédiate) est « en cours ».
      if (byKey.get("downloaded") === "waiting") {
        status = "waiting";
        message = "L'écran est hors ligne : la publication reprendra toute seule dès qu'il se reconnecte.";
      } else {
        status = "in_progress";
        message = "Publication en cours…";
      }
      break;
    case "failed": {
      status = "failed";
      const failed = steps.find((s) => s.state === "failed") ?? steps.find((s) => s.state !== "done") ?? steps[0]!;
      message = FAILED_MESSAGES[failed.key];
      break;
    }
    default:
      status = "in_progress";
      message = "Publication en cours…";
  }
  return {
    status,
    message,
    steps,
    canRetry: status === "failed",
    jobId: job.id,
    requestedAt: job.createdAt,
    finishedAt: job.finishedAt,
  };
}
