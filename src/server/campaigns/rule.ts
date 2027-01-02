// Règle d'une campagne : quand et comment elle passe (T09a).
//
// Mêmes champs que la table `campaigns` (src/server/db/schema.ts) : une ligne
// de la base peut être passée telle quelle aux fonctions de ce module. Les
// heures et les dates sont des heures murales de Paris.

export const CAMPAIGN_FREQUENCIES = ["once", "daily", "weekdays"] as const;
export const CAMPAIGN_MODES = ["replace", "rotation"] as const;

export type CampaignFrequency = (typeof CAMPAIGN_FREQUENCIES)[number];
export type CampaignMode = (typeof CAMPAIGN_MODES)[number];
export type CampaignStatus = "active" | "paused";

export interface CampaignRule {
  name: string;
  /** « once » = une seule fois, « daily » = tous les jours, « weekdays » = certains jours. */
  frequency: CampaignFrequency;
  /** Jours cochés (« weekdays » seulement), triés : 1 = lundi … 7 = dimanche. */
  weekdays: readonly number[];
  allDay: boolean;
  /** « HH:MM » ; null si toute la journée. */
  startTime: string | null;
  /** « HH:MM » ou « 24:00 » ; null si toute la journée. */
  endTime: string | null;
  /** « AAAA-MM-JJ ». Une seule fois : jour du début. Sinon : premier jour possible. */
  startDate: string;
  /**
   * « AAAA-MM-JJ ». Une seule fois : jour de la fin (null = même jour que le
   * début). Sinon : dernier jour possible, inclus (null = sans date de fin).
   */
  endDate: string | null;
  /** « replace » = à la place du contenu habituel, « rotation » = avec le reste. */
  mode: CampaignMode;
}

/** Ce qui sert aux calculs (le nom n'y joue aucun rôle). */
export type CampaignTiming = Omit<CampaignRule, "name">;

/** Nombre maximal d'intervalles renvoyés par `occurrences` (borne de sécurité). */
export const MAX_OCCURRENCES = 2000;

export const NAME_MAX_LENGTH = 80;
