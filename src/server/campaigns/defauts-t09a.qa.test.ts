// T09a QA : défauts trouvés au tour 1, corrigés au tour 2.
import { describe, expect, it } from "vitest";
import { makeRule } from "@/test-utils/campaign-rules";
import { describeCampaign } from "./describe";
import { occurrences } from "./occurrences";
import { validateCampaignRule, type CampaignRuleInput } from "./validate";
import { CAMPAIGN_MESSAGES as M } from "./index";

const NOW = new Date("2026-11-25T10:00:00+01:00");
const input = (name: string): CampaignRuleInput => ({
  name, frequency: "daily", weekdays: [], allDay: false, startTime: "18:00", endTime: "20:00",
  startDate: "2026-12-01", endDate: "2026-12-31", mode: "replace",
});

describe("Défaut 1 (bloquant) : nom invisible ou trompeur accepté", () => {
  it.each([
    ["espace sans chasse seul (U+200B)", "​"],
    ["plusieurs caractères invisibles", "​‌‍⁠"],
  ])("%s : nom manquant", (_, name) => {
    const r = validateCampaignRule(input(name), NOW);
    expect(r.ok ? null : r.errors.name).toBe(M.nameMissing);
  });
  it.each([
    ["inversion droite-gauche (U+202E)", "Promo‮txt.exe"],
    ["isolat bidi (U+2066)", "Promo⁦x"],
    ["séparateur de ligne (U+2028)", "Promo Noël"],
    ["séparateur de paragraphe (U+2029)", "Promo Noël"],
    ["espace sans chasse au milieu (U+200B)", "Pro​mo"],
  ])("%s : refusé comme caractère invisible non accepté", (_, name) => {
    const r = validateCampaignRule(input(name), NOW);
    expect(r.ok ? null : r.errors.name).toBe(M.nameInvalid);
  });
});

describe("Défaut 2 (backlog) : fenêtre aux dates extrêmes", () => {
  const rule = makeRule({ endDate: null });
  it("`to` = 9999-12-31T23:00Z (sentinelle « jamais ») : 2000 créneaux, pas 0", () => {
    expect(occurrences(rule, new Date("2026-12-01T00:00:00Z"), new Date("9999-12-31T23:00:00Z"))).toHaveLength(2000);
  });
  it("`from` = an 999 : les 31 créneaux de décembre 2026 jusqu'au 01/01/2027, pas 0", () => {
    expect(occurrences(makeRule(), new Date("0999-06-01T00:00:00Z"), new Date("2027-01-01T00:00:00Z"))).toHaveLength(31);
  });
});

describe("Défaut 3 (backlog) : phrase « En clair » d'une campagne répétée sur un seul jour", () => {
  it("« Tous les jours … le mardi 1er décembre 2026 seulement » est contradictoire", () => {
    expect(describeCampaign(makeRule({ endDate: "2026-12-01" }))).not.toMatch(/^Tous les jours.*seulement/);
  });
});
