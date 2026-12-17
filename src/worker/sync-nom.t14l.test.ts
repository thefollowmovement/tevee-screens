// T14l (reprise T14k) : une moitié d'emoji isolée (substitut UTF-16 seul) dans
// le nom envoyé par Xibo est retirée avant le reste du nettoyage ; PostgreSQL
// l'écrivait « � ». Les emojis entiers ne changent pas.
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { screens } from "@/server/db/schema";
import { cleanXiboScreenName, syncScreens } from "./sync";
import { closeSharedDatabase, createBench, type Bench } from "./test-utils";

const HIGH = "\ud83e"; // 1re moitié de U+1F950 (croissant)
const LOW = "\udd50"; // 2de moitié de U+1F950
const CROISSANT = "\u{1F950}";
const FLAG_FR = "\u{1F1EB}\u{1F1F7}";
const FAMILY = "\u{1F468}‍\u{1F469}‍\u{1F467}";
const THUMB_SKIN = "\u{1F44D}\u{1F3FD}";
const wellFormed = (s: string) => !/[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/.test(s);

describe("cleanXiboScreenName — moitiés d'emoji isolées (T14l)", () => {
  it.each([
    ["moitié haute au début", `${HIGH}Vitrine`, "Vitrine"],
    ["moitié haute au milieu", `Vit${HIGH}rine`, "Vitrine"],
    ["moitié haute à la fin", `Vitrine${HIGH}`, "Vitrine"],
    ["moitié basse au début", `${LOW}Vitrine`, "Vitrine"],
    ["moitié basse au milieu", `Vit${LOW}rine`, "Vitrine"],
    ["moitié basse à la fin", `Vitrine${LOW}`, "Vitrine"],
    ["moitié isolée entre deux espaces", `Salle ${HIGH} Bar`, "Salle Bar"],
    ["moitiés inversées (basse puis haute)", `Salle${LOW}${HIGH}`, "Salle"],
  ])("%s : retirée", (_label, raw, expected) => {
    const cleaned = cleanXiboScreenName(raw);
    expect(cleaned).toBe(expected);
    expect(wellFormed(cleaned)).toBe(true);
  });

  it("mélangée à de vrais emojis : les emojis entiers restent, la moitié seule part", () => {
    expect(cleanXiboScreenName(`${HIGH}${CROISSANT} Café`)).toBe(`${CROISSANT} Café`);
    expect(cleanXiboScreenName(`Café ${CROISSANT}${LOW}`)).toBe(`Café ${CROISSANT}`);
    expect(cleanXiboScreenName(`${HIGH}${HIGH}${LOW}`)).toBe(CROISSANT);
    expect(cleanXiboScreenName(`Terrasse ${FLAG_FR}${HIGH} ${FAMILY} ${LOW}${THUMB_SKIN}`)).toBe(
      `Terrasse ${FLAG_FR} ${FAMILY} ${THUMB_SKIN}`,
    );
  });

  it("emojis entiers, drapeaux, familles, couleurs de peau : inchangés", () => {
    const name = `Salle ${CROISSANT} ${FLAG_FR} ${FAMILY} ${THUMB_SKIN}`;
    expect(cleanXiboScreenName(name)).toBe(name);
  });

  it("deux moitiés séparées par un invisible retiré ne se recollent pas en faux emoji", () => {
    expect(cleanXiboScreenName(`A${HIGH}​${LOW}B`)).toBe("AB");
  });

  it("nom fait uniquement de moitiés isolées (et d'espaces) : vide, comme un nom vide", () => {
    expect(cleanXiboScreenName(HIGH)).toBe("");
    expect(cleanXiboScreenName(`${LOW}${HIGH} ${LOW}`)).toBe("");
    expect(cleanXiboScreenName(HIGH.repeat(1000))).toBe("");
    expect(cleanXiboScreenName("")).toBe("");
  });

  it("coupure à 200 inchangée : les moitiés retirées ne comptent pas", () => {
    expect(cleanXiboScreenName(HIGH + "x".repeat(200) + LOW)).toBe("x".repeat(200));
    expect(cleanXiboScreenName("x".repeat(199) + LOW + CROISSANT)).toBe("x".repeat(199));
    expect(cleanXiboScreenName("x".repeat(198) + HIGH + CROISSANT)).toBe("x".repeat(198) + CROISSANT);
  });
});

describe("synchro contre le Xibo simulé : moitiés d'emoji isolées (T14l)", () => {
  let b: Bench;
  beforeEach(async () => {
    b = await createBench();
  });
  afterEach(async () => {
    await b?.close();
  });
  afterAll(closeSharedDatabase);

  const addDisplay = (displayId: number, name: string) => {
    const model = b.mock.state.displays.get(1)!;
    b.mock.state.displays.set(displayId, { ...model, displayId, display: name });
  };

  it("nouvel écran : pas de « � » en base ; nom fait seulement de moitiés → nom de repli (comme un nom vide)", async () => {
    addDisplay(70, `Vitrine ${HIGH}${CROISSANT}${LOW}`);
    addDisplay(71, `${LOW}${HIGH}`);
    addDisplay(72, "");
    const result = await syncScreens(b.deps);
    expect(result).toMatchObject({ ok: true });
    const rows = new Map((await b.handle.db.select().from(screens)).map((r) => [r.xiboDisplayId, r.name]));
    expect(rows.get(70)).toBe(`Vitrine ${CROISSANT}`);
    expect(rows.get(71)).toBe("Écran Xibo 71");
    expect(rows.get(72)).toBe("Écran Xibo 72");
    for (const name of rows.values()) expect(name).not.toContain("�");
  });
});
