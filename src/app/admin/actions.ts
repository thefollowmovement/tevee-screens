"use server";
import { revalidatePath } from "next/cache";
import { notFound, redirect } from "next/navigation";
import { DEFAULT_LOCALE } from "@/i18n";
import { translateAdmin } from "@/i18n/admin";
import { AccessDeniedError, getDataAccess, NotFoundError, OtherTabError, ValidationError } from "@/server/auth";
import { getAuthService, getCurrentSession } from "@/server/auth/next";
import { unblockMedia } from "@/server/media/library";
import { actionFailure } from "../action-failure";
import type { EmailEssaiState } from "./email-essai";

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
    throw actionFailure("Ouverture d'un espace client", error);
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
    throw actionFailure("Déblocage d'un média", error);
  }
  redirect("/admin?media=debloque");
}

/**
 * Équipe Tevee (hors de l'espace d'un client) : « Marquer comme traitée ».
 * Refusé à un client (404) et à un admin dans un espace (renvoyé vers
 * /ecrans) ; la garde le revérifie et trace l'action dans l'audit.
 */
export async function marquerAlerteTraitee(formData: FormData): Promise<void> {
  const session = await getCurrentSession();
  if (!session) redirect("/connexion");
  if (session.user.role !== "admin") notFound();
  if (session.actingAs) redirect("/ecrans");
  const alertId = formData.get("alertId");
  const type = formData.get("type");
  const back = typeof type === "string" && /^[a-z_]{1,40}$/.test(type) ? `&type=${type}` : "";
  try {
    await getDataAccess().alerts.markHandled(session.ctx, typeof alertId === "string" ? alertId : "");
  } catch (error) {
    if (error instanceof NotFoundError) redirect(`/admin?erreur=alerte-introuvable${back}#alertes`);
    if (error instanceof AccessDeniedError) redirect("/admin");
    throw actionFailure("Traitement d'une alerte", error);
  }
  redirect(`/admin?alerte=traitee${back}#alertes`);
}

/**
 * Équipe Tevee (hors de l'espace d'un client) : « Envoyer un e-mail d'essai »
 * (T66). Écrit seulement la demande ; le worker l'envoie aux destinataires
 * réglés. Rien n'est lu du formulaire. Refus traduit ; la garde revérifie le
 * droit et trace la demande dans l'audit.
 */
export async function envoyerEmailEssai(): Promise<EmailEssaiState> {
  const session = await getCurrentSession();
  if (!session) redirect("/connexion");
  if (session.user.role !== "admin") notFound();
  if (session.actingAs) redirect("/ecrans");
  let refusal;
  try {
    refusal = await getDataAccess().serviceState.requestEmailTest(session.ctx);
  } catch (error) {
    if (error instanceof AccessDeniedError) redirect("/admin");
    throw actionFailure("Envoi d'un e-mail d'essai", error);
  }
  revalidatePath("/admin");
  // « busy » : un essai attend déjà (autre onglet, double envoi), la page le montre.
  if (refusal === null || refusal === "busy") return { message: null };
  const key = refusal === "too_soon" ? "tooSoon" : refusal;
  return { message: translateAdmin(session.user.locale ?? DEFAULT_LOCALE, `admin.state.test.refused.${key}`) };
}
