// T201 — QA : textes du changement d'adresse e-mail (`admin.emailChange.*`).
// Français : espace insécable avant « : ; ? ! » et à l'intérieur des guillemets,
// « 72 heures » insécable, aucune espace double. Anglais : aucun signe ni
// mot français. Les deux dictionnaires ont les mêmes clés et les mêmes paramètres.
// Aucune date dans ce fichier.
import { describe, expect, it } from "vitest";
import { adminEn } from "@/i18n/admin/en";
import { adminFr } from "@/i18n/admin/fr";

const NBSP = "\u00a0";
const keys = (dict: Record<string, string>) => Object.keys(dict).filter((k) => k.startsWith("admin.emailChange."));
const fr = adminFr as Record<string, string>;
const en = adminEn as Record<string, string>;
const params = (text: string) => [...text.matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort();

describe("T201 QA — textes du changement d'adresse", () => {
  it("mêmes clés en français et en anglais, non vides, mêmes paramètres", () => {
    expect(keys(fr).sort()).toEqual(keys(en).sort());
    for (const key of keys(fr)) {
      expect(fr[key]!.trim(), key).not.toBe("");
      expect(en[key]!.trim(), key).not.toBe("");
      expect(params(fr[key]!), key).toEqual(params(en[key]!));
    }
  });

  it("les clés ajoutées par T201 existent toutes", () => {
    const held = ["Account", "Client", "Both"];
    const added = [
      "helpNoPassword",
      "neverInvited",
      "resendHint",
      "initialPasswordHint",
      "noticesQueuedOldHeld",
      "invitationWaitingHeld",
      ...held.map((h) => `resendAfterReactivation${h}`),
      ...held.map((h) => `initialPasswordAfterReactivation${h}`),
    ].map((k) => `admin.emailChange.${k}`);
    for (const key of added) {
      expect(fr[key], key).toBeTypeOf("string");
      expect(en[key], key).toBeTypeOf("string");
    }
  });

  it("français : insécables avant « : ; ? ! », dans les guillemets et dans « 72 heures » ; aucune espace double", () => {
    for (const key of keys(fr)) {
      const text = fr[key]!;
      expect(text, key).not.toMatch(/ [:;?!»]/);
      expect(text, key).not.toMatch(/« /);
      for (const m of text.matchAll(/[;?!»]/g)) expect(text[m.index! - 1], `${key} : « ${text} »`).toBe(NBSP);
      for (const m of text.matchAll(/:/g)) expect(text[m.index! - 1], `${key} : « ${text} »`).toBe(NBSP);
      for (const m of text.matchAll(/«/g)) expect(text[m.index! + 1], key).toBe(NBSP);
      expect(text, key).not.toMatch(/72 heures/);
      expect(text, key).not.toMatch(/[ \u00a0]{2}/);
      expect(text, key).not.toMatch(/"/);
    }
  });

  it("anglais : ni guillemets français, ni insécable, ni lettre accentuée, ni espace avant la ponctuation", () => {
    for (const key of keys(en)) {
      const text = en[key]!;
      expect(text, key).not.toMatch(/[«»\u00a0àâçéèêëîïôûùüÿœ]/i);
      expect(text, key).not.toMatch(/ [:;?!.,]/);
      expect(count(text, "“"), key).toBe(count(text, "”"));
      expect(text, key).not.toMatch(/\b(compte|adresse|fiche|envoi|réglé)\b/i);
    }
  });

  it("phrases nouvelles : aucune ne parle d'un mot de passe qui « ne change pas » pour un compte sans mot de passe", () => {
    expect(fr["admin.emailChange.helpNoPassword"]).not.toMatch(/ne change pas/);
    expect(en["admin.emailChange.helpNoPassword"]).not.toMatch(/does not change/);
    expect(fr["admin.emailChange.neverInvited"]).not.toMatch(/plus valable/);
    expect(en["admin.emailChange.neverInvited"]).not.toMatch(/no longer valid/);
  });
});

function count(text: string, part: string): number {
  return text.split(part).length - 1;
}
