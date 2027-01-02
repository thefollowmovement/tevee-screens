import { useEffect } from "react";

/** Attribut posé sur chaque bouton « Réessayer » ; sa valeur distingue les boutons d'une même page (langues de la page de secours). */
export const RETRY_FOCUS_ATTRIBUTE = "data-retry-focus";

/**
 * Essai en cours lancé depuis une page d'erreur (T115), en mémoire du module
 * seulement : rien n'est écrit dans le navigateur, un rechargement l'efface.
 * `address` : adresse de la page au moment de l'appui (T164). `at` et `atDate` :
 * moment de l'appui, sur l'horloge qui ne recule pas et sur celle du système.
 */
let pending: { name: string | null; address: string; at: number; atDate: number; maxAgeMs: number } | null = null;

const currentAddress = () => `${location.pathname}${location.search}`;

/** Appui sur « Réessayer » : retient quel bouton l'a lancé, pour `maxAgeMs` au plus. */
export function rememberRetryFocus(maxAgeMs: number): void {
  if (typeof document === "undefined") {
    pending = null; // T214 : sans page à lire, un essai retenu avant ne doit plus servir.
    return;
  }
  pending = {
    name: document.activeElement?.getAttribute(RETRY_FOCUS_ATTRIBUTE) ?? null,
    address: currentAddress(),
    at: performance.now(),
    atDate: Date.now(),
    maxAgeMs,
  };
}

export function forgetRetryFocus(): void {
  pending = null;
}

/**
 * Essai encore récent (T164) : mesuré avec `performance.now()`, qui ne recule
 * jamais (une horloge du système remise en arrière ne le prolonge plus).
 * L'horloge du système ne sert plus qu'à l'arrêter plus tôt : si elle a avancé
 * d'un coup au-delà de la limite (veille de l'ordinateur, pendant laquelle
 * certains navigateurs arrêtent `performance.now()`), l'essai est trop vieux.
 */
function isRecent(wanted: NonNullable<typeof pending>): boolean {
  return performance.now() - wanted.at <= wanted.maxAgeMs && Date.now() - wanted.atDate <= wanted.maxAgeMs;
}

/** Focus perdu : plus aucun élément ne l'a (il est retombé sur le début de la page). */
const focusIsLost = () => document.activeElement === null || document.activeElement === document.body;

/**
 * Essai raté (T115) : Next remplace la page d'erreur par une neuve et le bouton
 * qui avait le focus disparaît avec l'ancienne (mesuré dans Chrome : le focus
 * retombait sur le début de la page). La page neuve le remet sur son bouton
 * « Réessayer » (le même, s'il y en a plusieurs). Rien ne bouge à la première
 * ouverture d'une page d'erreur, ni si l'essai date de plus de `maxAgeMs`.
 * T164 : rien ne bouge non plus si le focus n'est pas perdu (autre chose l'a,
 * par exemple un lien du menu resté affiché) ni si la page neuve s'ouvre à une
 * autre adresse que celle de l'appui (retour du navigateur pendant l'essai).
 * Essai réussi : la page d'erreur disparaît sans être remplacée, l'essai retenu
 * est oublié juste après (microtâche, pas de minuteur : le remplacement, lui,
 * se fait dans le même rendu, la page neuve l'a déjà lu).
 */
export function useRetryFocus(): void {
  useEffect(() => {
    const wanted = pending;
    pending = null;
    if (wanted && isRecent(wanted) && wanted.address === currentAddress() && focusIsLost()) {
      const buttons = Array.from(document.querySelectorAll<HTMLElement>(`[${RETRY_FOCUS_ATTRIBUTE}]`));
      (buttons.find((button) => button.getAttribute(RETRY_FOCUS_ATTRIBUTE) === wanted.name) ?? buttons[0])?.focus();
    }
    return () => queueMicrotask(forgetRetryFocus);
  }, []);
}
