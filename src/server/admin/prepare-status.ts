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
import { sameText, type Locale } from "@/i18n";
import { adminTemplate, isAdminKey, translateAdmin } from "@/i18n/admin";
import type { Job } from "@/server/auth";
import { JOB_REPLACED_BY_ASSIGNMENT } from "@/server/auth/job-replaced";
import { SUSPEND_STEP_KEY } from "@/server/auth/suspend-step";
import type { JobStep } from "@/server/db/schema";
import { adminDateTime, repeatedHourPrefix } from "./format";

/** T32 : `suspend` = tâche `prepare_screen` qui coupe la liste d'un client désactivé. */
export type PrepareKind = "prepare" | "release" | "suspend";

export type PrepareState = "pending" | "retrying" | "running" | "waiting" | "succeeded" | "failed";

export interface PrepareStepView {
  key: string;
  label: string;
  status: JobStep["status"];
  statusLabel: string;
}

export interface PrepareJobView {
  jobId: string;
  /**
   * Préparation pour un client, nettoyage d'un écran retiré, ou (T32) arrêt
   * de la diffusion d'un écran d'un client désactivé.
   */
  kind: PrepareKind;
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

/** Libellés « sautée » écrits par le worker (texte français) → clé. */
const SKIPPED_KEYS = [
  "admin.prepare.skipped.collectOffline",
  "admin.prepare.skipped.noPlaylist",
  "admin.prepare.skipped.noGroup",
  "admin.prepare.skipped.nothingToSync",
  "admin.prepare.skipped.notConcerned",
  "admin.prepare.skipped.notPrepared",
] as const;

const STEP_PREFIX: Record<PrepareKind, string> = {
  prepare: "admin.prepare.step",
  release: "admin.prepare.releaseStep",
  suspend: "admin.prepare.suspendStep",
};

/**
 * Libellé d'une étape dans la langue : français = texte du worker tel quel.
 * T100a : un libellé « sautée » est reconnu quelle que soit l'espace avant
 * « : ; ? ! » (ordinaire dans une tâche déjà en base, insécable ensuite).
 */
function stepLabel(kind: PrepareKind, step: JobStep, locale: Locale): string {
  if (locale === "fr") return step.label;
  const skipped = SKIPPED_KEYS.find((key) => sameText(translateAdmin("fr", key), step.label));
  if (skipped) return translateAdmin(locale, skipped);
  const key = `${STEP_PREFIX[kind]}.${step.key}`;
  return isAdminKey(key) ? adminTemplate(locale, key) : step.key;
}

/** T32 : clé d'étape propre à l'arrêt (le worker l'écrit dès son premier passage). Une seule source (T33d). */
export { SUSPEND_STEP_KEY };

/**
 * T32 : libellés français écrits par le worker pour l'arrêt, tirés du
 * dictionnaire admin (une seule source : la page les reconnaît et les traduit).
 */
export const SUSPEND_WORKER_LABELS = {
  unschedule: translateAdmin("fr", "admin.prepare.suspendStep.unschedule"),
  collect: translateAdmin("fr", "admin.prepare.suspendStep.collect"),
  notConcerned: translateAdmin("fr", "admin.prepare.skipped.notConcerned"),
  notPrepared: translateAdmin("fr", "admin.prepare.skipped.notPrepared"),
} as const;

/**
 * Nature de la tâche. T32 : reconnue d'après ses ÉTAPES (une tâche déjà en
 * file sans marqueur peut faire un arrêt) — étape `unschedule` = arrêt ;
 * sans étape encore écrite, une tâche d'un écran d'un client désactivé
 * (`clientActive === false`) fera un arrêt (le worker relit l'état du client).
 */
function kindOf(job: Job, steps: readonly JobStep[], clientActive: boolean | undefined): PrepareKind {
  if (job.clientId === null) return "release";
  if (steps.some((s) => s.key === SUSPEND_STEP_KEY)) return "suspend";
  if (steps.length === 0 && clientActive === false) return "suspend";
  return "prepare";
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
export function prepareJobView(
  job: Job,
  locale: Locale = "fr",
  options: { clientActive?: boolean } = {},
): PrepareJobView {
  const rawSteps = (Array.isArray(job.steps) ? job.steps : []).filter(isStep);
  const kind = kindOf(job, rawSteps, options.clientActive);
  const steps = rawSteps.map((s) => ({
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
  };
  // Message écrit par le worker (français) : tel quel en français ; en anglais, renvoi vers le détail technique.
  const workerText = (
    text: string | null,
    fallback: "admin.prepare.waitingDefault" | "admin.prepare.unknownReason",
  ) => {
    if (text === null) return translateAdmin(locale, fallback);
    if (text === JOB_REPLACED_BY_ASSIGNMENT && fallback === "admin.prepare.unknownReason")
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
          message: job.runAfter
            ? translateAdmin(locale, "admin.prepare.retryAt", {
                time: adminDateTime(locale, job.runAfter),
                season: repeatedHourPrefix(locale, job.runAfter),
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
        title: translateAdmin(
          locale,
          kind === "prepare" ? "admin.prepare.ready" : kind === "release" ? "admin.prepare.released" : "admin.prepare.suspended",
        ),
        message: translateAdmin(
          locale,
          kind === "prepare"
            ? "admin.prepare.readyText"
            : kind === "release"
              ? "admin.prepare.releasedText"
              : "admin.prepare.suspendedText",
        ),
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
