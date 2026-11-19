"use server";
// Actions serveur communes : déconnexion et sortie de l'espace d'un client.
// Protection CSRF : les actions serveur de Next n'acceptent que des POST dont
// l'en-tête Origin correspond à l'hôte (voir docs/decisions.md, T04).
import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { getAuthService, getCurrentSession } from "@/server/auth/next";

export async function seDeconnecter(): Promise<void> {
  await getAuthService().signOut(await headers());
  redirect("/connexion");
}

/** Admin : quitte l'espace du client ouvert et revient à /admin (tracé dans l'audit). */
export async function quitterEspace(): Promise<void> {
  const session = await getCurrentSession();
  if (!session) redirect("/connexion");
  if (session.user.role !== "admin") redirect("/ecrans");
  await getAuthService().leaveClientSpace(session);
  redirect("/admin");
}
