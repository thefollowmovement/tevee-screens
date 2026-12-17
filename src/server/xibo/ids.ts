// Lecture des identifiants renvoyés par Xibo (T27 : partagée par le worker).

/**
 * Identifiant Xibo lisible : entier positif, en nombre ou en texte fait
 * uniquement de chiffres (certaines réponses de Xibo les donnent en texte).
 * Toute autre valeur (0, négatif, décimal, vide, espaces, `null`, booléen…)
 * → `null` (illisible).
 */
export function readXiboId(value: unknown): number | null {
  const n = typeof value === "number" ? value : typeof value === "string" && /^[0-9]+$/.test(value) ? Number(value) : NaN;
  return Number.isSafeInteger(n) && n > 0 ? n : null;
}

/**
 * T31 : numéro de groupe d'écrans d'une entrée de `displayGroups` d'un
 * événement. Entrée `null`, non-objet ou numéro illisible → `null` (jamais
 * d'exception sur une réponse inattendue de Xibo).
 */
export function readDisplayGroupId(entry: unknown): number | null {
  return typeof entry === "object" && entry !== null ? readXiboId((entry as { displayGroupId?: unknown }).displayGroupId) : null;
}

/** T31 : 0 en nombre ou en texte ; toute autre valeur (vide, `null`, booléen…) → non. */
export const isXiboZero = (value: unknown): boolean => value === 0 || value === "0";

/** T31 : 1 en nombre ou en texte ; toute autre valeur (`true`, « 01 », vide…) → non. */
export const isXiboOne = (value: unknown): boolean => value === 1 || value === "1";
