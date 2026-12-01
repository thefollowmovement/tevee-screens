"use client";
// Bouton d'une diffusion de la liste (T10b2a) : « Arrêter » avec une vraie
// boîte de dialogue <dialog> de confirmation ; « Réessayer l'arrêt » (sans
// nouvelle confirmation) quand l'arrêt est déjà demandé mais pas terminé.
import { useActionState, useId, useRef } from "react";
import { DEFAULT_LOCALE, translator, type Locale } from "@/i18n";
import { annulerDiffusion } from "./actions";
import { EXPRESS_ACTION_IDLE } from "./express-state";
import { primaryButton, secondaryButton } from "./styles";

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
  const titleId = useId();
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
          onClick={() => dialogRef.current?.showModal()}
        >
          {t("express.stop")}
        </button>
      )}

      {state.status !== "idle" && (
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
        <dialog
          ref={dialogRef}
          aria-labelledby={titleId}
          className="m-auto w-[min(28rem,calc(100vw-2rem))] rounded-2xl bg-white p-6 text-prune-noir shadow-xl backdrop:bg-prune-noir/60"
        >
          <h2 id={titleId} className="text-xl font-bold wrap-anywhere">
            {t("express.stopConfirmTitle", { name: mediaName })}
          </h2>
          <p className="mt-2 text-prune/80">{t("express.stopConfirmHelp")}</p>
          <form action={action} onSubmit={() => dialogRef.current?.close()} className="mt-5 flex flex-wrap justify-end gap-2">
            {hidden}
            <button type="button" className={secondaryButton} onClick={() => dialogRef.current?.close()}>
              {t("express.stopCancel")}
            </button>
            <button type="submit" className={primaryButton}>
              {t("express.stopConfirm")}
            </button>
          </form>
        </dialog>
      )}
    </div>
  );
}
