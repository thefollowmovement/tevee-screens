// Suivi d'une tâche « prepare_screen » pour l'équipe Tevee (pages admin) :
// préparation d'un écran attribué à un client, ou nettoyage d'un écran retiré.
// Fonctions pures. Jamais affiché à un commerçant (l'équipe Tevee peut lire
// le détail technique, dans un bloc repliable).
//
// Langue (T16c1) : `prepareJobView(tâche, langue)`, français par défaut et
// identique à avant. Les étapes sont écrites en français par le worker : en
// anglais, leur libellé est retrouvé par leur clé (et par le texte des étapes
// « sautées »). Les erreurs écrites par le worker restent dans le détail
// technique ; en anglais, le message principal renvoie vers ce détail plutôt
// que de montrer une phrase française (sauf « remplacée », traduite).
import type { Locale } from "@/i18n";
import { adminTemplate, isAdminKey, translateAdmin } from "@/i18n/admin";
import type { Job } from "@/server/auth";
import type { JobStep } from "@/server/db/schema";
import { adminDateTime } from "./format";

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

const STEP_STATUSES = [
  "pending",
  "running",
  "succeeded",
  "failed",
  "waiting",
  "skipped",
] as const satisfies readonly JobStep["status"][];

function stepStatusLabel(status: JobStep["status"], locale: Locale): string {
  return translateAdmin(locale, `admin.prepare.stepStatus.${status}`);
}

/** Libellés français des états d'une étape (« à faire », « fait »…). */
export const STEP_STATUS_LABELS: Record<JobStep["status"], string> = Object.fromEntries(
  STEP_STATUSES.map((status) => [status, stepStatusLabel(status, "fr")]),
) as Record<JobStep["status"], string>;

/** Message écrit par l'attribution quand une tâche pas encore commencée est remplacée. */
const REPLACED = "Remplacée par une nouvelle attribution de l'écran.";

/** Libellés « sautée » écrits par le worker (texte français) → clé. */
const SKIPPED_KEYS = [
  "admin.prepare.skipped.collectOffline",
  "admin.prepare.skipped.noPlaylist",
  "admin.prepare.skipped.noGroup",
  "admin.prepare.skipped.nothingToSync",
] as const;

/** Libellé d'une étape dans la langue : français = texte du worker tel quel. */
function stepLabel(kind: "prepare" | "release", step: JobStep, locale: Locale): string {
  if (locale === "fr") return step.label;
  const skipped = SKIPPED_KEYS.find((key) => translateAdmin("fr", key) === step.label);
  if (skipped) return translateAdmin(locale, skipped);
  const key = `admin.prepare.${kind === "prepare" ? "step" : "releaseStep"}.${step.key}`;
  return isAdminKey(key) ? adminTemplate(locale, key) : step.key;
}

function isStep(value: unknown): value is JobStep {
  if (!value || typeof value !== "object") return false;
  const v = value as Record<string, unknown>;
  return (
    typeof v.key === "string" &&
    typeof v.label === "string" &&
    typeof v.status === "string" &&
    Object.hasOwn(STEP_STATUS_LABELS, v.status)
  );
}

/** Vue d'une tâche « prepare_screen » (heures en heure de Paris). */
export function prepareJobView(job: Job, locale: Locale = "fr"): PrepareJobView {
  const kind = job.clientId === null ? "release" : "prepare";
  const steps = (Array.isArray(job.steps) ? job.steps : []).filter(isStep).map((s) => ({
    key: s.key,
    label: stepLabel(kind, s, locale),
    status: s.status,
    statusLabel: stepStatusLabel(s.status, locale),
  }));
  const current = steps.find((s) => s.key === job.currentStep) ?? steps.find((s) => s.status === "running");
  const technical = {
    error: job.error,
    attempts: job.attempts,
    resultUncertain: job.resultUncertain,
    createdAt: adminDateTime(locale, job.createdAt),
    createdAtIso: job.createdAt.toISOString(),
    finishedAt: job.finishedAt ? adminDateTime(locale, job.finishedAt) : null,
    finishedAtIso: job.finishedAt ? job.finishedAt.toISOString() : null,
    nextTryAt: job.status === "pending" && job.runAfter ? adminDateTime(locale, job.runAfter) : null,
  };
  // Message écrit par le worker (français) : tel quel en français ; en anglais, renvoi vers le détail technique.
  const workerText = (
    text: string | null,
    fallback: "admin.prepare.waitingDefault" | "admin.prepare.unknownReason",
  ) => {
    if (text === null) return translateAdmin(locale, fallback);
    if (text === REPLACED && fallback === "admin.prepare.unknownReason")
      return translateAdmin(locale, "admin.prepare.replaced");
    return locale === "fr" ? text : translateAdmin(locale, "admin.prepare.seeTechnical");
  };
  const base = { jobId: job.id, kind, steps, technical } as const;

  switch (job.status) {
    case "running":
      return {
        ...base,
        state: "running",
        active: true,
        title: translateAdmin(locale, `admin.prepare.inProgress.${kind}`),
        message: current
          ? translateAdmin(locale, "admin.prepare.currentStep", {
              step: current.label,
            })
          : translateAdmin(locale, "admin.prepare.started"),
      };
    case "waiting":
      return {
        ...base,
        state: "waiting",
        active: true,
        title: translateAdmin(locale, `admin.prepare.waiting.${kind}`),
        message: workerText(job.error, "admin.prepare.waitingDefault"),
      };
    case "pending":
      if (job.attempts > 0 || job.error) {
        return {
          ...base,
          state: "retrying",
          active: true,
          title: translateAdmin(locale, `admin.prepare.inProgress.${kind}`),
          message: technical.nextTryAt
            ? translateAdmin(locale, "admin.prepare.retryAt", {
                time: technical.nextTryAt,
              })
            : translateAdmin(locale, "admin.prepare.retrySoon"),
        };
      }
      return {
        ...base,
        state: "pending",
        active: true,
        title: translateAdmin(locale, `admin.prepare.inProgress.${kind}`),
        message: translateAdmin(locale, "admin.prepare.pending"),
      };
    case "succeeded":
      return {
        ...base,
        state: "succeeded",
        active: false,
        title:
          kind === "prepare"
            ? translateAdmin(locale, "admin.prepare.ready")
            : translateAdmin(locale, "admin.prepare.released"),
        message:
          kind === "prepare"
            ? translateAdmin(locale, "admin.prepare.readyText")
            : translateAdmin(locale, "admin.prepare.releasedText"),
      };
    case "failed":
    default:
      return {
        ...base,
        state: "failed",
        active: false,
        title: translateAdmin(locale, `admin.prepare.failed.${kind}`),
        message: workerText(job.error, "admin.prepare.unknownReason"),
      };
  }
}
