"use server";
import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { clientIp, getAuthService } from "@/server/auth/next";

export interface ConnexionState {
  error: string | null;
  email: string;
}

/**
 * Connexion par e-mail et mot de passe. Message identique pour un e-mail
 * inconnu, un mauvais mot de passe ou un compte désactivé. Le cookie de
 * session est posé par better-auth (plugin nextCookies). Le mot de passe n'est
 * jamais renvoyé ni journalisé.
 */
export async function seConnecter(_prev: ConnexionState, formData: FormData): Promise<ConnexionState> {
  const h = await headers();
  const email = formData.get("email");
  const result = await getAuthService().signIn({
    email,
    password: formData.get("password"),
    ip: clientIp(h),
    headers: h,
  });
  if (!result.ok) {
    return { error: result.message, email: typeof email === "string" ? email.slice(0, 254) : "" };
  }
  redirect(result.home);
}
