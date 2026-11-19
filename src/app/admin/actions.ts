"use server";
import { notFound, redirect } from "next/navigation";
import { AccessDeniedError, NotFoundError, OtherTabError } from "@/server/auth";
import { getAuthService, getCurrentSession } from "@/server/auth/next";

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
