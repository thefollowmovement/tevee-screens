// Couche HTTP contre le Xibo simulé : token (cache, expiration, concurrence,
// 401), nouvelles tentatives (5xx, réseau, délai), erreurs typées sans secret.
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { inspect } from "node:util";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  XiboAuthError,
  XiboError,
  XiboNotFoundError,
  XiboRedirectError,
  XiboTimeoutError,
  XiboUnavailableError,
  XiboValidationError,
} from "./errors";
import { XiboHttp } from "./http";
import { createXiboClient } from "./index";
import { demarrerBanc, imageDeTest, portFerme, SECRET_DE_TEST, urlLocale, type Banc } from "./test-utils";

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
  const http = () => new XiboHttp({ url: banc.mock.url, clientId: "exemple", clientSecret: SECRET_DE_TEST, retries: 0 });

  it("refuse un envoi multipart hors POST", async () => {
    await expect(
      http().request("PUT", "/library/{mediaId}", {
        path: { mediaId: 1 },
        multipart: { params: {}, files: {} },
      }),
    ).rejects.toThrow(/multipart/);
  });

  it("refuse une route dont un segment {…} n'est pas fourni", async () => {
    await expect(http().request("GET", "/display/status/{id}")).rejects.toThrow(/« id » manquant/);
  });
});

describe("décision 1 : nouvelles tentatives selon la méthode", () => {
  async function erreurDe(promesse: Promise<unknown>): Promise<XiboError> {
    try {
      await promesse;
    } catch (e) {
      return e as XiboError;
    }
    throw new Error("Une erreur était attendue");
  }

  it("POST dont le délai dépasse le timeout : 1 seule requête reçue, erreur incertaine", async () => {
    banc.mock.control({ type: "http", path: "/api/folders", method: "POST", delayMs: 300, times: 1 });
    const erreur = await erreurDe(banc.nouveauClient({ retries: 2, timeoutMs: 100 }).createFolder({ text: "Lent" }));
    expect(erreur).toBeInstanceOf(XiboTimeoutError);
    expect(erreur.resultatIncertain).toBe(true);
    expect(erreur.message).toBe(
      "Xibo n'a pas répondu à temps pour POST /folders ; l'opération a peut-être été faite, vérifier avant de recommencer.",
    );
    expect(banc.calls("/api/folders", "POST")).toBe(1);
  });

  it("POST en 500 : 1 seule requête, erreur incertaine ; DELETE en 500 : idem", async () => {
    banc.mock.control({ type: "http", path: "/api/folders", method: "POST", status: 500 });
    const erreur = await erreurDe(banc.nouveauClient({ retries: 2 }).createFolder({ text: "X" }));
    expect(erreur).toBeInstanceOf(XiboUnavailableError);
    expect(erreur.resultatIncertain).toBe(true);
    expect(banc.calls("/api/folders", "POST")).toBe(1);

    banc.mock.control({ type: "http", path: "/api/schedule/5", method: "DELETE", status: 503 });
    const suppression = await erreurDe(banc.nouveauClient({ retries: 2 }).deleteScheduleEvent(5));
    expect(suppression.resultatIncertain).toBe(true);
    expect(banc.calls("/api/schedule/5", "DELETE")).toBe(1);
  });

  it("POST vers un port fermé (connexion refusée, requête jamais partie) : bien retenté", async () => {
    const port = await portFerme();
    const client = createXiboClient({
      url: urlLocale(port),
      clientId: "exemple",
      clientSecret: SECRET_DE_TEST,
      retries: 2,
      retryBaseDelayMs: 0,
    });
    // Le token lui-même échoue (même port) : 3 essais, erreur non incertaine.
    const erreur = await erreurDe(client.createFolder({ text: "X" }));
    expect(erreur).toBeInstanceOf(XiboUnavailableError);
    expect(erreur.resultatIncertain).toBe(false);
    expect(erreur.message).toMatch(/ECONNREFUSED/);

    // Token obtenu sur le mock, puis POST vers le port fermé : retenté, puis réussi sur le mock.
    let tentativesPost = 0;
    const fetchPremierPostRefuse: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url.endsWith("/api/folders") && tentativesPost++ === 0) return fetch(url.replace(/:\d+\//, `:${port}/`), init);
      return fetch(input, init);
    };
    const dossier = await banc.nouveauClient({ retries: 1, fetch: fetchPremierPostRefuse }).createFolder({ text: "Retenté" });
    expect(dossier.text).toBe("Retenté");
    expect(tentativesPost).toBe(2);
    expect(banc.calls("/api/folders", "POST")).toBe(1);
  });

  it("GET après un délai dépassé : retenté", async () => {
    banc.mock.control({ type: "http", path: "/api/display", delayMs: 300, times: 1 });
    expect(await banc.nouveauClient({ retries: 1, timeoutMs: 100 }).listDisplays()).toHaveLength(3);
    expect(banc.calls("/api/display")).toBe(2);
  });

  it("PUT : retenté sur 5xx ; publishLayout (idempotent: false) : jamais retenté", async () => {
    const client = banc.nouveauClient({ retries: 2 });
    banc.mock.control({ type: "http", path: "/api/display/requestscreenshot/1", status: 502, times: 1 });
    // T18 : réponse réelle `[]` (plus l'écran) → succès sans valeur.
    await expect(client.requestScreenshot(1)).resolves.toBeUndefined();
    expect(banc.calls("/api/display/requestscreenshot/1")).toBe(2);

    const playlist = await client.createPlaylist({ name: "P" });
    const layout = await client.createFullscreenLayout({ id: playlist.playlistId, type: "playlist" });
    banc.mock.control({ type: "http", path: `/api/layout/publish/${layout.layoutId}`, status: 500, afterHandler: true, times: 1 });
    const erreur = await erreurDe(client.publishLayout(layout.layoutId));
    expect(erreur.resultatIncertain).toBe(true);
    expect(banc.calls(`/api/layout/publish/${layout.layoutId}`)).toBe(1);
  });

  it("coupure au milieu de la réponse d'un POST : erreur typée incertaine, pas de nouvel essai", async () => {
    banc.mock.control({ type: "http", path: "/api/folders", method: "POST", truncateBody: true, afterHandler: true, times: 1 });
    const erreur = await erreurDe(banc.nouveauClient({ retries: 2 }).createFolder({ text: "Coupé" }));
    expect(erreur).toBeInstanceOf(XiboUnavailableError);
    expect(erreur.resultatIncertain).toBe(true);
    expect(banc.calls("/api/folders", "POST")).toBe(1);
  });

  it("coupure au milieu de la réponse d'un GET : retentée avec succès", async () => {
    banc.mock.control({ type: "http", path: "/api/about", truncateBody: true, afterHandler: true, times: 1 });
    await expect(banc.nouveauClient({ retries: 1 }).getAbout()).resolves.toMatchObject({ version: "4.0.13" });
  });
});

describe("délais par appel", () => {
  it("uploadMedia utilise uploadTimeoutMs, pas timeoutMs", async () => {
    banc.mock.control({ type: "http", path: "/api/library", method: "POST", delayMs: 250, times: 1 });
    const media = await banc.nouveauClient({ timeoutMs: 100, uploadTimeoutMs: 2000 }).uploadMedia({ file: imageDeTest(), fileName: "lent.png" });
    expect(media.mediaId).toBeGreaterThan(0);

    banc.mock.control({ type: "http", path: "/api/library", method: "POST", delayMs: 250, times: 1 });
    await expect(
      banc.nouveauClient({ timeoutMs: 5000, uploadTimeoutMs: 100 }).uploadMedia({ file: imageDeTest(), fileName: "trop-lent.png" }),
    ).rejects.toBeInstanceOf(XiboTimeoutError);
  });

  it("option timeoutMs d'un appel", async () => {
    const http = new XiboHttp({ url: banc.mock.url, clientId: "exemple", clientSecret: SECRET_DE_TEST, retries: 0, timeoutMs: 5000 });
    banc.mock.control({ type: "http", path: "/api/clock", delayMs: 250, times: 1 });
    await expect(http.request("GET", "/clock", { timeoutMs: 100 })).rejects.toBeInstanceOf(XiboTimeoutError);
  });
});

describe("marge du token plafonnée", () => {
  it("token de 30 s : marge de 15 s (et non 60 s), donc mis en cache", async () => {
    let maintenant = 1_000_000;
    let demandes = 0;
    const fetchTokenCourt: typeof fetch = async (input, init) => {
      if (String(input).endsWith("/authorize/access_token")) {
        demandes++;
        const corps = (await (await fetch(input, init)).json()) as Record<string, unknown>;
        return Response.json({ ...corps, expires_in: 30 });
      }
      return fetch(input, init);
    };
    const client = banc.nouveauClient({ fetch: fetchTokenCourt, now: () => maintenant });
    await client.getAbout();
    maintenant += 14_000;
    await client.getAbout();
    expect(demandes).toBe(1);
    maintenant += 2_000; // 16 s : dans les 15 dernières secondes
    await client.getAbout();
    expect(demandes).toBe(2);
  });
});

describe("secret et token hors de portée", () => {
  it("inspect et JSON.stringify du client ne montrent ni le secret ni le token", async () => {
    let token = "";
    const espion: typeof fetch = async (input, init) => {
      const reponse = await fetch(input, init);
      if (String(input).endsWith("/authorize/access_token")) token = ((await reponse.clone().json()) as { access_token: string }).access_token;
      return reponse;
    };
    const client = banc.nouveauClient({ fetch: espion });
    await client.getAbout();
    expect(token.length).toBeGreaterThan(10);
    for (const texte of [inspect(client, { depth: 10, showHidden: true }), JSON.stringify(client)]) {
      expect(texte).not.toContain(SECRET_DE_TEST);
      expect(texte).not.toContain(token);
    }
    expect("http" in client).toBe(false);
  });

  it("masque aussi un secret court", async () => {
    const fetchEcho: typeof fetch = async (input) => {
      if (String(input).endsWith("/authorize/access_token")) return Response.json({ access_token: "jeton-court-qa", expires_in: 3600 });
      return Response.json({ error: { message: "mot de passe k9 refusé (jeton-court-qa)" } }, { status: 422 });
    };
    const erreur = (await createXiboClient({ url: "http://localhost:4010", clientId: "a", clientSecret: "k9", fetch: fetchEcho })
      .getAbout()
      .catch((e: unknown) => e)) as XiboError;
    expect(erreur.xiboMessage).toBe("mot de passe *** refusé (***)");
  });

  it("l'erreur d'un fichier refusé (files[0].error) est nettoyée", async () => {
    banc.mock.control({
      type: "http",
      path: "/api/library",
      method: "POST",
      body: JSON.stringify({ files: [{ name: "a.png", error: `quota dépassé ${SECRET_DE_TEST}` }] }),
      contentType: "application/json",
      times: 1,
    });
    const erreur = (await banc.client.uploadMedia({ file: imageDeTest(), fileName: "a.png" }).catch((e: unknown) => e)) as XiboError;
    expect(erreur).toBeInstanceOf(XiboValidationError);
    expect(erreur.message).not.toContain(SECRET_DE_TEST);
    expect(erreur.xiboMessage).toBe("quota dépassé ***");
  });
});

describe("redirections (3xx)", () => {
  async function serveurQuiRedirige(redirigerAussiLeToken: boolean) {
    let requetes = 0;
    const serveur = createServer((req, res) => {
      requetes++;
      if (req.url?.endsWith("/authorize/access_token") && !redirigerAussiLeToken) {
        res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ access_token: "t-qa", expires_in: 3600 }));
        return;
      }
      res.writeHead(301, { Location: "http://localhost:9/ailleurs" }).end();
    });
    await new Promise<void>((resolve) => serveur.listen(0, "127.0.0.1", resolve));
    const { port } = serveur.address() as AddressInfo;
    return { url: urlLocale(port), requetes: () => requetes, fermer: () => new Promise((r) => serveur.close(r)) };
  }

  it("301 sur la demande de token : XiboRedirectError claire, sans nouvel essai ni suivi", async () => {
    const s = await serveurQuiRedirige(true);
    try {
      const erreur = (await createXiboClient({ url: s.url, clientId: "a", clientSecret: SECRET_DE_TEST, retries: 2 })
        .getAbout()
        .catch((e: unknown) => e)) as XiboError;
      expect(erreur).toBeInstanceOf(XiboRedirectError);
      expect(erreur.message).toMatch(/Xibo redirige vers une autre adresse \(code 301\).*corrigez XIBO_URL/);
      expect(s.requetes()).toBe(1);
    } finally {
      await s.fermer();
    }
  });

  it("301 sur un appel de l'API : XiboRedirectError, sans nouvel essai", async () => {
    const s = await serveurQuiRedirige(false);
    try {
      const erreur = (await createXiboClient({ url: s.url, clientId: "a", clientSecret: SECRET_DE_TEST, retries: 2 })
        .listDisplays()
        .catch((e: unknown) => e)) as XiboError;
      expect(erreur).toBeInstanceOf(XiboRedirectError);
      expect(erreur.status).toBe(301);
      expect(s.requetes()).toBe(2); // token + 1 appel
    } finally {
      await s.fermer();
    }
  });
});
