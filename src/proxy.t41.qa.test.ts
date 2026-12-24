// T41 — QA indépendante : adresse illisible sous une page protégée, une fois
// connecté. On vérifie la règle « cookie + page protégée + chemin illisible →
// page introuvable (réécriture vers une adresse fixe) » sur ses bords :
// préfixes encodés ou en majuscules, chaque page protégée, paramètres de
// l'adresse, variantes du cookie de session, méthodes, la cible elle-même,
// capture d'écran. Invariant central : avec un chemin protégé illisible, le
// proxy ne laisse JAMAIS passer tel quel (sinon Next répond seul « Internal
// Server Error ») ; il renvoie vers la connexion (sans cookie) ou réécrit vers
// la cible fixe (avec cookie). Un chemin lisible n'est jamais réécrit.
import { readdirSync } from "node:fs";
import nodePath from "node:path";
import { NextRequest } from "next/server";
import { unstable_doesMiddlewareMatch } from "next/experimental/testing/server";
import { describe, expect, it } from "vitest";
import { config, PAGE_SECURITY_HEADERS, PROTECTED_PREFIXES, proxy, UNREADABLE_PATH_TARGET } from "./proxy";

const BASE = "http://localhost:3000";
const TARGET = `${BASE}${UNREADABLE_PATH_TARGET}`;
const COOKIE = { cookie: "tevee.session_token=abc.def" };

type Init = ConstructorParameters<typeof NextRequest>[1];

function call(path: string, init?: Init): Response {
  return proxy(new NextRequest(`${BASE}${path}`, init));
}

/** Valeurs attendues écrites en clair : une erreur dans la constante elle-même serait vue. */
const EXPECTED_HEADERS: Record<string, string> = {
  "X-Frame-Options": "DENY",
  "Content-Security-Policy": "frame-ancestors 'none'",
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "same-origin",
};

function expectSecurityHeaders(response: Response, label: string) {
  expect(PAGE_SECURITY_HEADERS).toEqual(EXPECTED_HEADERS);
  for (const [name, value] of Object.entries(EXPECTED_HEADERS)) expect(response.headers.get(name), `${label} ${name}`).toBe(value);
}

function expectNoSecurityHeaders(response: Response, label: string) {
  for (const name of Object.keys(EXPECTED_HEADERS)) expect(response.headers.get(name), `${label} ${name}`).toBeNull();
}

function expectRewrite(response: Response, label: string) {
  expect(response.status, label).toBe(200);
  expect(response.headers.get("location"), label).toBeNull();
  expect(response.headers.get("x-middleware-rewrite"), label).toBe(TARGET);
  expect(response.headers.get("x-middleware-next"), label).toBeNull();
  // Pas de cookie posé, pas d'en-têtes de requête réécrits.
  expect(response.headers.get("set-cookie"), label).toBeNull();
  expect(response.headers.get("x-middleware-override-headers"), label).toBeNull();
  expectSecurityHeaders(response, label);
}

function expectPassThrough(response: Response, label: string) {
  expect(response.headers.get("location"), label).toBeNull();
  expect(response.headers.get("x-middleware-rewrite"), label).toBeNull();
  expect(response.headers.get("x-middleware-next"), label).toBe("1");
}

function expectLoginRedirect(response: Response, label: string) {
  expect(response.status, label).toBe(307);
  expect(response.headers.get("location"), label).toBe(`${BASE}/connexion`);
  expect(response.headers.get("x-middleware-rewrite"), label).toBeNull();
}

function isUndecodable(pathname: string): boolean {
  try {
    decodeURIComponent(pathname);
    return false;
  } catch {
    return true;
  }
}

function rawProtected(pathname: string): boolean {
  return PROTECTED_PREFIXES.some((prefix) => pathname === prefix || pathname.startsWith(`${prefix}/`));
}

describe("T41 QA — chaque entrée de PROTECTED_PREFIXES", () => {
  it("la liste couvre bien les pages attendues (une nouvelle page protégée doit être ajoutée ici aussi)", () => {
    expect([...PROTECTED_PREFIXES].sort()).toEqual(
      ["/admin", "/alertes", "/campagnes", "/diffusion-express", "/ecrans", "/mediatheque", "/planning"].sort(),
    );
  });

  it.each([...PROTECTED_PREFIXES])("%s : sous-chemins illisibles réécrits avec cookie, renvoyés sans cookie", (prefix) => {
    const paths = [
      `${prefix}/%`,
      `${prefix}/%%`,
      `${prefix}/%E0%A4%A`,
      `${prefix}/%ff/modifier`,
      `${prefix}/abc/%C3`,
      `${prefix}/%u0041`,
      `${prefix}/%2F%`,
      `${prefix}/%/`,
      `${prefix}//%`,
    ];
    for (const path of paths) {
      expect(unstable_doesMiddlewareMatch({ config, url: `${BASE}${path}` }), path).toBe(true);
      expectRewrite(call(path, { headers: COOKIE }), path);
      const anonymous = call(path);
      expectLoginRedirect(anonymous, path);
      expectSecurityHeaders(anonymous, path);
    }
  });

  it.each([...PROTECTED_PREFIXES])("%s : la page elle-même et ses sous-chemins lisibles ne sont jamais réécrits", (prefix) => {
    for (const path of [prefix, `${prefix}/`, `${prefix}/abc`, `${prefix}/%25`, `${prefix}/%2565`, `${prefix}/a%2Fb`, `${prefix}/%00`]) {
      const response = call(path, { headers: COOKIE });
      expectPassThrough(response, path);
      expectSecurityHeaders(response, path);
    }
  });

  it.each([...PROTECTED_PREFIXES])("%s%% (« % » collé au nom, pas une page protégée) : laissé passer, avec ou sans cookie", (prefix) => {
    // `/ecrans%` n'est pas la page /ecrans : aucune route de Next ne le sert,
    // c'est déjà la page introuvable. Le proxy ne fait rien de plus qu'avant.
    for (const init of [undefined, { headers: COOKIE }]) {
      const response = call(`${prefix}%`, init);
      expectPassThrough(response, `${prefix}%`);
      expectSecurityHeaders(response, `${prefix}%`);
    }
  });
});

describe("T41 QA — cas cités dans le ticket", () => {
  it.each(["/ecrans/demo%", "/ecrans/%E0%A4%A", "/campagnes/%ff/modifier", "/admin/clients/%", "/ecrans/%", "/admin/%"])(
    "%s avec cookie : page introuvable (réécriture), jamais de renvoi",
    (path) => {
      expectRewrite(call(path, { headers: COOKIE }), path);
    },
  );
});

describe("T41 QA — préfixes encodés ou en majuscules", () => {
  it.each(["/ECRANS/%", "/Ecrans/%", "/ADMIN/%", "/Admin/clients/%", "/CAMPAGNES/%ff/modifier"])(
    "%s : pas une page protégée (Next distingue les majuscules), laissé passer avec ou sans cookie",
    (path) => {
      for (const init of [undefined, { headers: COOKIE }]) {
        const response = call(path, init);
        expectPassThrough(response, path);
        expectSecurityHeaders(response, path);
      }
    },
  );

  it.each(["/%65crans/%", "/ecr%61ns/%ff", "/%61dmin/clients/%", "/%2565crans/%", "/ecrans%2F%", "/%45crans/%"])(
    "%s : préfixe encodé + segment illisible, ni renvoi ni réécriture (limite documentée), pas d'exception",
    (path) => {
      for (const init of [undefined, { headers: COOKIE }]) {
        let response: Response | undefined;
        expect(() => {
          response = call(path, init);
        }, path).not.toThrow();
        expectPassThrough(response!, path);
        expectSecurityHeaders(response!, path);
      }
    },
  );

  it("préfixe encodé lisible avec cookie : laissé passer (la vraie page reste servie)", () => {
    for (const path of ["/%65crans", "/%65crans/abc", "/ecr%61ns/12", "/%61dmin/clients/7"]) expectPassThrough(call(path, { headers: COOKIE }), path);
  });

  it("préfixe en clair + suite encodée illisible : réécrit", () => {
    for (const path of ["/ecrans/%65%", "/admin/%63lients/%", "/ecrans/%2565%E0"]) expectRewrite(call(path, { headers: COOKIE }), path);
  });

  it("chemin normalisé par l'analyse de l'adresse (`..`, barre inverse) : décision prise sur le chemin final", () => {
    // `/ecrans/../%` devient `/%` (hors page protégée) ; `/ecrans\%` devient `/ecrans/%`.
    expectPassThrough(call("/ecrans/../%", { headers: COOKIE }), "/ecrans/../%");
    expectRewrite(call("/ecrans\\%", { headers: COOKIE }), "/ecrans\\%");
  });
});

describe("T41 QA — paramètres (`?`) et ancre (`#`) de l'adresse", () => {
  it("un « % » illisible dans les paramètres seulement : chemin lisible, jamais réécrit", () => {
    for (const path of ["/ecrans/abc?x=%", "/ecrans?x=%E0%A4%A", "/campagnes/1/modifier?retour=%ff", "/admin/clients/1?%=%"]) {
      const response = call(path, { headers: COOKIE });
      expectPassThrough(response, path);
      expectSecurityHeaders(response, path);
    }
  });

  it("un « % » illisible dans l'ancre seulement : l'ancre n'atteint pas le serveur, jamais réécrit", () => {
    for (const path of ["/ecrans/abc#%", "/ecrans#%E0%A4%A"]) expectPassThrough(call(path, { headers: COOKIE }), path);
  });

  it("chemin illisible + paramètres ou ancre : réécrit vers la cible nue (sans paramètres)", () => {
    for (const path of ["/ecrans/%?x=1", "/ecrans/%?next=/admin", "/ecrans/%#x", "/admin/clients/%?a=%ff#b", "/campagnes/%ff/modifier?redirect=http://example.com"]) {
      const response = call(path, { headers: COOKIE });
      expectRewrite(response, path);
      expect(response.headers.get("x-middleware-rewrite"), path).not.toContain("?");
    }
  });

  it("`?` et `#` encodés dans le chemin (`%3F`, `%23`) : lisibles, jamais réécrits ; suivis d'un octet invalide : réécrits", () => {
    for (const path of ["/ecrans/a%3Fb", "/ecrans/a%23b"]) expectPassThrough(call(path, { headers: COOKIE }), path);
    for (const path of ["/ecrans/a%3F%", "/ecrans/a%23%ff"]) expectRewrite(call(path, { headers: COOKIE }), path);
  });
});

describe("T41 QA — variantes du cookie de session", () => {
  // Doit suivre exactement better-auth (getSessionCookie) : nom avec `.` ou
  // `-`, avec ou sans `__Secure-`. Le même test décide du renvoi : il ne peut
  // donc exister aucun cookie qui fasse ni renvoi ni réécriture.
  it.each([
    "tevee.session_token=abc",
    "__Secure-tevee.session_token=abc",
    "tevee-session_token=abc",
    "__Secure-tevee-session_token=abc",
    "theme=sombre; tevee.session_token=abc; lang=fr",
    "tevee.session_token=abc; tevee.session_token=def",
  ])("cookie « %s » : réécrit", (cookie) => {
    expectRewrite(call("/ecrans/%", { headers: { cookie } }), cookie);
  });

  it.each([
    "",
    "tevee.session_token=",
    "tevee.session_token",
    "tevee.session_data=abc",
    "better-auth.session_token=abc",
    "autre.session_token=abc",
    "Tevee.session_token=abc",
    "teveeX.session_token=abc",
    "xtevee.session_token=abc",
    "tevee.session_token_old=abc",
  ])("cookie « %s » (vide, autre nom, autre préfixe) : traité comme sans cookie, renvoyé vers la connexion", (cookie) => {
    const response = call("/ecrans/%", { headers: { cookie } });
    expectLoginRedirect(response, cookie);
    expectSecurityHeaders(response, cookie);
  });

  it("invariant : chemin protégé illisible, quel que soit le cookie → renvoi OU réécriture, jamais laissé passer", () => {
    const cookies = [
      undefined,
      "",
      "tevee.session_token=abc",
      "__Secure-tevee.session_token=abc",
      "tevee-session_token=abc",
      "tevee.session_token=",
      "tevee.session_data=abc",
      "a=b",
      "tevee.session_token=%",
      "tevee.session_token=%E0%A4%A",
      "tevee.session_token=\"abc\"",
      "tevee.session_token= abc ",
      ";;;",
      "=abc",
    ];
    for (const cookie of cookies) {
      for (const path of ["/ecrans/%", "/admin/clients/%", "/campagnes/%ff/modifier"]) {
        const init = cookie === undefined ? undefined : { headers: { cookie } };
        const response = call(path, init);
        const label = `${path} cookie=${String(cookie)}`;
        expect(response.headers.get("x-middleware-next"), label).toBeNull();
        const location = response.headers.get("location");
        const rewrite = response.headers.get("x-middleware-rewrite");
        expect((location === null) !== (rewrite === null), `${label} : exactement une des deux issues`).toBe(true);
        if (location !== null) expect(location, label).toBe(`${BASE}/connexion`);
        if (rewrite !== null) expect(rewrite, label).toBe(TARGET);
        expectSecurityHeaders(response, label);
      }
    }
  });
});

describe("T41 QA — méthodes", () => {
  it.each(["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"])("%s avec cookie sur chemin illisible : réécrit", (method) => {
    const init: Init = method === "GET" || method === "HEAD" ? { method, headers: COOKIE } : { method, headers: COOKIE, body: "x" };
    expectRewrite(call("/ecrans/%", init), method);
  });

  it.each(["HEAD", "POST", "DELETE"])("%s sans cookie sur chemin illisible : renvoyé vers la connexion (comme avant)", (method) => {
    const init: Init = method === "HEAD" ? { method } : { method, body: "x" };
    expectLoginRedirect(call("/ecrans/%", init), method);
  });

  it.each(["HEAD", "POST"])("%s avec cookie sur chemin lisible : laissé passer", (method) => {
    const init: Init = method === "HEAD" ? { method, headers: COOKIE } : { method, headers: COOKIE, body: "x" };
    expectPassThrough(call("/ecrans/abc", init), method);
  });
});

describe("T41 QA — la cible `/_tevee/...` elle-même", () => {
  it.each([UNREADABLE_PATH_TARGET, `${UNREADABLE_PATH_TARGET}/`, "/_tevee", "/_tevee/", "/_tevee/%", `${UNREADABLE_PATH_TARGET}/%E0%A4%A`, "/_tevee/ecrans/%"])(
    "%s avec et sans cookie : passe par le proxy (en-têtes), jamais renvoyé ni réécrit",
    (path) => {
      expect(unstable_doesMiddlewareMatch({ config, url: `${BASE}${path}` }), path).toBe(true);
      for (const init of [undefined, { headers: COOKIE }]) {
        const response = call(path, init);
        expectPassThrough(response, path);
        expectSecurityHeaders(response, path);
      }
    },
  );

  it("aucune page ni route de src/app ne peut servir la cible (pas de `_tevee` public, pas d'attrape-tout, pas de segment variable)", () => {
    // Règles de Next : `(groupe)` n'ajoute aucun segment ; un dossier en `_`
    // est privé (lui et tout son contenu) ; `%5F…` donne un segment public en
    // `_` ; `[x]`, `[...x]`, `[[...x]]` acceptent n'importe quel segment.
    const appDir = nodePath.join(process.cwd(), "src", "app");
    const targetSegments = UNREADABLE_PATH_TARGET.split("/").filter(Boolean);
    const servers: string[] = [];
    const walk = (dir: string, segments: string[]) => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        if (entry.isDirectory()) {
          const name = entry.name;
          if (name.startsWith("_")) continue;
          if (name.startsWith("(") && name.endsWith(")")) walk(nodePath.join(dir, name), segments);
          else walk(nodePath.join(dir, name), [...segments, name.replace(/^%5F/i, "_")]);
        } else if (/^(page|route)\.(t|j)sx?$/.test(entry.name)) {
          servers.push(segments.join("/"));
          const matches =
            segments.some((segment) => /^\[\[?\.\.\./.test(segment) && segments.indexOf(segment) <= targetSegments.length) ||
            (segments.length === targetSegments.length && segments.every((segment, i) => segment === targetSegments[i] || /^\[[^.]/.test(segment)));
          expect(matches, `${nodePath.join(dir, entry.name)} pourrait servir ${UNREADABLE_PATH_TARGET}`).toBe(false);
        }
      }
    };
    walk(appDir, []);
    // Contrôle : le parcours a bien vu les pages connues.
    expect(servers).toEqual(expect.arrayContaining(["", "ecrans", "ecrans/[id]", "ecrans/[id]/capture", "admin/clients/[id]"]));
  });

  it("cible : lisible, sans paramètres ni ancre, sous aucune page protégée, pas sous `/api` ni `/_next`", () => {
    const target: string = UNREADABLE_PATH_TARGET;
    expect(target).toMatch(/^\/_[a-z0-9-]+\/[a-z0-9-]+$/);
    expect(isUndecodable(target)).toBe(false);
    expect(rawProtected(target)).toBe(false);
    expect(target.startsWith("/api")).toBe(false);
    expect(target.startsWith("/_next")).toBe(false);
  });
});

describe("T41 QA — capture d'écran (route de fichier)", () => {
  it("capture au chemin brut, illisible, avec cookie : ni réécrite ni en-têtes de page (limite documentée)", () => {
    for (const path of ["/ecrans/%/capture", "/ecrans/%ff/capture/", "/ecrans/%/capture?t=1"]) {
      const response = call(path, { headers: COOKIE });
      expectPassThrough(response, path);
      expectNoSecurityHeaders(response, path);
    }
  });

  it("capture lisible avec cookie : inchangée (pas de réécriture, pas d'en-têtes de page)", () => {
    const response = call("/ecrans/abc/capture", { headers: COOKIE });
    expectPassThrough(response, "/ecrans/abc/capture");
    expectNoSecurityHeaders(response, "/ecrans/abc/capture");
  });

  it("chemins qui ressemblent à la capture sans l'être : réécrits avec en-têtes", () => {
    for (const path of ["/ecrans/%/capturex", "/ecrans/a/b/%/capture", "/ecrans/%/CAPTURE", "/admin/ecrans/%/capture"]) {
      expectRewrite(call(path, { headers: COOKIE }), path);
    }
  });
});

describe("T41 QA — la cible ne dépend jamais de l'entrée", () => {
  it("une seule cible pour toutes les entrées réécrites (même origine), sans trace du chemin ni des paramètres", () => {
    const inputs = [
      "/ecrans/%",
      "/ecrans/demo%",
      "/ecrans/%E0%A4%A",
      "/campagnes/%ff/modifier?x=1",
      "/admin/clients/%?a=b",
      "/admin/%",
      "/planning/%#x",
      "/mediatheque/%C3",
      "/alertes/%ED%A0%80",
      "/diffusion-express/%/x/y/z",
      `/ecrans/${"%61".repeat(3_000)}%`,
    ];
    const targets = new Set<string | null>();
    for (const path of inputs) {
      const rewrite = call(path, { headers: COOKIE }).headers.get("x-middleware-rewrite");
      targets.add(rewrite);
      expect(rewrite ?? "", path).not.toMatch(/demo|modifier|clients|planning|mediatheque|alertes|diffusion|%/);
    }
    expect([...targets]).toEqual([TARGET]);
  });

  it("en-tête Host ou X-Forwarded-Host forgé : la cible reste sur l'origine lue par Next, chemin fixe", () => {
    const response = call("/ecrans/%", { headers: { ...COOKIE, host: "example.com", "x-forwarded-host": "example.com" } });
    expect(response.headers.get("x-middleware-rewrite")).toBe(TARGET);
  });
});

describe("T41 QA — aucune réponse 3xx avec cookie", () => {
  it("avec un cookie de session valide, aucune entrée (lisible ou non, protégée ou non) ne donne un renvoi", () => {
    const tokens = ["/", "%", "%25", "%2F", "%2f", "%E0", "%A4", "%ff", "%C3%A9", "%00", "%3F", "%23", "a", "ecrans", "admin", "capture", "_tevee", "..", "?", "#", "%u00"];
    const starts = ["", "/", ...PROTECTED_PREFIXES, ...PROTECTED_PREFIXES.map((p) => `${p}/`), "/_tevee/", "/reglages/", "/connexion"];
    let seed = 4141;
    const rand = () => {
      seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648;
      return seed / 2_147_483_648;
    };
    let rewritten = 0;
    let passed = 0;
    for (let i = 0; i < 3_000; i++) {
      let path = starts[Math.floor(rand() * starts.length)]!;
      if (!path.startsWith("/")) path = `/${path}`;
      const length = Math.floor(rand() * 7);
      for (let j = 0; j < length; j++) path += tokens[Math.floor(rand() * tokens.length)];
      let request: NextRequest;
      try {
        request = new NextRequest(`${BASE}${path}`, { headers: COOKIE });
      } catch {
        continue;
      }
      const raw = request.nextUrl.pathname;
      const response = proxy(request);
      expect(response.status, path).not.toBeGreaterThanOrEqual(300);
      expect(response.headers.get("location"), path).toBeNull();
      const rewrite = response.headers.get("x-middleware-rewrite");
      if (rewrite !== null) {
        rewritten++;
        expect(rewrite, path).toBe(TARGET);
        // Réécrit seulement si illisible ET protégé au chemin brut (le décodage ayant échoué).
        expect(isUndecodable(raw), `${path} réécrit alors que lisible`).toBe(true);
        expect(rawProtected(raw), `${path} réécrit alors que non protégé`).toBe(true);
        expectSecurityHeaders(response, path);
      } else {
        passed++;
        expect(response.headers.get("x-middleware-next"), path).toBe("1");
        const capture = /^\/ecrans\/[^/]+\/capture\/?$/.test(raw);
        if (isUndecodable(raw) && rawProtected(raw)) expect(capture, `${path} illisible protégé laissé passer`).toBe(true);
      }
    }
    expect(rewritten).toBeGreaterThan(300);
    expect(passed).toBeGreaterThan(300);
  });
});

describe("T41 QA — octets nuls, très longs chemins, caractères spéciaux", () => {
  const NUL = String.fromCharCode(0);

  it("octet nul brut ou encodé : lisible, jamais réécrit ; suivi d'un octet invalide : réécrit", () => {
    expectPassThrough(call(`/ecrans/a${NUL}b`, { headers: COOKIE }), "NUL brut");
    expectPassThrough(call("/ecrans/%00%00", { headers: COOKIE }), "%00%00");
    expectRewrite(call(`/ecrans/${NUL}%`, { headers: COOKIE }), "NUL + %");
    expectRewrite(call("/ecrans/%00%ff", { headers: COOKIE }), "%00%ff");
  });

  it("très long chemin sous /admin : 200 000 « % », pas d'exception, réécrit, sans lenteur", () => {
    const start = performance.now();
    expectRewrite(call(`/admin/${"%".repeat(200_000)}`, { headers: COOKIE }), "long");
    expect(performance.now() - start).toBeLessThan(3_000);
  });

  it("très long chemin lisible plein de barres encodées : pas d'exception, laissé passer", () => {
    const start = performance.now();
    expectPassThrough(call(`/ecrans/${"%2F%61".repeat(20_000)}`, { headers: COOKIE }), "long lisible");
    expect(performance.now() - start).toBeLessThan(3_000);
  });

  it("unicode valide (brut ou encodé) : jamais réécrit", () => {
    for (const path of ["/ecrans/écran", "/ecrans/%C3%A9cran", "/ecrans/%F0%9F%8D%95", "/ecrans/%EF%BB%BF", "/ecrans/+%20+"]) {
      expectPassThrough(call(path, { headers: COOKIE }), path);
    }
  });

  it("séquences UTF-8 invalides (trop longues, tronquées, demi-paires) : réécrites", () => {
    for (const path of ["/ecrans/%C0%AF", "/ecrans/%E0%80%AF", "/ecrans/%F0%9F%8D", "/ecrans/%ED%B0%80", "/ecrans/%F8%88%80%80%80", "/ecrans/%80", "/ecrans/%G0", "/ecrans/%0"]) {
      expectRewrite(call(path, { headers: COOKIE }), path);
    }
  });
});

describe("T41 QA — hors page protégée et /api : inchangé", () => {
  it.each(["/%", "/reglages/%", "/connexion/%ff", "/(client)/ecrans/%", "/ecransx/%", "/admins/%", "/_next/data/%"])(
    "%s avec cookie : laissé passer (pas de réécriture hors pages protégées)",
    (path) => {
      expectPassThrough(call(path, { headers: COOKIE }), path);
    },
  );

  it.each(["/api/medias/%", "/api/ecrans/%E0%A4%A", "/api", "/api/"])("%s : hors du proxy", (path) => {
    expect(unstable_doesMiddlewareMatch({ config, url: `${BASE}${path}` }), path).toBe(false);
  });
});
