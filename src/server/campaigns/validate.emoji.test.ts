// T09e (réponse 5 de Mehdi) : aucun emoji dans le nom d'une campagne,
// emojis simples ou composés ; les caractères ordinaires restent acceptés.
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
const nameError = (name: string, creating = false) => {
  const r = validateCampaignRule(input(name), NOW, { creating });
  return r.ok ? null : (r.errors.name ?? null);
};

describe("emojis refusés dans le nom", () => {
  it("message exact", () => {
    expect(M.nameEmoji).toBe("Les emojis ne sont pas acceptés dans le nom.");
  });

  it.each([
    ["emoji simple", "Soldes 😀"],
    ["sapin hors plan de base", "\u{1F384} Noël"],
    ["emoji du plan de base affiché en emoji (montre)", "Promo ⌚"],
    ["emoji seul", "🎉"],
    ["cœur avec sélecteur de variante U+FE0F", "Soldes ❤️"],
    ["soleil avec U+FE0F", "Été ☀️"],
    ["copyright forcé en emoji (U+FE0F)", "Marque ©️"],
    ["modificateur de teinte", "Merci \u{1F44D}\u{1F3FD}"],
    ["modificateur de teinte seul", "Merci \u{1F3FD}"],
    ["séquence ZWJ famille", "Famille 👨‍👩‍👧"],
    ["séquence ZWJ métier avec teinte", "Chef 👩🏽‍🍳"],
    ["drapeau français (indicateurs régionaux)", "\u{1F1EB}\u{1F1F7} Fabriqué en France"],
    ["indicateur régional isolé", "Promo \u{1F1EB}"],
    ["drapeau écossais (séquence d'étiquettes)", "\u{1F3F4}\u{E0067}\u{E0062}\u{E0073}\u{E0063}\u{E0074}\u{E007F} Whisky"],
    ["keycap complet « 1️⃣ »", "Menu 1️⃣"],
    ["keycap sans sélecteur « 1⃣ »", "Menu 1⃣"],
    ["keycap dièse", "#️⃣ Promo"],
  ])("%s", (_, name) => {
    expect(containsEmoji(name)).toBe(true);
    expect(nameError(name)).toBe(M.nameEmoji);
    expect(nameError(name, true)).toBe(M.nameEmoji);
  });

  it("emoji au milieu d'un nom trop long : le message parle de l'emoji", () => {
    expect(nameError(`${"a".repeat(100)}😀`)).toBe(M.nameEmoji);
  });
});

describe("caractères ordinaires acceptés", () => {
  it.each([
    ["accents et cédille", "Crème brûlée & Ça marche"],
    ["ligatures et apostrophe typographique", "L’été de l’Œuf"],
    ["guillemets français avec espaces insécables", "« Promo »"],
    ["copyright, marque, marque déposée", "Tevee© Café™ Marque®"],
    ["euro et pourcentage", "Menu 12 € – -50 %"],
    ["chiffres seuls", "2026"],
    ["dièse et astérisque", "#1 des ventes *"],
    ["symboles de texte sans sélecteur emoji", "J'♥ Paris ‼ ✔ ★ ☆ ✓ → ♪ °"],
    ["accent composé (NFD)", "Noël"],
    ["autres écritures", "春节促销 عرض خاص"],
  ])("%s", (_, name) => {
    expect(containsEmoji(name)).toBe(false);
    const r = validateCampaignRule(input(name), NOW, { creating: true });
    if (!r.ok) throw new Error(`nom refusé : ${JSON.stringify(r.errors)}`);
    expect(r.rule.name).toBe(name);
  });
});
