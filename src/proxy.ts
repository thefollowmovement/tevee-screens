// Deux rôles, rien de plus :
// 1. Redirection rapide vers /connexion quand aucun cookie de session n'est
//    présent, sur les pages protégées seulement. Ce n'est qu'un raccourci : la
//    vraie vérification (session valide, compte actif, rôle, client) est faite
//    dans chaque layout, page et action serveur (`src/server/auth/next.ts`). Un
//    cookie présent mais faux passe ici et est refusé là-bas.
// 2. En-têtes de sécurité des pages HTML (T36) : anti-cadre, pas de devinette
//    du type, référent limité au site. Posés ici et pas dans next.config, car
//    la liste blanche de next.config (T06e) refuse tout réglage sous forme de
//    fonction (`headers()`).
// Hors du proxy : `/api/…` (sinon Next recopierait le corps des envois de
// médias en mémoire et le couperait à 10 Mo) et les fichiers de `_next/`.
// La capture d'écran (`/ecrans/[id]/capture`) passe par le proxy pour la
// redirection, mais garde ses propres en-têtes de fichier.
import { getSessionCookie } from "better-auth/cookies";
import { NextResponse, type NextRequest } from "next/server";

/** Doit rester égal à COOKIE_PREFIX de src/server/auth/better-auth.ts (vérifié par un test). */
export const SESSION_COOKIE_PREFIX = "tevee";

/** Pages qui redirigent vers /connexion sans cookie (mêmes chemins que les entrées dédiées du `matcher`). */
export const PROTECTED_PREFIXES = [
  "/ecrans",
  "/diffusion-express",
  "/campagnes",
  "/planning",
  "/mediatheque",
  "/alertes",
  "/admin",
] as const;

/** En-têtes posés sur toutes les pages HTML (T36). */
export const PAGE_SECURITY_HEADERS: Readonly<Record<string, string>> = {
  "X-Frame-Options": "DENY",
  "Content-Security-Policy": "frame-ancestors 'none'",
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "same-origin",
};

function matchesProtectedPrefix(pathname: string): boolean {
  return PROTECTED_PREFIXES.some((prefix) => pathname === prefix || pathname.startsWith(`${prefix}/`));
}

/**
 * Décodage unique du chemin (T36b) : Next teste son matcher sur le chemin brut
 * ET sur le chemin décodé, mais `nextUrl.pathname` reste encodé (`/%65crans`).
 * Les barres encodées (`%2F`) restent encodées : `/ecrans%2F123` est un seul
 * segment, pas la page /ecrans (décision inchangée depuis T36, test QA T36).
 * Chemin mal encodé (`/%E0%A4%A`) : on garde le chemin brut, sans exception.
 */
function decodeOnce(pathname: string): string {
  try {
    return pathname
      .split(/%2f/i)
      .map((part) => decodeURIComponent(part))
      .join("%2F");
  } catch {
    return pathname;
  }
}

/** Prudence : protégée si le chemin brut OU décodé (une seule fois) correspond ; rediriger est la direction sûre. */
function isProtected(pathname: string): boolean {
  return matchesProtectedPrefix(pathname) || matchesProtectedPrefix(decodeOnce(pathname));
}

/**
 * Réponses de fichiers qui passent par le proxy : elles gardent leurs propres
 * en-têtes. Toute nouvelle route de fichier placée sous une page qui passe par
 * le proxy doit être ajoutée ici (sinon les en-têtes de page écrasent les
 * siens). Testé sur le chemin brut seulement (T36b) : pour un chemin encodé de
 * la capture, le pire cas est de recevoir aussi les en-têtes de page (plus
 * stricts : image non affichable dans un cadre), jamais d'en perdre.
 */
function isFileRoute(pathname: string): boolean {
  return /^\/ecrans\/[^/]+\/capture\/?$/.test(pathname);
}

export function proxy(request: NextRequest) {
  const { pathname } = request.nextUrl;
  const response =
    isProtected(pathname) && !getSessionCookie(request, { cookiePrefix: SESSION_COOKIE_PREFIX })
      ? NextResponse.redirect(new URL("/connexion", request.url))
      : NextResponse.next();
  if (!isFileRoute(pathname)) {
    for (const [name, value] of Object.entries(PAGE_SECURITY_HEADERS)) response.headers.set(name, value);
  }
  return response;
}

export const config = {
  matcher: [
    // Entrées dédiées des pages protégées (gardées explicites : un test les vérifie).
    "/ecrans/:path*",
    "/diffusion-express/:path*",
    "/campagnes/:path*",
    "/planning/:path*",
    "/mediatheque/:path*",
    "/alertes/:path*",
    "/admin/:path*",
    // Toutes les autres pages (connexion, réglages, accueil, 404…), sauf /api
    // et les fichiers de Next, pour les en-têtes de sécurité.
    "/((?!api(?:/|$)|_next/static|_next/image|favicon\\.ico).*)",
  ],
};
