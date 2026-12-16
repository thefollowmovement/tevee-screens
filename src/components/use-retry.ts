import { useEffect, useState, useTransition } from "react";

/** Au-delà, l'essai est considéré comme perdu (serveur muet) et le bouton redevient utilisable. */
export const RETRY_TIMEOUT_MS = 15_000;

/**
 * Bouton « Réessayer » des pages d'erreur (T40). `retry` (Next) redemande la
 * page dans une transition : `trying` est vrai jusqu'à la réponse. Si la panne
 * dure, Next remplace la page d'erreur par une neuve : `trying` repart à faux
 * et le message est annoncé de nouveau.
 */
export function useRetry(retry: () => void): { trying: boolean; tryAgain: () => void } {
  const [pending, startTransition] = useTransition();
  const [lost, setLost] = useState(false);
  useEffect(() => {
    if (!pending) return;
    const timer = setTimeout(() => setLost(true), RETRY_TIMEOUT_MS);
    return () => clearTimeout(timer);
  }, [pending]);
  return {
    trying: pending && !lost,
    tryAgain: () => {
      if (!pending) {
        // Essai précédent perdu puis répondu quand même : le nouvel essai repart de zéro (T46).
        setLost(false);
        startTransition(() => retry());
      }
      // Essai perdu : `retry` attendrait derrière le précédent ; vrai rechargement.
      else if (lost) window.location.reload();
    },
  };
}
