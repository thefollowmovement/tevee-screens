// T21 : sur le vrai Xibo 4.5.6, `PUT /schedule/{eventId}` ne renvoie pas
// l'événement modifié (journal du worker : « identifiant « eventId » absent ou
// invalide »). Corps exact non relevé, très probablement `[]` comme
// `PUT /display/requestscreenshot` (T18). Les modifications dont on connaît déjà
// l'identifiant acceptent un corps vide, `[]` ou un objet (même identifiant ou
// sans identifiant) ; tout autre corps et toute erreur HTTP restent des erreurs.
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { XiboClient } from "./client";
import { XIBO_EVENT_TYPE } from "./client";
import { XiboError, XiboUnexpectedResponseError } from "./errors";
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

const ID = 7;
const evenement = {
  eventTypeId: XIBO_EVENT_TYPE.campaign,
  campaignId: 1,
  displayGroupIds: [1],
  isPriority: 1,
  fromDt: "2026-12-05 17:00:00",
  toDt: "2026-12-05 19:00:00",
};

type Appel = (cl: XiboClient) => Promise<unknown>;
const MODIFICATIONS: [nom: string, methode: string, chemin: string, champ: string, appel: Appel][] = [
  ["updateScheduleEvent", "PUT", `/api/schedule/${ID}`, "eventId", (cl) => cl.updateScheduleEvent(ID, evenement)],
  [
    "assignMediaToPlaylist",
    "POST",
    `/api/playlist/library/assign/${ID}`,
    "playlistId",
    (cl) => cl.assignMediaToPlaylist(ID, { mediaIds: [1] }),
  ],
  ["orderPlaylist", "POST", `/api/playlist/order/${ID}`, "playlistId", (cl) => cl.orderPlaylist(ID, [1])],
  ["setWidgetExpiry", "PUT", `/api/playlist/widget/${ID}/expiry`, "widgetId", (cl) => cl.setWidgetExpiry(ID, { toDt: null })],
];

function reponse(methode: string, chemin: string, status: number, body: string, contentType = "application/json") {
  banc.mock.control({ type: "http", path: chemin, method: methode, status, body, contentType });
}

async function erreurDe(promesse: Promise<unknown>): Promise<unknown> {
  try {
    await promesse;
  } catch (e) {
    return e;
  }
  throw new Error("Une erreur était attendue, l'appel a réussi.");
}

async function token(): Promise<string> {
  const t = await fetch(`${banc.mock.url}/api/authorize/access_token`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: `grant_type=client_credentials&client_id=exemple&client_secret=${SECRET_DE_TEST}`,
  });
  return ((await t.json()) as { access_token: string }).access_token;
}

async function evenementDansLeSimule(): Promise<{ eventId: number; groupe: number }> {
  const groupe = [...banc.mock.state.displayGroups.keys()][0]!;
  const layout = await banc.client.createFullscreenLayout({ id: (await banc.client.createPlaylist({ name: "t21" })).playlistId, type: "playlist" });
  const cree = await banc.client.createScheduleEvent({
    eventTypeId: XIBO_EVENT_TYPE.layout,
    campaignId: layout.campaignId,
    displayGroupIds: [groupe],
    isPriority: 1,
    fromDt: "2026-12-05 17:00:00",
    toDt: "2026-12-05 19:00:00",
  });
  return { eventId: cree.eventId, groupe };
}

describe("T21 — Xibo simulé : PUT /schedule/{eventId}", () => {
  it("répond comme le vrai Xibo 4.5.6 (supposé) : 200, JSON, corps [] ; l'événement est bien modifié", async () => {
    const { eventId, groupe } = await evenementDansLeSimule();
    const layoutCampaign = banc.mock.state.events.get(eventId)!.campaignId;
    const corps = new URLSearchParams({
      eventTypeId: String(XIBO_EVENT_TYPE.layout),
      campaignId: String(layoutCampaign),
      isPriority: "1",
      displayOrder: "0",
      fromDt: "2026-12-05 18:00:00",
      toDt: "2026-12-05 20:00:00",
    });
    corps.append("displayGroupIds[]", String(groupe));
    const r = await fetch(`${banc.mock.url}/api/schedule/${eventId}`, {
      method: "PUT",
      headers: { Authorization: `Bearer ${await token()}`, "Content-Type": "application/x-www-form-urlencoded" },
      body: corps,
    });
    expect(r.status).toBe(200);
    expect(r.headers.get("Content-Type")).toContain("application/json");
    expect(await r.text()).toBe("[]");
    expect(banc.mock.state.events.get(eventId)).toMatchObject({ fromDt: "2026-12-05 18:00:00", toDt: "2026-12-05 20:00:00" });
  });

  it("événement inconnu : toujours 404, et le client lève une erreur", async () => {
    const r = await fetch(`${banc.mock.url}/api/schedule/987654`, {
      method: "PUT",
      headers: { Authorization: `Bearer ${await token()}`, "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ eventTypeId: "1" }),
    });
    expect(r.status).toBe(404);
    expect(await erreurDe(banc.client.updateScheduleEvent(987654, evenement))).toBeInstanceOf(XiboError);
  });
});

describe("T21 — client updateScheduleEvent contre le Xibo simulé", () => {
  it("succès : renvoie l'eventId envoyé, l'événement est modifié dans Xibo (même numéro)", async () => {
    const { eventId, groupe } = await evenementDansLeSimule();
    const campaignId = banc.mock.state.events.get(eventId)!.campaignId!;
    const modifie = await banc.client.updateScheduleEvent(eventId, {
      eventTypeId: XIBO_EVENT_TYPE.layout,
      campaignId,
      displayGroupIds: [groupe],
      isPriority: 0,
      // Après le passage à l'heure d'été (29/03/2026) : 18:00 Paris = 16:00 UTC.
      fromDt: new Date("2026-04-04T16:00:00Z"),
      toDt: new Date("2026-04-04T18:00:00Z"),
    });
    expect(modifie).toEqual({ eventId });
    expect(banc.mock.state.events.get(eventId)).toMatchObject({ fromDt: "2026-04-04 18:00:00", toDt: "2026-04-04 20:00:00", isPriority: 0 });
    expect([...banc.mock.state.events.values()].filter((e) => e.campaignId === campaignId)).toHaveLength(1);
  });
});

describe.each(MODIFICATIONS)("T21 — %s : réponses de Xibo", (_nom, methode, chemin, champ, appel) => {
  it.each([
    ["[] (vrai Xibo 4.5.6, supposé)", 200, "[]"],
    ["[] avec espaces", 200, " [ ] "],
    ["corps vide", 200, ""],
    ["204 sans corps", 204, ""],
    ["201 avec []", 201, "[]"],
    ["objet vide", 200, "{}"],
  ])("corps accepté (%s) : renvoie l'identifiant envoyé", async (_titre, status, body) => {
    reponse(methode, chemin, status, body);
    expect(await appel(banc.client)).toEqual({ [champ]: ID });
  });

  it("objet sans identifiant : accepté, champs gardés, identifiant envoyé ajouté", async () => {
    reponse(methode, chemin, 200, '{"message":"ok","duration":10}');
    expect(await appel(banc.client)).toEqual({ message: "ok", duration: 10, [champ]: ID });
  });

  it("objet avec le même identifiant (nombre) : accepté tel quel", async () => {
    reponse(methode, chemin, 200, JSON.stringify({ [champ]: ID, name: "x" }));
    expect(await appel(banc.client)).toEqual({ [champ]: ID, name: "x" });
  });

  it("objet avec le même identifiant écrit en texte : accepté, identifiant remis en nombre", async () => {
    reponse(methode, chemin, 200, JSON.stringify({ [champ]: String(ID) }));
    expect(await appel(banc.client)).toEqual({ [champ]: ID });
  });

  it.each([
    ["un autre identifiant", ID + 1],
    ["un autre identifiant en texte", String(ID + 1)],
    ["identifiant 0", 0],
    ["identifiant négatif", -ID],
    ["identifiant décimal", ID + 0.5],
    ["identifiant null", null],
    ["identifiant objet", { id: ID }],
    ["identifiant texte non numérique", "abc"],
  ])("objet avec %s : erreur (anormal)", async (_titre, valeur) => {
    reponse(methode, chemin, 200, JSON.stringify({ [champ]: valeur }));
    const erreur = await erreurDe(appel(banc.client));
    expect(erreur).toBeInstanceOf(XiboUnexpectedResponseError);
    expect((erreur as Error).message).toContain(`« ${champ} »`);
  });

  it.each([
    ["liste non vide", "[1]"],
    ["liste d'objets", JSON.stringify([{ [champ]: ID }])],
    ["null", "null"],
    ["texte JSON", '"ok"'],
    ["nombre", "0"],
    ["booléen", "true"],
  ])("corps refusé (%s) : XiboUnexpectedResponseError, jamais un faux succès", async (_titre, body) => {
    reponse(methode, chemin, 200, body);
    const erreur = await erreurDe(appel(banc.client));
    expect(erreur).toBeInstanceOf(XiboUnexpectedResponseError);
    expect((erreur as Error).message).toContain(`${methode} `);
  });

  it("page HTML avec un 200 : erreur", async () => {
    reponse(methode, chemin, 200, "<html><body>ok</body></html>", "text/html");
    expect(await erreurDe(appel(banc.client))).toBeInstanceOf(XiboError);
  });

  it.each([
    [400, '{"error":{"message":"Bad request"}}'],
    [401, '{"error":"access_denied"}'],
    [403, '{"error":{"message":"Forbidden"}}'],
    [404, '{"error":{"message":"Not found"}}'],
    [409, "[]"],
    [422, '{"error":{"message":"Invalid"}}'],
    [500, "[]"],
  ])("erreur HTTP %i (même avec un corps []) : toujours une erreur", async (status, body) => {
    reponse(methode, chemin, status, body);
    expect(await erreurDe(appel(banc.client))).toBeInstanceOf(XiboError);
  });
});

describe("T21 — les créations exigent toujours l'objet renvoyé (identifiant nouveau)", () => {
  it.each([
    ["createScheduleEvent", "POST", "/api/schedule", (cl: XiboClient) => cl.createScheduleEvent(evenement)],
    ["createFullscreenLayout", "POST", "/api/layout/fullscreen", (cl: XiboClient) => cl.createFullscreenLayout({ id: 1, type: "playlist" })],
    ["publishLayout", "PUT", "/api/layout/publish/1", (cl: XiboClient) => cl.publishLayout(1)],
  ] as const)("%s avec [] : erreur", async (_nom, methode, chemin, appel) => {
    reponse(methode, chemin, 200, "[]");
    expect(await erreurDe(appel(banc.client))).toBeInstanceOf(XiboUnexpectedResponseError);
  });
});
