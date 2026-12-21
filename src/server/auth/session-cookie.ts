// T80 — cookie d'une session refusée juste après sa création.
//
// better-auth pose le cookie de session dans la réponse dès la création de la
// session (plugin nextCookies, `better-auth.ts`), AVANT nos vérifications de la
// connexion (mot de passe changé entre-temps, base injoignable). Quand la
// connexion est refusée ensuite, ce cookie est remplacé dans la même réponse
// par un cookie vide et déjà expiré : le jeton n'arrive jamais au navigateur,
// même si la base, en panne, n'a pas pu supprimer la session.
import "server-only";
import { parseSetCookieHeader, toCookieOptions } from "better-auth/cookies";
import type { cookies as responseCookies } from "next/headers";

/**
 * Expire, dans la réponse en cours, chaque cookie de `setBy` (en-têtes
 * `Set-Cookie` renvoyés par better-auth), avec les mêmes attributs (chemin,
 * domaine, « Secure »… : sinon le navigateur garderait l'ancien). Hors d'une
 * requête Next (tests, scripts) : rien à faire. Ne lève jamais d'erreur.
 */
export async function expireResponseCookies(setBy: Headers): Promise<void> {
  const setCookie = setBy.get("set-cookie");
  if (!setCookie) return;
  let store: Awaited<ReturnType<typeof responseCookies>>;
  try {
    const { cookies } = await import("next/headers");
    store = await cookies();
  } catch {
    return;
  }
  for (const [name, attributes] of parseSetCookieHeader(setCookie)) {
    const { domain, path, secure, httpOnly, sameSite, partitioned } = toCookieOptions(attributes);
    try {
      store.set(name, "", { domain, path, secure, httpOnly, sameSite, partitioned, maxAge: 0, expires: new Date(0) });
    } catch {
      // Nom seul : jamais la valeur (le jeton de la session).
      console.error(`Connexion : impossible d'effacer le cookie « ${name} » de la réponse.`);
    }
  }
}
