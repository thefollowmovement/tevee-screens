// T69 : ce que dit la carte d'un écran quand plusieurs passages se superposent.
import { describe, expect, it } from "vitest";
import { screenNow, type ScreenNowEntry } from "./screen-now";

const entry = (name: string, level: ScreenNowEntry["level"], sure = true): ScreenNowEntry => ({ sourceId: name, name, level, sure });

describe("screenNow", () => {
  it.each([
    ["rien", [], false, null],
    ["express devant tout", [entry("R", "replace"), entry("X", "express")], true, { names: ["X"], sure: true }],
    ["deux campagnes qui remplacent", [entry("A", "replace"), entry("B", "replace")], true, { names: ["A", "B"], sure: true }],
    ["rotation avec contenu habituel", [entry("R", "rotation")], true, null],
    ["rotation sans contenu habituel", [entry("R", "rotation")], false, { names: ["R"], sure: true }],
    ["incertain sous un passage sûr", [entry("A", "replace", false), entry("X", "express")], true, { names: ["X"], sure: true }],
    ["incertain au-dessus d'un passage sûr", [entry("A", "replace"), entry("X", "express", false)], true, { names: ["X", "A"], sure: false }],
    ["incertain au-dessus du contenu habituel", [entry("A", "replace", false)], true, { names: ["A"], sure: false }],
    ["rotation incertaine avec contenu habituel : elle remplaçait peut-être", [entry("R", "rotation", false)], true, { names: ["R"], sure: false }],
    // T75b : le retrait de l'ancienne diffusion express n'a pas abouti, la nouvelle passe.
    ["deux express, une sûre", [entry("Nouvelle", "express"), entry("Ancienne", "express", false), entry("A", "replace", false)], true, { names: ["Nouvelle"], sure: true, maybe: ["Ancienne"] }],
    ["deux express du même nom, une sûre", [entry("Promo", "express"), entry("Promo", "express", false)], true, { names: ["Promo"], sure: true }],
    ["deux anciennes, dont une du même nom que la nouvelle", [entry("Promo", "express"), entry("Promo", "express", false), entry("Ancienne", "express", false)], true, { names: ["Promo"], sure: true, maybe: ["Ancienne"] }],
    ["deux express incertaines", [entry("X", "express", false), entry("Y", "express", false)], true, { names: ["X", "Y"], sure: false }],
    ["rotation incertaine sous un remplacement sûr", [entry("R", "rotation", false), entry("A", "replace")], true, { names: ["A"], sure: true }],
  ] as const)("%s", (_cas, entries, hasContent, expected) => {
    expect(screenNow(entries, hasContent)).toEqual(expected);
  });
});
