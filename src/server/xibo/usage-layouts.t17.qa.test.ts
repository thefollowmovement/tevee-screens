// QA T17 : cas limites de GET /playlist/usage/layouts/{playlistId} côté client.
// Réponse réelle du vrai Xibo 4.5.6 (Mehdi) quand la playlist n'est pas utilisée :
//   HTTP/1.1 200 OK, X-Total-Count: 0, Content-Type: application/json,
//   Content-Length: 49, {"data":"Specified Playlist item is not in use."}
// Règle (docs/decisions.md, T17) : liste vide SEULEMENT si `data` est une
// chaîne ET l'en-tête X-Total-Count vaut 0 ; toute autre forme = erreur.
// Ici : casse / espaces / valeurs multiples de l'en-tête, corps limites,
// panne 500, délai, token expiré, et « jamais perdre un layout listé ».
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { XiboError, XiboUnexpectedResponseError } from "./errors";
import { demarrerBanc, type Banc } from "./test-utils";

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

const CORPS_REEL = '{"data":"Specified Playlist item is not in use."}';
const ROUTE = "/api/playlist/usage/layouts/*";

/**
 * Réponse brute injectée. Les valeurs d'en-tête peuvent être des listes :
 * Node écrit alors une ligne d'en-tête par valeur (vraies valeurs multiples).
 */
function reponse(
  body: string,
  headers: Record<string, string | string[]> = {},
  options: { status?: number; contentType?: string; times?: number } = {},
) {
  banc.mock.control({
    type: "http",
    path: ROUTE,
    method: "GET",
    status: options.status ?? 200,
    body,
    contentType: options.contentType ?? "application/json",
    headers: headers as Record<string, string>,
    ...(options.times !== undefined ? { times: options.times } : {}),
  });
}

async function erreurDe(promesse: Promise<unknown>): Promise<unknown> {
  try {
    await promesse;
  } catch (e) {
    return e;
  }
  throw new Error("Une erreur était attendue, l'appel a réussi (« aucun layout » inventé ?).");
}

describe("QA T17 — en-tête X-Total-Count : casse, espaces, valeurs multiples", () => {
  it("octets exacts du vrai Xibo (Content-Length: 49) → liste vide", async () => {
    expect(Buffer.byteLength(CORPS_REEL)).toBe(49);
    reponse(CORPS_REEL, { "X-Total-Count": "0", "Content-Length": "49" });
    expect(await banc.client.listLayoutsUsingPlaylist(604)).toEqual([]);
  });

  it.each([["x-total-count"], ["X-TOTAL-COUNT"], ["X-Total-count"]])(
    "nom d'en-tête en casse différente (%s) → liste vide (HTTP : noms insensibles à la casse)",
    async (nom) => {
      reponse(CORPS_REEL, { [nom]: "0" });
      expect(await banc.client.listLayoutsUsingPlaylist(604)).toEqual([]);
    },
  );

  it("valeur précédée d'espaces (« X-Total-Count:   0 ») → liste vide (espaces hors valeur en HTTP)", async () => {
    reponse(CORPS_REEL, { "X-Total-Count": "  0" });
    expect(await banc.client.listLayoutsUsingPlaylist(604)).toEqual([]);
  });

  // Corrigé en T14zc (valeur comparée sans espaces ni tabulations de début et
  // de fin). Ancien défaut mineur, sans danger : `fetch` (undici) garde les
  // espaces de FIN d'une valeur d'en-tête (« 0  »), alors qu'en HTTP (RFC 9110
  // § 5.5) ils ne font pas partie de la valeur. Le client compare la valeur
  // brute à « 0 » : il répond « réponse inattendue » au lieu de « aucun layout ».
  // Sens sûr (erreur, jamais un faux « aucun layout ») ; un vrai Xibo derrière
  // Apache/nginx n'envoie pas ces espaces. Correction possible : `.trim()`.
  it("[corrigé en T14zc] valeur suivie d'espaces (« 0  ») → liste vide (RFC 9110 : espaces hors valeur)", async () => {
    reponse(CORPS_REEL, { "X-Total-Count": "0  " });
    expect(await banc.client.listLayoutsUsingPlaylist(604)).toEqual([]);
  });

  it("Content-Type avec charset (application/json; charset=utf-8) → liste vide", async () => {
    reponse(CORPS_REEL, { "X-Total-Count": "0" }, { contentType: "application/json; charset=utf-8" });
    expect(await banc.client.listLayoutsUsingPlaylist(604)).toEqual([]);
  });

  it.each([
    ["deux lignes « 0 » et « 0 »", ["0", "0"]],
    ["deux lignes « 0 » et « 1 »", ["0", "1"]],
    ["deux lignes « 1 » et « 0 »", ["1", "0"]],
    ["une ligne « 0, 0 »", "0, 0"],
    ["« 0 » suivi d'un autre texte", "0 layouts"],
    ["« -0 »", "-0"],
    ["« +0 »", "+0"],
    ["« 0x0 »", "0x0"],
  ])("valeurs multiples ou douteuses (%s) → erreur, jamais « aucun layout »", async (_titre, valeur) => {
    reponse(CORPS_REEL, { "X-Total-Count": valeur });
    const erreur = await erreurDe(banc.client.listLayoutsUsingPlaylist(604));
    expect(erreur).toBeInstanceOf(XiboUnexpectedResponseError);
    expect((erreur as Error).message).toContain("GET /playlist/usage/layouts/{playlistId}");
  });

  it("autre en-tête « total » (X-Total, Total-Count) à 0 mais pas X-Total-Count → erreur", async () => {
    reponse(CORPS_REEL, { "X-Total": "0", "Total-Count": "0" });
    expect(await erreurDe(banc.client.listLayoutsUsingPlaylist(604))).toBeInstanceOf(XiboUnexpectedResponseError);
  });
});

describe("QA T17 — corps limites", () => {
  it("{\"data\":\"\"} avec X-Total-Count: 0 → liste vide (règle : une chaîne, son texte n'est pas comparé)", async () => {
    // Choix documenté (le texte peut être traduit selon la langue du CMS).
    reponse('{"data":""}', { "X-Total-Count": "0" });
    expect(await banc.client.listLayoutsUsingPlaylist(604)).toEqual([]);
  });

  it("phrase traduite (CMS en français) avec X-Total-Count: 0 → liste vide", async () => {
    reponse('{"data":"La playlist indiquée n\'est pas utilisée."}', { "X-Total-Count": "0" });
    expect(await banc.client.listLayoutsUsingPlaylist(604)).toEqual([]);
  });

  it.each([
    ["{\"data\":null}", '{"data":null}'],
    ["{\"Data\":…} (clé en majuscule)", '{"Data":"Specified Playlist item is not in use."}'],
    ["{\"data\":[\"texte\"]} (liste de textes)", '{"data":["Specified Playlist item is not in use."]}'],
    ["{\"error\":…} avec un 200", '{"error":{"message":"Playlist not found"}}'],
  ])("%s avec X-Total-Count: 0 → erreur", async (_titre, body) => {
    reponse(body, { "X-Total-Count": "0" });
    expect(await erreurDe(banc.client.listLayoutsUsingPlaylist(604))).toBeInstanceOf(XiboUnexpectedResponseError);
  });

  it.each([
    ["200, corps vide", 200, ""],
    ["200, espaces seuls", 200, "   "],
    ["204, sans corps", 204, ""],
  ])("réponse vide (%s) avec X-Total-Count: 0 → erreur", async (_titre, status, body) => {
    reponse(body, { "X-Total-Count": "0" }, { status });
    expect(await erreurDe(banc.client.listLayoutsUsingPlaylist(604))).toBeInstanceOf(XiboUnexpectedResponseError);
  });

  it("page HTML (portail, page de connexion) avec un 200 et X-Total-Count: 0 → erreur", async () => {
    reponse("<html><body>Specified Playlist item is not in use.</body></html>", { "X-Total-Count": "0" }, { contentType: "text/html" });
    expect(await erreurDe(banc.client.listLayoutsUsingPlaylist(604))).toBeInstanceOf(XiboError);
  });

  it("JSON tronqué → erreur", async () => {
    reponse('{"data":"Specified Playlist', { "X-Total-Count": "0" });
    expect(await erreurDe(banc.client.listLayoutsUsingPlaylist(604))).toBeInstanceOf(XiboError);
  });

  it("liste NON vide avec X-Total-Count: 0 (en-tête faux) → les layouts sont gardés, jamais perdus", async () => {
    reponse('[{"layoutId":12,"layout":"tevee-ecran-x"}]', { "X-Total-Count": "0" });
    expect(await banc.client.listLayoutsUsingPlaylist(604)).toEqual([{ layoutId: 12, layout: "tevee-ecran-x" }]);
  });

  it("{data:[…]} non vide avec X-Total-Count: 0 → les layouts sont gardés", async () => {
    reponse('{"data":[{"layoutId":12}]}', { "X-Total-Count": "0" });
    expect((await banc.client.listLayoutsUsingPlaylist(604)).map((l) => l.layoutId)).toEqual([12]);
  });

  it("forme « grid » complète {draw, recordsTotal, data:[…]} → les layouts sont lus", async () => {
    reponse('{"draw":1,"recordsTotal":1,"recordsFiltered":1,"data":[{"layoutId":44,"layout":"L"}]}', { "X-Total-Count": "1" });
    expect((await banc.client.listLayoutsUsingPlaylist(604)).map((l) => l.layoutId)).toEqual([44]);
  });
});

describe("QA T17 — pannes de Xibo pendant la lecture", () => {
  it("500 puis réponse réelle : nouvel essai (GET idempotent) → liste vide", async () => {
    const client = banc.nouveauClient({ retries: 2, retryBaseDelayMs: 0 });
    banc.mock.control({ type: "http", path: ROUTE, method: "GET", status: 500, times: 1 });
    const playlist = await client.createPlaylist({ name: "QA T17 500" });
    expect(await client.listLayoutsUsingPlaylist(playlist.playlistId)).toEqual([]);
    expect(banc.calls(`/api/playlist/usage/layouts/${playlist.playlistId}`, "GET")).toBe(2);
  });

  it("500 persistant → erreur Xibo (jamais « aucun layout »)", async () => {
    banc.mock.control({ type: "http", path: ROUTE, method: "GET", status: 500 });
    const erreur = await erreurDe(banc.client.listLayoutsUsingPlaylist(604));
    expect(erreur).toBeInstanceOf(XiboError);
  });

  it("délai dépassé → erreur (jamais « aucun layout »)", async () => {
    const client = banc.nouveauClient({ retries: 0, timeoutMs: 150 });
    banc.mock.control({ type: "http", path: ROUTE, method: "GET", delayMs: 600, body: CORPS_REEL, contentType: "application/json", headers: { "X-Total-Count": "0" } });
    expect(await erreurDe(client.listLayoutsUsingPlaylist(604))).toBeInstanceOf(XiboError);
  });

  it("coupure réseau → erreur", async () => {
    const client = banc.nouveauClient({ retries: 0 });
    banc.mock.control({ type: "http", path: ROUTE, method: "GET", network: true });
    expect(await erreurDe(client.listLayoutsUsingPlaylist(604))).toBeInstanceOf(XiboError);
  });

  it("token expiré (401 une fois) : nouveau token puis réponse réelle → liste vide", async () => {
    const client = banc.nouveauClient({ retries: 0 });
    const playlist = await client.createPlaylist({ name: "QA T17 401" });
    banc.mock.control({ type: "http", path: ROUTE, method: "GET", status: 401, body: '{"error":"access_denied"}', contentType: "application/json", times: 1 });
    expect(await client.listLayoutsUsingPlaylist(playlist.playlistId)).toEqual([]);
  });

  it("playlist supprimée entre-temps (404) → erreur « introuvable », pas une liste vide", async () => {
    expect(await erreurDe(banc.client.listLayoutsUsingPlaylist(987654))).toBeInstanceOf(XiboError);
  });
});
