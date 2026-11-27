// Langue de la requête en cours (T16a), lue côté serveur à chaque requête.
//
// Règle (docs/decisions.md, T16a) : connecté → la langue ENREGISTRÉE de
// l'utilisateur (colonne `users.locale`, relue avec la session), y compris
// pour un admin qui a ouvert l'espace d'un client (il garde SA langue) ;
// pas connecté → le cookie de langue de la page de connexion ; sinon français.
import "server-only";
import { headers } from "next/headers";
import { cache } from "react";
import { localeFromCookieHeader, type Locale } from "@/i18n";
import { getCurrentSession } from "@/server/auth/next";

export const getRequestLocale = cache(async (): Promise<Locale> => {
  // En-têtes lus AVANT tout le reste (pendant le build, cet appel interrompt le pré-rendu).
  const requestHeaders = await headers();
  let sessionLocale: Locale | undefined;
  try {
    sessionLocale = (await getCurrentSession())?.user.locale;
  } catch {
    // Base injoignable : la page elle-même le signalera ; la langue retombe sur le cookie.
    sessionLocale = undefined;
  }
  return sessionLocale ?? localeFromCookieHeader(requestHeaders.get("cookie"));
});
