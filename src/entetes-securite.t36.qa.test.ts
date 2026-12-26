// T36 — QA indépendante : en-têtes de sécurité posés par `src/proxy.ts` et
// redirection vers /connexion.
// 1. Non-régression de la redirection : on compare, chemin par chemin, la
//    décision du proxy AVANT T36 (matcher dédié de `develop`, recopié ici) et
//    APRÈS T36 (matcher élargi + décision dans le code), avec l'outil de test
//    officiel de Next. Cas : barre finale, sous-chemins, majuscules, encodage,
//    préfixes proches, `/_next/data/…`, `/api…`, fichiers statiques.
// 2. En-têtes : présents sur redirection, connexion, page admin, page client,
//    404, requêtes RSC, actions serveur (POST) ; absents sur la capture.
// 3. Actions serveur (POST avec l'en-tête `Next-Action`) : jamais bloquées
//    quand un cookie est présent ; connexion jamais redirigée.
import { NextRequest } from "next/server";
import { unstable_doesMiddlewareMatch } from "next/experimental/testing/server";
import { describe, expect, it } from "vitest";
import { config, proxy } from "./proxy";

const BASE = "http://localhost:3000";
const COOKIE = "tevee.session_token=abc.def";

/** Matcher de `src/proxy.ts` sur `develop` avant T36 (seules ces pages passaient par le proxy, toutes redirigées sans cookie). */
const OLD_CONFIG = {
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

const EXPECTED: Record<string, string> = {
  "x-frame-options": "DENY",
  "content-security-policy": "frame-ancestors 'none'",
  "x-content-type-options": "nosniff",
  "referrer-policy": "same-origin",
};

function expectSecurityHeaders(response: Response) {
  for (const [name, value] of Object.entries(EXPECTED)) expect(response.headers.get(name), name).toBe(value);
}

/** Avant T36 : le proxy (si le matcher passe) redirige toujours sans cookie. */
function oldRedirects(path: string): boolean {
  return unstable_doesMiddlewareMatch({ config: OLD_CONFIG, url: `${BASE}${path}` });
}

/** Après T36 : matcher élargi, puis décision dans le code. */
function newRedirects(path: string, init?: ConstructorParameters<typeof NextRequest>[1]): boolean {
  if (!unstable_doesMiddlewareMatch({ config, url: `${BASE}${path}` })) return false;
  return proxy(new NextRequest(`${BASE}${path}`, init)).headers.get("location") !== null;
}

describe("T36 QA — redirection vers /connexion identique à avant T36", () => {
  it.each([
    // Pages protégées, barre finale, sous-chemins profonds, paramètres.
    "/ecrans",
    "/ecrans/",
    "/ecrans/123",
    "/ecrans/123/",
    "/ecrans/11111111-1111-4111-8111-111111111111/capture",
    "/diffusion-express",
    "/diffusion-express/nouvelle",
    "/campagnes/a/b/c",
    "/planning/",
    "/mediatheque/x",
    "/alertes",
    "/admin",
    "/admin/",
    "/admin/clients/abc/ouvrir",
    "/admin?onglet=journal",
    "/ecrans?x=1#ancre",
    // Ancien format de données de Next : la page visée est protégée.
    "/_next/data/build/ecrans.json",
    "/_next/data/build/admin/clients.json",
    // Majuscules : routes Next sensibles à la casse ; ni avant ni après.
    "/ECRANS",
    "/Ecrans/123",
    "/ADMIN/clients",
    // Barre encodée : le segment n'est pas « /ecrans/… ».
    "/ecrans%2F123",
    "/ecrans%2F..",
    "/ecrans%2f",
    // Préfixes proches.
    "/ecransX",
    "/ecrans-x",
    "/administration",
    "/admins",
    "/campagnesX/1",
    // Pages publiques ou protégées par leur seul layout.
    "/",
    "/connexion",
    "/connexion/",
    "/reglages",
    "/page-qui-n-existe-pas",
    // Hors proxy.
    "/api",
    "/api/",
    "/api/auth/get-session",
    "/api/medias",
    "/api/medias/11111111-1111-4111-8111-111111111111/fichier",
    "/api/medias/11111111-1111-4111-8111-111111111111/vignette",
    "/favicon.ico",
    "/_next/static/chunks/main.js",
    "/_next/image?url=%2Fa.png&w=64&q=75",
    "/robots.txt",
    "/logo.svg",
  ])("%s sans cookie : même décision qu'avant", (path) => {
    expect(newRedirects(path)).toBe(oldRedirects(path));
  });

  it.each(["/ecrans", "/admin/clients", "/planning/x", "/ecrans/1/capture"])(
    "%s avec cookie : jamais de redirection (avant comme après)",
    (path) => {
      expect(newRedirects(path, { headers: { cookie: COOKIE } })).toBe(false);
    },
  );

  it("cookie sécurisé de production (`__Secure-tevee.session_token`) : pas de redirection", () => {
    const response = proxy(new NextRequest(`${BASE}/ecrans`, { headers: { cookie: `__Secure-${COOKIE}` } }));
    expect(response.headers.get("location")).toBeNull();
    expectSecurityHeaders(response);
  });

  it("cookie d'un autre préfixe (`better-auth.session_token`) : redirection, comme avant", () => {
    const response = proxy(new NextRequest(`${BASE}/ecrans`, { headers: { cookie: "better-auth.session_token=abc.def" } }));
    expect(response.headers.get("location")).toBe(`${BASE}/connexion`);
  });

  it("la redirection ne garde ni le chemin d'origine ni les paramètres (pas de redirection ouverte)", () => {
    const response = proxy(new NextRequest(`${BASE}/admin/clients?next=https://example.com/piege`));
    expect(response.status).toBe(307);
    expect(response.headers.get("location")).toBe(`${BASE}/connexion`);
  });

  it("chemin protégé avec point-point (`/ecrans/../admin`) : normalisé par l'URL, redirigé", () => {
    expect(newRedirects("/ecrans/../admin")).toBe(true);
  });

  // Écart prouvé, gravité faible (non bloquant) : au runtime, Next teste le
  // matcher sur le chemin brut ET sur le chemin décodé
  // (node_modules/next/dist/server/lib/router-utils/resolve-routes.js, appel
  // `match(maybeDecodedPathname, …)`). Avant T36, `/%65crans` (« e » encodé)
  // déclenchait donc le matcher dédié `/ecrans/:path*` et la redirection. Après
  // T36, le proxy reçoit `nextUrl.pathname === "/%65crans"` (non décodé) et
  // `isProtected` répond non : plus de redirection rapide. Sans conséquence de
  // sécurité tant que chaque layout/page revérifie la session (règle du
  // projet), mais la redirection n'est plus strictement identique. Non vérifié
  // (pas de serveur lancé en QA) : que Next serve réellement la page /ecrans
  // pour `/%65crans` ; sinon l'écart n'a aucun effet (simple 404).
  // Corrigé par T36b : le proxy teste aussi le chemin décodé (voir
  // src/entetes-securite.t36b.test.ts).
  it("chemin encodé `/%65crans` sans cookie : redirigé comme avant (matcher décodé au runtime)", () => {
    const response = proxy(new NextRequest(`${BASE}/%65crans`));
    expect(response.headers.get("location")).toBe(`${BASE}/connexion`);
  });
});

describe("T36 QA — en-têtes de sécurité sur les réponses du proxy", () => {
  it.each([
    ["redirection d'une page client", "/mediatheque", undefined],
    ["redirection d'une page admin", "/admin/journal", undefined],
    ["page de connexion", "/connexion", undefined],
    ["page admin connectée", "/admin", COOKIE],
    ["page client connectée", "/ecrans/123", COOKIE],
    ["404 connecté", "/nimporte/quoi", COOKIE],
    ["404 non connecté", "/nimporte/quoi", undefined],
    ["fichier statique de public/", "/logo.svg", undefined],
  ])("%s : les quatre en-têtes, une seule valeur chacun", (_label, path, cookie) => {
    const response = proxy(new NextRequest(`${BASE}${path}`, cookie ? { headers: { cookie } } : undefined));
    expectSecurityHeaders(response);
    // Une seule valeur (pas de doublon « DENY, DENY »).
    for (const name of Object.keys(EXPECTED)) expect(response.headers.get(name)!.includes(",")).toBe(false);
  });

  it("requête RSC (navigation côté client, en-tête RSC + ?_rsc=) : en-têtes posés, pas de redirection avec cookie", () => {
    const response = proxy(
      new NextRequest(`${BASE}/ecrans?_rsc=abc12`, { headers: { cookie: COOKIE, rsc: "1", "next-router-state-tree": "%5B%5D" } }),
    );
    expect(response.headers.get("location")).toBeNull();
    expect(response.headers.get("x-middleware-next")).toBe("1");
    expectSecurityHeaders(response);
  });

  it("capture avec barre finale ou paramètres : toujours sans en-têtes de page", () => {
    for (const path of ["/ecrans/abc/capture/", "/ecrans/abc/capture?v=2026-12-09T10:00:00Z"]) {
      const response = proxy(new NextRequest(`${BASE}${path}`, { headers: { cookie: COOKIE } }));
      expect(response.headers.get("x-middleware-next")).toBe("1");
      for (const name of Object.keys(EXPECTED)) expect(response.headers.get(name), `${path} ${name}`).toBeNull();
    }
  });

  it("une page voisine de la capture garde ses en-têtes (l'exception est étroite)", () => {
    for (const path of ["/ecrans/abc", "/ecrans/abc/capture/x", "/ecrans/abc/captures", "/admin/ecrans/abc/capture"]) {
      expectSecurityHeaders(proxy(new NextRequest(`${BASE}${path}`, { headers: { cookie: COOKIE } })));
    }
  });
});

describe("T36 QA — actions serveur (POST sur une page)", () => {
  const action = (path: string, cookie?: string) =>
    proxy(
      new NextRequest(`${BASE}${path}`, {
        method: "POST",
        headers: {
          "next-action": "7f00aa11bb22cc33dd44ee55ff66778899aabbcc",
          "content-type": "text/plain;charset=UTF-8",
          origin: BASE,
          ...(cookie ? { cookie } : {}),
        },
        body: "[]",
      }),
    );

  it("connexion (POST sans cookie sur /connexion) : passe, avec les en-têtes", () => {
    expect(unstable_doesMiddlewareMatch({ config, url: `${BASE}/connexion` })).toBe(true);
    const response = action("/connexion");
    expect(response.headers.get("location")).toBeNull();
    expect(response.headers.get("x-middleware-next")).toBe("1");
    expectSecurityHeaders(response);
  });

  it.each(["/ecrans/123", "/mediatheque", "/admin/clients", "/reglages", "/"])(
    "action client/admin sur %s avec cookie : passe",
    (path) => {
      const response = action(path, COOKIE);
      expect(response.headers.get("location")).toBeNull();
      expect(response.headers.get("x-middleware-next")).toBe("1");
    },
  );

  it("action sur une page protégée sans cookie : redirigée comme avant", () => {
    expect(action("/campagnes").headers.get("location")).toBe(`${BASE}/connexion`);
    expect(oldRedirects("/campagnes")).toBe(true);
  });

  it("le corps de l'action n'est pas lu par le proxy (toujours disponible ensuite)", async () => {
    const request = new NextRequest(`${BASE}/ecrans/123`, {
      method: "POST",
      headers: { cookie: COOKIE, "next-action": "abc" },
      body: "[\"x\"]",
    });
    proxy(request);
    expect(request.bodyUsed).toBe(false);
    expect(await request.text()).toBe("[\"x\"]");
  });
});
