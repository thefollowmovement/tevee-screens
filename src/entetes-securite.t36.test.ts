// T36 : en-têtes de sécurité des pages HTML, posés par `src/proxy.ts`
// (next.config refuse `headers()` : liste blanche T06e). On vérifie :
// - le `matcher` réel de Next (outil de test officiel) couvre les pages
//   client, admin, connexion, réglages, accueil et une page inconnue (404),
//   mais jamais `/api/…` ni les fichiers de `_next/` ;
// - la réponse du proxy porte les quatre en-têtes, avec ou sans cookie, et sur
//   la redirection vers /connexion ;
// - la redirection ne change pas : seules les pages protégées redirigent ;
// - la capture d'écran (réponse de fichier sous /ecrans) ne reçoit rien.
// X-Powered-By, ajouté par Next APRÈS le proxy : retiré par
// `poweredByHeader: false` dans next.config depuis T113 (voir
// src/entetes-securite.t113.test.ts).
import { NextRequest } from "next/server";
import { unstable_doesMiddlewareMatch } from "next/experimental/testing/server";
import { describe, expect, it } from "vitest";
import { config, PAGE_SECURITY_HEADERS, PROTECTED_PREFIXES, proxy } from "./proxy";

const BASE = "http://localhost:3000";
const COOKIE = { cookie: "tevee.session_token=abc.def" };

const EXPECTED = {
  "x-frame-options": "DENY",
  "content-security-policy": "frame-ancestors 'none'",
  "x-content-type-options": "nosniff",
  "referrer-policy": "same-origin",
};

function expectSecurityHeaders(response: Response) {
  for (const [name, value] of Object.entries(EXPECTED)) expect(response.headers.get(name), name).toBe(value);
}

const matches = (path: string) => unstable_doesMiddlewareMatch({ config, url: `${BASE}${path}` });

describe("T36 — en-têtes de sécurité des pages (proxy)", () => {
  it("les en-têtes attendus sont exactement ceux posés par le proxy", () => {
    expect(Object.fromEntries(Object.entries(PAGE_SECURITY_HEADERS).map(([k, v]) => [k.toLowerCase(), v]))).toEqual(EXPECTED);
  });

  it.each([
    "/",
    "/connexion",
    "/reglages",
    "/ecrans",
    "/ecrans/123",
    "/mediatheque",
    "/planning",
    "/admin",
    "/admin/clients",
    "/admin/journal",
    "/page-qui-n-existe-pas",
    "/apiculture",
  ])("le matcher couvre la page %s", (path) => {
    expect(matches(path)).toBe(true);
  });

  it.each([
    "/api",
    "/api/medias",
    "/api/medias/11111111-1111-4111-8111-111111111111/fichier",
    "/api/medias/11111111-1111-4111-8111-111111111111/vignette",
    "/_next/static/chunks/main.js",
    "/_next/image",
    "/favicon.ico",
  ])("le matcher ne couvre pas %s (envoi de médias jamais recopié par le proxy ; fichiers de Next)", (path) => {
    expect(matches(path)).toBe(false);
  });

  it.each([
    ["page client", "/ecrans", COOKIE],
    ["page client (médiathèque)", "/mediatheque", COOKIE],
    ["page admin", "/admin/clients", COOKIE],
    ["page de connexion", "/connexion", {}],
    ["réglages", "/reglages", COOKIE],
    ["réglages sans cookie (protégés par le layout)", "/reglages", {}],
    ["page inconnue (404)", "/page-qui-n-existe-pas", {}],
  ])("%s : en-têtes posés, la page est servie (pas de redirection)", (_label, path, headers) => {
    const response = proxy(new NextRequest(`${BASE}${path}`, { headers }));
    expect(response.headers.get("location")).toBeNull();
    expect(response.headers.get("x-middleware-next")).toBe("1");
    expectSecurityHeaders(response);
  });

  it.each(PROTECTED_PREFIXES.flatMap((p) => [p, `${p}/quelque-chose`]))(
    "%s sans cookie : redirection vers /connexion inchangée, avec les en-têtes",
    (path) => {
      const response = proxy(new NextRequest(`${BASE}${path}`));
      expect(response.status).toBe(307);
      expect(response.headers.get("location")).toBe(`${BASE}/connexion`);
      expectSecurityHeaders(response);
    },
  );

  it("préfixe proche d'une page protégée (/ecransX, /administration) : pas de redirection", () => {
    for (const path of ["/ecransX", "/administration", "/connexion"]) {
      expect(proxy(new NextRequest(`${BASE}${path}`)).headers.get("location")).toBeNull();
    }
  });

  it("chaque préfixe protégé a son entrée dédiée dans le matcher", () => {
    for (const prefix of PROTECTED_PREFIXES) expect(config.matcher).toContain(`${prefix}/:path*`);
  });

  it("capture d'écran (réponse de fichier sous /ecrans) : redirection gardée, aucun en-tête de page ajouté", () => {
    const path = "/ecrans/11111111-1111-4111-8111-111111111111/capture";
    expect(matches(path)).toBe(true);
    const withCookie = proxy(new NextRequest(`${BASE}${path}?v=1`, { headers: COOKIE }));
    expect(withCookie.headers.get("x-middleware-next")).toBe("1");
    for (const name of Object.keys(EXPECTED)) expect(withCookie.headers.get(name), name).toBeNull();
    expect(proxy(new NextRequest(`${BASE}${path}`)).headers.get("location")).toBe(`${BASE}/connexion`);
  });
});
