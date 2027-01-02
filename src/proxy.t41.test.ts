// T41 — adresse illisible sous une page protégée, une fois connecté.
// Next ne sait pas décoder `/ecrans/demo%` et répondrait seul « Internal Server
// Error ». Avec un cookie de session, le proxy réécrit ces chemins vers une
// adresse inconnue fixe (page « introuvable », 404, adresse affichée
// inchangée, en-têtes de sécurité). Tout le reste est inchangé : sans cookie,
// renvoi vers la connexion ; chemin décodable, jamais réécrit.
import { NextRequest } from "next/server";
import { unstable_doesMiddlewareMatch } from "next/experimental/testing/server";
import { describe, expect, it } from "vitest";
import { config, PAGE_SECURITY_HEADERS, PROTECTED_PREFIXES, proxy, UNREADABLE_PATH_TARGET } from "./proxy";

const BASE = "http://localhost:3000";
const COOKIE = { cookie: "tevee.session_token=abc.def" };
const TARGET = `${BASE}${UNREADABLE_PATH_TARGET}`;

function call(path: string, init?: ConstructorParameters<typeof NextRequest>[1]): Response {
  return proxy(new NextRequest(`${BASE}${path}`, init));
}

function expectSecurityHeaders(response: Response, label = "") {
  for (const [name, value] of Object.entries(PAGE_SECURITY_HEADERS)) expect(response.headers.get(name), `${label} ${name}`).toBe(value);
}

function expectNoSecurityHeaders(response: Response, label = "") {
  for (const name of Object.keys(PAGE_SECURITY_HEADERS)) expect(response.headers.get(name), `${label} ${name}`).toBeNull();
}

/** Réécrit vers la page introuvable : pas de renvoi, cible fixe, en-têtes posés. */
function expectNotFoundRewrite(response: Response, label: string) {
  expect(response.status, label).toBe(200);
  expect(response.headers.get("location"), label).toBeNull();
  expect(response.headers.get("x-middleware-rewrite"), label).toBe(TARGET);
  expect(response.headers.get("x-middleware-next"), label).toBeNull();
  expectSecurityHeaders(response, label);
}

/** Laissé passer tel quel (comportement d'avant T41). */
function expectPassThrough(response: Response, label: string) {
  expect(response.headers.get("location"), label).toBeNull();
  expect(response.headers.get("x-middleware-rewrite"), label).toBeNull();
  expect(response.headers.get("x-middleware-next"), label).toBe("1");
}

const UNREADABLE_PROTECTED = [
  "/ecrans/demo%",
  "/ecrans/%E0%A4%A",
  "/ecrans/%",
  "/ecrans/%zz",
  "/ecrans/%ff",
  "/ecrans/%C3",
  "/ecrans/%ED%A0%80", // demi-paire UTF-16 encodée : refusée par decodeURIComponent
  "/ecrans/abc/%E0%A4%A",
  "/campagnes/%ff/modifier",
  "/admin/clients/%",
  "/admin/ecrans/%E0%A4%A",
  "/diffusion-express/%",
  "/planning/%ff",
  "/mediatheque/%E0",
  "/alertes/%",
  "/ecrans/%E0%A4%A/", // barre finale
  "/ecrans/a%2Fb%ff", // barre encodée + octet invalide
];

describe("T41 — cible fixe de la réécriture", () => {
  it("adresse fixe, lisible, hors de toute page protégée (pas de renvoi vers la connexion, pas de boucle)", () => {
    expect(UNREADABLE_PATH_TARGET.startsWith("/")).toBe(true);
    expect(decodeURIComponent(UNREADABLE_PATH_TARGET)).toBe(UNREADABLE_PATH_TARGET);
    const target: string = UNREADABLE_PATH_TARGET;
    for (const prefix of PROTECTED_PREFIXES) {
      expect(target === prefix || target.startsWith(`${prefix}/`), prefix).toBe(false);
    }
    // La cible elle-même, avec ou sans cookie : jamais renvoyée, jamais réécrite.
    for (const init of [undefined, { headers: COOKIE }]) expectPassThrough(call(UNREADABLE_PATH_TARGET, init), UNREADABLE_PATH_TARGET);
  });

  it("premier dossier en `_` : dossier privé pour Next, jamais une vraie page", () => {
    expect(UNREADABLE_PATH_TARGET.split("/")[1]!.startsWith("_")).toBe(true);
    // Pas un dossier de fichiers de Next.
    expect(UNREADABLE_PATH_TARGET.startsWith("/_next")).toBe(false);
  });

  it("la cible ne dépend pas de l'adresse demandée (ni chemin, ni paramètres, ni autre hôte)", () => {
    for (const path of ["/ecrans/%", "/campagnes/%ff/modifier?x=1", "/admin/clients/%#ancre"]) {
      expect(call(path, { headers: COOKIE }).headers.get("x-middleware-rewrite"), path).toBe(TARGET);
    }
    const otherOrigin = "http://localhost:4000";
    const other = proxy(new NextRequest(`${otherOrigin}/ecrans/%`, { headers: COOKIE }));
    expect(other.headers.get("x-middleware-rewrite")).toBe(otherOrigin + UNREADABLE_PATH_TARGET);
  });
});

describe("T41 — avec cookie, chemin illisible sous une page protégée : page introuvable", () => {
  it.each(UNREADABLE_PROTECTED)("%s : réécrit vers la cible fixe, sans renvoi, en-têtes posés", (path) => {
    expect(unstable_doesMiddlewareMatch({ config, url: `${BASE}${path}` }), path).toBe(true);
    expectNotFoundRewrite(call(path, { headers: COOKIE }), path);
  });

  it("chaque page protégée, sous-chemin illisible : réécrit", () => {
    for (const prefix of PROTECTED_PREFIXES) {
      for (const path of [`${prefix}/%`, `${prefix}/x%E0%A4%A`, `${prefix}/a/b/%ff`]) expectNotFoundRewrite(call(path, { headers: COOKIE }), path);
    }
  });

  it("préfixe encodé (lisible) + segment illisible plus loin, protégé par le chemin brut : réécrit", () => {
    expectNotFoundRewrite(call("/ecrans/%61bc/%E0%A4%A", { headers: COOKIE }), "/ecrans/%61bc/%E0%A4%A");
  });

  it("action serveur (POST) sur un chemin illisible : réécrite aussi (aucune action ne peut viser ce chemin)", () => {
    const response = call("/ecrans/%", { method: "POST", headers: { ...COOKIE, "next-action": "7f00aa11bb22cc33dd44ee55ff66778899aabbcc" }, body: "[]" });
    expectNotFoundRewrite(response, "POST /ecrans/%");
  });
});

describe("T41 — préfixe encodé + segment illisible (`/%65crans/%E0%A4%A`)", () => {
  // Règle « brut OU décodé » inchangée (T36b) : le décodage de tout le chemin
  // échoue, le chemin brut `/%65crans/…` n'est pas une page protégée. Le proxy
  // ne fait donc rien de plus qu'avant : sans cookie, pas de renvoi (limite
  // connue, `it.fails` de src/entetes-securite.t36b.qa.test.ts) ; avec
  // cookie, laissé passer. Next ne sait pas non plus en faire la page /ecrans
  // (vérifié contre `next start` : page « introuvable », 404).
  it("avec cookie : pas d'exception, laissé passer tel quel, en-têtes posés", () => {
    let response: Response | undefined;
    expect(() => {
      response = call("/%65crans/%E0%A4%A", { headers: COOKIE });
    }).not.toThrow();
    expectPassThrough(response!, "/%65crans/%E0%A4%A");
    expectSecurityHeaders(response!);
  });

  it("sans cookie : comportement d'avant (pas de renvoi, en-têtes posés)", () => {
    const response = call("/%65crans/%E0%A4%A");
    expectPassThrough(response, "/%65crans/%E0%A4%A");
    expectSecurityHeaders(response);
  });
});

describe("T41 — sans cookie : inchangé (renvoi vers la connexion)", () => {
  it.each(UNREADABLE_PROTECTED)("%s sans cookie : renvoyé vers /connexion, jamais réécrit", (path) => {
    const response = call(path);
    expect(response.status, path).toBe(307);
    expect(response.headers.get("location"), path).toBe(`${BASE}/connexion`);
    expect(response.headers.get("x-middleware-rewrite"), path).toBeNull();
    expectSecurityHeaders(response, path);
  });

  it("cookie d'un autre site ou vide : traité comme sans cookie", () => {
    for (const cookie of ["autre.session_token=abc", "tevee.session_token="]) {
      const response = call("/ecrans/%", { headers: { cookie } });
      expect(response.headers.get("location"), cookie).toBe(`${BASE}/connexion`);
      expect(response.headers.get("x-middleware-rewrite"), cookie).toBeNull();
    }
  });
});

describe("T41 — hors page protégée : inchangé (Next sert déjà la page introuvable)", () => {
  it.each(["/%E0%A4%A", "/%", "/%zz", "/ecran%E0%A4%A", "/ecransX/%", "/reglages/%ff", "/connexion%", "/%E0%A4%A/ecrans"])(
    "%s avec et sans cookie : laissé passer, en-têtes posés",
    (path) => {
      for (const init of [undefined, { headers: COOKIE }]) {
        const response = call(path, init);
        expectPassThrough(response, path);
        expectSecurityHeaders(response, path);
      }
    },
  );
});

describe("T41 — chemin lisible : jamais réécrit (aucune vraie page masquée)", () => {
  it.each([
    "/ecrans",
    "/ecrans/",
    "/ecrans/abc",
    "/ecrans/%61bc",
    "/%65crans",
    "/%65crans/12",
    "/ecrans/%25",
    "/ecrans/%25E0%25A4%25A", // double encodage : lisible une fois décodé
    "/%2565crans",
    "/ecrans/a%2Fb", // barre encodée
    "/%65crans%2F12",
    "/ecrans/%C3%A9cran",
    "/ecrans/%F0%9F%8D%95",
    "/ecrans/%00",
    "/campagnes/abc/modifier",
    "/admin/clients/abc",
    "/ecrans/abc/capture",
    `/ecrans/${"%61".repeat(5_000)}`,
  ])("%s avec cookie : laissé passer", (path) => {
    expect(() => decodeURIComponent(new NextRequest(`${BASE}${path}`).nextUrl.pathname)).not.toThrow();
    expectPassThrough(call(path, { headers: COOKIE }), path);
  });

  it("exploration : un chemin décodable n'est jamais réécrit, un illisible protégé l'est toujours (hors capture)", () => {
    const tokens = ["/", "%", "%25", "%2F", "%E0", "%A4", "%C3", "%A9", "%61", "%65", "a", "ecrans", "admin", "capture", "%ff", "x"];
    let seed = 41;
    const next = () => {
      seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648;
      return seed / 2_147_483_648;
    };
    let rewritten = 0;
    let passed = 0;
    for (let i = 0; i < 2_000; i++) {
      let path = i % 2 === 0 ? "/ecrans/" : "/admin/";
      const length = 1 + Math.floor(next() * 6);
      for (let j = 0; j < length; j++) path += tokens[Math.floor(next() * tokens.length)];
      let request: NextRequest;
      try {
        request = new NextRequest(`${BASE}${path}`, { headers: COOKIE });
      } catch {
        continue;
      }
      const raw = request.nextUrl.pathname;
      let decodable = true;
      try {
        decodeURIComponent(raw);
      } catch {
        decodable = false;
      }
      const response = proxy(request);
      expect(response.headers.get("location"), path).toBeNull();
      const rewrite = response.headers.get("x-middleware-rewrite");
      const capture = /^\/ecrans\/[^/]+\/capture\/?$/.test(raw);
      const protectedRaw = PROTECTED_PREFIXES.some((prefix) => raw === prefix || raw.startsWith(`${prefix}/`));
      if (decodable || capture) expect(rewrite, `${path} (lisible ou capture)`).toBeNull();
      else if (protectedRaw) expect(rewrite, `${path} (illisible protégé)`).toBe(TARGET);
      if (rewrite) rewritten++;
      else passed++;
    }
    // Contrôle : l'exploration couvre bien les deux issues.
    expect(rewritten).toBeGreaterThan(200);
    expect(passed).toBeGreaterThan(200);
  });
});

describe("T41 — capture d'écran au chemin brut : inchangée", () => {
  // La capture est une image chargée par `<img>`, jamais une page ouverte par
  // la personne. Elle garde ses propres en-têtes (exemption T36) et la réponse
  // de Next ; la réécrire donnerait une page HTML sans en-têtes de page.
  it.each(["/ecrans/%/capture", "/ecrans/%E0%A4%A/capture", "/ecrans/%ff/capture/"])("%s avec cookie : pas réécrite, sans en-têtes de page", (path) => {
    const response = call(path, { headers: COOKIE });
    expectPassThrough(response, path);
    expectNoSecurityHeaders(response, path);
  });

  it("capture illisible sans cookie : renvoyée vers /connexion comme avant", () => {
    expect(call("/ecrans/%/capture").headers.get("location")).toBe(`${BASE}/connexion`);
  });

  it("voisin illisible de la capture (pas la route de fichier) : réécrit avec les en-têtes", () => {
    for (const path of ["/ecrans/%/capture/x", "/ecrans/abc/captur%"]) expectNotFoundRewrite(call(path, { headers: COOKIE }), path);
  });
});

describe("T41 — cas limites : jamais d'exception", () => {
  it.each([
    ["barres encodées + octet invalide", `/ecrans${"%2F".repeat(5_000)}%E0`],
    ["50 000 « % » sous /ecrans", `/ecrans/${"%".repeat(50_000)}`],
    ["très long chemin lisible", `/ecrans/${"a".repeat(100_000)}`],
    ["très long chemin illisible", `/ecrans/${"%61".repeat(30_000)}%`],
    ["double encodage puis octet invalide", "/ecrans/%2565%E0"],
  ])("%s : pas d'exception, sans lenteur", (_label, path) => {
    for (const init of [undefined, { headers: COOKIE }]) {
      const start = performance.now();
      expect(() => call(path, init)).not.toThrow();
      expect(performance.now() - start).toBeLessThan(2_000);
    }
  });

  it("très long chemin illisible avec cookie : réécrit", () => {
    expectNotFoundRewrite(call(`/ecrans/${"%61".repeat(30_000)}%`, { headers: COOKIE }), "long");
  });
});

describe("T41 — /api hors du proxy : inchangé", () => {
  it.each(["/api/medias/%", "/api/%E0%A4%A", "/api/ecrans/%ff", "/_next/static/%"])("%s : hors matcher (le proxy n'est pas appelé)", (path) => {
    expect(unstable_doesMiddlewareMatch({ config, url: `${BASE}${path}` }), path).toBe(false);
  });
});
