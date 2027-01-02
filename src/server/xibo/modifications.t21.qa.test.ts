// QA T21 : cas limites du client sur les 4 modifications rendues tolérantes
// (`updateScheduleEvent`, `assignMediaToPlaylist`, `orderPlaylist`,
// `setWidgetExpiry`) : jeton expiré (401 → nouveau jeton, une seule fois),
// messages d'erreur clairs (opération + raison, jamais le secret ni le jeton),
// délai dépassé, gros identifiants, en-têtes JSON variés, et le simulé qui ne
// touche à aucun autre événement lors d'un PUT /schedule répondu `[]`.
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
  banc.mock.clearFaults();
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

type Appel = (cl: XiboClient, id?: number) => Promise<unknown>;
const MODIFICATIONS: [nom: string, methode: string, prefixe: string, champ: string, appel: Appel][] = [
  ["updateScheduleEvent", "PUT", "/api/schedule/", "eventId", (cl, id = ID) => cl.updateScheduleEvent(id, evenement)],
  ["assignMediaToPlaylist", "POST", "/api/playlist/library/assign/", "playlistId", (cl, id = ID) => cl.assignMediaToPlaylist(id, { mediaIds: [1] })],
  ["orderPlaylist", "POST", "/api/playlist/order/", "playlistId", (cl, id = ID) => cl.orderPlaylist(id, [1])],
  ["setWidgetExpiry", "PUT", "/api/playlist/widget/", "widgetId", (cl, id = ID) => cl.setWidgetExpiry(id, { toDt: null })],
];
const cheminDe = (prefixe: string, id: number) => (prefixe === "/api/playlist/widget/" ? `${prefixe}${id}/expiry` : `${prefixe}${id}`);

function reponse(methode: string, chemin: string, status: number, body: string, contentType = "application/json", times?: number) {
  banc.mock.control({ type: "http", path: chemin, method: methode, status, body, contentType, ...(times ? { times } : {}) });
}

async function erreurDe(promesse: Promise<unknown>): Promise<Error> {
  try {
    await promesse;
  } catch (e) {
    return e as Error;
  }
  throw new Error("Une erreur était attendue, l'appel a réussi.");
}

describe.each(MODIFICATIONS)("QA T21 — %s", (_nom, methode, prefixe, champ, appel) => {
  const chemin = cheminDe(prefixe, ID);

  it("401 une fois puis `[]` : nouveau jeton, même requête renvoyée, identifiant envoyé rendu", async () => {
    const client = banc.nouveauClient();
    // Premier jeton obtenu par une lecture.
    await client.listDisplays({});
    const jetons = banc.tokenCalls();
    const avant = banc.calls(chemin, methode);
    banc.mock.control({ type: "http", path: chemin, method: methode, status: 401, times: 1 });
    reponse(methode, chemin, 200, "[]", "application/json", 1);
    expect(await appel(client)).toEqual({ [champ]: ID });
    expect(banc.tokenCalls()).toBe(jetons + 1);
    expect(banc.calls(chemin, methode)).toBe(avant + 2);
  });

  it("401 deux fois de suite : erreur (pas de boucle), un seul renouvellement", async () => {
    const client = banc.nouveauClient();
    await client.listDisplays({});
    const jetons = banc.tokenCalls();
    banc.mock.control({ type: "http", path: chemin, method: methode, status: 401, times: 2 });
    const erreur = await erreurDe(appel(client));
    expect(erreur).toBeInstanceOf(XiboError);
    expect(erreur).not.toBeInstanceOf(XiboUnexpectedResponseError);
    expect(banc.tokenCalls()).toBe(jetons + 1);
  });

  it.each([
    ["autre identifiant", JSON.stringify({ [champ]: ID + 1 }), /différent de celui envoyé \(7\)/],
    ["autre identifiant en texte", JSON.stringify({ [champ]: String(ID + 1) }), /différent de celui envoyé \(7\)/],
    ["identifiant texte non numérique", JSON.stringify({ [champ]: "sept" }), /différent de celui envoyé/],
    ["liste non vide", "[1,2]", /corps vide, \[\] ou objet attendu/],
    ["liste d'objets avec le bon identifiant", JSON.stringify([{ [champ]: ID }]), /corps vide, \[\] ou objet attendu/],
  ])("réponse « %s » : message clair (opération, champ, raison), sans secret", async (_t, body, raison) => {
    reponse(methode, chemin, 200, body);
    const erreur = await erreurDe(appel(banc.client));
    expect(erreur).toBeInstanceOf(XiboUnexpectedResponseError);
    expect(erreur.message).toMatch(/^Réponse inattendue de Xibo pour /);
    expect(erreur.message).toContain(`${methode} `);
    expect(erreur.message).toMatch(raison);
    expect(erreur.message).not.toContain(SECRET_DE_TEST);
    expect(erreur.message).not.toMatch(/Bearer/i);
    expect((erreur as XiboError).operation).toContain(methode);
  });

  it("page HTML (200) : erreur claire qui ne recopie pas la page", async () => {
    reponse(methode, chemin, 200, `<html><body><form>login ${"x".repeat(5000)}</form></body></html>`, "text/html");
    const erreur = await erreurDe(appel(banc.client));
    expect(erreur).toBeInstanceOf(XiboError);
    expect(erreur.message).toContain(`${methode} `);
    expect(erreur.message.length).toBeLessThan(1000);
    expect(erreur.message).not.toContain(SECRET_DE_TEST);
  });

  it.each([
    ["application/json; charset=utf-8", "application/json; charset=utf-8"],
    ["text/html (en-tête faux, corps JSON)", "text/html"],
  ])("`[]` avec Content-Type %s : accepté (seul le corps compte)", async (_t, contentType) => {
    reponse(methode, chemin, 200, "[]", contentType);
    expect(await appel(banc.client)).toEqual({ [champ]: ID });
  });

  it("`[]` suivi d'un saut de ligne : accepté", async () => {
    reponse(methode, chemin, 200, "[]\n");
    expect(await appel(banc.client)).toEqual({ [champ]: ID });
  });

  it("JSON tronqué (« [ ») : erreur, jamais un succès", async () => {
    reponse(methode, chemin, 200, "[");
    expect(await erreurDe(appel(banc.client))).toBeInstanceOf(XiboError);
  });

  it("grand identifiant (3 000 000 000) écrit en texte dans la réponse : accepté, rendu en nombre", async () => {
    const grand = 3_000_000_000;
    const c = cheminDe(prefixe, grand);
    reponse(methode, c, 200, JSON.stringify({ [champ]: String(grand) }));
    expect(await appel(banc.client, grand)).toEqual({ [champ]: grand });
  });

  it("délai dépassé : erreur Xibo (indisponible), jamais un succès", async () => {
    const client = banc.nouveauClient({ timeoutMs: 150 });
    banc.mock.control({ type: "http", path: chemin, method: methode, delayMs: 400, body: "[]", contentType: "application/json", times: 1 });
    const erreur = await erreurDe(appel(client));
    expect(erreur).toBeInstanceOf(XiboError);
    expect(erreur).not.toBeInstanceOf(XiboUnexpectedResponseError);
    // POST non idempotent : résultat incertain (la publication relit la playlist avant de recommencer).
    if (methode === "POST") expect((erreur as XiboError).resultatIncertain).toBe(true);
  });
});

describe("QA T21 — simulé : PUT /schedule répondu `[]` ne touche que l'événement visé", () => {
  it("deux événements sur deux groupes : seul celui envoyé change, l'autre est identique", async () => {
    const s = banc.mock.state;
    const groupes = [...s.displayGroups.values()].slice(0, 2).map((g) => g.displayGroupId);
    expect(groupes).toHaveLength(2);
    const camp = await banc.client.createCampaign({ name: "qa-t21", layoutIds: [] });
    const e1 = await banc.client.createScheduleEvent({ ...evenement, campaignId: camp.campaignId, displayGroupIds: [groupes[0]!] });
    const e2 = await banc.client.createScheduleEvent({ ...evenement, campaignId: camp.campaignId, displayGroupIds: [groupes[1]!] });
    const autreAvant = structuredClone(s.events.get(e2.eventId));
    const r = await banc.client.updateScheduleEvent(e1.eventId, {
      ...evenement,
      campaignId: s.events.get(e1.eventId)!.campaignId!,
      displayGroupIds: [groupes[0]!],
      fromDt: "2026-12-06 08:00:00",
      toDt: "2026-12-06 09:00:00",
    });
    expect(r).toEqual({ eventId: e1.eventId });
    expect(s.events.get(e1.eventId)).toMatchObject({ fromDt: "2026-12-06 08:00:00", toDt: "2026-12-06 09:00:00" });
    expect(s.events.get(e2.eventId)).toEqual(autreAvant);
    expect(s.events.size).toBe(2);
  });
});
