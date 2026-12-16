"use client";
// Fenêtre de confirmation de l'équipe Tevee (<dialog>), commune à « Retirer du
// client », « Désactiver » et « Nouveau mot de passe initial » (T52). Elle
// reste ouverte, boutons inactifs, jusqu'à la réponse du serveur, puis se
// ferme : avant, elle se fermait au premier clic et le second clic d'un double
// clic tombait sur le bouton placé derrière (« Réactiver » partait tout seul).
import { useEffect, useId, type ReactNode, type RefObject } from "react";
import { outlineButton, roseButton } from "./styles";

/**
 * Ignore la fin d'un double clic commencé dans la fenêtre : si la réponse
 * arrive entre les deux clics, la fenêtre est déjà fermée (ou retirée de la
 * page) au second. `detail` = rang du clic dans la série, compté par le
 * navigateur (0 au clavier). S'arrête au premier appui d'une nouvelle série.
 */
function ignoreRestOfDoubleClick() {
  const onClick = (event: MouseEvent) => {
    if (event.detail <= 1) return;
    event.preventDefault();
    event.stopImmediatePropagation();
  };
  const onMouseDown = (event: MouseEvent) => {
    if (event.detail > 1) return;
    window.removeEventListener("click", onClick, true);
    window.removeEventListener("mousedown", onMouseDown, true);
  };
  window.addEventListener("click", onClick, true);
  window.addEventListener("mousedown", onMouseDown, true);
}

export function ConfirmDialog({
  dialogRef,
  action,
  pending,
  title,
  text,
  cancelLabel,
  confirmLabel,
  pendingLabel,
  children,
}: {
  /** Le bouton d'ouverture (désactivé pendant l'envoi) appelle `showModal()`. */
  dialogRef: RefObject<HTMLDialogElement | null>;
  action: (formData: FormData) => void;
  /** Envoi en cours (`useActionState`) : la fenêtre se ferme quand il finit. */
  pending: boolean;
  title: string;
  text: string;
  cancelLabel: string;
  confirmLabel: string;
  /** « Désactivation… » : montré sur le bouton et annoncé aux lecteurs d'écran. */
  pendingLabel: string;
  /** Champs cachés du formulaire. */
  children: ReactNode;
}) {
  const id = useId();
  // Fin de l'envoi, réussi ou refusé. Échap peut la fermer avant : rien ne
  // peut repartir, le bouton d'ouverture est encore désactivé.
  useEffect(() => {
    if (!pending) dialogRef.current?.close();
  }, [pending, dialogRef]);
  return (
    <dialog
      ref={dialogRef}
      aria-labelledby={`${id}-titre`}
      aria-describedby={`${id}-texte`}
      className="m-auto w-[min(30rem,calc(100vw-2rem))] rounded-2xl bg-white p-6 text-prune-noir shadow-xl backdrop:bg-prune-noir/60"
    >
      <h2 id={`${id}-titre`} className="text-xl font-bold wrap-anywhere">
        {title}
      </h2>
      <p id={`${id}-texte`} className="mt-2 wrap-anywhere text-prune/80">
        {text}
      </p>
      <form action={action} className="mt-5 flex flex-wrap justify-end gap-2">
        {children}
        <button
          type="button"
          className={outlineButton}
          disabled={pending}
          onClick={() => {
            ignoreRestOfDoubleClick();
            dialogRef.current?.close();
          }}
        >
          {cancelLabel}
        </button>
        <button type="submit" className={roseButton} disabled={pending} onClick={ignoreRestOfDoubleClick}>
          {pending ? pendingLabel : confirmLabel}
        </button>
        <span aria-live="polite" className="sr-only">
          {pending ? pendingLabel : ""}
        </span>
      </form>
    </dialog>
  );
}
