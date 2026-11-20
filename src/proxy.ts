// Redirection rapide vers /connexion quand aucun cookie de session n'est
// présent. Ce n'est qu'un raccourci : la vraie vérification (session valide,
// compte actif, rôle, client) est faite dans chaque layout, page et action
// serveur (`src/server/auth/next.ts`). Un cookie présent mais faux passe ici et
// est refusé là-bas.
import { getSessionCookie } from "better-auth/cookies";
import { NextResponse, type NextRequest } from "next/server";

/** Doit rester égal à COOKIE_PREFIX de src/server/auth/better-auth.ts (vérifié par un test). */
export const SESSION_COOKIE_PREFIX = "tevee";

export function proxy(request: NextRequest) {
  if (getSessionCookie(request, { cookiePrefix: SESSION_COOKIE_PREFIX })) {
    return NextResponse.next();
  }
  return NextResponse.redirect(new URL("/connexion", request.url));
}

export const config = {
  matcher: [
    "/ecrans/:path*",
    "/diffusion-express/:path*",
    "/campagnes/:path*",
    "/planning/:path*",
    "/mediatheque/:path*",
    "/alertes/:path*",
    "/admin/:path*",
  ],
};
