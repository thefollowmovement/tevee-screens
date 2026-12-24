// T36b — reprises de T36 sur `src/proxy.ts` :
// 1. Les entrées dédiées `/<prefixe>/:path*` du `matcher` et `PROTECTED_PREFIXES`
//    sont comparées dans les deux sens (une page ajoutée d'un seul côté fait
//    échouer le test).
// 2. Le chemin est décodé une fois avant de décider la redirection : une page
//    est protégée si le chemin brut OU décodé correspond (rediriger est la
//    direction sûre). Chemin mal encodé : chemin brut gardé, pas d'exception.
// 3. `isFileRoute` (capture d'écran) reste testé sur le chemin brut : pour un
//    chemin encodé, la capture reçoit au pire les en-têtes de page en plus.
import { NextRequest } from "next/server";
import { unstable_doesMiddlewareMatch } from "next/experimental/testing/server";
import { describe, expect, it } from "vitest";
import { config, PAGE_SECURITY_HEADERS, PROTECTED_PREFIXES, proxy, UNREADABLE_PATH_TARGET } from "./proxy";

const BASE = "http://localhost:3000";
const COOKIE = { cookie: "tevee.session_token=abc.def" };

function expectSecurityHeaders(response: Response) {
  for (const [name, value] of Object.entries(PAGE_SECURITY_HEADERS)) expect(response.headers.get(name), name).toBe(value);
}

function expectNoSecurityHeaders(response: Response) {
  for (const name of Object.keys(PAGE_SECURITY_HEADERS)) expect(response.headers.get(name), name).toBeNull();
}

/** Préfixes des entrées dédiées `/<prefixe>/:path*` du matcher (l'entrée générale n'a pas cette forme). */
function dedicatedMatcherPrefixes(matcher: readonly string[]): string[] {
  return matcher.flatMap((entry) => {
    const found = /^(\/[^/()]+(?:\/[^/()]+)*)\/:path\*$/.exec(entry);
    return found ? [found[1]!] : [];
  });
}

describe("T36b — matcher et PROTECTED_PREFIXES restent alignés", () => {
  it("l'entrée générale n'est pas prise pour une entrée dédiée", () => {
    expect(dedicatedMatcherPrefixes(["/((?!api(?:/|$)|_next/static|_next/image|favicon\\.ico).*)"])).toEqual([]);
    expect(dedicatedMatcherPrefixes(["/ecrans/:path*"])).toEqual(["/ecrans"]);
  });

  it("chaque entrée dédiée du matcher a son préfixe dans PROTECTED_PREFIXES", () => {
    const prefixes: readonly string[] = PROTECTED_PREFIXES;
    const dedicated = dedicatedMatcherPrefixes(config.matcher);
    expect(dedicated.length).toBeGreaterThan(0);
    for (const prefix of dedicated) expect(prefixes, prefix).toContain(prefix);
  });

  it("chaque préfixe de PROTECTED_PREFIXES a son entrée `<prefixe>/:path*` dans le matcher", () => {
    for (const prefix of PROTECTED_PREFIXES) expect(config.matcher, prefix).toContain(`${prefix}/:path*`);
  });

  it("aucun doublon de part et d'autre (même nombre d'éléments)", () => {
    const dedicated = dedicatedMatcherPrefixes(config.matcher);
    expect(new Set(dedicated).size).toBe(dedicated.length);
    expect(new Set(PROTECTED_PREFIXES).size).toBe(PROTECTED_PREFIXES.length);
    expect(dedicated.length).toBe(PROTECTED_PREFIXES.length);
  });

  // T36c : une entrée d'une autre forme (`/rapports`, `/rapports/:path+`) ne
  // serait pas vue par `dedicatedMatcherPrefixes` ; on exige donc que toute
  // entrée autre que l'entrée générale soit exactement `/<prefixe>/:path*`.
  it("T36c — toute entrée du matcher hors entrée générale est exactement `/<prefixe>/:path*` avec un préfixe protégé", () => {
    const expected = new Set<string>(PROTECTED_PREFIXES.map((prefix) => `${prefix}/:path*`));
    const others = config.matcher.filter((entry) => !entry.startsWith("/((?!api"));
    expect(config.matcher.length - others.length).toBe(1);
    for (const entry of others) expect(expected.has(entry), entry).toBe(true);
  });
});

describe("T36b — chemin décodé avant la redirection", () => {
  it.each([
    ["« e » encodé", "/%65crans"],
    ["« e » encodé, sous-chemin", "/%65crans/12"],
    ["« a » encodé", "/%61dmin"],
    ["« a » encodé, sous-chemin", "/%61dmin/clients"],
    ["segment encodé plus loin", "/admin/%63lients"],
    ["tout le préfixe encodé", "/%70%6C%61%6E%6E%69%6E%67"],
  ])("%s (%s) sans cookie : redirigé vers /connexion, avec les en-têtes", (_label, path) => {
    expect(unstable_doesMiddlewareMatch({ config, url: `${BASE}${path}` })).toBe(true);
    const response = proxy(new NextRequest(`${BASE}${path}`));
    expect(response.status).toBe(307);
    expect(response.headers.get("location")).toBe(`${BASE}/connexion`);
    expectSecurityHeaders(response);
  });

  it.each(["/%65crans", "/%65crans/12", "/%61dmin", "/%61dmin/clients", "/%2565crans", "/%E0%A4%A"])(
    "%s avec cookie : jamais redirigé, en-têtes posés",
    (path) => {
      const response = proxy(new NextRequest(`${BASE}${path}`, { headers: COOKIE }));
      expect(response.headers.get("location")).toBeNull();
      expect(response.headers.get("x-middleware-next")).toBe("1");
      expectSecurityHeaders(response);
    },
  );

  // T41, décision de Mehdi du 2026-12-24 : adresse illisible sous une page
  // protégée, avec cookie → page « introuvable » (réécriture vers une adresse
  // inconnue fixe), au lieu de la laisser passer telle quelle (Next répondait
  // alors seul « Internal Server Error »). Toujours sans renvoi, en-têtes posés.
  it("/ecrans/%E0%A4%A avec cookie : jamais redirigé, réécrit vers la page introuvable, en-têtes posés", () => {
    const response = proxy(new NextRequest(`${BASE}/ecrans/%E0%A4%A`, { headers: COOKIE }));
    expect(response.headers.get("location")).toBeNull();
    expect(response.headers.get("x-middleware-rewrite")).toBe(`${BASE}${UNREADABLE_PATH_TARGET}`);
    expectSecurityHeaders(response);
  });

  it("double encodage `/%2565crans` : un seul décodage (comme Next), donne `/%65crans`, pas une page protégée", () => {
    // Next ne décode qu'une fois avant ses routes : `/%2565crans` n'est pas la
    // page /ecrans. Le proxy ne redirige donc pas ; la page servie (404) n'a
    // de toute façon rien à protéger.
    const response = proxy(new NextRequest(`${BASE}/%2565crans`));
    expect(response.headers.get("location")).toBeNull();
    expect(response.headers.get("x-middleware-next")).toBe("1");
    expectSecurityHeaders(response);
  });

  it("barre encodée : reste encodée après décodage (`/%65crans%2F12` est un seul segment, pas /ecrans/12)", () => {
    const response = proxy(new NextRequest(`${BASE}/%65crans%2F12`));
    expect(response.headers.get("location")).toBeNull();
  });

  it.each(["/%E0%A4%A", "/%", "/%zz", "/ecran%E0%A4%A"])(
    "chemin mal encodé %s sans cookie : pas d'exception, chemin brut gardé (pas de redirection), en-têtes posés",
    (path) => {
      let response: Response | undefined;
      expect(() => {
        response = proxy(new NextRequest(`${BASE}${path}`));
      }).not.toThrow();
      expect(response!.headers.get("location")).toBeNull();
      expect(response!.headers.get("x-middleware-next")).toBe("1");
      expectSecurityHeaders(response!);
    },
  );

  it("chemin mal encodé sous une page protégée (`/ecrans/%E0%A4%A`) sans cookie : redirigé par le chemin brut", () => {
    const response = proxy(new NextRequest(`${BASE}/ecrans/%E0%A4%A`));
    expect(response.headers.get("location")).toBe(`${BASE}/connexion`);
    expectSecurityHeaders(response);
  });

  it.each(["/connexion", "/%63onnexion", "/reglages", "/%72eglages", "/", "/%65cransX", "/%61dmins"])(
    "%s sans cookie : pas redirigé (le décodage n'élargit pas les pages protégées)",
    (path) => {
      expect(proxy(new NextRequest(`${BASE}${path}`)).headers.get("location")).toBeNull();
    },
  );
});

describe("T36b — exemption de la capture sur le chemin brut seulement", () => {
  it("capture au chemin brut : toujours sans en-têtes de page", () => {
    expectNoSecurityHeaders(proxy(new NextRequest(`${BASE}/ecrans/abc/capture`, { headers: COOKIE })));
  });

  it.each(["/ecrans/abc/%63apture", "/%65crans/abc/capture"])(
    "chemin encodé %s : en-têtes de page posés (choix prudent : au pire plus stricts, jamais moins)",
    (path) => {
      expectSecurityHeaders(proxy(new NextRequest(`${BASE}${path}`, { headers: COOKIE })));
    },
  );
});
