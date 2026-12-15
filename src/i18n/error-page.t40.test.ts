// T40 : textes de la page d'erreur imprévue, hors des dictionnaires : mêmes
// exigences qu'eux (deux langues remplies, aucun jargon).
import { describe, expect, it } from "vitest";
import { findClientJargon } from "@/test-utils/jargon";
import { ERROR_PAGE_TEXTS } from "./error-page";
import { LOCALES } from "./locales";

describe("textes de la page d'erreur", () => {
  it.each(LOCALES)("%s : remplis, sans jargon", (locale) => {
    expect(Object.keys(ERROR_PAGE_TEXTS[locale])).toEqual(Object.keys(ERROR_PAGE_TEXTS.fr));
    for (const text of Object.values(ERROR_PAGE_TEXTS[locale])) {
      expect(text.trim()).not.toBe("");
      expect(findClientJargon(text)).toBeNull();
    }
  });

  it("les deux langues sont bien différentes", () => {
    for (const key of ["heading", "text", "retry", "retrying", "home"] as const) {
      expect(ERROR_PAGE_TEXTS.en[key]).not.toBe(ERROR_PAGE_TEXTS.fr[key]);
    }
  });
});
