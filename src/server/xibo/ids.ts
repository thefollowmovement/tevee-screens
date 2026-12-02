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
