// QA T85b : captures du Xibo simulé sous pression. Rafales, écran qui se coupe
// et revient, demandes en panne, jeton expiré, réinitialisation par l'API de
// pilotage. Temps avancé à la main.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MOCK_XIBO_CLIENT_SECRET } from "./defaults";
import { startMockXibo, type MockXibo } from "./server";

const DELAI = 1000;
let mock: MockXibo;
let headers: Record<string, string>;

async function connecter() {
  const r = await fetch(`${mock.url}/api/authorize/access_token`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: `grant_type=client_credentials&client_id=exemple&client_secret=${MOCK_XIBO_CLIENT_SECRET}`,
  });
  headers = { Authorization: `Bearer ${((await r.json()) as { access_token: string }).access_token}` };
}
beforeEach(async () => {
  mock = await startMockXibo({ port: 0, collectDelayMs: DELAI });
  await connecter();
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
});
afterEach(async () => {
  vi.useRealTimers();
  await mock.stop();
});

const capturer = async (id = 1) =>
  (await fetch(`${mock.url}/api/display/requestscreenshot/${id}`, { method: "PUT", headers }).catch(() => null))?.status ?? "coupé";
const enAttente = (id = 1) => mock.state.displays.get(id)!.screenShotRequested;
const image = (id = 1) => mock.state.screenshots.get(id)?.png;
const attendre = (ms: number) => void vi.advanceTimersByTime(ms);
const envoyee = (texte: string, id = 1) => mock.control({ type: "screenshotImage", displayId: id, base64: Buffer.from(texte).toString("base64") });
const texte = (id = 1) => Buffer.from(image(id)!).toString();

describe("QA T85b : captures du Xibo simulé", () => {
  it("rafale de 40 demandes en même temps, puis une par une : terminé seulement avec la dernière", async () => {
    expect(new Set(await Promise.all(Array.from({ length: 40 }, () => capturer())))).toEqual(new Set([200]));
    attendre(DELAI);
    expect(enAttente()).toBe(0);
    for (let i = 0; i < 10; i++) {
      await capturer();
      attendre(300);
      expect(enAttente(), `demande ${i}`).toBe(1);
    }
    attendre(DELAI - 301);
    expect(enAttente()).toBe(1);
    attendre(1);
    expect(enAttente()).toBe(0);
    attendre(60_000);
    expect(enAttente()).toBe(0);
  });

  it("chaque demande envoie l'image du moment ; la dernière image reste", async () => {
    envoyee("premiere");
    await capturer();
    attendre(500);
    await capturer();
    attendre(500);
    expect([texte(), enAttente()]).toEqual(["premiere", 1]);
    envoyee("seconde");
    attendre(500);
    expect([texte(), enAttente()]).toEqual(["seconde", 0]);
  });

  it("écran coupé puis revenu entre deux demandes : la seconde finit normalement", async () => {
    await capturer();
    attendre(300);
    mock.control({ type: "displayOffline", displayId: 1 });
    attendre(700); // fin de la première, écran coupé : aucune image
    expect([image(), enAttente()]).toEqual([undefined, 1]);
    mock.control({ type: "displayOnline", displayId: 1 });
    await capturer();
    attendre(DELAI);
    expect(image()).toBeDefined();
    expect(enAttente()).toBe(0);
  });

  it("écran resté hors ligne : la demande reste en attente, sans image, même très longtemps", async () => {
    const horsLigne = [...mock.state.displays.values()].find((d) => d.loggedIn !== 1)!.displayId;
    for (let i = 0; i < 3; i++) expect(await capturer(horsLigne)).toBe(200);
    attendre(3_600_000);
    expect([image(horsLigne), enAttente(horsLigne)]).toEqual([undefined, 1]);
  });

  it.each([
    ["erreur 500", () => mock.control({ type: "http", method: "PUT", path: "/api/display/requestscreenshot/1", status: 500, times: 1 }), 500],
    ["coupure", () => mock.control({ type: "http", method: "PUT", path: "/api/display/requestscreenshot/1", network: true, times: 1 }), "coupé"],
    ["jeton expiré", () => mock.control({ type: "expireTokens" }), 401],
  ] as const)("seconde demande jamais arrivée (%s) : elle ne compte pas, la première termine", async (_nom, panne, attendu) => {
    await capturer();
    attendre(500);
    panne();
    expect(await capturer()).toBe(attendu);
    attendre(500);
    expect(enAttente()).toBe(0);
    expect(image()).toBeDefined();
  });

  it("seconde demande reçue mais réponse perdue : elle compte", async () => {
    await capturer();
    attendre(500);
    mock.control({ type: "http", method: "PUT", path: "/api/display/requestscreenshot/1", status: 500, times: 1, afterHandler: true });
    expect(await capturer()).toBe(500);
    attendre(500);
    expect(enAttente()).toBe(1);
    attendre(500);
    expect(enAttente()).toBe(0);
  });

  it("écran inconnu : 404, rien ne change pour les autres", async () => {
    await capturer();
    expect(await capturer(99_999)).toBe(404);
    attendre(DELAI);
    expect(enAttente()).toBe(0);
  });

  it("captures et téléchargements (collectNow) ne se gênent pas", async () => {
    await capturer();
    attendre(500);
    expect((await fetch(`${mock.url}/api/displaygroup/1/action/collectNow`, { method: "POST", headers })).status).toBe(204);
    attendre(500);
    expect([enAttente(), mock.state.displays.get(1)!.mediaInventoryStatus]).toEqual([0, 2]);
    await capturer();
    attendre(500);
    expect([enAttente(), mock.state.displays.get(1)!.mediaInventoryStatus]).toEqual([1, 1]);
    attendre(500);
    expect(enAttente()).toBe(0);
  });

  it("réinitialisé par l'API de pilotage en pleine rafale : tout repart de zéro, compteur compris", async () => {
    for (let i = 0; i < 5; i++) await capturer();
    attendre(900);
    expect((await fetch(`${mock.url}/__control/reset`, { method: "POST" })).status).toBe(204);
    expect(mock.state.displays.get(1)!.captures).toBeUndefined();
    await connecter();
    await capturer();
    attendre(500);
    await capturer(); // même rang que l'une des anciennes demandes
    attendre(500);
    expect(enAttente()).toBe(1);
    attendre(500);
    expect(enAttente()).toBe(0);
  });

  it("le compteur interne ne sort jamais : ni dans la liste des écrans, ni par le filtre", async () => {
    await capturer();
    await capturer();
    const lire = async (q: string) => (await fetch(`${mock.url}/api/display${q}`, { headers })).text();
    for (const q of ["", "?displayId=1"]) expect(await lire(q)).not.toMatch(/captures/);
  });
});
