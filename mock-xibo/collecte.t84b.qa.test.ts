// QA T84b : téléchargements du Xibo simulé. Demandes rapprochées, écrans d'un
// même groupe, écran hors ligne, téléchargement figé, pannes, jeton expiré.
// Temps avancé à la main : aucun de ces tests ne dépend de la vitesse de la machine.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MOCK_XIBO_CLIENT_SECRET } from "./defaults";
import { startMockXibo, type MockXibo } from "./server";

let mock: MockXibo;
let headers: Record<string, string>;
const DELAI = 1000;

async function connecter() {
  const r = await fetch(`${mock.url}/api/authorize/access_token`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: `grant_type=client_credentials&client_id=exemple&client_secret=${MOCK_XIBO_CLIENT_SECRET}`,
  });
  headers = { Authorization: `Bearer ${((await r.json()) as { access_token: string }).access_token}` };
}
async function demarrer(collectDelayMs = DELAI) {
  mock = await startMockXibo({ port: 0, collectDelayMs });
  await connecter();
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
}
beforeEach(() => demarrer());
afterEach(async () => {
  vi.useRealTimers();
  await mock.stop();
});

const collecter = async (groupe: number) =>
  (await fetch(`${mock.url}/api/displaygroup/${groupe}/action/collectNow`, { method: "POST", headers }).catch(() => null))?.status ?? "coupé";
const etat = (id: number) => mock.state.displays.get(id)!.mediaInventoryStatus;
const attendre = (ms: number) => void vi.advanceTimersByTime(ms);

/** Groupe de plusieurs écrans, créé par l'API. */
async function groupeDe(...ids: number[]): Promise<number> {
  const form = { method: "POST", headers: { ...headers, "Content-Type": "application/x-www-form-urlencoded" } };
  const g = (await (await fetch(`${mock.url}/api/displaygroup`, { ...form, body: `displayGroup=Groupe-${ids.join("-")}&isDynamic=0` })).json()) as { displayGroupId: number };
  const body = ids.map((id) => `displayId[]=${id}`).join("&");
  expect((await fetch(`${mock.url}/api/displaygroup/${g.displayGroupId}/display/assign`, { ...form, body })).status).toBe(204);
  return g.displayGroupId;
}

describe("QA T84b : collectNow du Xibo simulé", () => {
  it("trois demandes rapprochées : « à jour » seulement après la durée de la troisième", async () => {
    for (let i = 0; i < 3; i++) {
      expect(await collecter(1)).toBe(204);
      if (i < 2) attendre(400);
    }
    // Fin de la 1re à 1000, de la 2e à 1400, de la 3e à 1800.
    for (const [ms, attendu] of [[200, 2], [400, 2], [399, 2], [1, 1]] as const) {
      attendre(ms);
      expect(etat(1)).toBe(attendu);
    }
    // Une fois fini, une nouvelle demande repart normalement.
    await collecter(1);
    expect(etat(1)).toBe(2);
    attendre(DELAI);
    expect(etat(1)).toBe(1);
  });

  it("deux écrans d'un même groupe : chacun sa durée, l'un redemandé seul ne retarde pas l'autre", async () => {
    const groupe = await groupeDe(1, 3);
    await collecter(groupe);
    attendre(500);
    await collecter(1); // groupe propre à l'écran 1
    attendre(500);
    expect([etat(1), etat(3)]).toEqual([2, 1]);
    attendre(500);
    expect([etat(1), etat(3)]).toEqual([1, 1]);
  });

  it("groupe avec un écran hors ligne : il ne reçoit rien et garde son état", async () => {
    const groupe = await groupeDe(1, 2);
    await collecter(groupe);
    await collecter(groupe);
    attendre(DELAI);
    expect([etat(1), etat(2)]).toEqual([1, 3]);
  });

  it("demande reçue hors ligne : ignorée, elle n'empêche pas la fin de la précédente", async () => {
    await collecter(1);
    mock.control({ type: "displayOffline", displayId: 1 });
    await collecter(1);
    attendre(500);
    mock.control({ type: "displayOnline", displayId: 1 });
    attendre(499);
    expect(etat(1)).toBe(2);
    attendre(1);
    expect(etat(1)).toBe(1);
  });

  it("hors ligne à la fin de la dernière demande : reste en téléchargement, la fin de la première n'y change rien", async () => {
    await collecter(1);
    attendre(500);
    await collecter(1);
    attendre(500); // fin de la 1re, écran en ligne
    expect(etat(1)).toBe(2);
    mock.control({ type: "displayOffline", displayId: 1 });
    attendre(500); // fin de la 2e, écran hors ligne
    mock.control({ type: "displayOnline", displayId: 1 });
    attendre(10 * DELAI);
    expect(etat(1)).toBe(2);
  });

  it("figé (`hold`) sur chaque état : aucune demande, passée ou nouvelle, ne le change", async () => {
    for (const status of [1, 2, 3]) {
      mock.control({ type: "mediaInventoryStatus", displayId: 1, status: 1 });
      await collecter(1);
      attendre(300);
      await collecter(1);
      mock.control({ type: "mediaInventoryStatus", displayId: 1, status, hold: true });
      await collecter(1);
      attendre(5 * DELAI);
      expect(etat(1)).toBe(status);
    }
  });

  it("délai 0 : trois demandes de suite, « à jour » tout de suite après", async () => {
    vi.useRealTimers();
    await mock.stop();
    await demarrer(0);
    for (let i = 0; i < 3; i++) await collecter(1);
    attendre(1);
    expect(etat(1)).toBe(1);
  });

  it("demande refusée (500, coupure, jeton expiré) : la précédente finit à son heure", async () => {
    await collecter(1);
    attendre(400);
    const path = "/api/displaygroup/1/action/collectNow";
    mock.control({ type: "http", path, status: 500, times: 1 });
    expect(await collecter(1)).toBe(500);
    mock.control({ type: "http", path, network: true, times: 1 });
    expect(await collecter(1)).toBe("coupé");
    mock.control({ type: "expireTokens" });
    expect(await collecter(1)).toBe(401);
    attendre(599);
    expect(etat(1)).toBe(2);
    attendre(1);
    expect(etat(1)).toBe(1);
  });

  it("demande faite mais réponse perdue (panne après coup) : elle compte, avec toute sa durée", async () => {
    await collecter(1);
    attendre(600);
    mock.control({ type: "http", path: "/api/displaygroup/1/action/collectNow", status: 500, times: 1, afterHandler: true });
    expect(await collecter(1)).toBe(500);
    attendre(999);
    expect(etat(1)).toBe(2);
    attendre(1);
    expect(etat(1)).toBe(1);
  });

  it("remise à zéro : les anciennes demandes ne touchent pas le nouvel état, le compte repart", async () => {
    await collecter(1);
    await collecter(1);
    mock.reset();
    vi.useRealTimers();
    await connecter();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    mock.control({ type: "mediaInventoryStatus", displayId: 1, status: 3 });
    attendre(5 * DELAI);
    expect(etat(1)).toBe(3);
    await collecter(1);
    attendre(DELAI);
    expect(etat(1)).toBe(1);
  });

  it("le compte interne n'apparaît dans aucune réponse de l'API", async () => {
    const groupe = await groupeDe(1, 3);
    await collecter(groupe);
    await collecter(groupe);
    for (const chemin of ["display", "display?displayId=1", `display?displayGroupId=${groupe}`, "display/status/1", "displaygroup"]) {
      const r = await fetch(`${mock.url}/api/${chemin}`, { headers });
      expect(r.status, chemin).toBe(200);
      expect(await r.text(), chemin).not.toMatch(/collectes|inventoryHeld/);
    }
  });
});
