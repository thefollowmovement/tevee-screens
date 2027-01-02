// T20 : état de préparation d'un média dans Xibo (champ `released` du modèle
// Media du swagger). Xibo 4.5 traite un média APRÈS l'envoi (tâche de fond) ;
// tant que ce n'est pas fini, il refuse de s'en servir dans une mise en page
// (« … is pending conversion »). Valeurs supposées, d'après le code du CMS
// (à vérifier par Mehdi, voir docs/decisions.md, T20) :
//   0 → en cours de conversion ; 1 → prêt ; 2 → image trop grande.
// Tolérant : nombre ou chaîne (« 0 », « 1 », « 2 »). Champ absent, nul ou
// valeur inconnue → prêt (comportement d'avant T20 : Xibo décidera).
import type { XiboMedia } from "./types";

export type XiboMediaReleaseState = "ready" | "converting" | "tooLarge";

export function mediaReleaseState(media: Pick<XiboMedia, "released">): XiboMediaReleaseState {
  const raw = media.released;
  if (raw === undefined || raw === null) return "ready";
  const value = typeof raw === "number" ? raw : typeof raw === "string" && /^\s*\d+\s*$/.test(raw) ? Number(raw) : NaN;
  if (value === 0) return "converting";
  if (value === 2) return "tooLarge";
  return "ready";
}

/**
 * Texte anglais d'origine du refus de Xibo pour un média pas encore converti
 * (`Layout` du CMS : « %s is pending conversion »). Ne sert qu'en dernier
 * recours, quand la relecture du média le dit prêt : voir docs/decisions.md (T20).
 */
export const XIBO_PENDING_CONVERSION_TEXT = "is pending conversion";
