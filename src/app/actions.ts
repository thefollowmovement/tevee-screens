"use server";
// Actions serveur communes : déconnexion et sortie de l'espace d'un client.
// Protection CSRF : les actions serveur de Next n'acceptent que des POST dont
// l'en-tête Origin correspond à l'hôte (voir docs/decisions.md, T04).
import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { getAuthService, getCurrentSession, isSameSpace } from "@/server/auth/next";
import { actionFailure } from "./action-failure";

export async function seDeconnecter(): Promise<void> {
  const h = await headers();
  try {
    await getAuthService().signOut(h);
  } catch (error) {
    throw actionFailure("Déconnexion", error);
  }
  redirect("/connexion");
}

/**
 * Admin : quitte l'espace du client ouvert et revient à /admin (tracé dans
 * l'audit). Refusé si l'espace a changé dans un autre onglet depuis
 * l'affichage de la page (règle des actions faites dans un espace).
 */
export async function quitterEspace(formData: FormData = new FormData()): Promise<void> {
  const session = await getCurrentSession();
  if (!session) redirect("/connexion");
  if (session.user.role !== "admin") redirect("/ecrans");
  if (!session.actingAs) redirect("/admin");
  if (!isSameSpace(session, formData)) redirect("/ecrans?erreur=autre-onglet");
  try {
    await getAuthService().leaveClientSpace(session);
  } catch (error) {
    throw actionFailure("Sortie d'un espace client", error);
  }
  redirect("/admin");
}
