// T16a : dictionnaires français / anglais. Le français est la référence ;
// chaque clé doit exister dans les deux langues, non vide, avec les mêmes
// paramètres `{nom}`. Une clé manquante est aussi une erreur de typecheck
// (voir le `@ts-expect-error` plus bas : si l'erreur disparaissait, le
// typecheck échouerait).
import { describe, expect, it } from "vitest";
import { findClientJargon, findProgrammingJargon } from "@/test-utils/jargon";
import { en, type Dictionary } from "./en";
import { fr } from "./fr";
import {
  DICTIONARIES,
  interpolate,
  interpolateParts,
  LOCALES,
  template,
  translate,
  translatePlural,
  translateRef,
  translator,
  type MessageKey,
} from "./index";

const placeholders = (text: string) => [...text.matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort();
const keys = Object.keys(fr) as MessageKey[];

describe("dictionnaires : parité français / anglais", () => {
  it("mêmes clés dans les deux langues (aucune en plus, aucune en moins)", () => {
    expect(Object.keys(en).sort()).toEqual([...keys].sort());
    expect(Object.keys(DICTIONARIES).sort()).toEqual([...LOCALES].sort());
  });

  it.each(LOCALES)("%s : chaque valeur est un texte non vide", (locale) => {
    for (const key of keys) {
      const value = DICTIONARIES[locale][key];
      expect(typeof value, `${locale} ${key}`).toBe("string");
      expect(value.trim(), `${locale} ${key}`).not.toBe("");
    }
  });

  it("mêmes paramètres {nom} dans les deux langues, pour chaque clé", () => {
    for (const key of keys) {
      expect(placeholders(en[key]), key).toEqual(placeholders(fr[key]));
    }
  });

  it("pluriels : chaque clé `….one` a sa clé `….other` et inversement, avec {count}", () => {
    for (const key of keys) {
      const one = key.endsWith(".one");
      const other = key.endsWith(".other");
      if (!one && !other) continue;
      const base = key.slice(0, key.lastIndexOf("."));
      expect(keys, key).toContain(`${base}.one`);
      expect(keys, key).toContain(`${base}.other`);
      expect(placeholders(fr[key]), key).toContain("count");
    }
  });

  it("aucun mot de Xibo ni terme technique (code d'erreur, chemin, programmation) dans ce que voit le commerçant", () => {
    const found: string[] = [];
    for (const locale of LOCALES) {
      for (const key of keys) {
        const text = DICTIONARIES[locale][key];
        // Seul le menu de l'équipe Tevee peut nommer Xibo (jamais un terme de programmation).
        const jargon = key.startsWith("nav.admin.") ? findProgrammingJargon(text) : findClientJargon(text);
        if (jargon !== null) found.push(`${locale} ${key} : « ${jargon} » dans « ${text} »`);
      }
    }
    expect(found).toEqual([]);
  });

  it("une clé manquante en anglais est une erreur de typecheck", () => {
    const { "login.submit": removed, ...withoutOneKey } = en;
    // @ts-expect-error — le type Dictionary exige toutes les clés du français.
    const incomplete: Dictionary = withoutOneKey;
    expect(removed).toBe("Sign in");
    expect(Object.keys(incomplete)).not.toContain("login.submit");
  });
});

describe("translate / translateRef / translator", () => {
  it("texte de la langue demandée, paramètres remplacés", () => {
    expect(translate("fr", "login.submit")).toBe("Se connecter");
    expect(translate("en", "login.submit")).toBe("Sign in");
    expect(translate("fr", "settings.closesAt", { time: "23:30" })).toBe("Ferme à 23:30");
    expect(translate("en", "settings.closesAt", { time: "11:30\u00a0PM" })).toBe("Closes at 11:30\u00a0PM");
    expect(translate("fr", "error.restaurant.nameLength", { max: 100 })).toBe(
      "Le nom du restaurant doit faire entre 1 et 100 caractères.",
    );
  });

  it("message rendu par code : même code, texte de chaque langue", () => {
    const ref = { key: "error.restaurant.nameLength", params: { max: 100 } } as const;
    expect(translateRef("fr", ref)).toBe("Le nom du restaurant doit faire entre 1 et 100 caractères.");
    expect(translateRef("en", ref)).toBe("The restaurant name must be between 1 and 100 characters long.");
  });

  it("translator(locale) : raccourci lié à une langue", () => {
    const t = translator("en");
    expect(t("shell.signOut")).toBe("Sign out");
    expect(t("settings.restaurantFormLabel", { name: "Bastille" })).toBe("Settings for Bastille");
  });

  it("une valeur de paramètre n'est jamais réinterprétée (pas de remplacement en cascade)", () => {
    expect(translate("fr", "settings.restaurantFormLabel", { name: "{name} $& $1" })).toBe("Réglages de {name} $& $1");
  });

  it("interpolate : paramètre absent laissé tel quel", () => {
    expect(interpolate("A {x} B {y}", { x: 1 })).toBe("A 1 B {y}");
  });

  it("interpolateParts : insère des éléments autour du texte", () => {
    const strong = { tag: "strong" };
    expect(interpolateParts(template("fr", "banner.text"), { client: strong })).toEqual([
      "Vous êtes dans l'espace de ",
      strong,
    ]);
    expect(interpolateParts(template("en", "banner.text"), { client: strong })).toEqual([
      "You are in the space of ",
      strong,
    ]);
    expect(interpolateParts("{a} et {b}", { a: 1, b: 2 })).toEqual([1, " et ", 2]);
  });
});

describe("translatePlural : règles de chaque langue", () => {
  it("français : 0 et 1 au singulier", () => {
    expect(translatePlural("fr", "settings.screenCount", 0)).toBe("0 écran");
    expect(translatePlural("fr", "settings.screenCount", 1)).toBe("1 écran");
    expect(translatePlural("fr", "settings.screenCount", 2)).toBe("2 écrans");
    expect(translatePlural("fr", "error.login.tooManyAttempts", 1)).toBe("Trop de tentatives. Réessayez dans 1 minute.");
    expect(translatePlural("fr", "error.login.tooManyAttempts", 15)).toBe(
      "Trop de tentatives. Réessayez dans 15 minutes.",
    );
  });

  it("anglais : seulement 1 au singulier", () => {
    expect(translatePlural("en", "settings.screenCount", 0)).toBe("0 screens");
    expect(translatePlural("en", "settings.screenCount", 1)).toBe("1 screen");
    expect(translatePlural("en", "settings.screenCount", 2)).toBe("2 screens");
    expect(translatePlural("en", "error.login.tooManyAttempts", 1)).toBe("Too many attempts. Try again in 1 minute.");
  });
});
