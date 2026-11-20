"use server";
// Actions de la page « Mes écrans ».
// Elles ne parlent jamais à Xibo : « Rafraîchir la capture » crée une tâche
// (job « screenshot ») via la garde d'accès ; le worker fait la demande à
// l'écran et récupère l'image.
import { refresh } from "next/cache";
import { redirect } from "next/navigation";
import { NotFoundError } from "@/server/auth";
import { getCurrentSession, isSameSpace, OTHER_TAB_ERROR } from "@/server/auth/next";
import { offlineThresholdMinutes } from "@/server/screens/overview";
import { requestScreenshotOnce } from "@/server/screens/screenshot";
import { computeScreenState } from "@/server/screens/status";
import {
  CAPTURE_ALREADY,
  CAPTURE_ALREADY_OFFLINE,
  CAPTURE_ERROR,
  CAPTURE_NOT_FOUND,
  CAPTURE_REQUESTED,
  CAPTURE_REQUESTED_OFFLINE,
  type CaptureState,
} from "./capture-messages";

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
  // Règle des actions faites dans un espace (docs/decisions.md, T04).
  if (!isSameSpace(session, formData)) return { status: "error", message: OTHER_TAB_ERROR };

  const raw = formData.get("screenId");
  const screenId = typeof raw === "string" ? raw : "";
  try {
    // La garde refuse un identifiant vide, mal formé ou hors périmètre (NotFoundError).
    const { created, job, screen } = await requestScreenshotOnce(session.ctx, screenId);
    const state = computeScreenState(screen, new Date(), offlineThresholdMinutes());
    // Écran hors ligne ou indisponible, ou tâche déjà en attente de l'écran :
    // pas de promesse « d'ici une minute ».
    const waitsForScreen = state === "offline" || state === "missing" || job.status === "waiting";
    // La carte affiche désormais « mise à jour en cours » et la page se
    // rafraîchit seule jusqu'à l'arrivée de l'image.
    refreshPage();
    if (!created) {
      return { status: "already", message: waitsForScreen ? CAPTURE_ALREADY_OFFLINE : CAPTURE_ALREADY };
    }
    return { status: "requested", message: waitsForScreen ? CAPTURE_REQUESTED_OFFLINE : CAPTURE_REQUESTED };
  } catch (error) {
    if (error instanceof NotFoundError) return { status: "error", message: CAPTURE_NOT_FOUND };
    console.error("Demande de capture impossible :", error instanceof Error ? error.message : error);
    return { status: "error", message: CAPTURE_ERROR };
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
