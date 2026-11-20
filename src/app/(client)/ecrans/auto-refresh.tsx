"use client";

import { startTransition, useEffect } from "react";
import { actualiserEcrans } from "./actions";

/** Intervalle entre deux rafraîchissements pendant une capture en cours. */
export const AUTO_REFRESH_EVERY_MS = 12_000;
/** Plafond : on arrête de rafraîchir au bout de 3 minutes. */
export const AUTO_REFRESH_MAX_MS = 3 * 60_000;

/**
 * Tant qu'une capture est en attente ou en cours (`active`), relit la page
 * toutes les 12 s (au plus 3 min, et pas quand l'onglet est caché) pour que
 * l'image et l'état de la carte apparaissent sans recharger. Passe par une
 * action serveur qui appelle `refresh()` de Next.
 */
export function AutoRefresh({ active }: { active: boolean }) {
  useEffect(() => {
    if (!active) return;
    const startedAt = Date.now();
    const timer = window.setInterval(() => {
      if (Date.now() - startedAt > AUTO_REFRESH_MAX_MS) {
        window.clearInterval(timer);
        return;
      }
      if (document.visibilityState === "hidden") return;
      startTransition(async () => {
        try {
          await actualiserEcrans();
        } catch {
          // Réseau coupé : on réessaiera au prochain tour.
        }
      });
    }, AUTO_REFRESH_EVERY_MS);
    return () => window.clearInterval(timer);
  }, [active]);
  return null;
}
