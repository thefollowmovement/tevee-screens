// QA T09e (réponse 5 de Mehdi) : emojis refusés dans le nom, cas limites.
import { describe, expect, it } from "vitest";
import { containsEmoji, MESSAGES as M, validateCampaignRule, type CampaignRuleInput } from "./validate";

const NOW = new Date("2026-11-26T10:00:00+01:00");
const input = (name: string): CampaignRuleInput => ({
  name,
  frequency: "daily",
  allDay: true,
  startDate: "2026-12-01",
  endDate: "2026-12-31",
  mode: "replace",
});
const nameError = (name: string, creating = true) => {
  const r = validateCampaignRule(input(name), NOW, { creating });
  return r.ok ? null : (r.errors.name ?? null);
};

describe("QA T09e — emojis refusés (création et modification)", () => {
  it.each([
    ["famille ZWJ", "Famille 👨‍👩‍👧"],
    ["drapeau arc-en-ciel (FE0F + ZWJ)", "Fierté 🏳️‍🌈"],
    ["drapeau France (indicateurs régionaux)", "Soirée 🇫🇷"],
    ["pouce avec teinte", "Merci 👍🏽"],
    ["keycap 1", "Menu 1️⃣"],
    ["keycap #", "Promo #️⃣"],
    ["keycap sans FE0F (1 + U+20E3)", "Menu 1⃣"],
    ["tasse (plan de base, présentation emoji)", "Pause ☕"],
    ["mains en cœur (Unicode 14)", "Merci 🫶"],
    ["Café ☕", "Café ☕"],
    ["emoji seul au milieu d'espaces", "   🎉   "],
    ["emoji entre deux mots séparés d'espaces", "Promo   🔥   du jour"],
    ["drapeau Écosse (séquence d'étiquettes)", "Écosse 🏴󠁧󠁢󠁳󠁣󠁴󠁿"],
    ["sélecteur FE0F seul", "Promo ️"],
    ["teinte seule", "Promo 🏽"],
  ])("%s : refusé avec le message emoji", (_label, name) => {
    expect(nameError(name, true)).toBe(M.nameEmoji);
    expect(nameError(name, false)).toBe(M.nameEmoji);
    expect(containsEmoji(name)).toBe(true);
  });

  it.each([
    ["Noël"],
    ["Menu 2€"],
    ["L'Été — Promo"],
    ["L’Été – Promo"],
    ["50 %"],
    ["Marque ®"],
    ["© Tevee"],
    ["Produit™"],
    ["« Soldes »"],
    ["Crêpes & cidre"],
    ["N° 1 — 12h/14h"],
    ["Œufs, bœuf, ça"],
    ["Ünïcödé àéèêëîïôöùûüç"],
  ])("« %s » : accepté", (name) => {
    expect(containsEmoji(name)).toBe(false);
    expect(nameError(name, true)).toBeNull();
    expect(nameError(name, false)).toBeNull();
  });

  it("emoji + nom trop long : un seul message, celui de l'emoji", () => {
    expect(nameError(`${"a".repeat(200)} ☕`)).toBe(M.nameEmoji);
  });

  it("nom vide ou fait d'espaces : toujours « Donnez un nom », pas le message emoji", () => {
    expect(nameError("")).toBe(M.nameMissing);
    expect(nameError("   ")).toBe(M.nameMissing);
  });

  it("caractère invisible sans emoji : toujours « caractère invisible non accepté »", () => {
    expect(nameError("Promo​du jour")).toBe(M.nameInvalid);
  });

  it("les autres champs sont validés aussi quand le nom a un emoji (pas d'arrêt au nom)", () => {
    const r = validateCampaignRule({ ...input("Pause ☕"), frequency: "" as never }, NOW, { creating: true });
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.errors.name).toBe(M.nameEmoji);
      expect(r.errors.frequency).toBeDefined();
    }
  });
});

// Non bloquant, documenté : les symboles « texte par défaut » sans U+FE0F
// passent (choix écrit dans docs/decisions.md). Un clavier de téléphone
// ajoute presque toujours U+FE0F, donc ces cas restent rares.
describe("QA T09e — symboles texte par défaut sans U+FE0F (acceptés, documenté)", () => {
  it.each([["❤"], ["☺"], ["✌"], ["☀"]])("« %s » sans FE0F : accepté", (ch) => {
    expect(nameError(`Promo ${ch}`)).toBeNull();
  });
});
