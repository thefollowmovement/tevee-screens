// T77b : sur la carte d'un écran, chaque nom n'est dit qu'une fois.
import { expect, it } from "vitest";
import { screenNow, type ScreenNowEntry } from "./screen-now";

let n = 0;
const entry = (name: string, level: ScreenNowEntry["level"], sure = true): ScreenNowEntry => ({ sourceId: `s${n++}`, name, level, sure });
const old = (name: string) => entry(name, "express", false);

it.each([
  ["deux anciennes du même nom sous une nouvelle", [entry("Soupe", "express"), old("Promo"), old("Café"), old("Promo")], { names: ["Soupe"], sure: true, maybe: ["Promo", "Café"] }],
  ["deux anciennes du même nom, seules", [old("Promo"), old("Café"), old("Promo")], { names: ["Promo", "Café"], sure: false }],
  ["deux anciennes du même nom au-dessus d'une campagne sûre", [old("Promo"), old("Promo"), entry("Midi", "replace")], { names: ["Promo", "Midi"], sure: false }],
  ["même nom à deux niveaux incertains", [old("Midi"), entry("Midi", "replace", false), entry("Soir", "replace", false)], { names: ["Midi", "Soir"], sure: false }],
  ["deux campagnes sûres du même nom", [entry("Midi", "replace"), entry("Soir", "replace"), entry("Midi", "replace")], { names: ["Midi", "Soir"], sure: true }],
  ["nom sûr, aussi incertain plus haut : pas de « peut-être »", [entry("Midi", "replace", false), entry("Midi", "rotation")], { names: ["Midi"], sure: true }],
  ["nom sûr, aussi incertain plus haut, avec un autre nom", [entry("Midi", "replace", false), entry("Midi", "rotation"), entry("Soir", "rotation")], { names: ["Midi", "Soir"], sure: false }],
] as const)("%s", (_cas, entries, expected) => {
  expect(screenNow(entries, false)).toEqual(expected);
});
