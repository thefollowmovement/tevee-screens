// T36b — QA indépendante : décodage du chemin avant la redirection du proxy.
// 1. Cohérence avec Next au runtime : Next teste son matcher sur le chemin
//    brut PUIS sur le chemin décodé (`decodeURIComponent`, voir
//    node_modules/next/dist/server/lib/router-utils/resolve-routes.js,
//    `maybeDecodedPathname`). On recompose cette décision avec l'outil de test
//    officiel (`unstable_doesMiddlewareMatch`, qui, lui, ne décode pas) appliqué
//    aux seules entrées dédiées, et on vérifie que le proxy redirige
//    exactement dans les mêmes cas (hors barres encodées `%2F`, exclues
//    volontairement depuis T36).
// 2. Cas limites : casse des préfixes encodés, `%2f` minuscule mélangé, `+`,
//    `%00`, unicode valide et invalide, `?`/`#` encodés, chemins très longs.
// 3. En-têtes de page partout, sauf la capture d'écran au chemin brut.
// 4. Exploration pseudo-aléatoire (graine fixe) : jamais d'exception, chemin
//    protégé en clair toujours redirigé sans cookie, jamais avec cookie.
import { NextRequest } from "next/server";
import { unstable_doesMiddlewareMatch } from "next/experimental/testing/server";
import { describe, expect, it } from "vitest";
import { config, PAGE_SECURITY_HEADERS, PROTECTED_PREFIXES, proxy } from "./proxy";

const BASE = "http://localhost:3000";
const COOKIE = { cookie: "tevee.session_token=abc.def" };

/** Seules les entrées dédiées (celles qui, avant T36, décidaient la redirection). */
const DEDICATED_CONFIG = { matcher: PROTECTED_PREFIXES.map((prefix) => `${prefix}/:path*`) };

function expectSecurityHeaders(response: Response, label = "") {
  for (const [name, value] of Object.entries(PAGE_SECURITY_HEADERS)) expect(response.headers.get(name), `${label} ${name}`).toBe(value);
}

function expectNoSecurityHeaders(response: Response, label = "") {
  for (const name of Object.keys(PAGE_SECURITY_HEADERS)) expect(response.headers.get(name), `${label} ${name}`).toBeNull();
}

function redirects(path: string, init?: ConstructorParameters<typeof NextRequest>[1]): boolean {
  const location = proxy(new NextRequest(`${BASE}${path}`, init)).headers.get("location");
  if (location !== null) expect(location).toBe(`${BASE}/connexion`);
  return location !== null;
}

function tryDecode(path: string): string | null {
  try {
    return decodeURIComponent(path);
  } catch {
    return null;
  }
}

/** Chemin tel que reçu par le proxy (`nextUrl.pathname`, normalisé par l'analyse d'URL). */
function received(path: string): string {
  return new NextRequest(`${BASE}${path}`).nextUrl.pathname;
}

/**
 * Décision des entrées dédiées au runtime de Next : chemin brut OU décodé.
 * Le chemin décodé est repassé dans une URL : on exige qu'il en ressorte
 * identique, sinon la simulation serait fausse (le test le vérifie).
 */
function nextRuntimeDedicatedMatch(path: string): boolean {
  const raw = received(path);
  if (unstable_doesMiddlewareMatch({ config: DEDICATED_CONFIG, url: `${BASE}${raw}` })) return true;
  const decoded = tryDecode(raw);
  if (decoded === null || decoded === raw) return false;
  expect(new URL(`${BASE}${decoded}`).pathname, `simulation fidèle pour ${path}`).toBe(decoded);
  return unstable_doesMiddlewareMatch({ config: DEDICATED_CONFIG, url: `${BASE}${decoded}` });
}

describe("T36b QA — même décision que le matcher dédié de Next au runtime (brut OU décodé)", () => {
  it.each([
    // Préfixes encodés, toutes les pages protégées.
    "/%65crans",
    "/%65crans/",
    "/%65crans/12",
    "/%65crans/12/capture",
    "/%65cran%73",
    "/ecran%73/x",
    "/%64iffusion-express",
    "/diffusion%2Dexpress/nouvelle",
    "/diffusion%2dexpress",
    "/%63ampagnes/%61/%62",
    "/%70lanning/",
    "/%6D%65%64%69%61%74%68%65%71%75%65",
    "/%6d%65%64%69%61%74%68%65%71%75%65/x",
    "/%61lertes",
    "/%61dmin/%63lients/abc/ouvrir",
    // Casse : routes Next sensibles à la casse, ni Next ni le proxy.
    "/%45crans",
    "/%65CRANS",
    "/%41dmin",
    "/%61DMIN/clients",
    // Double encodage : un seul décodage, comme Next.
    "/%2565crans",
    "/%65crans%2565",
    "/%2561dmin/x",
    // Préfixes proches encodés.
    "/%65cransX",
    "/%65crans-x",
    "/%61dministration",
    "/%61dmins",
    "/ecrans%5F",
    "/%65crans%2E",
    // `+` n'est pas une espace dans un chemin.
    "/ecrans+",
    "/%65crans+",
    "/%65crans/+",
    "/%2Becrans",
    // Pages publiques encodées.
    "/%63onnexion",
    "/%72eglages",
    "/",
  ])("%s sans cookie : le proxy redirige ssi Next aurait déclenché une entrée dédiée", (path) => {
    expect(redirects(path)).toBe(nextRuntimeDedicatedMatch(path));
  });

  it("contrôle : les préfixes encodés sont bien redirigés (la liste ci-dessus n'est pas vide de sens)", () => {
    for (const path of ["/%65crans", "/%64iffusion-express", "/%63ampagnes/%61", "/%70lanning/", "/%6D%65%64%69%61%74%68%65%71%75%65", "/%61lertes", "/%61dmin"]) {
      expect(redirects(path), path).toBe(true);
    }
  });

  it("le matcher complet du proxy laisse bien passer ces chemins encodés (sinon la décision du code ne serait jamais prise)", () => {
    for (const path of ["/%65crans", "/%65crans%2F12", "/%45crans", "/%00", "/%C3%A9crans", "/%E0%A4%A", "/ecrans%3F", `/${"%61".repeat(1_000)}`]) {
      expect(unstable_doesMiddlewareMatch({ config, url: `${BASE}${path}` }), path).toBe(true);
    }
    // Hors proxy, même encodés en partie : /api et les fichiers de Next.
    for (const path of ["/api/medias", "/_next/static/a.js"]) {
      expect(unstable_doesMiddlewareMatch({ config, url: `${BASE}${path}` }), path).toBe(false);
    }
  });

  it("chaque préfixe protégé, en entier encodé (minuscules et majuscules hexadécimales) : redirigé", () => {
    const hex = (s: string, upper: boolean) =>
      [...s].map((c) => (c === "/" ? c : `%${c.charCodeAt(0).toString(16)[upper ? "toUpperCase" : "toLowerCase"]()}`)).join("");
    for (const prefix of PROTECTED_PREFIXES) {
      for (const upper of [false, true]) {
        const path = hex(prefix, upper);
        expect(redirects(path), path).toBe(true);
        expect(redirects(`${path}/x`), `${path}/x`).toBe(true);
        expect(redirects(path, { headers: COOKIE }), `${path} avec cookie`).toBe(false);
      }
    }
  });
});

describe("T36b QA — barres encodées `%2F`/`%2f` (exclues volontairement depuis T36)", () => {
  it.each(["/%65crans%2F12", "/%65crans%2f12", "/ecrans%2f12", "/%65crans%2F%2f12", "/%65crans%2f..%2fadmin", "/%2565crans%2F12"])(
    "%s : majuscule ou minuscule, même décision (pas de redirection), en-têtes posés, pas d'exception",
    (path) => {
      const response = proxy(new NextRequest(`${BASE}${path}`));
      expect(response.headers.get("location")).toBeNull();
      expectSecurityHeaders(response, path);
    },
  );

  it("`%2F` et `%2f` donnent la même décision sur le même chemin", () => {
    for (const [a, b] of [
      ["/%65crans%2F12", "/%65crans%2f12"],
      ["/%65crans/%2F", "/%65crans/%2f"],
      ["/%2F%65crans", "/%2f%65crans"],
    ] as const) {
      expect(redirects(a), a).toBe(redirects(b));
    }
  });

  it.each(["/%65crans/%2F", "/%65crans/%2f", "/%65crans/a%2Fb", "/%61dmin/x%2fy/z", "/ecrans/%2F"])(
    "%s : barre encodée APRÈS le préfixe en clair ou décodé, redirigé sans cookie",
    (path) => {
      expect(redirects(path)).toBe(true);
    },
  );

  it("`%2F` en tête (`/%2Fecrans`, `/%2f%65crans`) : `//ecrans` n'est pas /ecrans, pas d'exception", () => {
    for (const path of ["/%2Fecrans", "/%2f%65crans"]) {
      expect(() => proxy(new NextRequest(`${BASE}${path}`))).not.toThrow();
      expect(redirects(path), path).toBe(false);
    }
  });

  it("`%252F` (barre doublement encodée) : un seul décodage donne `%2F`, pas une barre", () => {
    expect(redirects("/%65crans%252F12")).toBe(false);
    expect(redirects("/%65crans/%252F")).toBe(true);
  });
});

describe("T36b QA — octets nuls, `?`/`#` encodés, unicode", () => {
  it.each([
    ["/%65crans%00", false],
    ["/ecrans%00", false],
    ["/%00/ecrans", false],
    ["/%65crans/%00", true],
    ["/%00", false],
    ["/%C3%A9crans", false],
    ["/%c3%a9crans", false],
    ["/%65crans/%C3%A9t%C3%A9", true],
    ["/%65crans/%F0%9F%98%80", true],
    ["/%E2%80%8Becrans", false],
    ["/%65crans%E2%80%8B", false],
    ["/%EF%BC%A5crans", false],
  ] as const)("%s sans cookie : redirection = %s, pas d'exception, en-têtes posés", (path, expected) => {
    let response: Response | undefined;
    expect(() => {
      response = proxy(new NextRequest(`${BASE}${path}`));
    }).not.toThrow();
    expect(response!.headers.get("location") !== null).toBe(expected);
    expectSecurityHeaders(response!, path);
  });

  it.each(["/%C1%A5crans", "/%E0%81%A5crans", "/%ED%A0%80", "/%65crans%C3", "/%65crans%F0%9F%98", "/%FF%FE", "/%%65crans", "/%6"])(
    "UTF-8 invalide ou tronqué %s : pas d'exception, chemin brut gardé (pas de redirection), en-têtes posés",
    (path) => {
      let response: Response | undefined;
      expect(() => {
        response = proxy(new NextRequest(`${BASE}${path}`));
      }).not.toThrow();
      expect(response!.headers.get("location")).toBeNull();
      expectSecurityHeaders(response!, path);
    },
  );

  // `?` et `#` encodés après le préfixe : le matcher dédié de Next accepte un
  // `?`/`#` final dans son expression (`[/#?]?$`), le proxy non. Aucune page
  // protégée n'est servie à `/ecrans%3F` (segment littéral « ecrans? », 404) :
  // écart sans effet. On vérifie seulement qu'il n'y a ni exception ni perte
  // d'en-têtes, et que `?`/`#` encodés après une barre restent protégés.
  it.each(["/ecrans%3F", "/%65crans%3f", "/ecrans%23", "/%65crans%23x"])("%s : pas d'exception, en-têtes posés", (path) => {
    let response: Response | undefined;
    expect(() => {
      response = proxy(new NextRequest(`${BASE}${path}`));
    }).not.toThrow();
    expectSecurityHeaders(response!, path);
  });

  it.each(["/%65crans/%3F", "/%65crans/%23", "/%65crans/a%3Fb=1"])("%s : redirigé sans cookie", (path) => {
    expect(redirects(path)).toBe(true);
  });

  // Reprise non bloquante (constat QA) : un préfixe encodé suivi d'un segment
  // mal encodé fait échouer le décodage de tout le chemin, donc le chemin brut
  // `/%65crans/…` est gardé et la redirection rapide est perdue. Conforme au
  // brief (« chemin mal encodé → chemin brut ») et sans accès : Next ne sait
  // pas non plus décoder ce chemin (au pire 400/404), et chaque layout
  // revérifie la session. Un décodage segment par segment le couvrirait.
  it.fails("préfixe encodé + segment mal encodé (`/%65crans/%E0%A4%A`) : redirigé quand même", () => {
    expect(redirects("/%65crans/%E0%A4%A")).toBe(true);
  });
});

describe("T36b QA — chemins très longs", () => {
  it("préfixe encodé + 20 000 segments encodés : redirigé, sans lenteur", () => {
    const path = `/%65crans/${"%61/".repeat(20_000)}x`;
    const start = performance.now();
    expect(redirects(path)).toBe(true);
    expect(performance.now() - start).toBeLessThan(2_000);
  });

  it.each([
    ["50 000 « % » isolés", `/${"%".repeat(50_000)}`],
    ["20 000 barres encodées", `/%65crans${"%2F".repeat(20_000)}`],
    ["20 000 `%2f` + octet invalide", `/x${"%2f%E0".repeat(20_000)}`],
    ["100 000 caractères encodés valides", `/${"%61".repeat(100_000)}`],
  ])("%s : pas d'exception, pas de redirection, en-têtes posés, sans lenteur", (_label, path) => {
    const start = performance.now();
    let response: Response | undefined;
    expect(() => {
      response = proxy(new NextRequest(`${BASE}${path}`));
    }).not.toThrow();
    expect(performance.now() - start).toBeLessThan(2_000);
    expect(response!.headers.get("location")).toBeNull();
    expectSecurityHeaders(response!);
  });
});

describe("T36b QA — en-têtes partout sauf la capture au chemin brut", () => {
  it.each(["/ecrans/abc/capture", "/ecrans/%61bc/capture", "/ecrans/11111111-1111-4111-8111-111111111111/capture/", "/ecrans/a%2Fb/capture"])(
    "%s avec cookie (chemin brut de la capture) : pas d'en-têtes de page, pas de redirection",
    (path) => {
      const response = proxy(new NextRequest(`${BASE}${path}`, { headers: COOKIE }));
      expect(response.headers.get("location")).toBeNull();
      expect(response.headers.get("x-middleware-next")).toBe("1");
      expectNoSecurityHeaders(response, path);
    },
  );

  it("capture sans cookie : toujours redirigée vers /connexion (la redirection ne dépend pas de l'exemption)", () => {
    expect(redirects("/ecrans/abc/capture")).toBe(true);
    expect(redirects("/%65crans/abc/capture")).toBe(true);
    expect(redirects("/ecrans/abc/%63apture")).toBe(true);
  });

  it.each([
    "/ecrans/abc/capture%2F",
    "/ecrans/abc/captur%65",
    "/%65crans/abc/capture",
    "/ecrans/abc/capture%00",
    "/ecrans/abc/capture/x",
    "/ecrans/abc%2Fcapture",
    "/ecrans//capture",
    "/admin/ecrans/abc/capture",
    "/ecrans/%2e%2e/capture",
  ])("%s : en-têtes de page posés (l'exemption reste étroite)", (path) => {
    for (const init of [undefined, { headers: COOKIE }]) {
      expectSecurityHeaders(proxy(new NextRequest(`${BASE}${path}`, init)), path);
    }
  });

  it("point-point encodé (`%2e%2e`) : normalisé par l'URL avant le proxy, la décision suit le chemin normalisé", () => {
    expect(received("/x/%2e%2e/ecrans")).toBe("/ecrans");
    expect(redirects("/x/%2e%2e/ecrans")).toBe(true);
    expect(received("/%65crans/%2E%2E/connexion")).toBe("/connexion");
    expect(redirects("/%65crans/%2E%2E/connexion")).toBe(false);
  });
});

describe("T36b QA — exploration pseudo-aléatoire (graine fixe)", () => {
  // Générateur déterministe (mulberry32) : même suite de chemins à chaque lancement.
  function rng(seed: number) {
    let a = seed;
    return () => {
      a = (a + 0x6d2b79f5) | 0;
      let t = Math.imul(a ^ (a >>> 15), 1 | a);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }
  const TOKENS = [
    "/", "/", "%2F", "%2f", "%", "%25", "%65", "%45", "%61", "%E0", "%A4", "%C3", "%A9", "%00", "%3F", "%23",
    "+", "e", "crans", "ecrans", "admin", "planning", "capture", "abc", "..", "%2e", "-", "x",
  ];
  const protectedPrefix = (p: string) => PROTECTED_PREFIXES.some((prefix) => p === prefix || p.startsWith(`${prefix}/`));
  const isRawCapture = (p: string) => /^\/ecrans\/[^/]+\/capture\/?$/.test(p);

  it("3 000 chemins : jamais d'exception ; règles de redirection et d'en-têtes respectées", () => {
    const next = rng(36_2);
    let redirected = 0;
    for (let i = 0; i < 3_000; i++) {
      const length = 1 + Math.floor(next() * 8);
      let path = "/";
      for (let j = 0; j < length; j++) path += TOKENS[Math.floor(next() * TOKENS.length)];
      if (i % 3 === 0) path = `/ecrans/${path.slice(1)}`;
      if (i % 3 === 1) path = `/%65crans/${path.slice(1)}`;

      let request: NextRequest;
      try {
        request = new NextRequest(`${BASE}${path}`);
      } catch {
        continue; // URL refusée avant même le proxy.
      }
      const raw = request.nextUrl.pathname;
      let anonymous: Response | undefined;
      let withCookie: Response | undefined;
      expect(() => {
        anonymous = proxy(request);
        withCookie = proxy(new NextRequest(`${BASE}${path}`, { headers: COOKIE }));
      }, path).not.toThrow();

      const isRedirected = anonymous!.headers.get("location") !== null;
      if (isRedirected) redirected++;
      // Avec cookie : jamais de redirection.
      expect(withCookie!.headers.get("location"), path).toBeNull();
      // Chemin brut protégé : toujours redirigé.
      if (protectedPrefix(raw)) expect(isRedirected, `${path} (brut protégé)`).toBe(true);
      // Sans barre encodée et décodable : décision = brut OU décodé (règle du brief).
      const decoded = /%2f/i.test(raw) ? null : tryDecode(raw);
      if (decoded !== null) expect(isRedirected, `${path} (décodé ${JSON.stringify(decoded)})`).toBe(protectedPrefix(raw) || protectedPrefix(decoded));
      // Redirection seulement si le brut ou le décodé (barres encodées gardées) est protégé.
      if (isRedirected && !protectedPrefix(raw)) {
        const keepSlashes = tryDecode(raw.replace(/%2f/gi, "%252F"));
        expect(keepSlashes !== null && protectedPrefix(keepSlashes), `${path} (redirection injustifiée)`).toBe(true);
      }
      // En-têtes : partout sauf la capture au chemin brut.
      for (const response of [anonymous!, withCookie!]) {
        if (isRawCapture(raw)) expectNoSecurityHeaders(response, path);
        else expectSecurityHeaders(response, path);
      }
    }
    // Contrôle : l'exploration couvre bien les deux issues.
    expect(redirected).toBeGreaterThan(300);
    expect(redirected).toBeLessThan(3_000);
  });
});
