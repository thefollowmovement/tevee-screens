"use client";
// Bouton d'une diffusion de la liste (T10b2a) : « Arrêter » avec une vraie
// boîte de dialogue <dialog> de confirmation ; « Réessayer l'arrêt » (sans
// nouvelle confirmation) quand l'arrêt est déjà demandé mais pas terminé.
import { useActionState, useRef } from "react";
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
  locale = DEFAULT_LOCALE,
}: {
  broadcastId: string;
  mediaName: string;
  /** Espace affiché par la page (refus si l'espace a changé dans un autre onglet). */
  espaceClientId: string;
  /** « Arrêt en cours » : le bouton relance le retrait. */
  stopping: boolean;
  /** Langue de la personne connectée (T16b3) ; français par défaut. */
  locale?: Locale;
}) {
  const t = translator(locale);
  const [state, action, pending] = useActionState(annulerDiffusion, EXPRESS_ACTION_IDLE);
  const dialogRef = useRef<HTMLDialogElement>(null);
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
          <button type="submit" disabled={pending} aria-label={t("express.retryStopLabel", { name: mediaName })} className={primaryButton}>
            {t("express.retryStop")}
          </button>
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
