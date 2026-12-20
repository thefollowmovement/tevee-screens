"use client";
// Fenêtre de confirmation (<dialog>) commune : côté équipe Tevee (T52),
// « Retirer du client », « Désactiver » et « Nouveau mot de passe initial » ;
// côté commerçant (T55), supprimer une campagne, arrêter une diffusion express
// et supprimer un visuel. Elle reste ouverte, boutons inactifs, jusqu'à la
// réponse du serveur, puis se ferme : avant, elle se fermait au premier clic et
// le second clic d'un double clic tombait sur le bouton placé derrière.
import { useEffect, useId, type ReactNode, type RefObject } from "react";
import { acceptFirstClickOnly, ignoreRestOfDoubleClick } from "./double-click";

/** Ce qui change d'un espace à l'autre (classes écrites en entier, pour Tailwind). */
export interface ConfirmDialogLook {
  /** Largeur de la fenêtre. */
  width: string;
  cancelButton: string;
  confirmButton: string;
}

/**
 * Ouvre la fenêtre (clic sur le bouton d'ouverture). Le focus va sur
 * « Annuler », premier bouton de la fenêtre : Entrée gardée enfoncée sur le
 * bouton d'ouverture ne confirme donc jamais.
 */
export function openConfirmDialog(dialogRef: RefObject<HTMLDialogElement | null>, event: { detail: number }) {
  ignoreRestOfDoubleClick(event);
  dialogRef.current?.showModal();
}

export function ConfirmDialog({
  dialogRef,
  look,
  action,
  onSubmit,
  pending,
  title,
  text,
  cancelLabel,
  confirmLabel,
  pendingLabel,
  pendingAnnouncement = pendingLabel,
  children,
}: {
  /** Le bouton d'ouverture (désactivé pendant l'envoi) appelle `openConfirmDialog`. */
  dialogRef: RefObject<HTMLDialogElement | null>;
  look: ConfirmDialogLook;
  action: (formData: FormData) => void;
  /** Appelé à l'envoi, avant l'action. */
  onSubmit?: () => void;
  /** Envoi en cours (`useActionState`) : la fenêtre se ferme quand il finit. */
  pending: boolean;
  title: string;
  text: string;
  cancelLabel: string;
  confirmLabel: string;
  /**
   * « Désactivation… » : montré sur le bouton pendant l'envoi et annoncé aux
   * lecteurs d'écran. Absent : le bouton garde son libellé.
   */
  pendingLabel?: string;
  /**
   * Annoncé aux lecteurs d'écran pendant l'envoi, sans changer le bouton
   * (T78, côté commerçant). Par défaut : `pendingLabel`. Le résultat, lui, est
   * annoncé par la page : cette zone se vide à la réponse.
   */
  pendingAnnouncement?: string;
  /** Champs cachés du formulaire. */
  children: ReactNode;
}) {
  const id = useId();
  // Fin de l'envoi, réussi ou refusé. Échap peut la fermer avant : rien ne
  // peut repartir, le bouton d'ouverture est encore désactivé.
  useEffect(() => {
    if (!pending && dialogRef.current?.open) dialogRef.current.close();
  }, [pending, dialogRef]);
  return (
    <dialog
      ref={dialogRef}
      aria-labelledby={`${id}-titre`}
      aria-describedby={`${id}-texte`}
      className={`m-auto ${look.width} rounded-2xl bg-white p-6 text-prune-noir shadow-xl backdrop:bg-prune-noir/60`}
    >
      <h2 id={`${id}-titre`} className="text-xl font-bold wrap-anywhere">
        {title}
      </h2>
      <p id={`${id}-texte`} className="mt-2 wrap-anywhere text-prune/80">
        {text}
      </p>
      <form action={action} onSubmit={onSubmit} className="mt-5 flex flex-wrap justify-end gap-2">
        {children}
        <button
          type="button"
          className={look.cancelButton}
          disabled={pending}
          onClick={(event) => {
            ignoreRestOfDoubleClick(event);
            dialogRef.current?.close();
          }}
        >
          {cancelLabel}
        </button>
        <button
          type="submit"
          className={look.confirmButton}
          disabled={pending}
          onClick={acceptFirstClickOnly}
        >
          {pending ? (pendingLabel ?? confirmLabel) : confirmLabel}
        </button>
        <span aria-live="polite" className="sr-only">
          {pending ? pendingAnnouncement : ""}
        </span>
      </form>
    </dialog>
  );
}
