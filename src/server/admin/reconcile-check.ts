// « Revérifier » un écran (T13b) : résultat d'une tâche `reconcile`, écrit
// par le worker dans le payload de la tâche, et texte affiché à l'équipe
// Tevee sur la page « Écarts avec Xibo ». Fonctions pures.
//
// Jamais de résultat annoncé avant la fin réelle de la tâche : tant qu'elle
// est à faire ou en cours, seul « Vérification demandée… » / « … en cours… »
// est affiché ; le résultat n'est lu que sur une tâche réussie.
import type { Job } from "@/server/auth";
import { formatCaptureTime } from "@/server/screens/format";

/** Clé du résultat dans le payload d'une tâche `reconcile`. */
export const RECONCILE_RESULT_KEY = "result";

/** Résultat d'une revérification réussie (écrit par le worker). */
export type ReconcileCheckResult =
  /**
   * Écran comparé : `drifts` = alertes d'écart encore ouvertes pour l'écran
   * après la vérification. `partial` : une partie de l'écran n'a pas pu être
   * comparée (dernière publication en échec, élément manquant) — jamais
   * annoncé comme « aucun écart ».
   */
  | { outcome: "checked"; drifts: number; partial?: boolean }
  /** Une publication ou une mise à jour est en cours sur l'écran : rien comparé. */
  | { outcome: "busy" }
  /** Écran pas prêt dans Xibo, ou plus attribué au client de la tâche : rien comparé. */
  | { outcome: "not_ready" };

/** Échec de la tâche quand la lecture de Xibo n'aboutit pas (aucune alerte ouverte ni fermée). */
export const RECONCILE_XIBO_FAILED = "Vérification impossible : Xibo n'a pas répondu, réessayez dans quelques minutes.";

/** Relit le résultat dans le payload (donnée non fiable) ; `null` si absent ou illisible. */
export function parseReconcileResult(payload: unknown): ReconcileCheckResult | null {
  if (!payload || typeof payload !== "object") return null;
  const raw = (payload as Record<string, unknown>)[RECONCILE_RESULT_KEY];
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  if (r.outcome === "checked" && typeof r.drifts === "number" && Number.isInteger(r.drifts) && r.drifts >= 0) {
    return r.partial === true ? { outcome: "checked", drifts: r.drifts, partial: true } : { outcome: "checked", drifts: r.drifts };
  }
  if (r.outcome === "busy" || r.outcome === "not_ready") return { outcome: r.outcome };
  return null;
}

export interface ReconcileCheckView {
  jobId: string;
  /** Tâche pas terminée (la page se rafraîchit seule). */
  active: boolean;
  state: "requested" | "running" | "clean" | "drifts" | "partial" | "postponed" | "not_ready" | "failed" | "done";
  text: string;
}

/** « à 14:32 », « hier à 14:32 », « le 18 nov. à 14:32 » (heure de Paris). */
function at(date: Date, now: Date): string {
  const when = formatCaptureTime(date, now);
  if (/^\d{2}:\d{2}$/.test(when)) return `à ${when}`;
  return when.startsWith("hier") ? when : `le ${when}`;
}

/** État lisible de la dernière revérification d'un écran. */
export function reconcileCheckView(job: Pick<Job, "id" | "status" | "payload" | "error" | "finishedAt" | "updatedAt">, now: Date): ReconcileCheckView {
  const base = { jobId: job.id };
  switch (job.status) {
    case "pending":
      return { ...base, active: true, state: "requested", text: "Vérification demandée…" };
    case "running":
    case "waiting":
      return { ...base, active: true, state: "running", text: "Vérification en cours…" };
    case "failed": {
      const reason = job.error?.trim();
      const text =
        !reason || reason === RECONCILE_XIBO_FAILED
          ? RECONCILE_XIBO_FAILED
          : `Vérification impossible : ${reason.replace(/^Vérification impossible : /, "")}`;
      return { ...base, active: false, state: "failed", text };
    }
    case "succeeded": {
      const when = at(job.finishedAt ?? job.updatedAt, now);
      const result = parseReconcileResult(job.payload);
      if (result?.outcome === "busy") {
        return {
          ...base,
          active: false,
          state: "postponed",
          text: "Vérification reportée : une publication ou une mise à jour est en cours sur cet écran.",
        };
      }
      if (result?.outcome === "not_ready") {
        return {
          ...base,
          active: false,
          state: "not_ready",
          text: "Vérification non faite : l'écran n'est pas prêt dans Xibo ou n'est plus attribué à ce client.",
        };
      }
      if (result?.outcome === "checked") {
        const n = result.drifts;
        const count = n === 0 ? null : `${n} ${n > 1 ? "écarts toujours présents" : "écart toujours présent"}`;
        if (result.partial) {
          return {
            ...base,
            active: false,
            state: "partial",
            text: `Revérifié ${when} : vérification partielle, une partie de l'écran n'a pas pu être comparée (dernière publication en échec ou élément manquant). ${count ? `${count[0]!.toUpperCase()}${count.slice(1)}.` : "Aucun écart sur la partie comparée."}`,
          };
        }
        if (count === null) return { ...base, active: false, state: "clean", text: `Revérifié ${when} : aucun écart.` };
        return { ...base, active: false, state: "drifts", text: `Revérifié ${when} : ${count}.` };
      }
      return { ...base, active: false, state: "done", text: `Vérification terminée ${when}.` };
    }
  }
}
