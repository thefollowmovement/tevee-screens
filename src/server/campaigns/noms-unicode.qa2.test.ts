// T09a QA tour 2 : noms de campagne et caractères Unicode piégeux.
// Vérifie la correction du défaut 1 (tour 1) sur d'autres caractères invisibles,
// sans refuser à tort les noms ordinaires d'un commerçant (accents, typographie
// française, symboles de texte, autres écritures). Emojis refusés depuis T09e
// (réponse de Mehdi) : voir validate.emoji.test.ts.
import { describe, expect, it } from "vitest";
import { validateCampaignRule, type CampaignRuleInput } from "./validate";
import { CAMPAIGN_MESSAGES as M, NAME_MAX_LENGTH } from "./index";

const NOW = new Date("2026-11-25T10:00:00+01:00");
const input = (name: string): CampaignRuleInput => ({
  name,
  frequency: "daily",
  weekdays: [],
  allDay: false,
  startTime: "18:00",
  endTime: "20:00",
  startDate: "2026-12-01",
  endDate: "2026-12-31",
  mode: "replace",
});
const nameError = (name: string) => {
  const r = validateCampaignRule(input(name), NOW);
  return r.ok ? null : (r.errors.name ?? null);
};
const acceptedName = (name: string) => {
  const r = validateCampaignRule(input(name), NOW);
  if (!r.ok) throw new Error(`nom refusé : ${JSON.stringify(r.errors)}`);
  return r.rule.name;
};

describe("caractères invisibles au milieu d'un nom : refusés", () => {
  it.each([
    ["trait d'union conditionnel U+00AD", "Pro­mo"],
    ["séparateur de voyelle mongol U+180E", "Pro᠎mo"],
    ["marque de lettre arabe U+061C", "Pro؜mo"],
    ["marque gauche-droite U+200E", "Promo‎"],
    ["marque droite-gauche U+200F", "‏Promo"],
    ["application de fonction U+2061", "Pro⁡mo"],
    ["ancre d'annotation U+FFF9", "Pro￹mo"],
    ["étiquette Unicode U+E0041", "Promo\u{E0041}"],
    ["NEL U+0085", "Promo\u0085Noël"],
    ["DEL U+007F", "Promo\u007F"],
    ["échappement U+001B", "Promo\u001B[31m"],
    ["tabulation verticale", "Promo\vNoël"],
    ["saut de page", "Promo\fNoël"],
    ["retour chariot", "Promo\rNoël"],
    ["NUL", "Promo\u0000"],
  ])("%s", (_, name) => {
    expect(nameError(name)).toBe(M.nameInvalid);
  });
});

describe("nom fait seulement d'espaces et d'invisibles : nom manquant", () => {
  it.each([
    ["trait d'union conditionnel seul", "­"],
    ["U+180E + U+061C", "᠎؜"],
    ["BOM + espaces insécables", "﻿  "],
    ["espace idéographique + marque gauche-droite", "　‎　"],
    ["tabulations et retours à la ligne", "\t\n\r\n"],
  ])("%s", (_, name) => {
    expect(nameError(name)).toBe(M.nameMissing);
  });
});

describe("noms ordinaires d'un commerçant : acceptés", () => {
  it.each([
    ["accents et cédille", "Crème brûlée & Ça marche"],
    ["ligatures et apostrophe typographique", "L’été de l’Œuf"],
    ["guillemets français avec espaces insécables", "« Promo »"],
    ["pourcentage avec espace fine insécable", "Soldes -50 %"],
    ["symboles de texte sans sélecteur emoji", "J'♥ Paris © ™ ® ‼ ✔ ★ → 1 # *"],
    ["euro, degré, numéro, fractions, points de suspension", "Café 2 € – 30° – n° 1 – ½ prix…"],
    ["chiffres seuls", "2026"],
    ["arabe sans caractère de contrôle", "عرض خاص"],
    ["hébreu", "מבצע"],
    ["chinois", "春节促销"],
    ["accent composé (NFD)", "Noël"],
  ])("%s", (_, name) => {
    expect(acceptedName(name)).toBe(name);
  });

  it("espaces Unicode autour du nom retirés (espace idéographique, insécable, BOM)", () => {
    expect(acceptedName("　 ﻿Promo d'hiver  ")).toBe("Promo d'hiver");
  });
});

describe("longueur du nom comptée en caractères, pas en unités UTF-16", () => {
  // T09e : emojis refusés, on mesure avec un idéogramme hors plan de base (U+20000).
  it(`${NAME_MAX_LENGTH} caractères hors plan de base : accepté`, () => {
    expect(acceptedName("\u{20000}".repeat(NAME_MAX_LENGTH))).toHaveLength(NAME_MAX_LENGTH * 2);
  });
  it(`${NAME_MAX_LENGTH + 1} caractères hors plan de base : trop long`, () => {
    expect(nameError("\u{20000}".repeat(NAME_MAX_LENGTH + 1))).toBe(M.nameTooLong);
  });
  it(`${NAME_MAX_LENGTH} caractères entourés d'espaces : accepté (espaces retirés avant de compter)`, () => {
    expect(acceptedName(`   ${"é".repeat(NAME_MAX_LENGTH)}   `)).toBe("é".repeat(NAME_MAX_LENGTH));
  });
  it("un caractère invisible dans un nom trop long : le message parle du caractère, pas de la longueur", () => {
    expect(nameError(`${"a".repeat(NAME_MAX_LENGTH + 10)}​`)).toBe(M.nameInvalid);
  });
});
