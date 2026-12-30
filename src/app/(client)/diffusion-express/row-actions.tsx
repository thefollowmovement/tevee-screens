"use client";
// Bouton d'une diffusion de la liste (T10b2a) : « Arrêter » avec une vraie
// boîte de dialogue <dialog> de confirmation ; « Réessayer l'arrêt » (sans
// nouvelle confirmation) quand l'arrêt est déjà demandé mais pas terminé ;
// « Arrêter maintenant » (même formulaire, avec une courte aide) quand une
// diffusion remplacée attend le démarrage de la nouvelle (T182).
import { useActionState, useId, useRef } from "react";
import { ConfirmDialog, openConfirmDialog } from "@/components/confirm-dialog";
import { DEFAULT_LOCALE, translator, type Locale } from "@/i18n";
import { annulerDiffusion } from "./actions";
import { EXPRESS_ACTION_IDLE } from "./express-state";
import { confirmLook, primaryButton, secondaryButton } from "./styles";

export function ExpressRowActions({
  broadcastId,
  mediaName,
  espaceClientId,
  stopping,
  waitingReplacement = false,
  locale = DEFAULT_LOCALE,
}: {
  broadcastId: string;
  mediaName: string;
  /** Espace affiché par la page (refus si l'espace a changé dans un autre onglet). */
  espaceClientId: string;
  /** « Arrêt en cours » : le bouton relance le retrait. */
  stopping: boolean;
  /**
   * T182 : « Arrêt en cours » d'une diffusion remplacée qui attend le
   * démarrage de la nouvelle (donné par le serveur) : « Arrêter maintenant ».
   */
  waitingReplacement?: boolean;
  /** Langue de la personne connectée (T16b3) ; français par défaut. */
  locale?: Locale;
}) {
  const t = translator(locale);
  const [state, action, pending] = useActionState(annulerDiffusion, EXPRESS_ACTION_IDLE);
  const dialogRef = useRef<HTMLDialogElement>(null);
  const helpId = useId();
  const stopNow = stopping && waitingReplacement;
  const hidden = (
    <>
      <input type="hidden" name="id" value={broadcastId} />
      <input type="hidden" name="espaceClientId" value={espaceClientId} />
    </>
  );

  return (
    <div className="flex flex-col gap-2">
      {stopping ? (
        <form action={action}>
          {hidden}
          <button
            type="submit"
            disabled={pending}
            aria-label={t(stopNow ? "express.stopNowLabel" : "express.retryStopLabel", { name: mediaName })}
            aria-describedby={stopNow ? helpId : undefined}
            className={primaryButton}
          >
            {t(stopNow ? "express.stopNow" : "express.retryStop")}
          </button>
          {stopNow && (
            <p id={helpId} data-testid="aide-arreter-maintenant" className="mt-1 text-sm wrap-anywhere text-[#5E4F59]">
              {t("express.stopNowHelp")}
            </p>
          )}
        </form>
      ) : (
        <button
          type="button"
          disabled={pending}
          aria-label={t("express.stopLabel", { name: mediaName })}
          className={`${secondaryButton} self-start`}
          onClick={(event) => openConfirmDialog(dialogRef, event)}
        >
          {t("express.stop")}
        </button>
      )}

      {/* Rien tant que la réponse à la nouvelle demande n'est pas là (T61, même règle que les campagnes, T59). */}
      {!pending && state.status !== "idle" && (
        <p
          role={state.status === "error" ? "alert" : "status"}
          className={`rounded-lg px-3 py-2 text-sm font-medium wrap-anywhere ${
            state.status === "error" ? "bg-rose/15 text-prune-noir" : "bg-creme text-prune"
          }`}
        >
          {state.message}
        </p>
      )}

      {!stopping && (
        <ConfirmDialog
          dialogRef={dialogRef}
          look={confirmLook}
          action={action}
          pending={pending}
          title={t("express.stopConfirmTitle", { name: mediaName })}
          text={t("express.stopConfirmHelp")}
          cancelLabel={t("express.stopCancel")}
          confirmLabel={t("express.stopConfirm")}
          pendingAnnouncement={t("confirmDialog.sending")}
        >
          {hidden}
        </ConfirmDialog>
      )}
    </div>
  );
}
