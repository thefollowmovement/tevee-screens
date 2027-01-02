// T99a : en français, une espace insécable (U+00A0) précède « ; », « : », « ? »
// et « ! ». À 360 px, une espace ordinaire laissait le signe partir seul en
// début de ligne. Dans le source, l'espace insécable s'écrit `\u00a0`
// (séquence d'échappement), jamais le caractère brut, invisible à la relecture.
// L'anglais n'a pas d'espace avant ces signes : il n'est pas concerné.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { ADMIN_DICTIONARIES } from "./admin";
import { DICTIONARIES } from "./index";

const FRENCH: ReadonlyArray<[string, Readonly<Record<string, string>>]> = [
  ["fr", DICTIONARIES.fr],
  ["admin/fr", ADMIN_DICTIONARIES.fr],
];
const ENGLISH: ReadonlyArray<[string, Readonly<Record<string, string>>]> = [
  ["en", DICTIONARIES.en],
  ["admin/en", ADMIN_DICTIONARIES.en],
];

/** Clés dont la valeur contient le motif (pour un message d'échec lisible). */
function keysMatching(dictionary: Readonly<Record<string, string>>, pattern: RegExp): string[] {
  return Object.entries(dictionary)
    .filter(([, value]) => pattern.test(value))
    .map(([key]) => key);
}

describe("T99a — espace insécable avant ; : ? ! en français", () => {
  it.each(FRENCH)("%s : aucune espace ordinaire avant ; : ? !", (_name, dictionary) => {
    expect(keysMatching(dictionary, / [;:?!]/)).toEqual([]);
  });

  it.each(FRENCH)("%s : jamais deux espaces de suite autour du signe", (_name, dictionary) => {
    expect(keysMatching(dictionary, /\s\s[;:?!]|[;:?!]\s\s/)).toEqual([]);
  });

  it.each(FRENCH)("%s : la règle est bien appliquée (des signes précédés d'une insécable)", (_name, dictionary) => {
    expect(keysMatching(dictionary, /\u00a0[;:?!]/).length).toBeGreaterThan(50);
  });

  it.each(ENGLISH)("%s : pas concerné, aucune espace (ordinaire ou insécable) avant ; : ? !", (_name, dictionary) => {
    expect(keysMatching(dictionary, /[ \u00a0\u202f][;:?!]/)).toEqual([]);
    expect(keysMatching(dictionary, /\u00a0/)).toEqual([]);
  });

  it.each(["./fr.ts", "./admin/fr.ts"])("%s : aucun caractère invisible brut dans le source", (path) => {
    const source = readFileSync(fileURLToPath(new URL(path, import.meta.url)), "utf8");
    expect(source).not.toMatch(/[\u00a0\u202f\u2007\u2009\u200b-\u200d\u2060\ufeff]/);
    expect(source).toContain("\\u00a0");
  });
});
