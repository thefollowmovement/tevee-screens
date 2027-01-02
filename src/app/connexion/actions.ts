"use server";
import { revalidatePath } from "next/cache";
import { cookies, headers } from "next/headers";
import { redirect } from "next/navigation";
import { LOCALE_COOKIE, parseLocale } from "@/i18n";
import { clientIp, getAuthService } from "@/server/auth/next";
import type { SignInResult } from "@/server/auth/session";
import { getRequestLocale } from "@/server/i18n/request";
import { actionFailure } from "../action-failure";

export interface ConnexionState {
  /** Message déjà traduit dans la langue de la page (rendu par code côté serveur, T16a). */
  error: string | null;
  email: string;
}

/** Durée de vie du cookie de langue : un an. */
const LOCALE_COOKIE_MAX_AGE = 365 * 24 * 60 * 60;

/**
 * Connexion par e-mail et mot de passe. Message identique pour un e-mail
 * inconnu, un mauvais mot de passe ou un compte désactivé, dans la langue
 * choisie sur la page (cookie de langue, T16a). Le cookie de session est posé
 * par better-auth (plugin nextCookies). Le mot de passe n'est jamais renvoyé
 * ni journalisé.
 */
export async function seConnecter(_prev: ConnexionState, formData: FormData): Promise<ConnexionState> {
  const h = await headers();
  const email = formData.get("email");
  const input = { email, password: formData.get("password"), ip: clientIp(h), headers: h, locale: await getRequestLocale() };
  let result: SignInResult;
  try {
    result = await getAuthService().signIn(input);
  } catch (error) {
    throw actionFailure("Connexion", error);
  }
  if (!result.ok) {
    return { error: result.message, email: typeof email === "string" ? email.slice(0, 254) : "" };
  }
  redirect(result.home);
}

/**
 * Choix de la langue sur la page de connexion (T16a) : enregistré dans un
 * cookie qui ne contient que « fr » ou « en » (valeur inconnue → français).
 * Il ne sert qu'avant la connexion : une fois connecté, la langue enregistrée
 * de l'utilisateur fait foi et n'est jamais modifiée par ce cookie. Seule
 * exception : la page du lien d'invitation (T159), dont le sélecteur appelle
 * aussi cette action ; le cookie choisi sur cette page y fait foi même si
 * quelqu'un est connecté sur ce navigateur (`src/app/invitation/screen.tsx`).
 */
export async function choisirLangue(formData: FormData): Promise<void> {
  const locale = parseLocale(formData.get("langue"));
  (await cookies()).set(LOCALE_COOKIE, locale, {
    path: "/",
    sameSite: "lax",
    httpOnly: true,
    secure: process.env.NODE_ENV === "production",
    maxAge: LOCALE_COOKIE_MAX_AGE,
  });
  // Page et layouts recalculés dans la réponse (`<html lang>` compris) : poser
  // le cookie seul ne suffit pas à rafraîchir la page affichée (vérifié dans
  // un vrai navigateur).
  revalidatePath("/", "layout");
}
