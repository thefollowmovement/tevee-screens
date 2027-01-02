// T20 : état de préparation d'un média (champ `released` de GET /library) —
// lecture tolérante (nombre, chaîne, absent) et Xibo simulé qui imite le vrai
// Xibo 4.5.6 (média neuf « en cours de conversion », refus de la mise en page).
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { XiboValidationError } from "./errors";
import { mediaReleaseState, XIBO_PENDING_CONVERSION_TEXT } from "./media-release";
import { demarrerBanc, imageDeTest, type Banc } from "./test-utils";

describe("T20 — mediaReleaseState", () => {
  it.each([
    [0, "converting"],
    ["0", "converting"],
    [" 0 ", "converting"],
    [1, "ready"],
    ["1", "ready"],
    [2, "tooLarge"],
    ["2", "tooLarge"],
    [undefined, "ready"],
    [null, "ready"],
    ["", "ready"],
    ["oui", "ready"],
    [3, "ready"],
  ] as const)("released = %j → %s", (released, expected) => {
    expect(mediaReleaseState({ released })).toBe(expected);
  });

  it("champ absent (ancien Xibo) : prêt", () => {
    expect(mediaReleaseState({})).toBe("ready");
  });
});

let banc: Banc;
beforeAll(async () => {
  banc = await demarrerBanc({}, { mediaConversionMs: 0 });
});
afterAll(async () => {
  await banc.mock.stop();
});
beforeEach(() => {
  banc.mock.reset();
});

/** Lecture faite par le worker (src/worker/jobs/media-ready.ts) : GET /library filtré sur mediaId. */
async function etat(mediaId: number) {
  const m = (await banc.client.listMedia({ mediaId })).find((x) => Number(x.mediaId) === mediaId);
  return m ? mediaReleaseState(m) : "ready";
}

async function envoyer(nom: string): Promise<number> {
  const { mediaId } = await banc.client.uploadMedia({ file: imageDeTest(), fileName: `${nom}.png`, name: nom });
  return mediaId;
}

describe("T20 — Xibo simulé : média en cours de conversion", () => {
  it("par défaut, un média neuf est prêt tout de suite (released = 1 dans GET /library)", async () => {
    const id = await envoyer("tevee-media-a");
    const [m] = await banc.client.listMedia({ mediaId: id });
    expect(m?.released).toBe(1);
    expect(await etat(id)).toBe("ready");
  });

  it("réglage de conversion : released = 0, mise en page refusée (422 « … is pending conversion »), puis prêt", async () => {
    // Conversion longue : aucune course contre l'horloge pendant les vérifications.
    banc.mock.control({ type: "mediaConversion", ms: 60_000 });
    const id = await envoyer("tevee-media-b");
    const [m] = await banc.client.listMedia({ mediaId: id });
    expect(m?.released).toBe(0);
    expect(await etat(id)).toBe("converting");

    const avant = banc.mock.state.layouts.size;
    const erreur = await banc.client.createFullscreenLayout({ id, type: "media" }).catch((e: unknown) => e);
    expect(erreur).toBeInstanceOf(XiboValidationError);
    expect((erreur as Error).message).toContain(`tevee-media-b ${XIBO_PENDING_CONVERSION_TEXT}`);
    expect((erreur as XiboValidationError).status).toBe(422);
    expect((erreur as XiboValidationError).resultatIncertain).toBe(false);
    // Rien n'a été créé.
    expect(banc.mock.state.layouts.size).toBe(avant);

    // Passage automatique à « prêt » : fin de conversion ramenée à 1 ms, puis courte attente.
    expect(await etat(id)).toBe("converting");
    banc.mock.control({ type: "mediaReleased", mediaId: id, released: 0, releaseAfterMs: 1 });
    await new Promise((r) => setTimeout(r, 20));
    expect(await etat(id)).toBe("ready");
    const layout = await banc.client.createFullscreenLayout({ id, type: "media" });
    expect(layout.layoutId).toBeGreaterThan(0);
  });

  it("publication d'une mise en page dont le média repasse en conversion : refusée comme Xibo", async () => {
    const id = await envoyer("tevee-media-c");
    const layout = await banc.client.createFullscreenLayout({ id, type: "media" });
    banc.mock.control({ type: "mediaReleased", mediaId: id, released: 0 });
    await expect(banc.client.publishLayout(layout.layoutId)).rejects.toThrow(XIBO_PENDING_CONVERSION_TEXT);
  });

  it("image trop grande (released = 2) : lue « trop grande », mise en page refusée", async () => {
    const id = await envoyer("tevee-media-d");
    banc.mock.control({ type: "mediaReleased", mediaId: id, released: 2 });
    expect((await banc.client.listMedia({ mediaId: id }))[0]?.released).toBe(2);
    expect(await etat(id)).toBe("tooLarge");
    await expect(banc.client.createFullscreenLayout({ id, type: "media" })).rejects.toThrow(/is too large/);
  });

  it("released renvoyé en chaîne ou absent par Xibo : lu correctement", async () => {
    const corps = (media: object) =>
      banc.mock.control({ type: "http", method: "GET", path: "/api/library", status: 200, contentType: "application/json", body: JSON.stringify([media]), times: 1 });
    corps({ mediaId: 41, name: "x", mediaType: "image", duration: 10, released: "0" });
    expect(await etat(41)).toBe("converting");
    corps({ mediaId: 41, name: "x", mediaType: "image", duration: 10, released: "2" });
    expect(await etat(41)).toBe("tooLarge");
    corps({ mediaId: 41, name: "x", mediaType: "image", duration: 10 });
    expect(await etat(41)).toBe("ready");
    // Média introuvable : « prêt » (comportement d'avant : Xibo décidera).
    expect(await etat(999_999)).toBe("ready");
  });

  it("GET /library est appelé avec le filtre mediaId (nom du swagger)", async () => {
    const id = await envoyer("tevee-media-e");
    const avant = banc.mock.requests().length;
    await etat(id);
    const [req] = banc.mock.requests().slice(avant).filter((r) => r.path === "/api/library");
    expect(req?.queryParams).toContain("mediaId");
  });

  it("réglages de contrôle invalides refusés", () => {
    expect(() => banc.mock.control({ type: "mediaReleased", mediaId: 123456, released: 0 })).toThrow(/inconnu/);
    expect(() => banc.mock.control({ type: "mediaConversion", ms: -1 })).toThrow();
  });
});
