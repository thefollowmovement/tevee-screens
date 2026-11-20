"use server";
import { notFound, redirect } from "next/navigation";
import { AccessDeniedError, NotFoundError, OtherTabError, ValidationError } from "@/server/auth";
import { getAuthService, getCurrentSession } from "@/server/auth/next";
import { unblockMedia } from "@/server/media/library";

/**
 * Admin : ouvre l'espace d'un client. Le rôle vient de la session (jamais du
 * formulaire) ; le client demandé doit exister et être actif. Tracé dans l'audit.
 */
export async function ouvrirEspace(formData: FormData): Promise<void> {
  const session = await getCurrentSession();
  if (!session) redirect("/connexion");
  if (session.user.role !== "admin") notFound();
  try {
    await getAuthService().openClientSpace(session, formData.get("clientId"));
  } catch (error) {
    if (error instanceof NotFoundError) redirect("/admin?erreur=client-introuvable");
    // Espace changé entre-temps dans un autre onglet : la session reste valide.
    if (error instanceof OtherTabError) redirect("/admin?erreur=autre-onglet");
    // Session fermée entre-temps (déconnexion dans un autre onglet…).
    if (error instanceof AccessDeniedError) redirect("/connexion");
    throw error;
  }
  redirect("/ecrans");
}

/**
 * Équipe Tevee (hors de l'espace d'un client) : lève l'état « en cours de
 * suppression » d'un média dont la tâche a échoué. À faire seulement après
 * avoir vérifié dans Xibo que le média y est toujours (sinon, réessayer la
 * suppression). Tracé dans l'audit par la garde.
 */
export async function debloquerMedia(formData: FormData): Promise<void> {
  const session = await getCurrentSession();
  if (!session) redirect("/connexion");
  if (session.user.role !== "admin") notFound();
  if (session.actingAs) redirect("/ecrans");
  const mediaId = formData.get("mediaId");
  try {
    await unblockMedia(session.ctx, typeof mediaId === "string" ? mediaId : "");
  } catch (error) {
    if (error instanceof NotFoundError) redirect("/admin?erreur=media-introuvable");
    if (error instanceof ValidationError) redirect("/admin?erreur=suppression-active");
    if (error instanceof AccessDeniedError) redirect("/admin");
    throw error;
  }
  redirect("/admin?media=debloque");
}
