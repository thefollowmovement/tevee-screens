import { useEffect } from "react";

/** Attribut posé sur chaque bouton « Réessayer » ; sa valeur distingue les boutons d'une même page (langues de la page de secours). */
export const RETRY_FOCUS_ATTRIBUTE = "data-retry-focus";

/**
 * Essai en cours lancé depuis une page d'erreur (T115), en mémoire du module
 * seulement : rien n'est écrit dans le navigateur, un rechargement l'efface.
 */
let pending: { name: string | null; until: number } | null = null;

/** Appui sur « Réessayer » : retient quel bouton l'a lancé, pour `maxAgeMs` au plus. */
export function rememberRetryFocus(maxAgeMs: number): void {
  const active = typeof document === "undefined" ? null : document.activeElement;
  pending = { name: active?.getAttribute(RETRY_FOCUS_ATTRIBUTE) ?? null, until: Date.now() + maxAgeMs };
}

export function forgetRetryFocus(): void {
  pending = null;
}

/**
 * Essai raté (T115) : Next remplace la page d'erreur par une neuve et le bouton
 * qui avait le focus disparaît avec l'ancienne (mesuré dans Chrome : le focus
 * retombait sur le début de la page). La page neuve le remet sur son bouton
 * « Réessayer » (le même, s'il y en a plusieurs). Rien ne bouge à la première
 * ouverture d'une page d'erreur, ni si l'essai date de plus de `maxAgeMs`.
 * Essai réussi : la page d'erreur disparaît sans être remplacée, l'essai retenu
 * est oublié juste après (microtâche, pas de minuteur : le remplacement, lui,
 * se fait dans le même rendu, la page neuve l'a déjà lu).
 */
export function useRetryFocus(): void {
  useEffect(() => {
    const wanted = pending;
    pending = null;
    if (wanted && Date.now() <= wanted.until) {
      const buttons = Array.from(document.querySelectorAll<HTMLElement>(`[${RETRY_FOCUS_ATTRIBUTE}]`));
      (buttons.find((button) => button.getAttribute(RETRY_FOCUS_ATTRIBUTE) === wanted.name) ?? buttons[0])?.focus();
    }
    return () => queueMicrotask(forgetRetryFocus);
  }, []);
}
