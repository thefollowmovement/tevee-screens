// Tests QA (T02) : cas limites de la couche HTTP du client Xibo contre le
// Xibo simulé — token, réseau, pagination, erreurs Xibo, fuite de secrets.
import { inspect } from "node:util";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { XiboClient } from "./client";
import { readXiboConfigFromEnv } from "./config";
import {
  XiboAuthError,
  XiboConflictError,
  XiboError,
  XiboNotFoundError,
  XiboTimeoutError,
  XiboUnavailableError,
  XiboUnexpectedResponseError,
  XiboValidationError,
} from "./errors";
import { demarrerBanc, SECRET_DE_TEST, type Banc } from "./test-utils";

let banc: Banc;

beforeAll(async () => {
  banc = await demarrerBanc();
});
afterAll(async () => {
  await banc.mock.stop();
});
beforeEach(() => {
  banc.mock.reset();
});

const TOKEN_PATH = "/api/authorize/access_token";

async function erreurDe(promesse: Promise<unknown>): Promise<XiboError> {
  try {
    await promesse;
  } catch (e) {
    return e as XiboError;
  }
  throw new Error("Une erreur était attendue, l'appel a réussi.");
}

/** fetch qui réécrit la réponse (réussie) de la demande de token. */
function fetchTokenModifie(modifier: (corps: Record<string, unknown>) => Record<string, unknown>): typeof fetch {
  return async (input, init) => {
    const reponse = await fetch(input, init);
    if (String(input).endsWith("/authorize/access_token") && reponse.ok) {
      const corps = (await reponse.json()) as Record<string, unknown>;
      return new Response(JSON.stringify(modifier(corps)), { status: 200, headers: { "Content-Type": "application/json" } });
    }
    return reponse;
  };
}

/** fetch qui exécute une action après la réponse de la page `start` de GET /display. */
function fetchApresPage(start: number, action: () => void): typeof fetch {
  let fait = false;
  return async (input, init) => {
    const reponse = await fetch(input, init);
    const url = new URL(String(input));
    if (!fait && url.pathname === "/api/display" && url.searchParams.get("start") === String(start)) {
      fait = true;
      action();
    }
    return reponse;
  };
}

describe("QA token : expiration, réponses anormales, identifiants", () => {
  it("token révoqué pendant une rafale de 10 requêtes : un seul renouvellement, toutes réussissent", async () => {
    const client = banc.nouveauClient();
    await client.getAbout();
    banc.mock.control({ type: "expireTokens" });
    const resultats = await Promise.all(Array.from({ length: 10 }, () => client.listDisplays()));
    expect(resultats.every((r) => r.length === 3)).toBe(true);
    expect(banc.tokenCalls()).toBe(2);
    expect(banc.calls("/api/display")).toBe(20);
  });

  it("le token expire (horloge) au milieu d'une rafale : chaque requête part avec un token valide", async () => {
    let maintenant = 1_000_000;
    const client = banc.nouveauClient({ now: () => maintenant });
    await client.getAbout();
    maintenant += 3600 * 1000; // au-delà de la marge : le token en cache est considéré expiré
    const resultats = await Promise.all(Array.from({ length: 8 }, () => client.getAbout()));
    expect(resultats.every((r) => r.version === "4.0.13")).toBe(true);
    expect(banc.tokenCalls()).toBe(2);
  });

  it("endpoint de token en 500 puis OK : la demande de token est réessayée", async () => {
    banc.mock.control({ type: "http", path: TOKEN_PATH, status: 500, times: 1 });
    await expect(banc.nouveauClient({ retries: 1 }).getAbout()).resolves.toMatchObject({ version: "4.0.13" });
    expect(banc.tokenCalls()).toBe(2);
  });

  it("endpoint de token en 500 persistant : XiboUnavailableError qui nomme la demande de token", async () => {
    banc.mock.control({ type: "http", path: TOKEN_PATH, status: 500 });
    const erreur = await erreurDe(banc.nouveauClient({ retries: 2 }).getAbout());
    expect(erreur).toBeInstanceOf(XiboUnavailableError);
    expect(erreur.operation).toBe("POST /authorize/access_token");
    expect(banc.tokenCalls()).toBe(3);
    expect(banc.calls("/api/about")).toBe(0);
  });

  it("réponse de token sans access_token : XiboUnexpectedResponseError, et l'appel suivant redemande un token", async () => {
    banc.mock.control({
      type: "http",
      path: TOKEN_PATH,
      body: JSON.stringify({ token_type: "Bearer", expires_in: 3600 }),
      contentType: "application/json",
      times: 1,
    });
    const client = banc.nouveauClient();
    const erreur = await erreurDe(client.getAbout());
    expect(erreur).toBeInstanceOf(XiboUnexpectedResponseError);
    expect(erreur.message).toMatch(/token/);
    await expect(client.getAbout()).resolves.toMatchObject({ version: "4.0.13" });
    expect(banc.tokenCalls()).toBe(2);
  });

  it("réponse de token avec access_token vide ou non textuel : refusée", async () => {
    for (const access_token of ["", 12345, null]) {
      banc.mock.reset();
      banc.mock.control({ type: "http", path: TOKEN_PATH, body: JSON.stringify({ access_token, expires_in: 3600 }), contentType: "application/json", times: 1 });
      await expect(banc.nouveauClient().getAbout()).rejects.toBeInstanceOf(XiboUnexpectedResponseError);
    }
  });

  it("réponse de token en HTML (page de proxy) ou JSON tronqué : XiboUnexpectedResponseError", async () => {
    banc.mock.control({ type: "http", path: TOKEN_PATH, body: "<html><body>Bad gateway</body></html>", times: 1 });
    await expect(banc.nouveauClient().getAbout()).rejects.toBeInstanceOf(XiboUnexpectedResponseError);
    banc.mock.control({ type: "http", path: TOKEN_PATH, body: '{"access_token":"abc', contentType: "application/json", times: 1 });
    await expect(banc.nouveauClient().getAbout()).rejects.toBeInstanceOf(XiboUnexpectedResponseError);
  });

  it.each([
    ["absent", (c: Record<string, unknown>) => ({ access_token: c.access_token })],
    ["négatif", (c: Record<string, unknown>) => ({ ...c, expires_in: -10 })],
    ["zéro", (c: Record<string, unknown>) => ({ ...c, expires_in: 0 })],
    ["texte", (c: Record<string, unknown>) => ({ ...c, expires_in: "3600" })],
  ])("expires_in %s : durée par défaut, le token est mis en cache", async (_cas, modifier) => {
    const client = banc.nouveauClient({ fetch: fetchTokenModifie(modifier) });
    await client.getAbout();
    await client.getClock();
    await client.listDisplays();
    expect(banc.tokenCalls()).toBe(1);
  });

  it("expires_in plus court que la marge (30 s < 60 s) : les appels réussissent, sans boucle de demandes de token", async () => {
    const client = banc.nouveauClient({ fetch: fetchTokenModifie((c) => ({ ...c, expires_in: 30 })) });
    for (let i = 0; i < 3; i++) await client.getAbout();
    // Constat : aujourd'hui un token par appel (la marge de 60 s dépasse la durée de vie) ; jamais plus.
    expect(banc.tokenCalls()).toBeLessThanOrEqual(3);
    expect(banc.calls("/api/about")).toBe(3);
  });

  it("mauvais identifiants avec retries=3 : une seule demande, erreur claire, pas de mise en cache de l'échec", async () => {
    const client = banc.nouveauClient({ clientSecret: "faux-secret", retries: 3 });
    const erreur = await erreurDe(client.getAbout());
    expect(erreur).toBeInstanceOf(XiboAuthError);
    expect(erreur.status).toBe(401);
    expect(erreur.message).toMatch(/XIBO_CLIENT_ID et XIBO_CLIENT_SECRET/);
    expect(banc.tokenCalls()).toBe(1);
    await expect(client.getAbout()).rejects.toBeInstanceOf(XiboAuthError);
    expect(banc.tokenCalls()).toBe(2);
    expect(banc.calls("/api/about")).toBe(0);
  });

  it("mauvais identifiants pendant une rafale : une seule demande de token partagée, toutes rejetées", async () => {
    const client = banc.nouveauClient({ clientSecret: "faux-secret" });
    const resultats = await Promise.allSettled(Array.from({ length: 6 }, () => client.getAbout()));
    expect(resultats.every((r) => r.status === "rejected" && r.reason instanceof XiboAuthError)).toBe(true);
    expect(banc.tokenCalls()).toBe(1);
  });

  it("identifiants révoqués pendant la vie du client : 401 → une seule tentative de renouvellement → XiboAuthError", async () => {
    const client = banc.nouveauClient();
    await client.getAbout();
    banc.mock.control({ type: "expireTokens" });
    banc.mock.control({ type: "http", path: TOKEN_PATH, status: 401 });
    const erreur = await erreurDe(client.getAbout());
    expect(erreur).toBeInstanceOf(XiboAuthError);
    expect(banc.calls("/api/about")).toBe(2);
    expect(banc.tokenCalls()).toBe(2);
  });

  it("endpoint de token qui refuse en 403 : XiboAuthError, pas de nouvelle tentative", async () => {
    banc.mock.control({ type: "http", path: TOKEN_PATH, status: 403 });
    await expect(banc.nouveauClient({ retries: 3 }).getAbout()).rejects.toBeInstanceOf(XiboAuthError);
    expect(banc.tokenCalls()).toBe(1);
  });
});

describe("QA réseau et pagination", () => {
  it("coupure réseau au milieu d'une pagination, sans retry : erreur typée, pas de liste partielle", async () => {
    const client = banc.nouveauClient({
      pageSize: 1,
      fetch: fetchApresPage(0, () => banc.mock.control({ type: "http", path: "/api/display", network: true, times: 1 })),
    });
    const erreur = await erreurDe(client.listDisplays());
    expect(erreur).toBeInstanceOf(XiboUnavailableError);
    expect(erreur.operation).toBe("GET /display");
  });

  it("coupure réseau au milieu d'une pagination, avec retry : liste complète sans doublon", async () => {
    const client = banc.nouveauClient({
      pageSize: 1,
      retries: 1,
      fetch: fetchApresPage(1, () => banc.mock.control({ type: "http", path: "/api/display", network: true, times: 1 })),
    });
    expect((await client.listDisplays()).map((d) => d.displayId)).toEqual([1, 2, 3]);
  });

  it("délai sur une seule page : XiboTimeoutError sans retry, liste complète avec retry", async () => {
    const lent = () => banc.mock.control({ type: "http", path: "/api/display", delayMs: 400, times: 1 });
    await expect(
      banc.nouveauClient({ pageSize: 1, timeoutMs: 150, fetch: fetchApresPage(0, lent) }).listDisplays(),
    ).rejects.toBeInstanceOf(XiboTimeoutError);

    banc.mock.reset();
    const client = banc.nouveauClient({ pageSize: 1, timeoutMs: 150, retries: 1, fetch: fetchApresPage(1, lent) });
    expect((await client.listDisplays()).map((d) => d.displayId)).toEqual([1, 2, 3]);
  });

  it("un élément ajouté entre deux pages est bien récupéré", async () => {
    const client = banc.nouveauClient({
      pageSize: 2,
      fetch: fetchApresPage(0, () => {
        const modele = banc.mock.state.displays.get(3)!;
        banc.mock.state.displays.set(4, { ...modele, displayId: 4, display: "Écran 4 ajouté" });
      }),
    });
    expect((await client.listDisplays()).map((d) => d.displayId)).toEqual([1, 2, 3, 4]);
  });

  it("un élément supprimé entre deux pages ne fait pas disparaître silencieusement un écran qui existe toujours", async () => {
    // Page 1 (start=0) = écrans 1 et 2 ; puis l'écran 1 est supprimé dans Xibo :
    // la page 2 (start=2) ne contient plus rien, l'écran 3 « glisse » en position 1.
    const client = banc.nouveauClient({
      pageSize: 2,
      fetch: fetchApresPage(0, () => banc.mock.state.displays.delete(1)),
    });
    let ids: number[] | undefined;
    let erreur: unknown;
    try {
      ids = (await client.listDisplays()).map((d) => d.displayId);
    } catch (e) {
      erreur = e;
    }
    // Acceptable : une liste qui contient l'écran 3, ou une erreur typée (liste incohérente).
    // Inacceptable : une liste « réussie » sans l'écran 3 (la synchro le croirait disparu).
    if (erreur === undefined) expect(ids).toContain(3);
    else expect(erreur).toBeInstanceOf(XiboError);
  });

  it("serveur qui ignore start/length et n'envoie pas X-Total-Count : erreur typée, pas de doublons renvoyés", async () => {
    let appels = 0;
    const fauxFetch: typeof fetch = async (input) => {
      const url = String(input);
      if (url.endsWith("/authorize/access_token")) {
        return Response.json({ access_token: "tok-qa", expires_in: 3600 });
      }
      appels++;
      return Response.json([{ displayId: 1 }, { displayId: 2 }]);
    };
    const client = new XiboClient({ url: "http://127.0.0.1:9", clientId: "x", clientSecret: "y-secret", pageSize: 2, fetch: fauxFetch, retries: 0 });
    await expect(client.listDisplays()).rejects.toBeInstanceOf(XiboUnexpectedResponseError);
    // Constat : borne de sécurité à 1000 pages (1000 requêtes avant d'abandonner).
    expect(appels).toBeLessThanOrEqual(1000);
  });

  it("coupure de connexion au milieu du corps d'une réponse 200 : erreur typée XiboError", async () => {
    banc.mock.control({ type: "http", path: "/api/about", truncateBody: true, afterHandler: true, times: 1 });
    const erreur = await erreurDe(banc.nouveauClient().getAbout());
    expect(erreur).toBeInstanceOf(XiboError);
  });

  it("coupure au milieu du corps d'une page de liste : erreur typée XiboError", async () => {
    banc.mock.control({ type: "http", path: "/api/display", truncateBody: true, afterHandler: true, times: 1 });
    const erreur = await erreurDe(banc.nouveauClient().listDisplays());
    expect(erreur).toBeInstanceOf(XiboError);
  });
});

describe("QA erreurs Xibo : types et messages lisibles", () => {
  const corpsXibo = (code: number, message: string, property?: string) =>
    JSON.stringify({ error: { message, code, data: property ? { property } : [] } });

  it("400 avec message de validation : XiboValidationError avec message et champ", async () => {
    banc.mock.control({
      type: "http",
      path: "/api/displaygroup",
      method: "POST",
      status: 400,
      body: corpsXibo(400, "Please enter a display group name", "displayGroup"),
      contentType: "application/json",
      times: 1,
    });
    const erreur = await erreurDe(banc.client.createDisplayGroup({ displayGroup: "x" }));
    expect(erreur).toBeInstanceOf(XiboValidationError);
    expect(erreur.status).toBe(400);
    expect(erreur.property).toBe("displayGroup");
    expect(erreur.xiboMessage).toBe("Please enter a display group name");
    expect(erreur.message).toContain("POST /displaygroup");
    expect(erreur.message).toContain("Please enter a display group name");
  });

  it("404 : XiboNotFoundError ; 409 : XiboConflictError ; 422 : XiboValidationError — sans nouvelle tentative", async () => {
    const client = banc.nouveauClient({ retries: 3 });
    for (const [status, Classe] of [
      [404, XiboNotFoundError],
      [409, XiboConflictError],
      [422, XiboValidationError],
    ] as const) {
      banc.mock.reset();
      banc.mock.control({ type: "http", path: "/api/about", status, times: 5 });
      const erreur = await erreurDe(client.getAbout());
      expect(erreur).toBeInstanceOf(Classe);
      expect(erreur.status).toBe(status);
      expect(erreur.message.length).toBeGreaterThan(10);
      expect(banc.calls("/api/about")).toBe(1);
    }
  });

  it("500 avec corps HTML : XiboUnavailableError lisible, sans HTML dans le message", async () => {
    banc.mock.control({
      type: "http",
      path: "/api/about",
      status: 500,
      body: "<!DOCTYPE html><html><body><h1>Whoops, looks like something went wrong.</h1></body></html>",
    });
    const erreur = await erreurDe(banc.nouveauClient({ retries: 1 }).getAbout());
    expect(erreur).toBeInstanceOf(XiboUnavailableError);
    expect(erreur.status).toBe(500);
    expect(erreur.message).not.toContain("<");
    expect(erreur.message).toMatch(/2 essai/);
    expect(erreur.xiboMessage).toBeUndefined();
  });

  it("503 avec message JSON : le message de Xibo est conservé", async () => {
    banc.mock.control({ type: "http", path: "/api/about", status: 503, body: JSON.stringify({ message: "Maintenance en cours" }), contentType: "application/json" });
    const erreur = await erreurDe(banc.client.getAbout());
    expect(erreur).toBeInstanceOf(XiboUnavailableError);
    expect(erreur.xiboMessage).toBe("Maintenance en cours");
  });

  it("code inattendu (429) : XiboUnexpectedResponseError avec le code", async () => {
    banc.mock.control({ type: "http", path: "/api/about", status: 429, body: "", contentType: "text/plain" });
    const erreur = await erreurDe(banc.client.getAbout());
    expect(erreur).toBeInstanceOf(XiboUnexpectedResponseError);
    expect(erreur.status).toBe(429);
    expect(erreur.message).toContain("429");
  });

  it("200 avec une page HTML au lieu du JSON (proxy, page de connexion) : XiboUnexpectedResponseError", async () => {
    banc.mock.control({ type: "http", path: "/api/display", body: "<html><body>Login</body></html>", times: 1 });
    await expect(banc.client.listDisplays()).rejects.toBeInstanceOf(XiboUnexpectedResponseError);
  });

  it("204 sans corps sur une action (collectNow) : succès", async () => {
    banc.mock.control({ type: "http", path: "/api/displaygroup/1/action/collectNow", status: 204, body: "", times: 1 });
    await expect(banc.client.collectNow(1)).resolves.toBeUndefined();
  });

  it.each([
    ["createDisplayGroup", "/api/displaygroup", (c: XiboClient) => c.createDisplayGroup({ displayGroup: "Vide" })],
    ["createFolder", "/api/folders", (c: XiboClient) => c.createFolder({ text: "Vide" })],
    ["createPlaylist", "/api/playlist", (c: XiboClient) => c.createPlaylist({ name: "Vide" })],
    ["getAbout", "/api/about", (c: XiboClient) => c.getAbout()],
  ])("réponse 200 vide là où Xibo doit renvoyer un objet (%s) : erreur typée, pas de faux succès", async (_nom, chemin, appel) => {
    banc.mock.control({ type: "http", path: chemin, body: "", contentType: "application/json", times: 1 });
    const erreur = await erreurDe(appel(banc.client));
    expect(erreur).toBeInstanceOf(XiboUnexpectedResponseError);
  });

  it("réponse 200 vide à la création d'un événement planifié : erreur typée, pas de faux « c'est planifié »", async () => {
    banc.mock.control({ type: "http", path: "/api/schedule", method: "POST", body: "", contentType: "application/json", times: 1 });
    const erreur = await erreurDe(
      banc.client.createScheduleEvent({ eventTypeId: 1, campaignId: 1, displayGroupIds: [1], isPriority: 0, fromDt: "2026-05-01 10:00:00", toDt: "2026-05-01 12:00:00" }),
    );
    expect(erreur).toBeInstanceOf(XiboUnexpectedResponseError);
  });
});

describe("QA secrets : aucune erreur ne contient le secret ni le token", () => {
  it("toutes les branches d'erreur : message, pile, cause, JSON.stringify et inspect sont propres", async () => {
    const tokens: string[] = [];
    const espion: typeof fetch = async (input, init) => {
      const reponse = await fetch(input, init);
      if (String(input).endsWith("/authorize/access_token") && reponse.ok) {
        const corps = (await reponse.clone().json().catch(() => ({}))) as { access_token?: unknown };
        if (typeof corps.access_token === "string" && corps.access_token.length > 0) tokens.push(corps.access_token);
      }
      return reponse;
    };
    /** fetch qui répond une erreur dont le corps reprend le secret et le token reçus. */
    const echo =
      (status: number, avecToken = true): typeof fetch =>
      async (input, init) => {
        const url = String(input);
        if (url.endsWith("/authorize/access_token")) return espion(input, init);
        const auth = String((init?.headers as Record<string, string>).Authorization ?? "");
        const tok = auth.replace("Bearer ", "");
        const message = `Stack: client_secret=${SECRET_DE_TEST} ${avecToken ? `Authorization: Bearer ${tok}` : ""}`;
        return new Response(JSON.stringify({ error: { message, code: status, data: { property: "x" } } }), {
          status,
          headers: { "Content-Type": "application/json" },
        });
      };
    const echoToken: typeof fetch = async (input, init) => {
      if (String(input).endsWith("/authorize/access_token")) {
        return new Response(JSON.stringify({ error: { message: `Fatal error: authorize(${SECRET_DE_TEST})` } }), {
          status: 500,
          headers: { "Content-Type": "application/json" },
        });
      }
      return fetch(input, init);
    };

    const erreurs: unknown[] = [];
    const essayer = async (f: () => Promise<unknown>) => {
      try {
        await f();
        erreurs.push(new Error("aucune erreur levée"));
      } catch (e) {
        erreurs.push(e);
      }
    };
    const client = (surcharge: Parameters<Banc["nouveauClient"]>[0] = {}) => banc.nouveauClient({ fetch: espion, ...surcharge });

    // Configuration
    await essayer(async () => readXiboConfigFromEnv({ XIBO_URL: "ftp://x", XIBO_CLIENT_ID: "a", XIBO_CLIENT_SECRET: SECRET_DE_TEST }));
    // Token : identifiants refusés, 500 qui recrache le secret, réponses illisibles
    await essayer(() => client({ clientSecret: `${SECRET_DE_TEST}-faux` }).getAbout());
    await essayer(() => client({ fetch: echoToken }).getAbout());
    banc.mock.control({ type: "http", path: TOKEN_PATH, body: "<html>oups</html>", times: 1 });
    await essayer(() => client().getAbout());
    banc.mock.control({ type: "http", path: TOKEN_PATH, body: "{}", contentType: "application/json", times: 1 });
    await essayer(() => client().getAbout());
    // Requête : chaque code d'erreur, avec un corps qui recrache secret et token
    for (const status of [400, 401, 403, 404, 409, 422, 418, 500, 503]) {
      await essayer(() => client({ fetch: echo(status) }).getAbout());
    }
    // Réseau, délai, corps tronqué, réponse illisible
    await essayer(() => banc.nouveauClient({ url: "http://127.0.0.1:1", fetch: undefined }).getAbout());
    banc.mock.control({ type: "http", path: "/api/clock", delayMs: 300, times: 1 });
    await essayer(() => client({ timeoutMs: 100 }).getClock());
    banc.mock.control({ type: "http", path: "/api/clock", body: "<html/>", times: 1 });
    await essayer(() => client().getClock());
    banc.mock.control({ type: "http", path: "/api/clock", truncateBody: true, afterHandler: true, times: 1 });
    await essayer(() => client().getClock());
    // Validation locale, envoi de fichier refusé
    await essayer(() => client().createScheduleEvent({ eventTypeId: 1, campaignId: 1, displayGroupIds: [1], isPriority: 0, fromDt: "demain" }));
    await essayer(() => client().uploadMedia({ file: new Blob(["x"]), fileName: "virus.exe" }));

    expect(tokens.length).toBeGreaterThan(0);
    expect(erreurs.length).toBe(20);
    for (const e of erreurs) {
      const err = e as Error & { cause?: unknown };
      const textes = [err.message, String(err.stack), JSON.stringify(err), inspect(err, { depth: 5 }), inspect(err.cause, { depth: 5 })];
      for (const t of textes) {
        expect(t).not.toContain(SECRET_DE_TEST);
        for (const token of tokens) expect(t).not.toContain(token);
      }
    }
  });
});
