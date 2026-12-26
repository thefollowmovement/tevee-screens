// QA T14s (critères 2 et 3), client HTTP Xibo seul, `fetch` simulé, adresse
// locale uniquement.
// - Critère 2 : `#envoyer` prend désormais un objet d'options ; on rejoue la
//   règle (relances, plafonds de corps en succès/erreur, délai par appel,
//   401 → nouveau token) pour vérifier qu'aucun comportement n'a changé.
// - Critère 3 : un secret (brut, encodeURIComponent, formulaire) avec des
//   caractères réservés, recopié dans un VRAI corps d'erreur Xibo (4xx / 5xx,
//   demande de token comprise) et à cheval sur la limite des 500 unités, n'en
//   laisse aucun morceau ni dans `xiboMessage` ni dans le message de l'erreur.
import { describe, expect, it } from "vitest";
import {
  XiboAuthError,
  XiboError,
  XiboNotFoundError,
  XiboResponseTooLargeError,
  XiboTimeoutError,
  XiboTokenResponseTooLargeError,
  XiboUnavailableError,
  XiboValidationError,
} from "./errors";
import { MAX_ERROR_BODY_BYTES, MAX_TOKEN_BODY_BYTES, XiboHttp } from "./http";

const URL_LOCALE = "http://localhost:4010";
const TOKEN_PATH = "/api/authorize/access_token";

/** Caractères que les deux encodages traitent différemment : ~ ! ' ( ) * (et espace, +, /, %, &, =). */
const SECRET = "qa~T14s!(se'cr)*et + z/9%&=é";
const TOKEN = "tok~QA!(x'y)*z+w/v%=";

const encode = (s: string) => encodeURIComponent(s);
const formulaire = (s: string) => new URLSearchParams({ k: s }).toString().slice(2);
const formes = (s: string) => [s, encode(s), formulaire(s)];

/** Aucun morceau d'au moins `min` unités d'aucune forme de `secret` dans `out`. */
function aucunMorceau(out: string, secret: string, min = 5): void {
  for (const forme of formes(secret)) {
    for (let i = 0; i + min <= forme.length; i++) {
      const morceau = forme.slice(i, i + min);
      // Morceaux faits uniquement de remplissage « . » exclus (le texte en contient).
      if (/^[.]+$/.test(morceau)) continue;
      if (out.includes(morceau)) throw new Error(`morceau « ${morceau} » de « ${forme} » trouvé dans « ${out} »`);
    }
  }
}

type Repondeur = (url: string, init: RequestInit, n: number) => Response | Promise<Response>;

interface Banc {
  http: XiboHttp;
  appels: { url: string; method: string; body: string }[];
}

function banc(repondre: Repondeur, options: { retries?: number; timeoutMs?: number; secret?: string } = {}): Banc {
  const appels: Banc["appels"] = [];
  const fakeFetch = (async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const url = String(input);
    appels.push({ url, method: init.method ?? "GET", body: typeof init.body === "string" ? init.body : "" });
    return repondre(url, init, appels.length);
  }) as typeof fetch;
  const http = new XiboHttp({
    url: URL_LOCALE,
    clientId: "qa-client",
    clientSecret: options.secret ?? SECRET,
    fetch: fakeFetch,
    retries: options.retries ?? 0,
    retryBaseDelayMs: 0,
    timeoutMs: options.timeoutMs ?? 2000,
  });
  return { http, appels };
}

const estToken = (url: string) => url.endsWith(TOKEN_PATH);
const tokenOk = (value = TOKEN) => Response.json({ access_token: value, expires_in: 3600 });
const nbToken = (b: Banc) => b.appels.filter((a) => estToken(a.url)).length;
const nbAppels = (b: Banc, fin: string) => b.appels.filter((a) => a.url.includes(fin)).length;

async function erreurDe(p: Promise<unknown>): Promise<XiboError> {
  const e = await p.then(
    () => undefined,
    (err: unknown) => err,
  );
  if (!(e instanceof XiboError)) throw new Error(`XiboError attendue, reçu ${String(e)}`);
  return e;
}

/** Erreur réseau « connexion refusée » (la requête n'est pas partie). */
const refus = () => Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNREFUSED" } });

/** Corps en flux SANS Content-Length (lecture coupée en route, pas d'emblée). */
function flux(taille: number, status = 200, type = "application/json"): Response {
  let envoye = 0;
  const bloc = new Uint8Array(16 * 1024).fill(0x61);
  return new Response(
    new ReadableStream<Uint8Array>({
      pull(c) {
        if (envoye >= taille) return c.close();
        const n = Math.min(bloc.length, taille - envoye);
        envoye += n;
        c.enqueue(bloc.subarray(0, n));
      },
    }),
    { status, headers: { "Content-Type": type } },
  );
}

describe("QA T14s critère 2 — #envoyer avec objet d'options : comportement inchangé", () => {
  it("GET : 5xx relancé (retries + 1 essais) puis erreur non incertaine", async () => {
    const b = banc((url) => (estToken(url) ? tokenOk() : new Response("panne", { status: 503 })), { retries: 2 });
    const e = await erreurDe(b.http.request("GET", "/display"));
    expect(e).toBeInstanceOf(XiboUnavailableError);
    expect(e.resultatIncertain).toBe(false);
    expect(nbAppels(b, "/api/display")).toBe(3);
    expect(e.message).toContain("3 essai(s)");
  });

  it("POST : 5xx NON relancé, résultat incertain", async () => {
    const b = banc((url) => (estToken(url) ? tokenOk() : new Response("panne", { status: 500 })), { retries: 2 });
    const e = await erreurDe(b.http.request("POST", "/folders", { form: { text: "X" } }));
    expect(e).toBeInstanceOf(XiboUnavailableError);
    expect(e.resultatIncertain).toBe(true);
    expect(nbAppels(b, "/api/folders")).toBe(1);
  });

  it("POST : connexion refusée (rien n'est parti) → relancé puis réussi", async () => {
    const b = banc(
      (url, _i, n) => {
        if (estToken(url)) return tokenOk();
        if (n <= 3) throw refus();
        return Response.json({ folderId: 7 });
      },
      { retries: 2 },
    );
    const r = await b.http.request<{ folderId: number }>("POST", "/folders", { form: { text: "X" } });
    expect(r.data.folderId).toBe(7);
    expect(nbAppels(b, "/api/folders")).toBe(3);
  });

  it("option idempotent: true sur un POST : 5xx relancé", async () => {
    const b = banc((url, _i, n) => (estToken(url) ? tokenOk() : n < 3 ? new Response("x", { status: 502 }) : Response.json({})), {
      retries: 2,
    });
    await b.http.request("POST", "/display/requestscreenshot/1", { idempotent: true });
    expect(nbAppels(b, "/requestscreenshot/")).toBe(2);
  });

  it("succès SANS maxBytes : corps lu en entier, même au-delà des plafonds d'erreur et de token", async () => {
    const gros = 300 * 1024;
    expect(gros).toBeGreaterThan(MAX_ERROR_BODY_BYTES);
    expect(gros).toBeGreaterThan(MAX_TOKEN_BODY_BYTES);
    const b = banc((url) => (estToken(url) ? tokenOk() : Response.json(["a".repeat(gros)])));
    const r = await b.http.request<string[]>("GET", "/display");
    expect(r.data[0]).toHaveLength(gros);
  });

  it("succès AVEC maxBytes : coupé (flux sans Content-Length), XiboResponseTooLargeError ordinaire (pas « token »)", async () => {
    const b = banc((url) => (estToken(url) ? tokenOk() : flux(64 * 1024, 200, "image/png")), { retries: 2 });
    const e = await erreurDe(b.http.request("GET", "/display/screenshot/1", { responseType: "binary", maxBytes: 1000 }));
    expect(e).toBeInstanceOf(XiboResponseTooLargeError);
    expect(e).not.toBeInstanceOf(XiboTokenResponseTooLargeError);
    // Réponse réussie trop lourde : pas de nouvel essai.
    expect(nbAppels(b, "/screenshot/")).toBe(1);
  });

  it("erreur AVEC maxBytes (prioritaire) : détail plus long que maxBytes non lu, mais le code HTTP compte (404)", async () => {
    const message = "Display not found ".repeat(20);
    const b = banc((url) => (estToken(url) ? tokenOk() : Response.json({ error: { message } }, { status: 404 })));
    const e = await erreurDe(b.http.request("GET", "/display/screenshot/1", { responseType: "binary", maxBytes: 50 }));
    expect(e).toBeInstanceOf(XiboNotFoundError);
    expect(e.message).toContain("Détail de Xibo trop long\u00a0: non lu.");
    expect(e.xiboMessage).toBeUndefined();
  });

  it("erreur SANS maxBytes : plafond MAX_ERROR_BODY_BYTES (détail court lu, détail énorme non lu)", async () => {
    const court = banc((url) => (estToken(url) ? tokenOk() : Response.json({ message: "Bad display" }, { status: 422 })));
    const e1 = await erreurDe(court.http.request("GET", "/display"));
    expect(e1).toBeInstanceOf(XiboValidationError);
    expect(e1.xiboMessage).toBe("Bad display");

    const enorme = banc((url) => (estToken(url) ? tokenOk() : flux(MAX_ERROR_BODY_BYTES + 1, 422)));
    const e2 = await erreurDe(enorme.http.request("GET", "/display"));
    expect(e2).toBeInstanceOf(XiboValidationError);
    expect(e2.message).toContain("Détail de Xibo trop long\u00a0: non lu.");
  });

  it("token : succès plafonné à MAX_TOKEN_BODY_BYTES (flux sans Content-Length) → XiboTokenResponseTooLargeError, 1 seul essai", async () => {
    const b = banc((url) => (estToken(url) ? flux(MAX_TOKEN_BODY_BYTES + 1) : Response.json([])), { retries: 2 });
    const e = await erreurDe(b.http.request("GET", "/display"));
    expect(e).toBeInstanceOf(XiboTokenResponseTooLargeError);
    expect(e.operation).toBe("POST /authorize/access_token");
    expect(e.message).toContain("demande de token");
    expect(nbToken(b)).toBe(1);
    expect(nbAppels(b, "/api/display")).toBe(0);
  });

  it("token : réponse exactement à MAX_TOKEN_BODY_BYTES acceptée", async () => {
    const corps = JSON.stringify({ access_token: TOKEN, expires_in: 3600, pad: "" });
    const pad = "p".repeat(MAX_TOKEN_BODY_BYTES - corps.length);
    const juste = JSON.stringify({ access_token: TOKEN, expires_in: 3600, pad });
    expect(new TextEncoder().encode(juste).byteLength).toBe(MAX_TOKEN_BODY_BYTES);
    const b = banc((url) => (estToken(url) ? new Response(juste, { headers: { "Content-Type": "application/json" } }) : Response.json([])));
    await b.http.request("GET", "/display");
    expect(nbToken(b)).toBe(1);
  });

  it("token : erreur 500 avec corps énorme → pas « trop lourd », mais indisponible après relances", async () => {
    const b = banc((url) => (estToken(url) ? flux(MAX_TOKEN_BODY_BYTES * 2, 500) : Response.json([])), { retries: 1 });
    const e = await erreurDe(b.http.request("GET", "/display"));
    expect(e).toBeInstanceOf(XiboUnavailableError);
    expect(e).not.toBeInstanceOf(XiboResponseTooLargeError);
    expect(nbToken(b)).toBe(2);
  });

  it("délai par appel (`timeoutMs`) prioritaire sur la configuration ; la demande de token garde le délai global", async () => {
    const b = banc(
      (url, init) =>
        estToken(url)
          ? tokenOk()
          : new Promise<Response>((_r, rejeter) => {
              init.signal?.addEventListener("abort", () => rejeter(init.signal!.reason));
            }),
      { timeoutMs: 5000 },
    );
    const debut = Date.now();
    const e = await erreurDe(b.http.request("GET", "/display", { timeoutMs: 60 }));
    expect(e).toBeInstanceOf(XiboTimeoutError);
    expect(Date.now() - debut).toBeLessThan(3000);
    expect(e.message).toContain("délai 60 ms");
  });

  it("401 → un seul nouveau token, appel rejoué ; second 401 → XiboAuthError", async () => {
    let jetons = 0;
    const b = banc((url, init) => {
      if (estToken(url)) return tokenOk(`jeton-${++jetons}`);
      const auth = (init.headers as Record<string, string>).Authorization;
      return auth === "Bearer jeton-2" ? Response.json([{ displayId: 1 }]) : new Response("", { status: 401 });
    });
    const r = await b.http.request<unknown[]>("GET", "/display");
    expect(r.data).toEqual([{ displayId: 1 }]);
    expect(nbToken(b)).toBe(2);

    const toujours = banc((url) => (estToken(url) ? tokenOk() : new Response("", { status: 401 })));
    const e = await erreurDe(toujours.http.request("GET", "/display"));
    expect(e).toBeInstanceOf(XiboAuthError);
    expect(nbToken(toujours)).toBe(2);
    expect(nbAppels(toujours, "/api/display")).toBe(2);
  });

  it("401 puis token renouvelé trop lourd : XiboTokenResponseTooLargeError (pas le 401, pas une erreur « image »)", async () => {
    let n = 0;
    const b = banc((url) => {
      if (estToken(url)) return ++n === 1 ? tokenOk() : flux(MAX_TOKEN_BODY_BYTES + 10);
      return new Response("", { status: 401 });
    });
    const e = await erreurDe(b.http.request("GET", "/display/screenshot/1", { responseType: "binary", maxBytes: 10 }));
    expect(e).toBeInstanceOf(XiboTokenResponseTooLargeError);
  });
});

describe("QA T14s critère 3 — secret à cheval sur la limite dans un VRAI corps d'erreur Xibo", () => {
  it("les trois formes du secret QA diffèrent (y compris sur ~ ! ' ( ) *)", () => {
    expect(new Set(formes(SECRET)).size).toBe(3);
    expect(formulaire("~!'()*")).not.toBe(encode("~!'()*"));
  });

  for (const [nom, forme] of [
    ["brute", (s: string) => s],
    ["encodeURIComponent", encode],
    ["formulaire", formulaire],
  ] as const) {
    it(`422 recopiant la requête (forme ${nom}) : aucune position autour de 500 ne laisse un morceau du secret`, async () => {
      const f = forme(SECRET);
      for (let avant = 500 - f.length - 25; avant <= 505; avant++) {
        const message = `${".".repeat(Math.max(0, avant - "client_secret=".length))}client_secret=${f}&grant_type=client_credentials`;
        const b = banc((url) => (estToken(url) ? tokenOk() : Response.json({ error: { message, data: { property: f } } }, { status: 422 })));
        const e = await erreurDe(b.http.request("POST", "/folders", { form: { text: "X" } }));
        expect(e).toBeInstanceOf(XiboValidationError);
        expect(e.xiboMessage!.length).toBeLessThanOrEqual(500);
        expect(e.xiboMessage!.isWellFormed()).toBe(true);
        aucunMorceau(e.xiboMessage!, SECRET);
        aucunMorceau(e.message, SECRET);
        aucunMorceau(e.property ?? "", SECRET);
      }
    });
  }

  it("token (forme encodée) dans l'URL recopiée par un 500 sur POST : masqué dans le message incertain", async () => {
    const b = banc((url) =>
      estToken(url)
        ? tokenOk()
        : Response.json({ message: `${"x".repeat(470)} GET /api/display?access_token=${encode(TOKEN)}` }, { status: 500 }),
    );
    const e = await erreurDe(b.http.request("POST", "/folders", { form: { text: "X" } }));
    expect(e).toBeInstanceOf(XiboUnavailableError);
    expect(e.resultatIncertain).toBe(true);
    aucunMorceau(e.message, TOKEN);
    aucunMorceau(e.xiboMessage!, TOKEN);
  });

  it("demande de token refusée en 5xx, le corps recopie le formulaire envoyé (forme formulaire) : secret masqué", async () => {
    const b = banc((url, init) =>
      estToken(url)
        ? Response.json({ message: `${"-".repeat(480)} ${String(init.body)}` }, { status: 500 })
        : Response.json([]),
    );
    const e = await erreurDe(b.http.request("GET", "/display"));
    expect(e).toBeInstanceOf(XiboUnavailableError);
    // Le corps réellement envoyé contient bien la forme formulaire (sinon le test ne prouve rien).
    expect(b.appels[0]!.body).toContain(`client_secret=${formulaire(SECRET)}`);
    aucunMorceau(e.message, SECRET);
    aucunMorceau(e.xiboMessage ?? "", SECRET);
  });

  it("moitié d'emoji glissée au milieu de la forme encodée : retirée puis masquée", async () => {
    const f = encode(SECRET);
    const coupe = `${f.slice(0, 9)}\ud800${f.slice(9)}`;
    const b = banc((url) => (estToken(url) ? tokenOk() : Response.json({ message: `x ${coupe} y` }, { status: 400 })));
    const e = await erreurDe(b.http.request("GET", "/display"));
    expect(e.xiboMessage).toBe("x *** y");
  });

  it("secret présent deux fois sous des formes différentes, collées l'une à l'autre : tout masqué", () => {
    const http = banc(() => tokenOk()).http;
    expect(http.redact(`${encode(SECRET)}${formulaire(SECRET)}${SECRET}`)).toBe("*********");
  });

  it("secret vide (configuration incomplète) : le texte n'est pas transformé en « *** » partout", () => {
    const http = banc(() => tokenOk(), { secret: "" }).http;
    expect(http.redact("Bad request", "")).toBe("Bad request");
  });

  it("emoji juste avant la limite après masquage : texte bien formé de 500 unités au plus", () => {
    const http = banc(() => tokenOk()).http;
    for (let n = 485; n <= 500; n++) {
      const out = http.redact(`${"a".repeat(n)}${encode(SECRET)}🍕🇫🇷${"b".repeat(50)}`);
      expect(out.length).toBeLessThanOrEqual(500);
      expect(out.isWellFormed()).toBe(true);
      aucunMorceau(out, SECRET);
    }
  });
});
