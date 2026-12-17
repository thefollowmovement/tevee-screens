"use client";
// « Envoyer un e-mail d'essai » (T66). La page affiche l'avancement, lu en
// base ; ici, seulement le bouton et un éventuel refus. Second appui d'un
// double clic ignoré (T55, T57).
import { useActionState } from "react";
import { acceptFirstClickOnly } from "@/components/double-click";
import { outlineButton } from "./styles";

/** Message de refus, ou nul. */
export type EmailEssaiState = { message: string | null };

export function EmailEssaiForm({
  action,
  waiting,
  label,
}: {
  action: (previous: EmailEssaiState) => Promise<EmailEssaiState>;
  /** Un essai attend déjà son envoi. */
  waiting: boolean;
  label: string;
}) {
  const [state, formAction, pending] = useActionState(action, { message: null });
  return (
    <form action={formAction} className="flex flex-col items-start gap-2">
      <button type="submit" disabled={pending || waiting} onClick={acceptFirstClickOnly} className={outlineButton}>
        {label}
      </button>
      {state.message && (
        <p role="alert" className="font-medium text-[#A11A10]">
          {state.message}
        </p>
      )}
    </form>
  );
}
