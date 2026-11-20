"use client";

import { useActionState } from "react";
import { rafraichirCapture } from "./actions";
import { CAPTURE_IDLE } from "./capture-messages";

/**
 * Bouton « Rafraîchir la capture » d'une carte écran. Le retour (demandée,
 * déjà demandée, erreur) s'affiche sous le bouton et est annoncé aux lecteurs
 * d'écran.
 */
export function CaptureButton({
  screenId,
  screenName,
  espaceClientId,
}: {
  screenId: string;
  screenName: string;
  espaceClientId: string;
}) {
  const [state, formAction, pending] = useActionState(rafraichirCapture, CAPTURE_IDLE);
  return (
    <form action={formAction} className="flex flex-1 flex-col gap-2">
      <input type="hidden" name="screenId" value={screenId} />
      {/* Espace affiché par cette page : refusé s'il a changé dans un autre onglet. */}
      <input type="hidden" name="espaceClientId" value={espaceClientId} />
      <button
        type="submit"
        disabled={pending}
        aria-label={`Rafraîchir la capture de l'écran ${screenName}`}
        className="inline-flex min-h-11 w-full items-center justify-center gap-2 rounded-lg border border-prune/25 bg-white px-3 text-sm font-semibold text-prune-noir hover:bg-fond focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-rose disabled:opacity-70"
      >
        <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d="M20 11a8 8 0 10-2.3 5.7" />
          <path d="M20 4v7h-7" />
        </svg>
        {pending ? "Demande…" : "Rafraîchir la capture"}
      </button>
      <p
        role="status"
        aria-live="polite"
        className={`text-sm ${state.status === "error" ? "font-semibold text-[#A11A10]" : "text-prune/80"}`}
      >
        {state.message}
      </p>
    </form>
  );
}
