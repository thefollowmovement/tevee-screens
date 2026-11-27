// T16a : langue lue dans le cookie de la page de connexion. Toute valeur
// inconnue ou douteuse → français.
import { describe, expect, it } from "vitest";
import { DEFAULT_LOCALE, isLocale, LOCALE_COOKIE, localeFromCookieHeader, parseLocale } from "./locales";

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

  it("le défaut est le français", () => {
    expect(DEFAULT_LOCALE).toBe("fr");
  });
});

describe("localeFromCookieHeader", () => {
  it.each([
    [null, "fr"],
    ["", "fr"],
    [`${LOCALE_COOKIE}=en`, "en"],
    [`${LOCALE_COOKIE}=fr`, "fr"],
    [`autre=1; ${LOCALE_COOKIE}=en; tevee.session_token=abc.def`, "en"],
    [`${LOCALE_COOKIE}= en `, "en"],
    [`${LOCALE_COOKIE}=de`, "fr"],
    [`${LOCALE_COOKIE}=EN`, "fr"],
    [`${LOCALE_COOKIE}=en%00`, "fr"],
    [`${LOCALE_COOKIE}=<script>`, "fr"],
    [`${LOCALE_COOKIE}=${"e".repeat(5000)}`, "fr"],
    [`${LOCALE_COOKIE}`, "fr"],
    [`x${LOCALE_COOKIE}=en`, "fr"],
    // Deux cookies du même nom : on ne devine pas lequel compte.
    [`${LOCALE_COOKIE}=en; ${LOCALE_COOKIE}=fr`, "fr"],
    [`${LOCALE_COOKIE}=en; ${LOCALE_COOKIE}=en`, "fr"],
  ] as const)("%j → %s", (header, expected) => {
    expect(localeFromCookieHeader(header)).toBe(expected);
  });
});
