// Coupe de textes du worker (noms d'écran venus de Xibo, messages d'alerte et
// d'écart) sans jamais casser un emoji (T14k, T14m). Le code de coupe vit dans
// `src/server/text.ts`, partagé avec le client Xibo (T14n) ; il est réexporté
// ici pour les imports du worker.

export { removeLoneSurrogates, splitGraphemes, truncateGraphemes } from "@/server/text";

/** Longueur maximale d'un message d'alerte ou d'écart enregistré en base, en unités UTF-16. */
export const ALERT_MESSAGE_MAX_LENGTH = 1000;
