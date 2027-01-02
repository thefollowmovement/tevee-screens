"use client";

import { startTransition, useEffect } from "react";
import { actualiserEcrans } from "./actions";

/** Intervalle entre deux rafraîchissements pendant une capture en cours. */
export const AUTO_REFRESH_EVERY_MS = 12_000;
/** Plafond : on arrête de rafraîchir au bout de 3 minutes. */
export const AUTO_REFRESH_MAX_MS = 3 * 60_000;

/**
 * Tant qu'une capture (ou, page « Modifier un écran », une publication) est
 * en attente ou en cours (`active`), relit la page toutes les 12 s (au plus
 * 3 min par défaut, et pas quand l'onglet est caché) pour que
 * l'image et l'état de la carte apparaissent sans recharger. Passe par une
 * action serveur qui appelle `refresh()` de Next.
 */
export function AutoRefresh({
  active,
  everyMs = AUTO_REFRESH_EVERY_MS,
  maxMs = AUTO_REFRESH_MAX_MS,
  thenEveryMs,
}: {
  active: boolean;
  /** Intervalle (par défaut 12 s). */
  everyMs?: number;
  /** Plafond (par défaut 3 min). */
  maxMs?: number;
  /**
   * Passé le plafond : continuer à cet intervalle (plus lent) au lieu de
   * s'arrêter (ex. publication qui attend un écran hors ligne).
   */
  thenEveryMs?: number;
}) {
  useEffect(() => {
    if (!active) return;
    const startedAt = Date.now();
    let slowed = false;
    const tick = () => {
      if (!slowed && Date.now() - startedAt > maxMs) {
        window.clearInterval(timer);
        if (thenEveryMs === undefined) return;
        slowed = true;
        timer = window.setInterval(tick, thenEveryMs);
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
    };
    let timer = window.setInterval(tick, everyMs);
    return () => window.clearInterval(timer);
  }, [active, everyMs, maxMs, thenEveryMs]);
  return null;
}
