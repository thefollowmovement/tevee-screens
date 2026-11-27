// T16a : langue reçue d'un formulaire, du cookie de la page de connexion ou
// de la base. Toute valeur inconnue ou douteuse → français. (Lecture du cookie
// dans une vraie requête : src/app/langue.t16a.test.tsx.)
import { describe, expect, it } from "vitest";
import { DEFAULT_LOCALE, isLocale, LOCALE_COOKIE, parseLocale } from "./locales";

describe("parseLocale / isLocale", () => {
  it.each([
    ["fr", "fr"],
    ["en", "en"],
    ["EN", "fr"],
    ["en-US", "fr"],
    ["de", "fr"],
    ["", "fr"],
    [" en", "fr"],
    [null, "fr"],
    [undefined, "fr"],
    [42, "fr"],
    [["en"], "fr"],
    [{ toString: () => "en" }, "fr"],
  ] as const)("%j → %s", (value, expected) => {
    expect(parseLocale(value)).toBe(expected);
    expect(isLocale(value)).toBe(value === "fr" || value === "en");
  });

  it("le défaut est le français ; nom du cookie stable", () => {
    expect(DEFAULT_LOCALE).toBe("fr");
    expect(LOCALE_COOKIE).toBe("tevee.langue");
  });
});
