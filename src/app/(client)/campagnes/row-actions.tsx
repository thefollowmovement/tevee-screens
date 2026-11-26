"use client";
// Boutons d'une ligne de la page « Campagnes » : Modifier · Pause/Reprendre ·
// Dupliquer · Supprimer (avec une vraie boîte de dialogue <dialog>). Le
// résultat (ou le refus) est affiché sous les boutons.
import Link from "next/link";
import { useActionState, useId, useRef, useState } from "react";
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
  editable = true,
}: {
  campaignId: string;
  name: string;
  /** Espace affiché par la page (refus si l'espace a changé dans un autre onglet). */
  espaceClientId: string;
  paused: boolean;
  /** La dernière mise à jour des écrans a échoué : bouton « Réessayer la mise à jour ». */
  retry: boolean;
  /**
   * Faux pour un gérant quand la campagne passe aussi dans d'autres
   * restaurants (T15c2) : seul « Dupliquer » est proposé.
   */
  editable?: boolean;
}) {
  const [pauseOnlyState, pauseOnlyAction, pausingOnly] = useActionState(mettreEnPause, ACTION_IDLE);
  const [resumeState, resumeAction, resuming] = useActionState(reprendre, ACTION_IDLE);
  // Bouton affiché : l'inverse du statut. « Réessayer » : le même statut
  // (un nouveau clic relance la mise à jour des écrans, voir T09b).
  const [pauseAction, pausing, pauseKind] = paused
    ? ([resumeAction, resuming, "resume"] as const)
    : ([pauseOnlyAction, pausingOnly, "pause"] as const);
  const [retryAction, retrying, retryKind] = paused
    ? ([pauseOnlyAction, pausingOnly, "pause"] as const)
    : ([resumeAction, resuming, "resume"] as const);
  const [copyState, copyAction, copying] = useActionState(dupliquer, ACTION_IDLE);
  const [deleteState, deleteAction, deleting] = useActionState(supprimer, ACTION_IDLE);
  const dialogRef = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  // Le message affiché est celui de la DERNIÈRE action lancée : les états des
  // autres actions restent en mémoire et ne doivent jamais masquer un refus.
  const [last, setLast] = useState<"pause" | "resume" | "copy" | "delete" | null>(null);
  const states = { pause: pauseOnlyState, resume: resumeState, copy: copyState, delete: deleteState };
  const state = last ? states[last] : ACTION_IDLE;

  const hidden = (
    <>
      <input type="hidden" name="campaignId" value={campaignId} />
      <input type="hidden" name="espaceClientId" value={espaceClientId} />
    </>
  );

  return (
    <div className="flex flex-col gap-2">
      <div className="flex flex-wrap gap-2">
        {editable && retry && (
          <form action={retryAction} onSubmit={() => setLast(retryKind)}>
            {hidden}
            <button type="submit" disabled={retrying} aria-label={`Réessayer la mise à jour de « ${name} »`} className={primaryButton}>
              Réessayer la mise à jour
            </button>
          </form>
        )}
        {editable && (
          <>
            <Link
              href={`/campagnes/${encodeURIComponent(campaignId)}/modifier`}
              aria-label={`Modifier « ${name} »`}
              className={secondaryButton}
            >
              Modifier
            </Link>
            <form action={pauseAction} onSubmit={() => setLast(pauseKind)}>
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
          </>
        )}
        <form action={copyAction} onSubmit={() => setLast("copy")}>
          {hidden}
          <button type="submit" disabled={copying} aria-label={`Dupliquer « ${name} »`} className={secondaryButton}>
            Dupliquer
          </button>
        </form>
        {editable && (
          <button
            type="button"
            disabled={deleting}
            aria-label={`Supprimer « ${name} »`}
            className={secondaryButton}
            onClick={() => dialogRef.current?.showModal()}
          >
            Supprimer
          </button>
        )}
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
        <form action={deleteAction} onSubmit={() => {
            setLast("delete");
            dialogRef.current?.close();
          }} className="mt-5 flex flex-wrap justify-end gap-2">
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
