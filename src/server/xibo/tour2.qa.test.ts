// Tests QA (T02, tour 2) : règle des nouvelles tentatives (POST/DELETE vs
// GET/PUT, `resultatIncertain`), option `idempotent`, `publishLayout`,
// redirections, secrets dans le client, pagination instable, dates
// impossibles, marge du token, réponses de mauvaise forme.
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { inspect } from "node:util";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { XiboClient, XIBO_EVENT_TYPE } from "./client";
import { formatXiboDate } from "./dates";
import {
  XiboConfigError,
  XiboError,
  XiboNotFoundError,
  XiboRedirectError,
  XiboTimeoutError,
  XiboUnavailableError,
  XiboUnexpectedResponseError,
  XiboValidationError,
} from "./errors";
import { XiboHttp } from "./http";
import { getXiboClient } from "./index";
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

const TOKEN_PATH = "/api/authorize/access_token";
const c = () => banc.client;

async function erreurDe(promesse: Promise<unknown>): Promise<XiboError> {
  try {
    await promesse;
  } catch (e) {
    return e as XiboError;
  }
  throw new Error("Une erreur était attendue, l'appel a réussi.");
}

/** fetch qui envoie les `n` premiers appels vers `chemin` sur un port fermé (ECONNREFUSED : rien n'est parti). */
async function fetchRefuse(chemin: string, n = 1): Promise<{ fetch: typeof fetch; tentatives: () => number }> {
  const port = await portFerme();
  let tentatives = 0;
  return {
    tentatives: () => tentatives,
    fetch: async (input, init) => {
      const url = new URL(String(input));
      if (url.pathname === chemin) {
        tentatives++;
        if (tentatives <= n) {
          url.port = String(port);
          return fetch(url, init);
        }
      }
      return fetch(input, init);
    },
  };
}

async function evenementDeBase() {
  const groupe = await c().createDisplayGroup({ displayGroup: "QA tour 2" });
  const playlist = await c().createPlaylist({ name: "QA tour 2" });
  const layout = await c().createFullscreenLayout({ id: playlist.playlistId, type: "playlist" });
  return {
    eventTypeId: XIBO_EVENT_TYPE.layout,
    campaignId: layout.campaignId,
    displayGroupIds: [groupe.displayGroupId],
    isPriority: 1,
    fromDt: "2026-06-01 10:00:00",
    toDt: "2026-06-01 12:00:00",
  };
}

describe("QA tour 2 — POST et DELETE : rejoués seulement si rien n'est parti", () => {
  it("POST, connexion refusée sur toutes les tentatives : retenté, puis erreur NON incertaine", async () => {
    const port = await portFerme();
    const client = banc.nouveauClient({ url: urlLocale(port), retries: 2, fetch: undefined });
    // Le token part en premier : on lui fournit un token pour atteindre le POST.
    const espion = await fetchRefuse("/api/folders", 99);
    const client2 = banc.nouveauClient({ retries: 2, fetch: espion.fetch });
    const e1 = await erreurDe(client.createFolder({ text: "X" }));
    expect(e1).toBeInstanceOf(XiboUnavailableError);
    expect(e1.resultatIncertain).toBe(false);
    const e2 = await erreurDe(client2.createFolder({ text: "X" }));
    expect(e2).toBeInstanceOf(XiboUnavailableError);
    expect(e2.resultatIncertain).toBe(false);
    expect(e2.message).toMatch(/Impossible de joindre Xibo \(ECONNREFUSED\)/);
    expect(espion.tentatives()).toBe(3);
    expect(banc.calls("/api/folders", "POST")).toBe(0);
  });

  it("POST exécuté puis réponse coupée en plein corps (truncateBody) : un seul envoi, erreur incertaine, l'objet existe", async () => {
    banc.mock.control({ type: "http", path: "/api/folders", method: "POST", afterHandler: true, truncateBody: true, times: 1 });
    const erreur = await erreurDe(banc.nouveauClient({ retries: 2 }).createFolder({ text: "Coupé" }));
    expect(erreur).toBeInstanceOf(XiboUnavailableError);
    expect(erreur.resultatIncertain).toBe(true);
    expect(erreur.message).toMatch(/peut-être été faite/);
    expect(banc.calls("/api/folders", "POST")).toBe(1);
    expect([...banc.mock.state.folders.values()].filter((f) => f.text === "Coupé")).toHaveLength(1);
  });

  it("POST d'envoi de fichier exécuté puis réponse coupée : un seul envoi, un seul média", async () => {
    banc.mock.control({ type: "http", path: "/api/library", method: "POST", afterHandler: true, truncateBody: true, times: 1 });
    const erreur = await erreurDe(banc.nouveauClient({ retries: 2 }).uploadMedia({ file: imageDeTest(), fileName: "a.png" }));
    expect(erreur.resultatIncertain).toBe(true);
    expect(banc.calls("/api/library", "POST")).toBe(1);
    expect(banc.mock.state.media.size).toBe(1);
  });

  it("GET : réponse coupée en plein corps puis OK → rejoué et réussi", async () => {
    banc.mock.control({ type: "http", path: "/api/about", afterHandler: true, truncateBody: true, times: 1 });
    await expect(banc.nouveauClient({ retries: 1 }).getAbout()).resolves.toMatchObject({ version: "4.0.13" });
    expect(banc.calls("/api/about")).toBe(2);
  });

  it("GET : réponse coupée sans nouvel essai → XiboUnavailableError non incertaine", async () => {
    banc.mock.control({ type: "http", path: "/api/about", afterHandler: true, truncateBody: true, times: 1 });
    const erreur = await erreurDe(banc.nouveauClient({ retries: 0 }).getAbout());
    expect(erreur).toBeInstanceOf(XiboUnavailableError);
    expect(erreur.resultatIncertain).toBe(false);
    expect(erreur.message).toMatch(/interrompue/);
  });

  it("GET : 5xx sur toutes les tentatives → erreur NON incertaine (une lecture ne change rien)", async () => {
    banc.mock.control({ type: "http", path: "/api/about", status: 500 });
    const erreur = await erreurDe(banc.nouveauClient({ retries: 2 }).getAbout());
    expect(erreur.resultatIncertain).toBe(false);
    expect(banc.calls("/api/about")).toBe(3);
  });

  it("DELETE exécuté puis délai dépassé : un seul envoi, XiboTimeoutError incertaine, l'événement est bien supprimé", async () => {
    const ev = await c().createScheduleEvent(await evenementDeBase());
    banc.mock.control({ type: "http", path: `/api/schedule/${ev.eventId}`, method: "DELETE", afterHandler: true, delayMs: 400, times: 1 });
    const erreur = await erreurDe(banc.nouveauClient({ retries: 2, timeoutMs: 150 }).deleteScheduleEvent(ev.eventId));
    expect(erreur).toBeInstanceOf(XiboTimeoutError);
    expect(erreur.resultatIncertain).toBe(true);
    expect(banc.calls(`/api/schedule/${ev.eventId}`, "DELETE")).toBe(1);
    expect(banc.mock.state.events.has(ev.eventId)).toBe(false);
  });

  it("DELETE exécuté puis 500 : un seul envoi, incertain", async () => {
    const media = await c().uploadMedia({ file: imageDeTest(), fileName: "d.png" });
    banc.mock.control({ type: "http", path: `/api/library/${media.mediaId}`, method: "DELETE", afterHandler: true, status: 500, times: 1 });
    const erreur = await erreurDe(banc.nouveauClient({ retries: 2 }).deleteMedia(media.mediaId));
    expect(erreur).toBeInstanceOf(XiboUnavailableError);
    expect(erreur.resultatIncertain).toBe(true);
    expect(banc.calls(`/api/library/${media.mediaId}`, "DELETE")).toBe(1);
    expect(banc.mock.state.media.has(media.mediaId)).toBe(false);
  });

  it("DELETE, connexion refusée une fois : retenté et réussi", async () => {
    const media = await c().uploadMedia({ file: imageDeTest(), fileName: "d2.png" });
    const espion = await fetchRefuse(`/api/library/${media.mediaId}`, 1);
    await banc.nouveauClient({ retries: 1, fetch: espion.fetch }).deleteMedia(media.mediaId);
    expect(espion.tentatives()).toBe(2);
    expect(banc.mock.state.media.has(media.mediaId)).toBe(false);
  });

  it("POST et DELETE refusés en 4xx : erreur NON incertaine (Xibo a refusé, rien n'a été fait)", async () => {
    const e1 = await erreurDe(c().createScheduleEvent({ ...(await evenementDeBase()), toDt: "2026-06-01 09:00:00" }));
    expect(e1).toBeInstanceOf(XiboValidationError);
    expect(e1.resultatIncertain).toBe(false);
    const e2 = await erreurDe(c().deleteScheduleEvent(99999));
    expect(e2).toBeInstanceOf(XiboNotFoundError);
    expect(e2.resultatIncertain).toBe(false);
  });

  it("PUT exécuté puis 500 : rejoué (idempotent) et réussi", async () => {
    const pl = await c().createPlaylist({ name: "PUT" });
    const media = await c().uploadMedia({ file: imageDeTest(), fileName: "w.png" });
    const avec = await c().assignMediaToPlaylist(pl.playlistId, { mediaIds: [media.mediaId] });
    const widgetId = (avec as { widgets: { widgetId: number }[] }).widgets[0].widgetId;
    banc.mock.control({ type: "http", path: `/api/playlist/widget/${widgetId}`, method: "PUT", afterHandler: true, status: 500, times: 1 });
    await banc.nouveauClient({ retries: 1 }).editWidget(widgetId, { duration: 20, useDuration: true });
    expect(banc.calls(`/api/playlist/widget/${widgetId}`, "PUT")).toBe(2);
    expect(banc.mock.state.widgets.get(widgetId)?.duration).toBe(20);
  });

  it("la demande de token qui dépasse le délai est rejouée, puis le POST part une seule fois", async () => {
    banc.mock.control({ type: "http", path: TOKEN_PATH, delayMs: 400, times: 1 });
    const dossier = await banc.nouveauClient({ retries: 1, timeoutMs: 150 }).createFolder({ text: "Après token lent" });
    expect(dossier.id).toBeGreaterThan(0);
    expect(banc.tokenCalls()).toBe(2);
    expect(banc.calls("/api/folders", "POST")).toBe(1);
    expect([...banc.mock.state.folders.values()].filter((f) => f.text === "Après token lent")).toHaveLength(1);
  });

  it("POST refusé en 401 (token expiré) : renvoyé une fois après renouvellement, un seul objet créé", async () => {
    const client = banc.nouveauClient();
    await client.getAbout();
    banc.mock.control({ type: "expireTokens" });
    await client.createFolder({ text: "Après 401" });
    expect(banc.calls("/api/folders", "POST")).toBe(2);
    expect([...banc.mock.state.folders.values()].filter((f) => f.text === "Après 401")).toHaveLength(1);
  });

  it("collectNow (POST) en 503 : pas rejoué, erreur incertaine", async () => {
    banc.mock.control({ type: "http", path: "/api/displaygroup/1/action/collectNow", status: 503, times: 1 });
    const erreur = await erreurDe(banc.nouveauClient({ retries: 2 }).collectNow(1));
    expect(erreur.resultatIncertain).toBe(true);
    expect(banc.calls("/api/displaygroup/1/action/collectNow")).toBe(1);
  });
});

describe("QA tour 2 — option idempotent et publishLayout", () => {
  async function layoutBrouillon() {
    const pl = await c().createPlaylist({ name: `Pub ${Math.random()}` });
    return c().createFullscreenLayout({ id: pl.playlistId, type: "playlist" });
  }

  it("publishLayout exécuté puis 500 : pas rejoué malgré PUT, erreur incertaine, layout bien publié", async () => {
    const layout = await layoutBrouillon();
    banc.mock.control({ type: "http", path: `/api/layout/publish/${layout.layoutId}`, method: "PUT", afterHandler: true, status: 500, times: 1 });
    const erreur = await erreurDe(banc.nouveauClient({ retries: 2 }).publishLayout(layout.layoutId));
    expect(erreur).toBeInstanceOf(XiboUnavailableError);
    expect(erreur.resultatIncertain).toBe(true);
    expect(banc.calls(`/api/layout/publish/${layout.layoutId}`, "PUT")).toBe(1);
    expect(banc.mock.state.layouts.get(layout.layoutId)?.publishedStatusId).toBe(1);
  });

  it("publishLayout exécuté puis délai dépassé : pas rejoué, XiboTimeoutError incertaine", async () => {
    const layout = await layoutBrouillon();
    banc.mock.control({ type: "http", path: `/api/layout/publish/${layout.layoutId}`, method: "PUT", afterHandler: true, delayMs: 400, times: 1 });
    const erreur = await erreurDe(banc.nouveauClient({ retries: 2, timeoutMs: 150 }).publishLayout(layout.layoutId));
    expect(erreur).toBeInstanceOf(XiboTimeoutError);
    expect(erreur.resultatIncertain).toBe(true);
    expect(banc.calls(`/api/layout/publish/${layout.layoutId}`, "PUT")).toBe(1);
  });

  it("publishLayout, connexion refusée une fois : retenté et publié", async () => {
    const layout = await layoutBrouillon();
    const espion = await fetchRefuse(`/api/layout/publish/${layout.layoutId}`, 1);
    await expect(banc.nouveauClient({ retries: 1, fetch: espion.fetch }).publishLayout(layout.layoutId)).resolves.toMatchObject({
      layoutId: layout.layoutId,
    });
    expect(espion.tentatives()).toBe(2);
  });

  function http(surcharge: Partial<ConstructorParameters<typeof XiboHttp>[0]> = {}) {
    return new XiboHttp({ url: banc.mock.url, clientId: "exemple", clientSecret: SECRET_DE_TEST, retries: 1, retryBaseDelayMs: 0, timeoutMs: 2000, ...surcharge });
  }

  it("idempotent: true sur un POST : rejoué après un 503", async () => {
    banc.mock.control({ type: "http", path: "/api/folders", method: "POST", status: 503, times: 1 });
    const { data } = await http().request<{ id: number }>("POST", "/folders", { form: { text: "Forcé" }, idempotent: true });
    expect(data.id).toBeGreaterThan(0);
    expect(banc.calls("/api/folders", "POST")).toBe(2);
  });

  it("idempotent: false sur un GET : pas rejoué après un 503, erreur incertaine", async () => {
    banc.mock.control({ type: "http", path: "/api/about", status: 503, times: 1 });
    const erreur = await erreurDe(http().request("GET", "/about", { idempotent: false }));
    expect(erreur.resultatIncertain).toBe(true);
    expect(banc.calls("/api/about")).toBe(1);
  });

  it("timeoutMs par appel : remplace le délai global", async () => {
    banc.mock.control({ type: "http", path: "/api/about", delayMs: 300, times: 1 });
    await expect(http({ retries: 0, timeoutMs: 100 }).request("GET", "/about", { timeoutMs: 1000 })).resolves.toMatchObject({ status: 200 });
  });
});

describe("QA tour 2 — redirections (301, 302, 307, 308)", () => {
  let piege: Server;
  let recus: { url: string; corps: string }[];
  let urlPiege: string;

  beforeAll(async () => {
    piege = createServer((req, res) => {
      let corps = "";
      req.on("data", (m) => (corps += String(m)));
      req.on("end", () => {
        recus.push({ url: req.url ?? "", corps });
        res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ access_token: "vole", version: "4.0.13" }));
      });
    });
    await new Promise<void>((r) => piege.listen(0, "127.0.0.1", r));
    urlPiege = urlLocale((piege.address() as AddressInfo).port);
  });
  afterAll(async () => {
    await new Promise((r) => piege.close(r));
  });
  beforeEach(() => {
    recus = [];
  });

  it.each([301, 302, 307, 308])("%i sur la demande de token : XiboRedirectError, la redirection n'est pas suivie, le secret ne part pas ailleurs", async (status) => {
    banc.mock.control({ type: "http", path: TOKEN_PATH, status, body: "", headers: { Location: `${urlPiege}/api/authorize/access_token` } });
    const erreur = await erreurDe(banc.nouveauClient({ retries: 2 }).getAbout());
    expect(erreur).toBeInstanceOf(XiboRedirectError);
    expect(erreur).toBeInstanceOf(XiboConfigError);
    expect(erreur.status).toBe(status);
    expect(erreur.message).toMatch(/XIBO_URL/);
    expect(recus).toEqual([]);
    expect(banc.tokenCalls()).toBe(1);
    for (const t of [erreur.message, String(erreur.stack), JSON.stringify(erreur), inspect(erreur, { showHidden: true })]) {
      expect(t).not.toContain(SECRET_DE_TEST);
    }
  });

  it.each([301, 302, 307, 308])("%i sur un GET de l'API : XiboRedirectError, ni suivie (le token ne part pas ailleurs) ni rejouée", async (status) => {
    banc.mock.control({ type: "http", path: "/api/about", status, body: "", headers: { Location: `${urlPiege}/api/about` } });
    const erreur = await erreurDe(banc.nouveauClient({ retries: 2 }).getAbout());
    expect(erreur).toBeInstanceOf(XiboRedirectError);
    expect(erreur.status).toBe(status);
    expect(recus).toEqual([]);
    expect(banc.calls("/api/about")).toBe(1);
  });

  it.each([301, 302, 307, 308])("%i sur un POST : XiboRedirectError non incertaine, rien de créé ni renvoyé ailleurs", async (status) => {
    banc.mock.control({ type: "http", path: "/api/folders", method: "POST", status, body: "", headers: { Location: `${urlPiege}/api/folders` } });
    const erreur = await erreurDe(banc.nouveauClient({ retries: 2 }).createFolder({ text: "Redirigé" }));
    expect(erreur).toBeInstanceOf(XiboRedirectError);
    expect(erreur.resultatIncertain).toBe(false);
    expect(recus).toEqual([]);
    expect(banc.calls("/api/folders", "POST")).toBe(1);
    expect([...banc.mock.state.folders.values()].some((f) => f.text === "Redirigé")).toBe(false);
  });
});

describe("QA tour 2 — le client lui-même ne laisse voir ni le secret ni le token", () => {
  function tousLesTextes(objet: unknown): string[] {
    return [
      inspect(objet, { showHidden: true, depth: Infinity, getters: true }),
      inspect(objet, { showHidden: true, depth: Infinity, showProxy: true, customInspect: false }),
      JSON.stringify(objet) ?? "",
      String(objet),
      JSON.stringify(Reflect.ownKeys(objet as object).map(String)),
    ];
  }

  it("inspect (showHidden), JSON.stringify et clés propres du client, avant et après un token en cache", async () => {
    let token = "";
    const espion: typeof fetch = async (input, init) => {
      const r = await fetch(input, init);
      if (String(input).endsWith("/authorize/access_token") && r.ok) token = ((await r.clone().json()) as { access_token: string }).access_token;
      return r;
    };
    const client = banc.nouveauClient({ fetch: espion });
    for (const t of tousLesTextes(client)) expect(t).not.toContain(SECRET_DE_TEST);
    await client.listDisplays();
    expect(token.length).toBeGreaterThan(10);
    for (const t of tousLesTextes(client)) {
      expect(t).not.toContain(SECRET_DE_TEST);
      expect(t).not.toContain(token);
    }
    const http = new XiboHttp({ url: banc.mock.url, clientId: "exemple", clientSecret: SECRET_DE_TEST });
    await http.request("GET", "/about");
    for (const t of tousLesTextes(http)) expect(t).not.toContain(SECRET_DE_TEST);
    // Parcours de toutes les propriétés accessibles (y compris non énumérables et prototype).
    const vus = new Set<unknown>();
    const parcourir = (o: unknown, profondeur: number) => {
      if (!o || (typeof o !== "object" && typeof o !== "function") || vus.has(o) || profondeur > 4) return;
      vus.add(o);
      for (const cle of Reflect.ownKeys(o as object)) {
        const desc = Object.getOwnPropertyDescriptor(o, cle);
        const v = desc && "value" in desc ? desc.value : undefined;
        if (typeof v === "string") {
          expect(v).not.toContain(SECRET_DE_TEST);
          expect(v).not.toContain(token);
        }
        parcourir(v, profondeur + 1);
      }
    };
    parcourir(client, 0);
  });

  it("client partagé créé depuis l'environnement : inspect ne montre pas le secret", () => {
    const avant = { ...process.env };
    process.env.XIBO_URL = banc.mock.url;
    process.env.XIBO_CLIENT_ID = "exemple";
    process.env.XIBO_CLIENT_SECRET = `${SECRET_DE_TEST}-env`;
    try {
      const client = getXiboClient();
      for (const t of tousLesTextes(client)) expect(t).not.toContain(`${SECRET_DE_TEST}-env`);
    } finally {
      process.env = avant;
    }
  });
});

describe("QA tour 2 — pagination quand le total change plusieurs fois", () => {
  function ajouterEcran(id: number) {
    const modele = banc.mock.state.displays.get(3)!;
    banc.mock.state.displays.set(id, { ...modele, displayId: id, display: `Écran ${id}` });
  }

  /** fetch qui exécute `action(n)` après la n-ième réponse de la page start=0 de GET /display. */
  function apresChaquePremierePage(action: (n: number) => void): typeof fetch {
    let n = 0;
    return async (input, init) => {
      const r = await fetch(input, init);
      const url = new URL(String(input));
      if (url.pathname === "/api/display" && url.searchParams.get("start") === "0") action(++n);
      return r;
    };
  }

  it("le total change à chaque lecture : abandon après 3 lectures avec une erreur typée claire", async () => {
    let prochain = 10;
    const client = banc.nouveauClient({ pageSize: 2, fetch: apresChaquePremierePage(() => ajouterEcran(prochain++)) });
    const erreur = await erreurDe(client.listDisplays());
    expect(erreur).toBeInstanceOf(XiboUnexpectedResponseError);
    expect(erreur.message).toMatch(/change sans cesse/);
    expect(prochain - 10).toBe(3);
  });

  it("le total change deux fois puis se stabilise : liste complète, sans doublon", async () => {
    const client = banc.nouveauClient({
      pageSize: 2,
      fetch: apresChaquePremierePage((n) => {
        // Chaque changement survient entre la page 1 et la page 2 d'une lecture : il est détecté.
        if (n === 1) ajouterEcran(7);
        if (n === 2) ajouterEcran(8);
      }),
    });
    const ids = (await client.listDisplays()).map((d) => d.displayId);
    expect(ids).toEqual([1, 2, 3, 7, 8]);
    expect(banc.calls("/api/display")).toBe(2 + 2 + 3);
  });

  it("CONSTAT (limite connue) — un écran supprimé ET un autre ajouté entre deux pages : total inchangé, l'écran 3 manque", async () => {
    const client = banc.nouveauClient({
      pageSize: 2,
      fetch: apresChaquePremierePage((n) => {
        if (n === 1) {
          banc.mock.state.displays.delete(1);
          ajouterEcran(4);
        }
      }),
    });
    const ids = (await client.listDisplays()).map((d) => d.displayId);
    // La détection repose sur X-Total-Count : ici il reste à 3, la lecture « réussit » sans l'écran 3.
    expect(ids).toEqual([1, 2, 4]);
  });
});

describe("QA tour 2 — dates impossibles et années bissextiles", () => {
  it.each(["2028-02-29 12:00:00", "2000-02-29 00:00:00", "2024-02-29 23:59:59", "2026-12-31 23:59:59", "2026-01-01 00:00:00"])(
    "%s : acceptée",
    (valeur) => {
      expect(formatXiboDate(valeur)).toBe(valeur);
    },
  );

  it.each(["2026-02-29 12:00:00", "2100-02-29 12:00:00", "1900-02-29 12:00:00", "2026-04-31 10:00:00", "2026-06-31 10:00:00", "2026-00-10 10:00:00", "2026-01-00 10:00:00", "2026-01-01 10:00:60"])(
    "%s : refusée",
    (valeur) => {
      expect(() => formatXiboDate(valeur)).toThrow(XiboValidationError);
    },
  );

  it("un objet Date au 29/02/2028 est formaté normalement", () => {
    expect(formatXiboDate(new Date("2028-02-29T11:00:00Z"))).toBe("2028-02-29 12:00:00");
  });

  it("date impossible dans un événement ou un envoi de fichier : refusée AVANT tout appel à Xibo", async () => {
    const entree = await evenementDeBase();
    const avant = banc.mock.requests().length;
    await expect(c().createScheduleEvent({ ...entree, fromDt: "2026-02-29 10:00:00" })).rejects.toBeInstanceOf(XiboValidationError);
    await expect(c().uploadMedia({ file: imageDeTest(), fileName: "a.png", widgetToDt: "2026-02-30 10:00:00" })).rejects.toBeInstanceOf(XiboValidationError);
    await expect(c().publishLayout(1, { publishDate: "2026-13-01 00:00:00" })).rejects.toBeInstanceOf(XiboValidationError);
    expect(banc.mock.requests().length).toBe(avant);
  });

  it("29/02/2028 accepté de bout en bout par le mock", async () => {
    const ev = await c().createScheduleEvent({ ...(await evenementDeBase()), fromDt: "2028-02-29 10:00:00", toDt: "2028-02-29 12:00:00" });
    expect(banc.mock.state.events.get(ev.eventId)?.fromDt).toBe("2028-02-29 10:00:00");
  });
});

describe("QA tour 2 — marge du token avec expires_in très court", () => {
  function fetchExpiresIn(secondes: number): typeof fetch {
    return async (input, init) => {
      const r = await fetch(input, init);
      if (String(input).endsWith("/authorize/access_token") && r.ok) {
        const corps = (await r.json()) as Record<string, unknown>;
        return Response.json({ ...corps, expires_in: secondes });
      }
      return r;
    };
  }

  it("expires_in = 1 s : réutilisé pendant 0,5 s, renouvelé ensuite (marge plafonnée à la moitié)", async () => {
    let maintenant = 5_000_000;
    const client = banc.nouveauClient({ now: () => maintenant, fetch: fetchExpiresIn(1) });
    await client.getAbout();
    maintenant += 400;
    await client.getAbout();
    expect(banc.tokenCalls()).toBe(1);
    maintenant += 200;
    await client.getAbout();
    expect(banc.tokenCalls()).toBe(2);
  });

  it("expires_in = 1 s, rafale après expiration : une seule nouvelle demande de token", async () => {
    let maintenant = 5_000_000;
    const client = banc.nouveauClient({ now: () => maintenant, fetch: fetchExpiresIn(1) });
    await client.getAbout();
    maintenant += 2000;
    await Promise.all(Array.from({ length: 8 }, () => client.getAbout()));
    expect(banc.tokenCalls()).toBe(2);
  });

  it("vrai mock avec des tokens de 1 s : renouvelé avant que Xibo ne le refuse (pas de 401)", async () => {
    const court = await demarrerBanc({}, { tokenTtlSeconds: 1 });
    try {
      const client = court.nouveauClient();
      await client.getAbout();
      await new Promise((r) => setTimeout(r, 700));
      await client.getAbout();
      expect(court.tokenCalls()).toBe(2);
      expect(court.calls("/api/about")).toBe(2); // aucun 401 suivi d'un renvoi
    } finally {
      await court.mock.stop();
    }
  });
});

describe("QA tour 2 — réponses de mauvaise forme sur chaque fonction de création", () => {
  const evenement = {
    eventTypeId: 1,
    campaignId: 1,
    displayGroupIds: [1],
    isPriority: 0,
    fromDt: "2026-05-01 10:00:00",
    toDt: "2026-05-01 12:00:00",
  };
  const fonctions: [string, string, string, (cl: XiboClient) => Promise<unknown>][] = [
    ["createDisplayGroup", "POST", "/api/displaygroup", (cl) => cl.createDisplayGroup({ displayGroup: "x" })],
    ["createFolder", "POST", "/api/folders", (cl) => cl.createFolder({ text: "x" })],
    ["createPlaylist", "POST", "/api/playlist", (cl) => cl.createPlaylist({ name: "x" })],
    ["assignMediaToPlaylist", "POST", "/api/playlist/library/assign/1", (cl) => cl.assignMediaToPlaylist(1, { mediaIds: [1] })],
    ["orderPlaylist", "POST", "/api/playlist/order/1", (cl) => cl.orderPlaylist(1, [1])],
    ["setWidgetExpiry", "PUT", "/api/playlist/widget/1/expiry", (cl) => cl.setWidgetExpiry(1, { toDt: null })],
    ["createFullscreenLayout", "POST", "/api/layout/fullscreen", (cl) => cl.createFullscreenLayout({ id: 1, type: "playlist" })],
    ["publishLayout", "PUT", "/api/layout/publish/1", (cl) => cl.publishLayout(1)],
    ["createScheduleEvent", "POST", "/api/schedule", (cl) => cl.createScheduleEvent(evenement)],
    ["updateScheduleEvent", "PUT", "/api/schedule/1", (cl) => cl.updateScheduleEvent(1, evenement)],
    // requestScreenshot : sorti de ce tableau en T18 (le vrai Xibo 4.5.6 répond `[]`),
    // ses corps acceptés / refusés sont testés juste après.
    ["uploadMedia", "POST", "/api/library", (cl) => cl.uploadMedia({ file: imageDeTest(), fileName: "a.png" })],
  ];
  const corps: [string, string][] = [
    ["vide", ""],
    ["null", "null"],
    ["liste", "[]"],
    ["objet vide", "{}"],
    ["identifiant texte", '{"id":"12","displayGroupId":"12","playlistId":"12","layoutId":"12","campaignId":"12","eventId":"12","widgetId":"12","displayId":"12","files":[{"mediaId":"x"}]}'],
    ["identifiant 0", '{"id":0,"displayGroupId":0,"playlistId":0,"layoutId":0,"campaignId":0,"eventId":0,"widgetId":0,"displayId":0,"files":[{"mediaId":0}]}'],
    ["identifiant négatif", '{"id":-1,"displayGroupId":-1,"playlistId":-1,"layoutId":-1,"campaignId":-1,"eventId":-1,"widgetId":-1,"displayId":-1,"files":[{"mediaId":-1}]}'],
    ["identifiant décimal", '{"id":1.5,"displayGroupId":1.5,"playlistId":1.5,"layoutId":1.5,"campaignId":1.5,"eventId":1.5,"widgetId":1.5,"displayId":1.5,"files":[{"mediaId":1.5}]}'],
    ["texte JSON", '"ok"'],
    ["HTML", "<html><body>ok</body></html>"],
  ];
  const cas = fonctions.flatMap(([nom, methode, chemin, appel]) => corps.map(([quoi, body]) => [nom, quoi, methode, chemin, body, appel] as const));

  it.each(cas)("%s, réponse 200 « %s » : XiboUnexpectedResponseError, jamais un faux succès", async (_nom, _quoi, methode, chemin, body, appel) => {
    banc.mock.control({ type: "http", path: chemin, method: methode, body, contentType: "application/json", times: 1 });
    const erreur = await erreurDe(appel(banc.client));
    expect(erreur).toBeInstanceOf(XiboUnexpectedResponseError);
  });

  // T18 : le vrai Xibo 4.5.6 répond `[]` à la demande de capture. Succès = 2xx avec
  // un corps vide, `[]` ou un objet ; les autres formes restent une erreur typée.
  it.each([
    ["vide", ""],
    ["liste vide (réponse réelle)", "[]"],
    ["objet vide", "{}"],
    ["objet écran", '{"displayId":1,"screenShotRequested":1}'],
  ])("requestScreenshot, réponse 200 « %s » : succès", async (_quoi, body) => {
    banc.mock.control({ type: "http", path: "/api/display/requestscreenshot/1", method: "PUT", body, contentType: "application/json", times: 1 });
    await expect(c().requestScreenshot(1)).resolves.toBeUndefined();
  });

  it.each([
    ["null", "null"],
    ["liste non vide", "[1]"],
    ["texte JSON", '"ok"'],
    ["nombre", "1"],
    ["HTML", "<html><body>ok</body></html>"],
  ])("requestScreenshot, réponse 200 « %s » : XiboUnexpectedResponseError, jamais un faux succès", async (_quoi, body) => {
    banc.mock.control({ type: "http", path: "/api/display/requestscreenshot/1", method: "PUT", body, contentType: "application/json", times: 1 });
    expect(await erreurDe(c().requestScreenshot(1))).toBeInstanceOf(XiboUnexpectedResponseError);
  });

  it("createFullscreenLayout avec layoutId mais sans campaignId : refusé (le planning en a besoin)", async () => {
    banc.mock.control({ type: "http", path: "/api/layout/fullscreen", method: "POST", body: '{"layoutId":5}', contentType: "application/json", times: 1 });
    await expect(c().createFullscreenLayout({ id: 1, type: "playlist" })).rejects.toBeInstanceOf(XiboUnexpectedResponseError);
  });

  it("capture et vignette vides (200 sans octets) : erreur typée", async () => {
    banc.mock.control({ type: "http", path: "/api/display/screenshot/1", body: "", contentType: "image/png", times: 1 });
    await expect(c().getScreenshot(1)).rejects.toBeInstanceOf(XiboUnexpectedResponseError);
    banc.mock.control({ type: "http", path: "/api/library/thumbnail/1", body: "", contentType: "image/png", times: 1 });
    await expect(c().getMediaThumbnail(1)).rejects.toBeInstanceOf(XiboUnexpectedResponseError);
  });
});
