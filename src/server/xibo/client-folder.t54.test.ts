// T54 : les deux files du worker peuvent demander en même temps le dossier Xibo
// du même client → jamais deux dossiers.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { clientFolderName, findOrCreateClientFolder } from "./client-folder";
import { demarrerBanc, type Banc } from "./test-utils";

let b: Banc;
beforeEach(async () => {
  b = await demarrerBanc();
});
afterEach(async () => {
  await b?.mock.stop();
});

const folders = (clientId: string) => [...b.mock.state.folders.values()].filter((f) => f.text === clientFolderName(clientId));

describe("T54 — findOrCreateClientFolder en même temps", () => {
  it("cinq appels simultanés pour un client (deux clients Xibo différents) : un seul dossier, le même pour tous", async () => {
    const other = b.nouveauClient();
    const found = await Promise.all([b.client, other, b.client, other, b.client].map((x) => findOrCreateClientFolder(x, "a")));
    expect(folders("a")).toHaveLength(1);
    expect(new Set(found.map((f) => f.id))).toEqual(new Set([folders("a")[0]!.id]));
    expect(b.calls("/api/folders", "POST")).toBe(1);
  });

  it("chaque client a le sien", async () => {
    const [a, c] = await Promise.all([findOrCreateClientFolder(b.client, "a"), findOrCreateClientFolder(b.client, "c")]);
    expect(a.id).not.toBe(c.id);
    expect([folders("a").length, folders("c").length]).toEqual([1, 1]);
  });

  it("l'échec du premier ne fait pas échouer le deuxième", async () => {
    b.mock.control({ type: "http", method: "POST", path: "/api/folders", status: 422, body: "{}", contentType: "application/json", times: 1 });
    const [first, second] = await Promise.allSettled([
      findOrCreateClientFolder(b.client, "a"),
      findOrCreateClientFolder(b.client, "a"),
    ]);
    expect(first.status).toBe("rejected");
    expect(second.status).toBe("fulfilled");
    expect(folders("a")).toHaveLength(1);
  });

  it("création faite mais réponse perdue : retrouvée, toujours un seul dossier", async () => {
    b.mock.control({ type: "http", method: "POST", path: "/api/folders", status: 500, afterHandler: true, times: 1 });
    const found = await Promise.all([findOrCreateClientFolder(b.client, "a"), findOrCreateClientFolder(b.client, "a")]);
    expect(folders("a")).toHaveLength(1);
    expect(new Set(found.map((f) => f.id)).size).toBe(1);
  });
});
