// T85b : captures rapprochées d'un même écran. Chaque demande envoie son image,
// mais seule la fin de la dernière remet `screenShotRequested` à 0 (même
// principe que `collectNow`, T84b). Temps avancé à la main.
import { afterEach, describe, expect, it, vi } from "vitest";
import { MOCK_XIBO_CLIENT_SECRET } from "./defaults";
import { startMockXibo, type MockXibo } from "./server";

let mock: MockXibo | undefined;
afterEach(async () => {
  vi.useRealTimers();
  await mock?.stop();
  mock = undefined;
});

async function banc(collectDelayMs: number) {
  const m = (mock = await startMockXibo({ port: 0, collectDelayMs }));
  let headers: Record<string, string> = {};
  const connecter = async () => {
    const r = await fetch(`${m.url}/api/authorize/access_token`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: `grant_type=client_credentials&client_id=exemple&client_secret=${MOCK_XIBO_CLIENT_SECRET}`,
    });
    headers = { Authorization: `Bearer ${((await r.json()) as { access_token: string }).access_token}` };
  };
  await connecter();
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  return {
    m,
    connecter,
    capturer: async (id = 1) =>
      expect((await fetch(`${m.url}/api/display/requestscreenshot/${id}`, { method: "PUT", headers })).status).toBe(200),
    lire: async () => ((await (await fetch(`${m.url}/api/display?displayId=1`, { headers })).json()) as Record<string, unknown>[])[0]!,
    enAttente: (id = 1) => m.state.displays.get(id)!.screenShotRequested,
    image: (id = 1) => m.state.screenshots.get(id),
    attendre: (ms: number) => void vi.advanceTimersByTime(ms),
  };
}

describe("T85b : captures rapprochées du Xibo simulé", () => {
  it.each([1000, 40, 5000])("délai %i ms : la fin de la première envoie son image sans terminer la seconde", async (delai) => {
    const b = await banc(delai);
    await b.capturer();
    b.attendre(delai / 2);
    await b.capturer();
    b.attendre(delai / 2); // fin de la première
    const premiere = b.image();
    expect(premiere).toBeDefined();
    expect(b.enAttente()).toBe(1);
    expect(await b.lire()).toMatchObject({ screenShotRequested: 1 });
    b.attendre(delai / 2 - 1);
    expect(b.enAttente()).toBe(1);
    b.attendre(1); // fin de la seconde
    expect(b.enAttente()).toBe(0);
    expect(b.image()).not.toBe(premiere);
    // Compteur interne : jamais dans la réponse.
    expect(await b.lire()).not.toHaveProperty("captures");
    // Une nouvelle demande repart normalement.
    await b.capturer();
    expect(b.enAttente()).toBe(1);
    b.attendre(delai);
    expect(b.enAttente()).toBe(0);
  });

  it("délai 0, ou une seule demande : comme avant", async () => {
    const b = await banc(0);
    await b.capturer();
    b.attendre(1);
    expect(b.enAttente()).toBe(0);
    for (let i = 0; i < 3; i++) await b.capturer();
    b.attendre(1);
    expect(b.enAttente()).toBe(0);
  });

  it("deux écrans : la demande de l'un ne retarde pas l'autre", async () => {
    const b = await banc(1000);
    await b.capturer(1);
    await b.capturer(3);
    b.attendre(500);
    await b.capturer(1);
    b.attendre(500);
    expect([b.enAttente(1), b.enAttente(3)]).toEqual([1, 0]);
    b.attendre(500);
    expect(b.enAttente(1)).toBe(0);
  });

  it("écran déconnecté à la fin de la dernière : pas d'image de plus, la demande reste en attente", async () => {
    const b = await banc(1000);
    await b.capturer();
    b.attendre(500);
    await b.capturer();
    b.attendre(500);
    const premiere = b.image();
    b.m.control({ type: "displayOffline", displayId: 1 });
    b.attendre(500);
    b.m.control({ type: "displayOnline", displayId: 1 });
    b.attendre(10_000);
    expect(b.enAttente()).toBe(1);
    expect(b.image()).toBe(premiere);
    await b.capturer();
    b.attendre(1000);
    expect(b.enAttente()).toBe(0);
  });

  it("dernière demande faite hors ligne : la fin de la première, écran revenu, ne la termine pas", async () => {
    const b = await banc(1000);
    await b.capturer();
    b.m.control({ type: "displayOffline", displayId: 1 });
    await b.capturer();
    b.m.control({ type: "displayOnline", displayId: 1 });
    b.attendre(1000);
    expect(b.image()).toBeDefined();
    expect(b.enAttente()).toBe(1);
  });

  it("simulé réinitialisé pendant une capture : l'ancienne ne touche pas la nouvelle", async () => {
    const b = await banc(1000);
    await b.capturer();
    await b.capturer();
    b.attendre(600);
    b.m.reset();
    expect(b.enAttente()).toBe(0);
    await b.connecter();
    await b.capturer();
    b.attendre(999); // les anciennes seraient finies depuis longtemps
    expect(b.enAttente()).toBe(1);
    expect(b.image()).toBeUndefined();
    b.attendre(1);
    expect(b.enAttente()).toBe(0);
    expect(b.image()).toBeDefined();
  });
});
