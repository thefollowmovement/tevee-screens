// T32 : suivi, sur la fiche d'un client (équipe Tevee), de ce qui se passe sur
// ses écrans après sa désactivation ou sa réactivation : avancement groupé des
// tâches demandées (écrans, campagnes, diffusion express) et nombre de
// campagnes suspendues. Lecture par la garde, admin global seulement.
// T33 : dit aussi si « Relancer l'arrêt » est proposé.
// T33b : liens vers la page des écrans partis à nettoyer (`screensToCleanUp`).
import "server-only";
import type { Locale } from "@/i18n";
import { translateAdmin, translateAdminPlural } from "@/i18n/admin";
import {
  getDataAccess,
  requireGlobalAdmin,
  screensToCleanUp,
  tallyClientStateJobs,
  type AccessContext,
  type DataAccess,
} from "@/server/auth";

export type ClientScreensStateKind = "stopping" | "stopped" | "stopFailed" | "resuming" | "resumed" | "resumeFailed";

export interface ClientScreensStateView {
  /** Avancement du dernier changement d'état (null : aucun, ou plus d'actualité). */
  kind: ClientScreensStateKind | null;
  text: string | null;
  /** Des tâches ne sont pas terminées (la page se rafraîchit seule). */
  active: boolean;
  /** « 2 campagnes suspendues (client désactivé)… » ; null si actif ou aucune. */
  suspendedText: string | null;
  /**
   * T33 : bouton « Relancer l'arrêt » — client désactivé et arrêt incomplet
   * (au moins une tâche en échec, aucune en cours), sans écran parti chez un
   * autre (ou libéré) encore à nettoyer. Même règle que l'action.
   */
  canRetryStop: boolean;
}

/**
 * T33b : écran qui n'est plus au client et n'a pas été nettoyé dans Xibo
 * (compté dans le texte « … n'a pas été nettoyé dans Xibo »). Seulement un
 * lien vers sa page côté équipe Tevee et un libellé neutre : rien de son
 * nouveau client (nom, nom affiché, erreur) n'est lu ni montré.
 */
export interface ScreenToCleanUpLink {
  href: string;
  label: string;
}

export async function loadClientScreensState(
  ctx: AccessContext,
  client: { id: string; active: boolean },
  now: Date,
  options: { data?: DataAccess; locale?: Locale } = {},
): Promise<ClientScreensStateView> {
  return (await loadClientScreensStateWithLinks(ctx, client, now, options)).view;
}

/**
 * Comme `loadClientScreensState`, avec les liens vers la page des écrans
 * partis à nettoyer (pour la fiche du client, équipe Tevee seulement). Vide
 * si le suivi affiché ne compte aucun écran de ce genre en échec.
 */
export async function loadClientScreensStateWithLinks(
  ctx: AccessContext,
  client: { id: string; active: boolean },
  now: Date,
  options: { data?: DataAccess; locale?: Locale } = {},
): Promise<{ view: ClientScreensStateView; screensToCleanUp: ScreenToCleanUpLink[] }> {
  requireGlobalAdmin(ctx);
  const data = options.data ?? getDataAccess();
  const locale = options.locale ?? "fr";
  const { latest, suspendedCampaigns } = await data.clients.screensState(ctx, client.id, now);
  const suspendedText =
    !client.active && suspendedCampaigns > 0
      ? translateAdminPlural(locale, "admin.client.screensState.suspended", suspendedCampaigns)
      : null;
  // Seulement le changement qui correspond à l'état actuel du client.
  if (!latest || latest.marker !== (client.active ? "active" : "inactive") || latest.jobs.length === 0) {
    return { view: { kind: null, text: null, active: false, suspendedText, canRetryStop: false }, screensToCleanUp: [] };
  }
  // Même décompte que « Relancer l'arrêt » (T33) : un écran qui n'est plus au
  // client compte selon son nettoyage dans Xibo (libération ou préparation suivante).
  const { total, done, failed, running, elsewhere } = tallyClientStateJobs(
    latest.jobs,
    latest.ownedScreenIds,
    latest.screenCleanup,
  );
  const stopping = latest.marker === "inactive";
  const params = { done: String(done), total: String(total), failed: String(failed) };
  let kind: ClientScreensStateKind;
  let text: string;
  if (running > 0) {
    kind = stopping ? "stopping" : "resuming";
    text = translateAdmin(locale, stopping ? "admin.client.screensState.stopping" : "admin.client.screensState.resuming", {
      done: params.done,
      total: params.total,
    });
  } else if (failed > 0) {
    kind = stopping ? "stopFailed" : "resumeFailed";
    text = translateAdmin(
      locale,
      stopping
        ? elsewhere > 0
          ? "admin.client.screensState.stopFailedElsewhere"
          : "admin.client.screensState.stopFailed"
        : "admin.client.screensState.resumeFailed",
      { failed: params.failed, total: params.total },
    );
    // T33 (tour 3) : écran qui n'est plus au client, pas nettoyé dans Xibo → « Réessayer » sur sa page.
    // T33b : client actif (remise en route ratée) → pas de mention de « Relancer l'arrêt », qui n'existe pas pour lui.
    if (elsewhere > 0) {
      text += ` ${translateAdminPlural(
        locale,
        stopping ? "admin.client.screensState.elsewhere" : "admin.client.screensState.elsewhereResume",
        elsewhere,
      )}`;
    }
  } else {
    kind = stopping ? "stopped" : "resumed";
    text = translateAdmin(locale, stopping ? "admin.client.screensState.stopped" : "admin.client.screensState.resumed");
  }
  const ids = elsewhere > 0 ? screensToCleanUp(latest.jobs, latest.ownedScreenIds, latest.screenCleanup) : [];
  return {
    view: {
      kind,
      text,
      active: running > 0,
      suspendedText,
      // Même règle que l'action : pas de relance tant qu'un écran parti ailleurs n'est pas nettoyé.
      canRetryStop: !client.active && kind === "stopFailed" && elsewhere === 0,
    },
    screensToCleanUp: ids.map((id, i) => ({
      href: `/admin/ecrans/${encodeURIComponent(id)}`,
      label:
        ids.length === 1
          ? translateAdmin(locale, "admin.client.screensState.cleanUpLink")
          : translateAdmin(locale, "admin.client.screensState.cleanUpLinkNumbered", { n: String(i + 1) }),
    })),
  };
}
