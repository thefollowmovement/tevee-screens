// Réglage unique des conseils de campagne (T24), lu côté serveur.
//
// - SCREEN_COLLECT_INTERVAL_MIN : intervalle de vérification des nouveautés
//   par les écrans (« Collect interval » des profils d'écran), défaut 5 ;
// - CAMPAIGN_ADVISED_DURATION_MIN : durée de diffusion conseillée, défaut 60.
// Une valeur absente ou invalide donne la valeur par défaut : un conseil ne
// doit jamais empêcher l'app de démarrer ni une campagne d'être enregistrée.
import "server-only";
import { DEFAULT_CAMPAIGN_ADVICE, type CampaignAdviceSettings } from "./advice";

/** Au-delà, la valeur est sans doute une erreur de saisie (une semaine). */
const MAX_MINUTES = 7 * 24 * 60;

function minutes(raw: string | undefined, fallback: number): number {
  const text = raw?.trim();
  if (!text || !/^\d+$/.test(text)) return fallback;
  const value = Number(text);
  return Number.isSafeInteger(value) && value > 0 && value <= MAX_MINUTES ? value : fallback;
}

export function readCampaignAdviceSettings(env: Record<string, string | undefined> = process.env): CampaignAdviceSettings {
  return {
    collectIntervalMinutes: minutes(env.SCREEN_COLLECT_INTERVAL_MIN, DEFAULT_CAMPAIGN_ADVICE.collectIntervalMinutes),
    advisedMinDurationMinutes: minutes(env.CAMPAIGN_ADVISED_DURATION_MIN, DEFAULT_CAMPAIGN_ADVICE.advisedMinDurationMinutes),
  };
}
