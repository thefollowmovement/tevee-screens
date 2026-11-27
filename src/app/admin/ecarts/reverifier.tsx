"use client";
// Bouton « Revérifier » d'un écran (T13b) : vrai <button> dans un <form>,
// désactivé pendant l'envoi ; le serveur refuse aussi le doublon (une
// vérification déjà demandée ou en cours pour cet écran est réutilisée).
import { useActionState } from "react";
import { reverifierEcran, type AdminFormState } from "../gestion-actions";
import { outlineButton } from "../styles";

const idle: AdminFormState = { status: "idle" };

export function ReverifierButton({
  screenId,
  screenName,
  disabled,
}: {
  screenId: string;
  screenName: string;
  /** Une vérification est déjà demandée ou en cours. */
  disabled: boolean;
}) {
  const [state, action, pending] = useActionState(reverifierEcran, idle);
  return (
    <form action={action} className="flex flex-col gap-2">
      <input type="hidden" name="screenId" value={screenId} />
      <button type="submit" disabled={pending || disabled} className={outlineButton}>
        {pending ? "Envoi…" : "Revérifier"}
        <span className="sr-only"> : {screenName}</span>
      </button>
      {state.status === "error" && (
        <p role="alert" className="rounded-lg bg-rose/15 px-3 py-2 text-sm font-medium text-prune-noir">
          {state.message}
        </p>
      )}
    </form>
  );
}
