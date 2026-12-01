"use client";
// Boutons d'une carte de la médiathèque : Supprimer (avec une vraie boîte de
// dialogue <dialog>, pas window.confirm), Réessayer l'envoi, Réessayer la
// suppression. Le résultat (refus avec la liste des endroits, erreur) est
// affiché dans la carte.
import { useActionState, useId, useRef } from "react";
import { translator, type Locale } from "@/i18n";
import { reessayerEnvoi, supprimerMedia, type MediaActionState } from "./actions";

const idle: MediaActionState = { status: "idle" };

const buttonBase =
  "min-h-11 rounded-lg px-4 font-semibold focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-prune-noir disabled:opacity-60";
const primary = `${buttonBase} bg-rose text-prune-noir hover:bg-rose/90`;
const secondary = `${buttonBase} border border-prune/30 bg-white text-prune-noir hover:bg-creme`;

export function MediaActions({
  mediaId,
  name,
  clientId,
  canDelete,
  retryUpload,
  retryDelete,
  locale = "fr",
}: {
  mediaId: string;
  name: string;
  /** Espace affiché par la page (refus si l'espace a changé dans un autre onglet). */
  clientId: string;
  canDelete: boolean;
  /** Libellé du bouton d'envoi (« Réessayer », « Envoyer vers les écrans »), ou null. */
  retryUpload: string | null;
  retryDelete: boolean;
  /** Langue de la personne connectée (T16b1). */
  locale?: Locale;
}) {
  const t = translator(locale);
  const [deleteState, deleteAction, deleting] = useActionState(supprimerMedia, idle);
  const [uploadState, uploadAction, uploading] = useActionState(reessayerEnvoi, idle);
  const dialogRef = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  const state = deleteState.status !== "idle" ? deleteState : uploadState;

  const hidden = (
    <>
      <input type="hidden" name="mediaId" value={mediaId} />
      <input type="hidden" name="espaceClientId" value={clientId} />
    </>
  );

  return (
    <div className="flex flex-col gap-2">
      <div className="flex flex-wrap gap-2">
        {retryUpload && (
          <form action={uploadAction}>
            {hidden}
            <button type="submit" disabled={uploading} className={primary}>
              {uploading ? t("mediaActions.sending") : retryUpload}
              <span className="sr-only">{" "}{t("mediaActions.retrySr", { name })}</span>
            </button>
          </form>
        )}
        {retryDelete && (
          <form action={deleteAction}>
            {hidden}
            <button type="submit" disabled={deleting} className={primary}>
              {t("mediaActions.retryDelete")}
              <span className="sr-only"> {t("mediaActions.retryDeleteSr", { name })}</span>
            </button>
          </form>
        )}
        {canDelete && (
          <button type="button" className={secondary} onClick={() => dialogRef.current?.showModal()}>
            {t("mediaActions.delete")}
            <span className="sr-only"> {t("mediaActions.nameSr", { name })}</span>
          </button>
        )}
      </div>

      {state.status !== "idle" && (
        <div
          role={state.status === "error" ? "alert" : "status"}
          className={`rounded-lg px-3 py-2 text-sm font-medium ${
            state.status === "error" ? "bg-rose/15 text-prune-noir" : "bg-creme text-prune"
          }`}
        >
          <p>{state.message}</p>
          {state.status === "error" && state.places && (
            <ul className="mt-1 list-disc pl-5">
              {state.places.map((place) => (
                <li key={place}>{place}</li>
              ))}
            </ul>
          )}
        </div>
      )}

      {canDelete && (
        <dialog
          ref={dialogRef}
          aria-labelledby={titleId}
          className="m-auto w-[min(28rem,calc(100vw-2rem))] rounded-2xl bg-white p-6 text-prune-noir shadow-xl backdrop:bg-prune-noir/60"
        >
          <h2 id={titleId} className="text-xl font-bold">
            {t("mediaActions.confirmTitle", { name })}
          </h2>
          <p className="mt-2 text-prune/80">{t("mediaActions.confirmText")}</p>
          <form action={deleteAction} onSubmit={() => dialogRef.current?.close()} className="mt-5 flex flex-wrap justify-end gap-2">
            {hidden}
            <button type="button" className={secondary} onClick={() => dialogRef.current?.close()}>
              {t("mediaActions.cancel")}
            </button>
            <button type="submit" className={primary}>
              {t("mediaActions.confirm")}
            </button>
          </form>
        </dialog>
      )}
    </div>
  );
}
