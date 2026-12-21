// T84b : deux `collectNow` rapprochés. Chaque demande a sa propre durée ; la fin
// de la première ne termine plus le téléchargement demandé par la seconde.
import { afterEach, describe, expect, it, vi } from "vitest";
import { MOCK_XIBO_CLIENT_SECRET } from "./defaults";
import { startMockXibo, type MockXibo } from "./server";

let mock: MockXibo | undefined;
afterEach(async () => {
  vi.useRealTimers();
  await mock?.stop();
  mock = undefined;
});

/** Écran 1 (en ligne) du Xibo simulé, téléchargement de `collectDelayMs`, temps avancé à la main. */
async function banc(collectDelayMs: number) {
  const m = (mock = await startMockXibo({ port: 0, collectDelayMs }));
  const r = await fetch(`${m.url}/api/authorize/access_token`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: `grant_type=client_credentials&client_id=exemple&client_secret=${MOCK_XIBO_CLIENT_SECRET}`,
  });
  const headers = { Authorization: `Bearer ${((await r.json()) as { access_token: string }).access_token}` };
  const groupe = m.state.displays.get(1)!.displayGroupId;
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  return {
    m,
    collecter: async () =>
      expect((await fetch(`${m.url}/api/displaygroup/${groupe}/action/collectNow`, { method: "POST", headers })).status).toBe(204),
    lire: async () => ((await (await fetch(`${m.url}/api/display?displayId=1`, { headers })).json()) as Record<string, unknown>[])[0]!,
    etat: () => m.state.displays.get(1)!.mediaInventoryStatus,
  };
}

describe("T84b : fin d'un téléchargement du Xibo simulé", () => {
  it("la fin de la première demande ne termine pas la seconde, qui garde toute sa durée", async () => {
    const b = await banc(1000);
    await b.collecter();
    vi.advanceTimersByTime(600);
    await b.collecter();
    vi.advanceTimersByTime(999); // la première est finie depuis 599 ms
    expect(b.etat()).toBe(2);
    vi.advanceTimersByTime(1);
    expect(b.etat()).toBe(1);
    expect(await b.lire()).not.toHaveProperty("collectes");
  });

  it("une seule demande, ou `collectDelayMs: 0` : comme avant", async () => {
    const b = await banc(0);
    await b.collecter();
    await b.collecter();
    vi.advanceTimersByTime(1);
    expect(b.etat()).toBe(1);
  });

  it("`hold` et écran hors ligne : l'état reste figé, puis la demande suivante finit normalement", async () => {
    const b = await banc(1000);
    await b.collecter();
    b.m.control({ type: "mediaInventoryStatus", displayId: 1, status: 2, hold: true });
    await b.collecter(); // ignorée
    vi.advanceTimersByTime(2000);
    expect(b.etat()).toBe(2);
    b.m.control({ type: "mediaInventoryStatus", displayId: 1, status: 2 });
    await b.collecter();
    b.m.control({ type: "displayOffline", displayId: 1 });
    vi.advanceTimersByTime(1000);
    expect(b.etat()).toBe(2);
    b.m.control({ type: "displayOnline", displayId: 1 });
    await b.collecter();
    vi.advanceTimersByTime(1000);
    expect(b.etat()).toBe(1);
  });
});
