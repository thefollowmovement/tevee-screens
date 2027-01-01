"use server";
// Page publique du lien d'invitation (T107b2). Le jeton arrive toujours dans
// le CORPS d'une requête POST (action serveur), jamais dans l'adresse : il
// n'est ni journalisé, ni écrit dans l'audit, ni dans un message d'erreur
// (une panne lève `actionFailure`, sans aucune valeur). Voir docs/decisions.md (T107b2).
import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { parseLocale, translate, type Locale } from "@/i18n";
import { clientIp, getAuthService, getInvitationService } from "@/server/auth/next";
import type { SignInResult } from "@/server/auth/session";
import { actionFailure } from "../action-failure";

export type InvitationLinkReason = "expiree" | "utilisee" | "remplacee" | "inconnue";

/** Ce que la page affiche d'un lien (jamais le jeton). `team` (T202) : membre de l'équipe Tevee seulement. */
export type InvitationView =
  | { state: "valide"; name: string; email: string; locale: Locale; team?: true }
  | { state: InvitationLinkReason };

export type InvitationFormState =
  | { status: "idle" }
  | { status: "password"; field: "new" | "confirm"; message: string }
  | { status: "lien"; reason: InvitationLinkReason }
  | { status: "signInFailed"; message: string };

/** État du lien dont la page a lu le jeton dans le fragment `#` de l'adresse. */
export async function lireInvitation(token: unknown): Promise<InvitationView> {
  try {
    return await getInvitationService().readLink(token);
  } catch (error) {
    throw actionFailure("Lecture d'une invitation", error);
  }
}

/**
 * La personne choisit son mot de passe (règles de passwords.ts, messages dans
 * la langue de la page), puis la session s'ouvre par le `signIn` existant et
 * la page d'accueil de son espace s'affiche. Champs : `jeton`, `motDePasse`,
 * `confirmation`, `langue`.
 */
export async function accepterInvitation(_prev: InvitationFormState, formData: FormData): Promise<InvitationFormState> {
  const locale = parseLocale(formData.get("langue"));
  const password = formData.get("motDePasse");
  let accepted;
  try {
    accepted = await getInvitationService().acceptInvitation({
      token: formData.get("jeton"),
      password,
      confirm: formData.get("confirmation"),
      locale,
    });
  } catch (error) {
    throw actionFailure("Acceptation d'une invitation", error);
  }
  if (!accepted.ok) {
    return accepted.reason === "password"
      ? { status: "password", field: accepted.field, message: accepted.message }
      : { status: "lien", reason: accepted.reason };
  }
  const h = await headers();
  let result: SignInResult;
  try {
    result = await getAuthService().signIn({ email: accepted.email, password, ip: clientIp(h), headers: h, locale });
  } catch {
    // Mot de passe enregistré : la personne peut se connecter elle-même.
    // Trace côté serveur, ligne fixe : ni e-mail, ni jeton, ni message d'erreur (T111).
    console.error("Invitation acceptée, mais l'ouverture de la session a échoué\u00a0: la personne doit se connecter elle-même.");
    result = { ok: false, reason: "unavailable", message: "" };
  }
  if (!result.ok) return { status: "signInFailed", message: translate(locale, "invitation.signInFailed") };
  redirect(result.home);
}
