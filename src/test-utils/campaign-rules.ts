import type { CampaignRule } from "@/server/campaigns/rule";

/** Règle valide de base pour les tests (tous les jours 18:00–20:00, décembre 2026). */
export function makeRule(overrides: Partial<CampaignRule> = {}): CampaignRule {
  return {
    name: "Happy hour",
    frequency: "daily",
    weekdays: [],
    allDay: false,
    startTime: "18:00",
    endTime: "20:00",
    startDate: "2026-12-01",
    endDate: "2026-12-31",
    mode: "replace",
    ...overrides,
  };
}
