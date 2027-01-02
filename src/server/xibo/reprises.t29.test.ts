// T29 (reprises de T23), côté client Xibo :
//   - rapport d'utilisation : `layoutId` en texte fait uniquement de chiffres
//     (« "289" ») accepté et converti ; toute autre valeur reste une erreur ;
//   - `isLayoutPresent` : « absent » seulement sur un 404 qui porte le corps
//     d'erreur JSON de Xibo ; un 404 de proxy / route inconnue (HTML, vide…)
//     n'est jamais pris pour « layout supprimé ».
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { XiboNotFoundError, XiboUnexpectedResponseError } from "./errors";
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

const c = () => banc.client;

async function erreurDe(p: Promise<unknown>): Promise<unknown> {
  try {
    await p;
  } catch (e) {
    return e;
  }
  throw new Error("aucune erreur levée");
}

function rapport(path: string, body: string) {
  banc.mock.control({ type: "http", path, method: "GET", status: 200, body, contentType: "application/json", headers: { "X-Total-Count": "0" } });
}

describe("T29 — rapport d'utilisation avec `layoutId` en texte", () => {
  it("« \"289\" » (playlist) et « \"12\" » (média) : acceptés et convertis en nombres", async () => {
    rapport("/api/playlist/usage/layouts/*", '[{"layoutId":"289","layout":"tevee-ecran-x","campaignId":"64","publishedStatusId":"1","folderId":"2"}]');
    expect(await c().listLayoutsUsingPlaylist(604)).toEqual([
      { layoutId: 289, layout: "tevee-ecran-x", campaignId: 64, publishedStatusId: 1, folderId: 2 },
    ]);
    rapport("/api/library/usage/layouts/*", '{"data":[{"layoutId":"12"},{"layoutId":13}]}');
    expect(await c().listLayoutsUsingMedia(5)).toEqual([{ layoutId: 12 }, { layoutId: 13 }]);
  });

  it.each([
    ["texte vide", '""'],
    ["zéro", '"0"'],
    ["négatif", '"-5"'],
    ["décimal", '"5.0"'],
    ["espaces", '" 5"'],
    ["espace final", '"5 "'],
    ["exposant", '"1e3"'],
    ["hexadécimal", '"0x10"'],
    ["chiffres non latins", '"٢٨٩"'],
    ["trop grand", '"99999999999999999999"'],
    ["lettres", '"abc"'],
    ["booléen", "true"],
    ["null", "null"],
    ["liste", '["5"]'],
  ])("`layoutId` %s : toujours une erreur (jamais « aucun layout »)", async (_titre, valeur) => {
    rapport("/api/playlist/usage/layouts/*", `[{"layoutId":${valeur},"layout":"L"}]`);
    expect(await erreurDe(c().listLayoutsUsingPlaylist(604))).toBeInstanceOf(XiboUnexpectedResponseError);
  });
});

describe("T29 — isLayoutPresent : 404 de Xibo ou 404 d'ailleurs", () => {
  const status404 = (body: string, contentType?: string) =>
    banc.mock.control({ type: "http", path: "/api/layout/status/*", method: "GET", status: 404, body, ...(contentType ? { contentType } : {}) });

  it("layout supprimé dans le Xibo simulé (404 au format Xibo) → absent", async () => {
    const playlist = await c().createPlaylist({ name: "T29" });
    const layout = await c().createFullscreenLayout({ id: playlist.playlistId, type: "playlist" });
    expect(await c().isLayoutPresent(layout.layoutId)).toBe(true);
    await c().deleteLayout(layout.layoutId);
    expect(await c().isLayoutPresent(layout.layoutId)).toBe(false);
  });

  it("404 avec le corps d'erreur JSON de Xibo { error: { message, code, data } } → absent", async () => {
    status404('{"error":{"message":"Layout not found","code":404,"data":[]}}', "application/json");
    expect(await c().isLayoutPresent(77)).toBe(false);
  });

  it.each([
    ["page HTML d'un proxy", "<html><body><h1>404 Not Found</h1>nginx</body></html>", undefined],
    ["corps vide", "", undefined],
    ["JSON sans « error »", '{"message":"Not Found"}', "application/json"],
    ["« error » en texte", '{"error":"Not Found"}', "application/json"],
    ["« error » sans message", '{"error":{"code":404}}', "application/json"],
    ["message vide", '{"error":{"message":"  ","code":404}}', "application/json"],
    ["JSON null", "null", "application/json"],
  ])("404 %s → erreur « réponse inattendue », jamais « absent »", async (_titre, body, contentType) => {
    status404(body, contentType);
    const erreur = await erreurDe(c().isLayoutPresent(77));
    expect(erreur).toBeInstanceOf(XiboUnexpectedResponseError);
    expect(erreur).not.toBeInstanceOf(XiboNotFoundError);
    expect((erreur as XiboUnexpectedResponseError).status).toBe(404);
  });

  it("le drapeau « corps d'erreur de Xibo » n'est posé que pour ce format", async () => {
    // Layout inconnu du Xibo simulé : vrai 404 au format Xibo.
    const xibo = await erreurDe(c().deleteLayout(77));
    expect(xibo).toBeInstanceOf(XiboNotFoundError);
    expect((xibo as XiboNotFoundError).corpsErreurXibo).toBe(true);
    banc.mock.control({ type: "http", path: "/api/layout/*", method: "DELETE", status: 404, body: "<html>404</html>" });
    const html = await erreurDe(c().deleteLayout(77));
    expect(html).toBeInstanceOf(XiboNotFoundError);
    expect((html as XiboNotFoundError).corpsErreurXibo).toBe(false);
  });
});
