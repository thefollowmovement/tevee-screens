// Règles des campagnes (T09a) : fonctions pures, sans base ni Xibo.
// Réutilisées par le service des campagnes (T09b) et le planning (T11).
export * from "./rule";
export {
  validateCampaignRule,
  checkCampaignRule,
  campaignErrorText,
  campaignErrorTexts,
  campaignMessages,
  MESSAGES as CAMPAIGN_MESSAGES,
} from "./validate";
export type {
  CampaignRuleInput,
  CampaignRuleField,
  CampaignRuleErrors,
  CampaignRuleErrorRefs,
  CampaignRuleCheck,
  CampaignRuleValidation,
} from "./validate";
export { toXiboSchedule, CAMPAIGN_PRIORITY } from "./xibo-schedule";
export type { CampaignXiboSchedule } from "./xibo-schedule";
export {
  occurrences,
  onceInterval,
  firstOccurrenceDay,
  lastOccurrenceDay,
  lastOccurrenceEnd,
  campaignState,
  formatCampaignState,
} from "./occurrences";
export type { Occurrence, CampaignState } from "./occurrences";
export { describeCampaign, formatCalendarDay, formatCalendarDayIn } from "./describe";
export { weekPreview, formatShortDay, formatWeekTitle } from "./week-preview";
export type { WeekPreview, PreviewDay, PreviewSegment } from "./week-preview";
