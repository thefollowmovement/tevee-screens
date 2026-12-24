"use server";
// Actions de la page « Mes écrans ».
// Elles ne parlent jamais à Xibo : « Rafraîchir la capture » crée une tâche
// (job « screenshot ») via la garde d'accès ; le worker fait la demande à
// l'écran et récupère l'image.
import { refresh } from "next/cache";
import { redirect } from "next/navigation";
import { DEFAULT_LOCALE, translate } from "@/i18n";
import { getDataAccess, NotFoundError } from "@/server/auth";
import { getCurrentSession, isSameSpace } from "@/server/auth/next";
import { safeErrorLabel } from "@/server/auth/safe-log";
import { offlineThresholdMinutes } from "@/server/screens/overview";
import { requestScreenshotOnce } from "@/server/screens/screenshot";
import { computeScreenState } from "@/server/screens/status";
import type { CaptureState } from "./capture-messages";

/**
 * Demande au navigateur de recharger les données de la page affichée. Hors
 * d'une vraie requête Next (tests), `refresh()` lève une erreur : on l'ignore,
 * il n'y a alors rien à rafraîchir.
 */
function refreshPage(): void {
  try {
    refresh();
  } catch {
    // Pas de requête Next en cours.
  }
}

export async function rafraichirCapture(_previous: CaptureState, formData: FormData): Promise<CaptureState> {
  const session = await getCurrentSession();
  if (!session) redirect("/connexion");
  if (!session.client) redirect("/admin");
  // Réponses dans la langue de la personne connectée (T16b1).
  const locale = session.user.locale ?? DEFAULT_LOCALE;
  // Règle des actions faites dans un espace (docs/decisions.md, T04).
  if (!isSameSpace(session, formData)) return { status: "error", message: translate(locale, "error.otherTab") };

  const raw = formData.get("screenId");
  const screenId = typeof raw === "string" ? raw : "";
  try {
    const heartbeat = await getDataAccess().serviceHeartbeat.get(session.ctx);
    // La garde refuse un identifiant vide, mal formé ou hors périmètre (NotFoundError).
    const { created, job, screen } = await requestScreenshotOnce(session.ctx, screenId);
    const state = computeScreenState(screen, new Date(), offlineThresholdMinutes(), heartbeat);
    // Écran hors ligne ou indisponible, ou tâche déjà en attente de l'écran :
    // pas de promesse « d'ici une minute ».
    const waitsForScreen = state === "offline" || state === "missing" || job.status === "waiting";
    // La carte affiche désormais « mise à jour en cours » et la page se
    // rafraîchit seule jusqu'à l'arrivée de l'image.
    refreshPage();
    // T65 : état inconnu, aucune promesse de délai et rien sur la connexion de l'écran.
    if (state === "unknown") {
      return created
        ? { status: "requested", message: translate(locale, "capture.requestedUnknown") }
        : { status: "already", message: translate(locale, "capture.alreadyUnknown") };
    }
    if (!created) {
      return {
        status: "already",
        message: translate(locale, waitsForScreen ? "capture.alreadyOffline" : "capture.already"),
      };
    }
    return {
      status: "requested",
      message: translate(locale, waitsForScreen ? "capture.requestedOffline" : "capture.requested"),
    };
  } catch (error) {
    if (error instanceof NotFoundError) return { status: "error", message: translate(locale, "capture.notFound") };
    console.error(`Demande de capture impossible\u00a0: ${safeErrorLabel(error)}.`);
    return { status: "error", message: translate(locale, "capture.error") };
  }
}

/**
 * Rafraîchissement périodique de « Mes écrans » pendant qu'une capture est en
 * cours (appelé par AutoRefresh). Ne lit ni n'écrit rien : la page relue
 * repasse par la garde avec la session courante.
 */
export async function actualiserEcrans(): Promise<void> {
  const session = await getCurrentSession();
  if (!session) redirect("/connexion");
  refreshPage();
}
