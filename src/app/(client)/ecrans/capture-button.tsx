"use client";

import { useActionState, useState } from "react";
import { translator, type Locale } from "@/i18n";
import { rafraichirCapture } from "./actions";
import { CAPTURE_IDLE } from "./capture-messages";

/**
 * Bouton « Rafraîchir la capture » d'une carte écran. Le retour (demandée,
 * déjà demandée, erreur) s'affiche sous le bouton et est annoncé aux lecteurs
 * d'écran.
 *
 * Le message s'efface quand une nouvelle capture s'affiche (la page change la
 * `key` du bouton, T05b) et quand un nouvel échec de capture s'affiche sur la
 * carte (`failureId` différent de celui affiché lors de la réponse, T14k) :
 * jamais « Capture demandée » à côté d'un échec. L'effacement est mémorisé
 * (T14l) : le message ne revient pas si l'échec disparaît ensuite. Un nouveau
 * clic le réaffiche.
 *
 * Échec apparu PENDANT l'envoi (T14p) : on ne sait pas s'il concerne la
 * nouvelle demande ou une précédente. Règle : si la réponse est « Capture
 * demandée » et que l'échec affiché à son arrivée n'est pas celui qui était
 * affiché au moment du clic, le message n'est pas affiché (effacé jusqu'au
 * prochain clic, comme en T14l) : l'échec reste seul visible, jamais les deux
 * ensemble. Les autres réponses (« déjà demandée », erreurs) restent affichées.
 */
export function CaptureButton({
  screenId,
  screenName,
  espaceClientId,
  failureId = null,
  locale = "fr",
}: {
  screenId: string;
  screenName: string;
  espaceClientId: string;
  /** Demande en échec affichée par la carte (`ScreenCard.captureFailureId`), sinon null. */
  failureId?: string | null;
  /** Langue de la personne connectée (T16b1). */
  locale?: Locale;
}) {
  const t = translator(locale);
  const [state, formAction, pending] = useActionState(rafraichirCapture, CAPTURE_IDLE);
  // Échec affiché par la carte au moment de la dernière réponse de l'action, et
  // effacement du message mémorisé jusqu'au prochain clic (T14l) : si l'échec
  // cesse ensuite d'être affiché, le vieux message ne revient pas.
  const [answer, setAnswer] = useState({ state, failureId, cleared: false });
  // Échec affiché par la carte au moment du dernier clic (T14p).
  const [failureAtClick, setFailureAtClick] = useState(failureId);
  let current = answer;
  if (answer.state !== state) {
    // Nouvelle réponse (nouveau clic) : on note l'échec affiché à ce moment.
    // « Capture demandée » alors qu'un échec est apparu pendant l'envoi : effacé
    // d'emblée (règle T14p, voir plus haut).
    const failedWhileSending = state.status === "requested" && failureId !== null && failureId !== failureAtClick;
    current = { state, failureId, cleared: failedWhileSending };
    setAnswer(current);
  } else if (!answer.cleared && failureId !== null && failureId !== answer.failureId) {
    // Nouvel échec affiché par la carte : message effacé jusqu'au prochain clic.
    current = { ...answer, cleared: true };
    setAnswer(current);
  }
  const message = current.cleared ? null : state.message;
  return (
    <form action={formAction} onSubmit={() => setFailureAtClick(failureId)} className="flex flex-1 flex-col gap-2">
      <input type="hidden" name="screenId" value={screenId} />
      {/* Espace affiché par cette page : refusé s'il a changé dans un autre onglet. */}
      <input type="hidden" name="espaceClientId" value={espaceClientId} />
      <button
        type="submit"
        disabled={pending}
        aria-label={t("capture.buttonLabel", { name: screenName })}
        className="inline-flex min-h-11 w-full items-center justify-center gap-2 rounded-lg border border-prune/25 bg-white px-3 text-sm font-semibold text-prune-noir hover:bg-fond focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-rose disabled:opacity-70"
      >
        <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d="M20 11a8 8 0 10-2.3 5.7" />
          <path d="M20 4v7h-7" />
        </svg>
        {pending ? t("capture.buttonPending") : t("capture.button")}
      </button>
      <p
        role="status"
        aria-live="polite"
        className={`text-sm ${state.status === "error" ? "font-semibold text-[#A11A10]" : "text-prune/80"}`}
      >
        {message}
      </p>
    </form>
  );
}
