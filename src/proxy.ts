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

function isProtected(pathname: string): boolean {
  return PROTECTED_PREFIXES.some((prefix) => pathname === prefix || pathname.startsWith(`${prefix}/`));
}

/** Réponses de fichiers qui passent par le proxy : elles gardent leurs propres en-têtes. */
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
