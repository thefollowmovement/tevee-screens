// Tests QA (T02) : options de panne ajoutées au Xibo simulé, pilotées par HTTP
// (corps brut, réponse tronquée, panne appliquée après exécution).
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { MOCK_XIBO_CLIENT_SECRET } from "./defaults";
import { startMockXibo, type MockXibo } from "./server";

let mock: MockXibo;
let token: string;

async function piloter(commande: unknown): Promise<number> {
  const r = await fetch(`${mock.url}/__control/fault`, { method: "POST", body: JSON.stringify(commande) });
  return r.status;
}

beforeAll(async () => {
  mock = await startMockXibo({ port: 0 });
});
afterAll(async () => {
  await mock.stop();
});
beforeEach(async () => {
  mock.reset();
  const r = await fetch(`${mock.url}/api/authorize/access_token`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: `grant_type=client_credentials&client_id=exemple&client_secret=${MOCK_XIBO_CLIENT_SECRET}`,
  });
  token = ((await r.json()) as { access_token: string }).access_token;
});

const auth = () => ({ Authorization: `Bearer ${token}` });

describe("QA pilotage du mock : nouvelles pannes", () => {
  it("body : renvoie un corps brut (HTML) avec le code demandé", async () => {
    expect(await piloter({ type: "http", path: "/api/about", status: 502, body: "<html>proxy</html>", times: 1 })).toBe(204);
    const r = await fetch(`${mock.url}/api/about`, { headers: auth() });
    expect(r.status).toBe(502);
    expect(r.headers.get("content-type")).toContain("text/html");
    expect(await r.text()).toBe("<html>proxy</html>");
    expect((await fetch(`${mock.url}/api/about`, { headers: auth() })).status).toBe(200);
  });

  it("body vide : 200 sans contenu", async () => {
    await piloter({ type: "http", path: "/api/about", body: "", contentType: "application/json", times: 1 });
    const r = await fetch(`${mock.url}/api/about`, { headers: auth() });
    expect(r.status).toBe(200);
    expect(await r.text()).toBe("");
  });

  it("truncateBody : les en-têtes arrivent, la lecture du corps échoue", async () => {
    await piloter({ type: "http", path: "/api/about", truncateBody: true, afterHandler: true, times: 1 });
    const r = await fetch(`${mock.url}/api/about`, { headers: auth() });
    expect(r.status).toBe(200);
    await expect(r.text()).rejects.toThrow();
  });

  it("afterHandler + network : l'action est exécutée, puis la connexion est coupée", async () => {
    await piloter({ type: "http", path: "/api/folders", method: "POST", afterHandler: true, network: true, times: 1 });
    await expect(
      fetch(`${mock.url}/api/folders`, {
        method: "POST",
        headers: { ...auth(), "Content-Type": "application/x-www-form-urlencoded" },
        body: "text=Fantome",
      }),
    ).rejects.toThrow();
    expect([...mock.state.folders.values()].some((f) => f.text === "Fantome")).toBe(true);
  });

  it("afterHandler + status : l'action est exécutée, mais la réponse est une 500", async () => {
    await piloter({ type: "http", path: "/api/folders", method: "POST", afterHandler: true, status: 500, times: 1 });
    const r = await fetch(`${mock.url}/api/folders`, {
      method: "POST",
      headers: { ...auth(), "Content-Type": "application/x-www-form-urlencoded" },
      body: "text=Execute",
    });
    expect(r.status).toBe(500);
    expect([...mock.state.folders.values()].some((f) => f.text === "Execute")).toBe(true);
  });

  it("afterHandler + delayMs seul : la vraie réponse arrive après le délai", async () => {
    await piloter({ type: "http", path: "/api/about", afterHandler: true, delayMs: 120, times: 1 });
    const debut = Date.now();
    const r = await fetch(`${mock.url}/api/about`, { headers: auth() });
    expect(Date.now() - debut).toBeGreaterThanOrEqual(110);
    expect(((await r.json()) as { version: string }).version).toBe("4.0.13");
  });

  it("panne sur l'endpoint de token : pilotable comme les autres routes", async () => {
    await piloter({ type: "http", path: "/api/authorize/access_token", status: 500, times: 1 });
    const r = await fetch(`${mock.url}/api/authorize/access_token`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: `grant_type=client_credentials&client_id=exemple&client_secret=${MOCK_XIBO_CLIENT_SECRET}`,
    });
    expect(r.status).toBe(500);
  });
});
