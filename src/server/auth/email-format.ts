// Forme d'une adresse e-mail de connexion (T151a, tour 2) : EXACTEMENT la
// règle de la connexion better-auth (`z.email()` de zod, appliqué par
// `/sign-in/email` avant toute recherche du compte). Une adresse acceptée ici
// (création, invitation, changement d'adresse) permet donc toujours de se
// connecter. Le test `email-format.t151a.test.ts` vérifie que ce module et
// better-auth chargent le même zod.
import "server-only";
import * as z from "zod";

const LOGIN_EMAIL = z.email();

/** Vrai si la connexion better-auth accepte cette adresse (déjà nettoyée : espaces retirés, minuscules). */
export function isLoginEmail(email: string): boolean {
  return LOGIN_EMAIL.safeParse(email).success;
}
