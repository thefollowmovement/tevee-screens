// T80 — cookies de la session créée par une connexion.
//
// better-auth pose le cookie de session dans la réponse dès la création de la
// session (plugin nextCookies, `better-auth.ts`), AVANT nos vérifications de la
// connexion (mot de passe changé entre-temps, base injoignable). Quand la
// connexion est refusée ensuite, ce cookie est remplacé dans la même réponse
// par un cookie vide et déjà expiré : le jeton n'arrive jamais au navigateur,
// même si la base, en panne, n'a pas pu supprimer la session.
// Après la création, better-auth peut aussi écrire dans la réponse en relisant
// la session déjà présente sur l'appareil (cookie expiré si elle n'existe
// plus) : les cookies de la nouvelle session sont alors réécrits, pour qu'ils
// restent les derniers (Next garde le dernier écrit pour un même nom).
import "server-only";
import { parseSetCookieHeader, toCookieOptions, type CookieAttributes } from "better-auth/cookies";
import type { cookies as responseCookies } from "next/headers";

type CookieOptions = ReturnType<typeof toCookieOptions>;

/**
 * Réécrit, dans la réponse en cours, chaque cookie de `setBy` (en-têtes
 * `Set-Cookie` renvoyés par better-auth) avec `write`. Hors d'une requête Next
 * (tests, scripts) : rien à faire. Ne lève jamais d'erreur ; un échec est noté
 * avec le nom du cookie seul, jamais sa valeur (le jeton de la session).
 */
async function rewrite(
  setBy: Headers,
  write: (attributes: CookieAttributes, options: CookieOptions) => { value: string; options: CookieOptions },
  failure: string,
): Promise<void> {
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
    if (!name) continue;
    const { value, options } = write(attributes, toCookieOptions(attributes));
    try {
      store.set(name, value, options);
    } catch {
      console.error(`Connexion\u00a0: impossible ${failure} le cookie « ${name} » dans la réponse.`);
    }
  }
}

/**
 * Expire, dans la réponse en cours, chaque cookie de `setBy`, avec les mêmes
 * attributs (chemin, domaine, « Secure »… : sinon le navigateur garderait
 * l'ancien).
 */
export async function expireResponseCookies(setBy: Headers): Promise<void> {
  await rewrite(
    setBy,
    (_attributes, { domain, path, secure, httpOnly, sameSite, partitioned }) => ({
      value: "",
      options: { domain, path, secure, httpOnly, sameSite, partitioned, maxAge: 0, expires: new Date(0) },
    }),
    "d'effacer",
  );
}

/**
 * Réécrit, dans la réponse en cours, chaque cookie de `setBy` tel quel (même
 * valeur, mêmes attributs), comme le plugin nextCookies l'a fait la première fois.
 */
export async function restoreResponseCookies(setBy: Headers): Promise<void> {
  await rewrite(setBy, (attributes, options) => ({ value: attributes.value, options }), "de réécrire");
}
