// Langue de la requête en cours (T16a), lue côté serveur à chaque requête.
//
// Règle (docs/decisions.md, T16a) : connecté → la langue ENREGISTRÉE de
// l'utilisateur (colonne `users.locale`, relue avec la session), y compris
// pour un admin qui a ouvert l'espace d'un client (il garde SA langue) ;
// pas connecté → le cookie de langue de la page de connexion ; sinon français.
// Exception, hors de cette fonction : sur la page du lien d'invitation (T159,
// `src/app/invitation/screen.tsx`), le cookie choisi sur la page fait foi même
// si quelqu'un est connecté ; sans cookie lisible, cette page prend ensuite la
// langue de l'invitation. Cette fonction, elle, ne change pas.
import "server-only";
import { cookies } from "next/headers";
import { cache } from "react";
import { LOCALE_COOKIE, parseLocale, type Locale } from "@/i18n";
import { getCurrentSession } from "@/server/auth/next";

export const getRequestLocale = cache(async (): Promise<Locale> => {
  // Cookies lus AVANT tout le reste (pendant le build, cet appel interrompt le
  // pré-rendu). Par `cookies()` et non par l'en-tête brut : juste après
  // `choisirLangue`, la page recalculée dans la même réponse voit déjà le
  // nouveau cookie (vérifié dans un vrai navigateur).
  const jar = await cookies();
  let sessionLocale: Locale | undefined;
  try {
    sessionLocale = (await getCurrentSession())?.user.locale;
  } catch {
    // Base injoignable : la page elle-même le signalera ; la langue retombe sur le cookie.
    sessionLocale = undefined;
  }
  return sessionLocale ?? parseLocale(jar.get(LOCALE_COOKIE)?.value);
});
