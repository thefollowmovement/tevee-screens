// « Revérifier » un écran (T13b) : résultat d'une tâche `reconcile`, écrit
// par le worker dans le payload de la tâche, et texte affiché à l'équipe
// Tevee sur la page « Écarts avec Xibo ». Fonctions pures.
//
// Jamais de résultat annoncé avant la fin réelle de la tâche : tant qu'elle
// est à faire ou en cours, seul « Vérification demandée… » / « … en cours… »
// est affiché ; le résultat n'est lu que sur une tâche réussie.
//
// Langue (T16c1) : `reconcileCheckView(tâche, maintenant, langue, options)`,
// langue toujours donnée depuis T155. Une raison d'échec écrite par le worker
// (français) n'est montrée telle quelle qu'en français.
import { sameText, withoutTextPrefix, type Locale } from "@/i18n";
import { adminTemplate, translateAdmin, translateAdminPlural } from "@/i18n/admin";
import type { Job } from "@/server/auth";
import { formatCaptureTime } from "@/server/screens/format";

/** Clé du résultat dans le payload d'une tâche `reconcile`. */
export const RECONCILE_RESULT_KEY = "result";

/** Résultat d'une revérification réussie (écrit par le worker). */
export type ReconcileCheckResult =
  /**
   * Écran comparé : `drifts` = alertes d'écart encore ouvertes pour l'écran
   * après la vérification. `partial` : une partie de l'écran n'a pas pu être
   * comparée (dernière publication ou mise à jour d'une campagne en échec,
   * élément manquant) ; ce résultat n'est jamais annoncé comme « aucun écart ».
   * `campaigns` (T103, avec `partial`) : noms des campagnes en pause, terminées
   * ou retirées de l'écran dont la dernière mise à jour a échoué (elles passent
   * peut-être encore).
   */
  | { outcome: "checked"; drifts: number; partial?: boolean; campaigns?: string[] }
  /** Une publication ou une mise à jour est en cours sur l'écran : rien comparé. */
  | { outcome: "busy" }
  /** Écran pas prêt dans Xibo, ou plus attribué au client de la tâche : rien comparé. */
  | { outcome: "not_ready" };

/** Échec de la tâche quand la lecture de Xibo n'aboutit pas (aucune alerte ouverte ni fermée). */
export const RECONCILE_XIBO_FAILED = translateAdmin("fr", "admin.check.xiboFailed");

/**
 * Début « Vérification impossible : » d'une raison déjà formulée, retiré avant
 * de la citer (sinon il serait écrit deux fois). Tiré du gabarit
 * `admin.check.failed` (texte avant `{reason}`) : une seule source. T100a :
 * reconnu avec une espace ordinaire, insécable ou fine insécable avant « : ».
 */
const CHECK_FAILED_PREFIX = adminTemplate("fr", "admin.check.failed").split("{reason}")[0]!;

/** Relit le résultat dans le payload (donnée non fiable) ; `null` si absent ou illisible. */
export function parseReconcileResult(payload: unknown): ReconcileCheckResult | null {
  if (!payload || typeof payload !== "object") return null;
  const raw = (payload as Record<string, unknown>)[RECONCILE_RESULT_KEY];
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  if (r.outcome === "checked" && typeof r.drifts === "number" && Number.isInteger(r.drifts) && r.drifts >= 0) {
    if (r.partial !== true) return { outcome: "checked", drifts: r.drifts };
    // T103 : noms illisibles ignorés (la vérification reste « partielle »).
    const campaigns = Array.isArray(r.campaigns)
      ? r.campaigns.filter((name): name is string => typeof name === "string" && name.trim() !== "")
      : [];
    return campaigns.length > 0
      ? { outcome: "checked", drifts: r.drifts, partial: true, campaigns }
      : { outcome: "checked", drifts: r.drifts, partial: true };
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

/**
 * « à 14:32 », « hier à 14:32 », « le 18 nov. à 14:32 » / « at 2:32 PM »,
 * « yesterday at 2:32 PM », « on Nov 18 at 2:32 PM » (heure de Paris).
 */
function at(date: Date, now: Date, locale: Locale): string {
  const when = formatCaptureTime(date, now, locale);
  if (/^\d{1,2}:\d{2}/.test(when)) return translateAdmin(locale, "admin.check.atTime", { time: when });
  return /^(hier|yesterday)\b/.test(when) ? when : translateAdmin(locale, "admin.check.onDay", { date: when });
}

/**
 * T103 : « La campagne « Soldes » n'est plus prévue sur cet écran, mais sa
 * dernière mise à jour a échoué : elle passe peut-être encore. » Le nom seul
 * de chaque campagne, entre guillemets de la langue.
 */
function stoppedCampaignsText(locale: Locale, names: readonly string[]): string {
  const quoted = names.map((name) => translateAdmin(locale, "admin.quoted", { name })).join(", ");
  return translateAdmin(locale, names.length === 1 ? "admin.check.stoppedCampaign" : "admin.check.stoppedCampaigns", {
    names: quoted,
  });
}

/**
 * État lisible de la dernière revérification d'un écran. `showCampaigns`
 * (T103) : vrai → les noms des campagnes du résultat sont cités ; faux → ils
 * ne le sont pas (vérification faite pour un autre client que le client
 * actuel de l'écran) et le texte reste « vérification partielle ».
 * T155 : `showCampaigns` (et donc la langue, qui le précède) est obligatoire,
 * sans valeur par défaut : chaque appel décide explicitement s'il peut citer
 * les campagnes, pour qu'un oubli ne montre jamais celles d'un autre client.
 */
export function reconcileCheckView(
  job: Pick<Job, "id" | "status" | "payload" | "error" | "finishedAt" | "updatedAt">,
  now: Date,
  locale: Locale,
  { showCampaigns }: { showCampaigns: boolean },
): ReconcileCheckView {
  const base = { jobId: job.id };
  switch (job.status) {
    case "pending":
      return { ...base, active: true, state: "requested", text: translateAdmin(locale, "admin.check.requested") };
    case "running":
    case "waiting":
      return { ...base, active: true, state: "running", text: translateAdmin(locale, "admin.check.running") };
    case "failed": {
      const reason = job.error?.trim();
      // Raison écrite par le worker (français) : telle quelle en français seulement.
      // T100a : reconnue quelle que soit l'espace avant « : » (tâche déjà en base ou non).
      // T138 : le début seul (espace de fin rognée par `trim()`) n'est pas une
      // raison → message générique, jamais « Vérification impossible : Vérification impossible : ».
      const text =
        !reason || sameText(reason, RECONCILE_XIBO_FAILED)
          ? translateAdmin(locale, "admin.check.xiboFailed")
          : locale === "fr" && !sameText(reason, CHECK_FAILED_PREFIX.trimEnd())
            ? translateAdmin(locale, "admin.check.failed", { reason: withoutTextPrefix(reason, CHECK_FAILED_PREFIX) })
            : translateAdmin(locale, "admin.check.failedGeneric");
      return { ...base, active: false, state: "failed", text };
    }
    case "succeeded": {
      const when = at(job.finishedAt ?? job.updatedAt, now, locale);
      const result = parseReconcileResult(job.payload);
      if (result?.outcome === "busy") {
        return {
          ...base,
          active: false,
          state: "postponed",
          text: translateAdmin(locale, "admin.check.postponed"),
        };
      }
      if (result?.outcome === "not_ready") {
        return {
          ...base,
          active: false,
          state: "not_ready",
          text: translateAdmin(locale, "admin.check.notReady"),
        };
      }
      if (result?.outcome === "checked") {
        const n = result.drifts;
        if (result.partial) {
          const rest =
            n === 0
              ? translateAdmin(locale, "admin.check.partialClean")
              : translateAdminPlural(locale, "admin.check.partialDrifts", n);
          const partial = translateAdmin(locale, "admin.check.partial", { when, rest });
          return {
            ...base,
            active: false,
            state: "partial",
            text: result.campaigns && showCampaigns ? `${partial} ${stoppedCampaignsText(locale, result.campaigns)}` : partial,
          };
        }
        if (n === 0) {
          return { ...base, active: false, state: "clean", text: translateAdmin(locale, "admin.check.clean", { when }) };
        }
        const text = translateAdminPlural(locale, "admin.check.drifts", n).replace("{when}", () => when);
        return { ...base, active: false, state: "drifts", text };
      }
      return { ...base, active: false, state: "done", text: translateAdmin(locale, "admin.check.done", { when }) };
    }
  }
}
