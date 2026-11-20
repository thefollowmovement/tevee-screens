"use server";
// Action « Rafraîchir la capture » de la page « Mes écrans ».
// Elle ne parle jamais à Xibo : elle crée une tâche (job « screenshot ») via la
// garde d'accès ; le worker fait la demande à l'écran et récupère l'image.
import { redirect } from "next/navigation";
import { getDataAccess, NotFoundError } from "@/server/auth";
import { getCurrentSession, isSameSpace, OTHER_TAB_ERROR } from "@/server/auth/next";
import { offlineThresholdMinutes } from "@/server/screens/overview";
import { requestScreenshotOnce } from "@/server/screens/screenshot";
import { computeScreenState } from "@/server/screens/status";
import {
  CAPTURE_ALREADY,
  CAPTURE_ERROR,
  CAPTURE_NOT_FOUND,
  CAPTURE_REQUESTED,
  CAPTURE_REQUESTED_OFFLINE,
  type CaptureState,
} from "./capture-messages";

export async function rafraichirCapture(_previous: CaptureState, formData: FormData): Promise<CaptureState> {
  const session = await getCurrentSession();
  if (!session) redirect("/connexion");
  if (!session.client) redirect("/admin");
  // Règle des actions faites dans un espace (docs/decisions.md, T04).
  if (!isSameSpace(session, formData)) return { status: "error", message: OTHER_TAB_ERROR };

  const screenId = formData.get("screenId");
  if (typeof screenId !== "string" || screenId === "") {
    return { status: "error", message: CAPTURE_NOT_FOUND };
  }
  try {
    const data = getDataAccess();
    // Vérifie via la garde que l'écran est dans l'espace (sinon NotFoundError).
    const { created } = await requestScreenshotOnce(session.ctx, screenId, data);
    if (!created) return { status: "already", message: CAPTURE_ALREADY };
    const screen = await data.screens.get(session.ctx, screenId);
    const offline = computeScreenState(screen, new Date(), offlineThresholdMinutes()) === "offline";
    return { status: "requested", message: offline ? CAPTURE_REQUESTED_OFFLINE : CAPTURE_REQUESTED };
  } catch (error) {
    if (error instanceof NotFoundError) return { status: "error", message: CAPTURE_NOT_FOUND };
    console.error("Demande de capture impossible :", error instanceof Error ? error.message : error);
    return { status: "error", message: CAPTURE_ERROR };
  }
}
