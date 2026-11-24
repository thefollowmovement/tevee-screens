// Suivi d'une tâche « prepare_screen » pour l'équipe Tevee (pages admin) :
// préparation d'un écran attribué à un client, ou nettoyage d'un écran retiré.
// Fonctions pures. Jamais affiché à un commerçant (l'équipe Tevee peut lire
// le détail technique, dans un bloc repliable).
import type { Job } from "@/server/auth";
import type { JobStep } from "@/server/db/schema";
import { formatParisDateTime } from "@/server/screens/format";

export type PrepareState = "pending" | "retrying" | "running" | "waiting" | "succeeded" | "failed";

export interface PrepareStepView {
  key: string;
  label: string;
  status: JobStep["status"];
  statusLabel: string;
}

export interface PrepareJobView {
  jobId: string;
  /** Préparation pour un client, ou nettoyage d'un écran retiré. */
  kind: "prepare" | "release";
  state: PrepareState;
  /** La tâche n'est pas terminée (la page se rafraîchit seule). */
  active: boolean;
  /** Titre court : « Préparation en cours », « Écran prêt »… */
  title: string;
  /** Phrase lisible (étape en cours, raison de l'échec…), ou null. */
  message: string | null;
  steps: PrepareStepView[];
  /** Détail technique (équipe Tevee). */
  technical: {
    error: string | null;
    attempts: number;
    resultUncertain: boolean;
    createdAt: string;
    createdAtIso: string;
    finishedAt: string | null;
    finishedAtIso: string | null;
    nextTryAt: string | null;
  };
}

export const STEP_STATUS_LABELS: Record<JobStep["status"], string> = {
  pending: "à faire",
  running: "en cours",
  succeeded: "fait",
  failed: "en échec",
  waiting: "en attente",
  skipped: "sautée",
};

/** Message écrit par l'attribution quand une tâche pas encore commencée est remplacée. */
const REPLACED = "Remplacée par une nouvelle attribution de l'écran.";

function isStep(value: unknown): value is JobStep {
  if (!value || typeof value !== "object") return false;
  const v = value as Record<string, unknown>;
  return typeof v.key === "string" && typeof v.label === "string" && typeof v.status === "string" && v.status in STEP_STATUS_LABELS;
}

/** Vue d'une tâche « prepare_screen » (heures en heure de Paris). */
export function prepareJobView(job: Job): PrepareJobView {
  const kind = job.clientId === null ? "release" : "prepare";
  const steps = (Array.isArray(job.steps) ? job.steps : []).filter(isStep).map((s) => ({
    key: s.key,
    label: s.label,
    status: s.status,
    statusLabel: STEP_STATUS_LABELS[s.status],
  }));
  const current = steps.find((s) => s.key === job.currentStep) ?? steps.find((s) => s.status === "running");
  const what = kind === "prepare" ? "Préparation" : "Retrait";
  const technical = {
    error: job.error,
    attempts: job.attempts,
    resultUncertain: job.resultUncertain,
    createdAt: formatParisDateTime(job.createdAt),
    createdAtIso: job.createdAt.toISOString(),
    finishedAt: job.finishedAt ? formatParisDateTime(job.finishedAt) : null,
    finishedAtIso: job.finishedAt ? job.finishedAt.toISOString() : null,
    nextTryAt: job.status === "pending" && job.runAfter ? formatParisDateTime(job.runAfter) : null,
  };
  const base = { jobId: job.id, kind, steps, technical } as const;

  switch (job.status) {
    case "running":
      return {
        ...base,
        state: "running",
        active: true,
        title: `${what} en cours`,
        message: current ? `Étape en cours : ${current.label}.` : "La tâche a démarré.",
      };
    case "waiting":
      return {
        ...base,
        state: "waiting",
        active: true,
        title: `${what} en attente`,
        message: job.error ?? "La tâche attend avant de continuer.",
      };
    case "pending":
      if (job.attempts > 0 || job.error) {
        return {
          ...base,
          state: "retrying",
          active: true,
          title: `${what} en cours`,
          message: technical.nextTryAt
            ? `Un essai n'a pas abouti : nouvel essai prévu le ${technical.nextTryAt} (heure de Paris).`
            : "Un essai n'a pas abouti : nouvel essai prévu.",
        };
      }
      return {
        ...base,
        state: "pending",
        active: true,
        title: `${what} en cours`,
        message: "En attente : la tâche va démarrer dans quelques instants.",
      };
    case "succeeded":
      return {
        ...base,
        state: "succeeded",
        active: false,
        title: kind === "prepare" ? "Écran prêt" : "Écran retiré et nettoyé",
        message:
          kind === "prepare"
            ? "Tout est en place : le client peut gérer ce qui passe sur cet écran."
            : "Le contenu de l'ancien client a été retiré de l'écran.",
      };
    case "failed":
    default:
      return {
        ...base,
        state: "failed",
        active: false,
        title: kind === "prepare" ? "La préparation a échoué" : "Le retrait a échoué",
        message: job.error === REPLACED ? "Cette demande a été remplacée par une plus récente." : (job.error ?? "Raison inconnue."),
      };
  }
}
