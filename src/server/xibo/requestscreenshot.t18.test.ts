// T18 : réponse réelle de Xibo 4.5.6 à PUT /display/requestscreenshot/{displayId}
// (relevée par Mehdi) : 200, Content-Type: application/json, corps `[]`.
// Succès = statut 2xx avec un corps `[]`, un objet ou vide ; toute erreur HTTP
// reste une erreur, tout autre corps aussi.
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { XiboError, XiboNotFoundError, XiboUnexpectedResponseError } from "./errors";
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

const CHEMIN = "/api/display/requestscreenshot/1";

function reponse(status: number, body: string, contentType = "application/json") {
  banc.mock.control({ type: "http", path: CHEMIN, method: "PUT", status, body, contentType });
}

async function erreurDe(promesse: Promise<unknown>): Promise<unknown> {
  try {
    await promesse;
  } catch (e) {
    return e;
  }
  throw new Error("Une erreur était attendue, l'appel a réussi.");
}

describe("T18 — Xibo simulé : PUT /display/requestscreenshot/{displayId}", () => {
  it("répond exactement comme le vrai Xibo 4.5.6 : 200, JSON, corps []", async () => {
    const t = await fetch(`${banc.mock.url}/api/authorize/access_token`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: `grant_type=client_credentials&client_id=exemple&client_secret=${SECRET_DE_TEST}`,
    });
    const { access_token } = (await t.json()) as { access_token: string };
    const r = await fetch(`${banc.mock.url}${CHEMIN}`, {
      method: "PUT",
      headers: { Authorization: `Bearer ${access_token}`, "Content-Type": "application/x-www-form-urlencoded" },
    });
    expect(r.status).toBe(200);
    expect(r.headers.get("Content-Type")).toContain("application/json");
    expect(await r.text()).toBe("[]");
    // La demande est bien enregistrée sur l'écran.
    expect(banc.mock.state.displays.get(1)?.screenShotRequested).toBe(1);
  });

  it("écran inconnu : toujours 404", async () => {
    await expect(banc.client.requestScreenshot(987654)).rejects.toBeInstanceOf(XiboNotFoundError);
  });
});

describe("T18 — client requestScreenshot", () => {
  it("contre le Xibo simulé : succès sans valeur renvoyée", async () => {
    const avant = banc.calls(CHEMIN, "PUT");
    await expect(banc.client.requestScreenshot(1)).resolves.toBeUndefined();
    // Au moins une (le client redemande un token après reset() du mock : 401 puis nouvel essai).
    expect(banc.calls(CHEMIN, "PUT")).toBeGreaterThan(avant);
  });

  it.each([
    ["[] (vrai Xibo 4.5.6)", 200, "[]"],
    ["[] avec espaces", 200, " [ ] "],
    ["objet écran", 200, '{"displayId":1,"screenShotRequested":1}'],
    ["objet vide", 200, "{}"],
    ["corps vide", 200, ""],
    ["204 sans corps", 204, ""],
    ["201 avec []", 201, "[]"],
  ])("corps accepté : %s", async (_titre, status, body) => {
    reponse(status, body);
    await expect(banc.client.requestScreenshot(1)).resolves.toBeUndefined();
  });

  it.each([
    ["liste non vide", "[1]"],
    ["liste d'objets", '[{"displayId":1}]'],
    ["null", "null"],
    ["texte JSON", '"ok"'],
    ["nombre", "0"],
    ["booléen", "true"],
  ])("corps refusé (%s) : XiboUnexpectedResponseError, jamais un faux succès", async (_titre, body) => {
    reponse(200, body);
    const erreur = await erreurDe(banc.client.requestScreenshot(1));
    expect(erreur).toBeInstanceOf(XiboUnexpectedResponseError);
    expect((erreur as Error).message).toContain("PUT /display/requestscreenshot/{displayId}");
  });

  it("page HTML avec un 200 : erreur", async () => {
    reponse(200, "<html><body>ok</body></html>", "text/html");
    expect(await erreurDe(banc.client.requestScreenshot(1))).toBeInstanceOf(XiboError);
  });

  it.each([
    [400, '{"error":{"message":"Bad request"}}'],
    [401, '{"error":"access_denied"}'],
    [403, '{"error":{"message":"Forbidden"}}'],
    [404, '{"error":{"message":"Display not found"}}'],
    [409, "[]"],
    [422, '{"error":{"message":"Invalid"}}'],
  ])("erreur HTTP %i (même avec un corps []) : toujours une erreur", async (status, body) => {
    reponse(status, body);
    expect(await erreurDe(banc.client.requestScreenshot(1))).toBeInstanceOf(XiboError);
  });
});
