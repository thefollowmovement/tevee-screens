// Xibo simulé (T10b1b) : `PUT /schedule/{eventId}` remplace la liste des
// groupes d'écrans de l'événement (retirer un écran d'une diffusion express) ;
// les champs obligatoires du swagger sont exigés (il faut tout renvoyer).
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { MOCK_XIBO_CLIENT_SECRET } from "./defaults";
import { startMockXibo, type MockXibo } from "./server";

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

const FORM = { "Content-Type": "application/x-www-form-urlencoded" };

async function appel(methode: string, chemin: string, body?: URLSearchParams) {
  const t = await fetch(`${mock.url}/api/authorize/access_token`, {
    method: "POST",
    body: new URLSearchParams({ grant_type: "client_credentials", client_id: "exemple", client_secret: MOCK_XIBO_CLIENT_SECRET }),
  });
  const { access_token } = (await t.json()) as { access_token: string };
  return fetch(`${mock.url}/api${chemin}`, {
    method: methode,
    headers: { Authorization: `Bearer ${access_token}`, ...(body ? FORM : {}) },
    body,
  });
}

function formulaire(campaignId: number, groupes: number[], sans: string[] = []): URLSearchParams {
  const f = new URLSearchParams({
    eventTypeId: "1",
    campaignId: String(campaignId),
    isPriority: "10",
    displayOrder: "0",
    syncTimezone: "0",
    fromDt: "2026-12-02 10:00:00",
    toDt: "2026-12-02 12:00:00",
  });
  for (const g of groupes) f.append("displayGroupIds[]", String(g));
  for (const nom of sans) f.delete(nom);
  return f;
}

describe("PUT /schedule/{eventId} (retrait d'un écran d'une diffusion)", () => {
  it("remplace les groupes d'écrans ; refuse un PUT sans groupes ou sans champ obligatoire", async () => {
    const groupes = [...mock.state.displayGroups.keys()].slice(0, 2);
    expect(groupes).toHaveLength(2);
    const campaignId = [...mock.state.campaigns.keys()][0] ?? (await creerCampagne());
    const cree = await appel("POST", "/schedule", formulaire(campaignId, groupes));
    expect(cree.status).toBe(201);
    const { eventId } = (await cree.json()) as { eventId: number };

    const modifie = await appel("PUT", `/schedule/${eventId}`, formulaire(campaignId, [groupes[0]!]));
    expect(modifie.status).toBe(200);
    expect(mock.state.events.get(eventId)).toMatchObject({ displayGroupIds: [groupes[0]], isPriority: 10 });

    expect((await appel("PUT", `/schedule/${eventId}`, formulaire(campaignId, []))).status).toBe(422);
    for (const nom of ["eventTypeId", "displayOrder", "isPriority", "fromDt"]) {
      expect((await appel("PUT", `/schedule/${eventId}`, formulaire(campaignId, [groupes[1]!], [nom]))).status).toBe(422);
    }
    // Rien n'a changé après les refus.
    expect(mock.state.events.get(eventId)?.displayGroupIds).toEqual([groupes[0]]);
    expect((await appel("PUT", "/schedule/999999", formulaire(campaignId, [groupes[0]!]))).status).toBe(404);
  });
});

async function creerCampagne(): Promise<number> {
  const pl = await appel("POST", "/playlist", new URLSearchParams({ name: "P", isDynamic: "0" }));
  const { playlistId } = (await pl.json()) as { playlistId: number };
  const lay = await appel("POST", "/layout/fullscreen", new URLSearchParams({ id: String(playlistId), type: "playlist" }));
  return ((await lay.json()) as { campaignId: number }).campaignId;
}
