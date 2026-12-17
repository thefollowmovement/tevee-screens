// T14f (reprise T05a) : nom d'écran venu de Xibo nettoyé avant d'être
// enregistré — caractères de contrôle (C0, DEL, C1) et de direction retirés,
// nom de repli si rien ne reste.
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { screens } from "@/server/db/schema";
import type { XiboClient, XiboDisplay } from "@/server/xibo";
import { cleanXiboScreenName, syncScreens } from "./sync";
import { closeSharedDatabase, createBench, type Bench } from "./test-utils";

const FORBIDDEN = /[\u0000-\u001f\u007f-\u009f‎‏‪-‮⁦-⁩]/;

describe("cleanXiboScreenName", () => {
  it.each([
    ["texte normal inchangé", "Vitrine Nord", "Vitrine Nord"],
    ["accents et emoji gardés", "Écran café ☕", "Écran café ☕"],
    ["retour à la ligne et tabulation → espace", "Vitrine\nNord\tBas", "Vitrine Nord Bas"],
    ["caractère nul et échappement retirés", "Vit\u0000rine\u001b[31m", "Vit rine [31m"],
    ["DEL et C1 (U+0085, U+009B)", "A\u007fB\u0085C\u009bD", "A B C D"],
    ["inversion de direction (RLO … PDF)", "Caisse ‮gnp.exe‬", "Caisse gnp.exe"],
    ["isolats de direction (LRI, RLI, FSI, PDI)", "⁦a⁧b⁨c⁩", "abc"],
    ["marques LRM / RLM", "‎Salle‏", "Salle"],
    ["embeddings LRE / RLE / PDF", "‪X‫Y‬", "XY"],
    ["espaces en trop resserrées", "  Salle   du   fond  ", "Salle du fond"],
  ])("%s", (_label, raw, expected) => {
    expect(cleanXiboScreenName(raw)).toBe(expected);
  });

  it.each([
    ["vide", ""],
    ["seulement des contrôles", "\u0000\u0001\u007f\u0085"],
    ["seulement des marques de direction", "‮‏⁦"],
    ["espaces et contrôles", " \n\t‮ "],
    ["pas une chaîne", 42],
    ["absent", undefined],
  ])("%s → chaîne vide (repli chez l'appelant)", (_label, raw) => {
    expect(cleanXiboScreenName(raw)).toBe("");
  });

  it("200 caractères au plus, après nettoyage", () => {
    const cleaned = cleanXiboScreenName("‮".repeat(50) + "x".repeat(5000));
    expect(cleaned).toBe("x".repeat(200));
  });
});

describe("synchro : nom enregistré nettoyé", () => {
  let b: Bench;
  beforeEach(async () => {
    b = await createBench();
  });
  afterEach(async () => {
    await b?.close();
  });
  afterAll(closeSharedDatabase);

  const display = (displayId: number, name: unknown) => ({
    displayId,
    display: name,
    licensed: 1,
    loggedIn: 1,
    lastAccessed: Math.floor(Date.now() / 1000) - 10,
    mediaInventoryStatus: 1,
  });

  it("nouveaux écrans : caractères de contrôle et de direction retirés, repli si vide", async () => {
    const xibo = {
      listDisplays: async () =>
        [
          display(60, "Caisse ‮gnp.exe‬"),
          display(61, "Vitrine\u0000\nNord\u0085"),
          display(62, "‮\u0000‏"),
          display(63, "⁦Salle⁩"),
        ] as unknown as XiboDisplay[],
    } as unknown as XiboClient;
    expect(await syncScreens({ ...b.deps, xibo })).toMatchObject({ ok: true });
    const rows = new Map((await b.handle.db.select().from(screens)).map((r) => [r.xiboDisplayId, r.name]));
    expect(rows.get(60)).toBe("Caisse gnp.exe");
    expect(rows.get(61)).toBe("Vitrine Nord");
    expect(rows.get(62)).toBe("Écran Xibo 62");
    expect(rows.get(63)).toBe("Salle");
    for (const name of rows.values()) expect(name).not.toMatch(FORBIDDEN);
  });
});
