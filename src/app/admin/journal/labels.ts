// Libellés lisibles des actions du journal d'audit (code technique affiché à
// côté ; une action inconnue garde son code). Libellés dans le dictionnaire de
// l'équipe Tevee (T16c1) ; français par défaut, identique à avant.
import type { Locale } from "@/i18n";
import { adminTemplate, isAdminKey } from "@/i18n/admin";
import { isJobType, jobTypeLabel } from "@/server/alerts/types";

const AUDIT_ACTIONS = [
  "space.open",
  "space.close",
  "client.create",
  "client.update",
  "client.stop_retry",
  "client.delete",
  "user.create",
  "user.update",
  "user.delete",
  "user.password_reset",
  "user.password_change",
  "user.email_change",
  "user.restaurants",
  "screen.create",
  "screen.update",
  "screen.delete",
  "screen.delete_requested",
  "screen.assign",
  "screen.unassign",
  "screen.restaurant",
  "restaurant.create",
  "restaurant.rename",
  "restaurant.closing_time",
  "restaurant.open_all_day",
  "screen_item.add",
  "screen_item.update",
  "screen_item.remove",
  "screen_item.reorder",
  "screen_item.discard",
  "media.create",
  "media.update",
  "media.delete",
  "media.delete_requested",
  "media.delete_cancelled",
  "campaign.create",
  "campaign.update",
  "campaign.delete",
  "express.create",
  "express.update",
  "express.delete",
  "job.create",
  "job.update",
  "job.delete",
  "alert.create",
  "alert.update",
  "alert.delete",
  "alert.handle",
  "email.test",
  "invitation.create",
  "invitation.resend",
  "invitation.accept",
  "team.invite",
  "team.invite_resend",
  "team.create",
  "team.deactivate",
  "team.reactivate",
] as const;

export function auditActionLabel(action: string, locale: Locale = "fr"): string {
  const key = `admin.audit.${action}`;
  return (AUDIT_ACTIONS as readonly string[]).includes(action) && isAdminKey(key) ? adminTemplate(locale, key) : action;
}

/**
 * Détails d'une ligne tels qu'affichés (T44) : sur une ligne « tâche »
 * (`job.create`, `job.delete`…), `type` est un type de tâche, montré avec son
 * nom lisible. Ailleurs, `type` désigne autre chose (média « image », type
 * d'alerte) : laissé tel quel, comme une valeur inconnue. La base n'est pas
 * modifiée.
 */
export function auditDetailsForDisplay(
  action: string,
  details: Record<string, unknown>,
  locale: Locale = "fr",
): Record<string, unknown> {
  if (!action.startsWith("job.") || !isJobType(details.type)) return details;
  return { ...details, type: jobTypeLabel(details.type, locale) };
}

/** Libellés français (référence). */
export const AUDIT_ACTION_LABELS: Record<string, string> = Object.fromEntries(
  AUDIT_ACTIONS.map((action) => [action, auditActionLabel(action)]),
);
