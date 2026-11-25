"use client";
// Boutons d'une ligne de la page « Campagnes » : Modifier · Pause/Reprendre ·
// Dupliquer · Supprimer (avec une vraie boîte de dialogue <dialog>). Le
// résultat (ou le refus) est affiché sous les boutons.
import Link from "next/link";
import { useActionState, useId, useRef } from "react";
import { dupliquer, mettreEnPause, reprendre, supprimer } from "./actions";
import { ACTION_IDLE } from "./campaign-state";

const buttonBase =
  "inline-flex min-h-11 items-center rounded-lg px-4 font-semibold focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-prune-noir disabled:opacity-60";
export const primaryButton = `${buttonBase} bg-rose text-prune-noir hover:bg-rose/90`;
export const secondaryButton = `${buttonBase} border border-prune/30 bg-white text-prune-noir hover:bg-creme`;

export function CampaignRowActions({
  campaignId,
  name,
  espaceClientId,
  paused,
  retry,
}: {
  campaignId: string;
  name: string;
  /** Espace affiché par la page (refus si l'espace a changé dans un autre onglet). */
  espaceClientId: string;
  paused: boolean;
  /** La dernière mise à jour des écrans a échoué : bouton « Réessayer la mise à jour ». */
  retry: boolean;
}) {
  const [pauseOnlyState, pauseOnlyAction, pausingOnly] = useActionState(mettreEnPause, ACTION_IDLE);
  const [resumeState, resumeAction, resuming] = useActionState(reprendre, ACTION_IDLE);
  // Bouton affiché : l'inverse du statut. « Réessayer » : le même statut
  // (un nouveau clic relance la mise à jour des écrans, voir T09b).
  const [pauseState, pauseAction, pausing] = paused
    ? [resumeState, resumeAction, resuming]
    : [pauseOnlyState, pauseOnlyAction, pausingOnly];
  const [retryState, retryAction, retrying] = paused
    ? [pauseOnlyState, pauseOnlyAction, pausingOnly]
    : [resumeState, resumeAction, resuming];
  const [copyState, copyAction, copying] = useActionState(dupliquer, ACTION_IDLE);
  const [deleteState, deleteAction, deleting] = useActionState(supprimer, ACTION_IDLE);
  const dialogRef = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  const state = [deleteState, copyState, pauseState, retryState].find((s) => s.status !== "idle") ?? ACTION_IDLE;

  const hidden = (
    <>
      <input type="hidden" name="campaignId" value={campaignId} />
      <input type="hidden" name="espaceClientId" value={espaceClientId} />
    </>
  );

  return (
    <div className="flex flex-col gap-2">
      <div className="flex flex-wrap gap-2">
        {retry && (
          <form action={retryAction}>
            {hidden}
            <button type="submit" disabled={retrying} aria-label={`Réessayer la mise à jour de « ${name} »`} className={primaryButton}>
              Réessayer la mise à jour
            </button>
          </form>
        )}
        <Link
          href={`/campagnes/${encodeURIComponent(campaignId)}/modifier`}
          aria-label={`Modifier « ${name} »`}
          className={secondaryButton}
        >
          Modifier
        </Link>
        <form action={pauseAction}>
          {hidden}
          <button
            type="submit"
            disabled={pausing}
            aria-label={`${paused ? "Reprendre" : "Pause"} « ${name} »`}
            className={secondaryButton}
          >
            {paused ? "Reprendre" : "Pause"}
          </button>
        </form>
        <form action={copyAction}>
          {hidden}
          <button type="submit" disabled={copying} aria-label={`Dupliquer « ${name} »`} className={secondaryButton}>
            Dupliquer
          </button>
        </form>
        <button
          type="button"
          disabled={deleting}
          aria-label={`Supprimer « ${name} »`}
          className={secondaryButton}
          onClick={() => dialogRef.current?.showModal()}
        >
          Supprimer
        </button>
      </div>

      {state.status !== "idle" && (
        <p
          role={state.status === "error" ? "alert" : "status"}
          className={`rounded-lg px-3 py-2 text-sm font-medium break-words ${
            state.status === "error" ? "bg-rose/15 text-prune-noir" : "bg-creme text-prune"
          }`}
        >
          {state.message}
        </p>
      )}

      <dialog
        ref={dialogRef}
        aria-labelledby={titleId}
        className="m-auto w-[min(28rem,calc(100vw-2rem))] rounded-2xl bg-white p-6 text-prune-noir shadow-xl backdrop:bg-prune-noir/60"
      >
        <h2 id={titleId} className="text-xl font-bold break-words">
          Supprimer la campagne « {name} » ?
        </h2>
        <p className="mt-2 text-prune/80">
          Elle sera retirée de vos écrans puis supprimée définitivement. Les designs restent dans votre médiathèque.
        </p>
        <form action={deleteAction} onSubmit={() => dialogRef.current?.close()} className="mt-5 flex flex-wrap justify-end gap-2">
          {hidden}
          <button type="button" className={secondaryButton} onClick={() => dialogRef.current?.close()}>
            Annuler
          </button>
          <button type="submit" className={primaryButton}>
            Oui, supprimer
          </button>
        </form>
      </dialog>
    </div>
  );
}

/** Relancer une suppression qui a échoué (même action, sans nouvelle confirmation). */
export function RetryDeletion({ campaignId, name, espaceClientId }: { campaignId: string; name: string; espaceClientId: string }) {
  const [state, action, pending] = useActionState(supprimer, ACTION_IDLE);
  return (
    <form action={action} className="flex flex-col gap-2">
      <input type="hidden" name="campaignId" value={campaignId} />
      <input type="hidden" name="espaceClientId" value={espaceClientId} />
      <button type="submit" disabled={pending} aria-label={`Réessayer la suppression de « ${name} »`} className={`${primaryButton} self-start`}>
        Réessayer la suppression
      </button>
      {state.status !== "idle" && (
        <p role={state.status === "error" ? "alert" : "status"} className="text-sm font-medium">
          {state.message}
        </p>
      )}
    </form>
  );
}
