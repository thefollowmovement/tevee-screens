// Xibo simulé : conformité de ses routes au swagger, API de contrôle,
// encodages acceptés et authentification.
import { readFileSync } from "node:fs";
import path from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { MOCK_XIBO_CLIENT_SECRET } from "./defaults";
import { MOCK_ROUTES, startMockXibo, type MockXibo } from "./server";

interface Swagger {
  securityDefinitions: { auth: { tokenUrl: string } };
  paths: Record<string, Record<string, { parameters?: { name: string; in: string }[] }>>;
}
const swagger = JSON.parse(readFileSync(path.join(process.cwd(), "docs/xibo/swagger.json"), "utf8")) as Swagger;

let mock: MockXibo;

beforeAll(async () => {
  mock = await startMockXibo({ collectDelayMs: 20 });
});
afterAll(async () => {
  await mock.stop();
});
beforeEach(() => {
  mock.reset();
});

async function token(): Promise<string> {
  const r = await fetch(`${mock.url}/api/authorize/access_token`, {
    method: "POST",
    body: new URLSearchParams({ grant_type: "client_credentials", client_id: "exemple", client_secret: MOCK_XIBO_CLIENT_SECRET }),
  });
  return ((await r.json()) as { access_token: string }).access_token;
}

async function appel(methode: string, chemin: string, body?: BodyInit, headers: Record<string, string> = {}) {
  return fetch(`${mock.url}/api${chemin}`, {
    method: methode,
    headers: { Authorization: `Bearer ${await token()}`, ...headers },
    body,
  });
}

const FORM = { "Content-Type": "application/x-www-form-urlencoded" };

describe("routes du mock conformes au swagger", () => {
  it("chaque route (hors routes propres au mock) et chaque paramètre existent dans le swagger", () => {
    const fautes: string[] = [];
    for (const r of MOCK_ROUTES) {
      if (r.mockOnly) continue;
      if (r.auth) {
        if (`/api${r.path}` !== swagger.securityDefinitions.auth.tokenUrl) fautes.push(`token : ${r.path}`);
        continue;
      }
      const op = swagger.paths[r.path]?.[r.method.toLowerCase()];
      if (!op) {
        fautes.push(`${r.method} ${r.path} absente`);
        continue;
      }
      const lieu = r.method === "GET" ? "query" : "formData";
      for (const nom of r.params) {
        if (r.method === "GET" && (nom === "start" || nom === "length")) continue;
        if (!(op.parameters ?? []).some((p) => p.name === nom && p.in === lieu)) fautes.push(`${r.method} ${r.path} : ${nom}`);
      }
    }
    expect(fautes).toEqual([]);
  });

  it("T29 : paramètres ignorés volontairement (comme le vrai Xibo) : liste figée, aucun déclaré dans le swagger", () => {
    // Ajouter un paramètre ignoré oblige à modifier cette liste : on le voit.
    const ignores = MOCK_ROUTES.flatMap((r) => r.ignoredParams.map((nom) => `${r.method} ${r.path} : ${nom}`));
    expect(ignores).toEqual(["GET /schedule : eventId"]);
    // Exceptions : paramètre ignoré par le Xibo simulé alors que le swagger le
    // déclare. Chaque ligne doit dire d'où vient le constat, par exemple :
    //   "GET /route : param", // ignoré par le vrai Xibo 4.5.6, constaté par Mehdi (date)
    // Aucune aujourd'hui : `eventId` de GET /schedule est absent du swagger.
    const exceptions = new Set<string>([]);
    const fautes: string[] = [];
    for (const r of MOCK_ROUTES) {
      const declares = (swagger.paths[r.path]?.[r.method.toLowerCase()]?.parameters ?? []).map((p) => p.name);
      for (const nom of r.ignoredParams) {
        const cle = `${r.method} ${r.path} : ${nom}`;
        if (r.params.includes(nom)) fautes.push(`${cle} : à la fois lu et ignoré`);
        if (declares.includes(nom) && !exceptions.has(cle)) fautes.push(`${cle} : déclaré dans le swagger`);
      }
    }
    expect(fautes).toEqual([]);
  });

  it("les seules routes propres au mock sont documentées comme telles", () => {
    expect(MOCK_ROUTES.filter((r) => r.mockOnly).map((r) => `${r.method} ${r.path}`)).toEqual([
      "GET /display/screenshot/{displayId}",
    ]);
  });
});

describe("authentification", () => {
  it("refuse une requête sans token ou avec un token inconnu", async () => {
    expect((await fetch(`${mock.url}/api/about`)).status).toBe(401);
    expect((await fetch(`${mock.url}/api/about`, { headers: { Authorization: "Bearer faux" } })).status).toBe(401);
  });

  it("refuse un autre grant_type et de mauvais identifiants", async () => {
    const demander = (corps: Record<string, string>) =>
      fetch(`${mock.url}/api/authorize/access_token`, { method: "POST", body: new URLSearchParams(corps) });
    expect((await demander({ grant_type: "password", client_id: "exemple", client_secret: MOCK_XIBO_CLIENT_SECRET })).status).toBe(400);
    expect((await demander({ grant_type: "client_credentials", client_id: "exemple", client_secret: "faux" })).status).toBe(401);
  });

  it("un token expire au bout de sa durée de vie", async () => {
    const court = await startMockXibo({ tokenTtlSeconds: 0.05 });
    try {
      const r = await fetch(`${court.url}/api/authorize/access_token`, {
        method: "POST",
        body: new URLSearchParams({ grant_type: "client_credentials", client_id: "exemple", client_secret: MOCK_XIBO_CLIENT_SECRET }),
      });
      const { access_token } = (await r.json()) as { access_token: string };
      const lire = () => fetch(`${court.url}/api/about`, { headers: { Authorization: `Bearer ${access_token}` } });
      expect((await lire()).status).toBe(200);
      await new Promise((res) => setTimeout(res, 80));
      expect((await lire()).status).toBe(401);
    } finally {
      await court.stop();
    }
  });
});

describe("encodages et erreurs façon Xibo", () => {
  it("rejette un paramètre inconnu (mode strict) et une route inconnue", async () => {
    const r = await appel("POST", "/folders", new URLSearchParams({ text: "x", inconnu: "1" }), FORM);
    expect(r.status).toBe(400);
    expect((await appel("GET", "/nexistepas")).status).toBe(404);
  });

  it("un PUT en multipart arrive vide (comme PHP) : champs requis manquants", async () => {
    const pl = await appel("POST", "/playlist", new URLSearchParams({ name: "P", isDynamic: "0" }), FORM);
    const { playlistId } = (await pl.json()) as { playlistId: number };
    const lay = await appel("POST", "/layout/fullscreen", new URLSearchParams({ id: String(playlistId), type: "playlist" }), FORM);
    const { layoutId } = (await lay.json()) as { layoutId: number };
    const fd = new FormData();
    fd.append("publishNow", "1");
    const r = await appel("PUT", `/layout/publish/${layoutId}`, fd);
    expect(r.status).toBe(422);
    const ok = await appel("PUT", `/layout/publish/${layoutId}`, new URLSearchParams({ publishNow: "1" }), FORM);
    expect(ok.status).toBe(200);
  });

  it("refuse en 415 un corps qui n'est pas un formulaire (JSON)", async () => {
    const r = await appel("POST", "/folders", JSON.stringify({ text: "x" }), { "Content-Type": "application/json" });
    expect(r.status).toBe(415);
    expect(mock.state.folders.size).toBe(1);
  });

  it("erreurs au format Xibo { error: { message, code, data } }", async () => {
    const r = await appel("POST", "/folders", new URLSearchParams({ parentId: "1" }), FORM);
    expect(r.status).toBe(422);
    expect(await r.json()).toEqual({ error: { message: "text is required", code: 422, data: { property: "text" } } });
  });

  it("pagination start/length avec l'en-tête X-Total-Count", async () => {
    const r = await appel("GET", "/display?start=1&length=1");
    expect(r.headers.get("X-Total-Count")).toBe("3");
    expect(((await r.json()) as { displayId: number }[]).map((d) => d.displayId)).toEqual([2]);
  });
});

describe("API de contrôle (/__control)", () => {
  const controle = (corps: unknown) =>
    fetch(`${mock.url}/__control/fault`, { method: "POST", body: JSON.stringify(corps) });

  it("panne 500 sur une route, limitée en nombre", async () => {
    expect((await controle({ type: "http", path: "/api/about", status: 500, times: 1 })).status).toBe(204);
    expect((await appel("GET", "/about")).status).toBe(500);
    expect((await appel("GET", "/about")).status).toBe(200);
  });

  it("panne sur un préfixe de routes, puis retrait des pannes", async () => {
    await controle({ type: "http", path: "/api/display*", method: "GET", status: 503 });
    expect((await appel("GET", "/display")).status).toBe(503);
    expect((await appel("GET", "/display/status/1")).status).toBe(503);
    await fetch(`${mock.url}/__control/fault`, { method: "DELETE" });
    expect((await appel("GET", "/display")).status).toBe(200);
  });

  it("délai simulé", async () => {
    await controle({ type: "http", path: "/api/clock", delayMs: 120, times: 1 });
    const debut = Date.now();
    expect((await appel("GET", "/clock")).status).toBe(200);
    expect(Date.now() - debut).toBeGreaterThanOrEqual(110);
  });

  it("token expiré", async () => {
    const t = await token();
    await controle({ type: "expireTokens" });
    expect((await fetch(`${mock.url}/api/about`, { headers: { Authorization: `Bearer ${t}` } })).status).toBe(401);
  });

  it("écran hors ligne puis de retour en ligne", async () => {
    await controle({ type: "displayOffline", displayId: 1 });
    const hors = (await (await appel("GET", "/display?displayId=1")).json()) as { loggedIn: number }[];
    expect(hors[0].loggedIn).toBe(0);
    await controle({ type: "displayOnline", displayId: 1 });
    const en = (await (await appel("GET", "/display?displayId=1")).json()) as { loggedIn: number }[];
    expect(en[0].loggedIn).toBe(1);
  });

  it("commande invalide → 400 ; reset remet le jeu de départ", async () => {
    expect((await controle({ type: "displayOffline", displayId: 42 })).status).toBe(400);
    await appel("POST", "/folders", new URLSearchParams({ text: "temp" }), FORM);
    expect(mock.state.folders.size).toBe(2);
    expect((await fetch(`${mock.url}/__control/reset`, { method: "POST" })).status).toBe(204);
    expect(mock.state.folders.size).toBe(1);
    const etat = (await (await fetch(`${mock.url}/__control/state`)).json()) as { displays: unknown[] };
    expect(etat.displays).toHaveLength(3);
    const journal = (await (await fetch(`${mock.url}/__control/requests`)).json()) as unknown[];
    expect(journal).toEqual([]);
  });
});
