// Couche HTTP contre le Xibo simulé : token (cache, expiration, concurrence,
// 401), nouvelles tentatives (5xx, réseau, délai), erreurs typées sans secret.
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  XiboAuthError,
  XiboError,
  XiboNotFoundError,
  XiboTimeoutError,
  XiboUnavailableError,
  XiboValidationError,
} from "./errors";
import { createXiboClient } from "./index";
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

describe("token OAuth2 client_credentials", () => {
  it("demande un token puis le réutilise", async () => {
    const client = banc.nouveauClient();
    await client.getAbout();
    await client.getClock();
    await client.listDisplays();
    expect(banc.tokenCalls()).toBe(1);
  });

  it("envoie la demande de token en formulaire avec grant_type=client_credentials", async () => {
    await banc.nouveauClient().getAbout();
    const demande = banc.mock.requests().find((r) => r.path === "/api/authorize/access_token");
    expect(demande?.contentType).toMatch(/^application\/x-www-form-urlencoded/);
    expect(demande?.formParams.sort()).toEqual(["client_id", "client_secret", "grant_type"]);
  });

  it("renouvelle le token 60 s avant son expiration", async () => {
    let maintenant = 1_000_000;
    const client = banc.nouveauClient({ now: () => maintenant });
    await client.getAbout();
    maintenant += (3600 - 61) * 1000; // encore valide (marge de 60 s non atteinte)
    await client.getAbout();
    expect(banc.tokenCalls()).toBe(1);
    maintenant += 2000; // dans la marge de 60 s : on renouvelle
    await client.getAbout();
    expect(banc.tokenCalls()).toBe(2);
  });

  it("une seule demande de token pour N requêtes simultanées", async () => {
    const client = banc.nouveauClient();
    const resultats = await Promise.all(Array.from({ length: 10 }, () => client.getAbout()));
    expect(resultats.every((r) => r.version === "4.0.13")).toBe(true);
    expect(banc.tokenCalls()).toBe(1);
  });

  it("sur 401 (token expiré côté Xibo) : renouvelle puis réussit", async () => {
    const client = banc.nouveauClient();
    await client.getAbout();
    banc.mock.control({ type: "expireTokens" });
    await expect(client.listDisplays()).resolves.toHaveLength(3);
    expect(banc.tokenCalls()).toBe(2);
    expect(banc.calls("/api/display")).toBe(2);
  });

  it("401 persistant : une seule nouvelle tentative puis XiboAuthError", async () => {
    banc.mock.control({ type: "http", path: "/api/about", status: 401 });
    const erreur = await banc.nouveauClient().getAbout().catch((e: unknown) => e);
    expect(erreur).toBeInstanceOf(XiboAuthError);
    expect(banc.calls("/api/about")).toBe(2);
    expect(banc.tokenCalls()).toBe(2);
  });

  it("identifiants refusés → XiboAuthError lisible, sans le secret", async () => {
    const client = banc.nouveauClient({ clientSecret: "mauvais-secret-a-ne-pas-montrer" });
    const erreur = (await client.getAbout().catch((e: unknown) => e)) as XiboAuthError;
    expect(erreur).toBeInstanceOf(XiboAuthError);
    expect(erreur.message).toMatch(/identifiants/);
    expect(erreur.message).not.toContain("mauvais-secret-a-ne-pas-montrer");
    expect(banc.tokenCalls()).toBe(1);
  });
});

describe("nouvelles tentatives et délais", () => {
  it("5xx puis succès : réessaie avec backoff", async () => {
    banc.mock.control({ type: "http", path: "/api/about", status: 503, times: 2 });
    const client = banc.nouveauClient({ retries: 2, retryBaseDelayMs: 20 });
    const debut = Date.now();
    await expect(client.getAbout()).resolves.toMatchObject({ version: "4.0.13" });
    expect(Date.now() - debut).toBeGreaterThanOrEqual(55); // 20 + 40 ms d'attente
    expect(banc.calls("/api/about")).toBe(3);
  });

  it("5xx persistant : XiboUnavailableError après toutes les tentatives", async () => {
    banc.mock.control({ type: "http", path: "/api/about", status: 500 });
    const erreur = (await banc
      .nouveauClient({ retries: 2 })
      .getAbout()
      .catch((e: unknown) => e)) as XiboUnavailableError;
    expect(erreur).toBeInstanceOf(XiboUnavailableError);
    expect(erreur.status).toBe(500);
    expect(erreur.message).toMatch(/3 essai/);
    expect(banc.calls("/api/about")).toBe(3);
  });

  it("4xx : aucune nouvelle tentative", async () => {
    banc.mock.control({ type: "http", path: "/api/about", status: 422 });
    const client = banc.nouveauClient({ retries: 3 });
    await expect(client.getAbout()).rejects.toBeInstanceOf(XiboValidationError);
    expect(banc.calls("/api/about")).toBe(1);
    await expect(client.getDisplayStatus(999)).rejects.toBeInstanceOf(XiboNotFoundError);
    expect(banc.calls("/api/display/status/999")).toBe(1);
  });

  it("coupure réseau puis succès", async () => {
    banc.mock.control({ type: "http", path: "/api/about", network: true, times: 1 });
    await expect(banc.nouveauClient({ retries: 1 }).getAbout()).resolves.toMatchObject({ version: "4.0.13" });
  });

  it("Xibo injoignable : XiboUnavailableError", async () => {
    const client = createXiboClient({ url: "http://127.0.0.1:1", clientId: "exemple", clientSecret: SECRET_DE_TEST, retries: 1, retryBaseDelayMs: 0 });
    const erreur = (await client.getAbout().catch((e: unknown) => e)) as XiboError;
    expect(erreur).toBeInstanceOf(XiboUnavailableError);
    expect(erreur.message).toMatch(/Impossible de joindre Xibo/);
  });

  it("délai dépassé : XiboTimeoutError, puis succès si la tentative suivante répond", async () => {
    banc.mock.control({ type: "http", path: "/api/about", delayMs: 400, times: 1 });
    await expect(banc.nouveauClient({ timeoutMs: 100 }).getAbout()).rejects.toBeInstanceOf(XiboTimeoutError);

    banc.mock.control({ type: "http", path: "/api/about", delayMs: 400, times: 1 });
    await expect(banc.nouveauClient({ timeoutMs: 100, retries: 1 }).getAbout()).resolves.toMatchObject({
      version: "4.0.13",
    });
  });
});

describe("pagination start/length", () => {
  it("récupère toutes les pages", async () => {
    const client = banc.nouveauClient({ pageSize: 2 });
    const ecrans = await client.listDisplays();
    expect(ecrans.map((d) => d.displayId)).toEqual([1, 2, 3]);
    expect(banc.calls("/api/display")).toBe(2);
  });

  it("s'arrête grâce au total annoncé quand la dernière page est pleine", async () => {
    const client = banc.nouveauClient({ pageSize: 3 });
    expect(await client.listDisplays()).toHaveLength(3);
    expect(banc.calls("/api/display")).toBe(1);
  });
});

describe("messages d'erreur sans secret ni token", () => {
  it("nettoie le secret et le token même si Xibo les renvoie dans son message", async () => {
    let tokenVu = "";
    const fetchEspion: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url.endsWith("/api/about")) {
        tokenVu = String((init?.headers as Record<string, string>).Authorization).replace("Bearer ", "");
        return new Response(
          JSON.stringify({ error: { message: `erreur interne secret=${SECRET_DE_TEST} token=${tokenVu}`, code: 500 } }),
          { status: 500, headers: { "Content-Type": "application/json" } },
        );
      }
      return fetch(input, init);
    };
    const erreur = (await banc
      .nouveauClient({ fetch: fetchEspion })
      .getAbout()
      .catch((e: unknown) => e)) as XiboError;
    expect(erreur).toBeInstanceOf(XiboUnavailableError);
    expect(tokenVu.length).toBeGreaterThan(10);
    for (const texte of [erreur.message, String(erreur.stack), erreur.xiboMessage ?? "", JSON.stringify(erreur)]) {
      expect(texte).not.toContain(SECRET_DE_TEST);
      expect(texte).not.toContain(tokenVu);
    }
    expect(erreur.xiboMessage).toContain("***");
  });

  it("aucune erreur des scénarios de panne ne contient le secret ou le token", async () => {
    const tokens: string[] = [];
    const fetchEspion: typeof fetch = async (input, init) => {
      const reponse = await fetch(input, init);
      if (String(input).endsWith("/authorize/access_token") && reponse.ok) {
        const corps = (await reponse.clone().json()) as { access_token: string };
        tokens.push(corps.access_token);
      }
      return reponse;
    };
    const client = banc.nouveauClient({ fetch: fetchEspion, timeoutMs: 100 });
    const erreurs: unknown[] = [];
    const essayer = async (f: () => Promise<unknown>) => {
      try {
        await f();
      } catch (e) {
        erreurs.push(e);
      }
    };
    banc.mock.control({ type: "http", path: "/api/about", status: 500, times: 1 });
    await essayer(() => client.getAbout());
    banc.mock.control({ type: "http", path: "/api/about", status: 401 });
    await essayer(() => client.getAbout());
    banc.mock.clearFaults();
    banc.mock.control({ type: "http", path: "/api/clock", delayMs: 300, times: 1 });
    await essayer(() => client.getClock());
    await essayer(() => client.getDisplayStatus(404));
    await essayer(() => client.createDisplayGroup({ displayGroup: "" }));
    await essayer(() => banc.nouveauClient({ clientSecret: `${SECRET_DE_TEST}-faux` }).getAbout());

    expect(erreurs).toHaveLength(6);
    expect(tokens.length).toBeGreaterThan(0);
    for (const e of erreurs) {
      expect(e).toBeInstanceOf(XiboError);
      const textes = [(e as Error).message, String((e as Error).stack), JSON.stringify(e)];
      for (const t of textes) {
        expect(t).not.toContain(SECRET_DE_TEST);
        for (const token of tokens) expect(t).not.toContain(token);
      }
    }
  });
});

describe("garde-fous", () => {
  it("refuse un envoi multipart hors POST", async () => {
    await expect(
      banc.client.http.request("PUT", "/library/{mediaId}", {
        path: { mediaId: 1 },
        multipart: { params: {}, files: {} },
      }),
    ).rejects.toThrow(/multipart/);
  });

  it("refuse une route dont un segment {…} n'est pas fourni", async () => {
    await expect(banc.client.http.request("GET", "/display/status/{id}")).rejects.toThrow(/« id » manquant/);
  });
});
