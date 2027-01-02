"use client";
// Bouton « Revérifier » d'un écran (T13b) : vrai <button> dans un <form>,
// désactivé pendant l'envoi ; le serveur refuse aussi le doublon (une
// vérification déjà demandée ou en cours pour cet écran est réutilisée).
import { useActionState } from "react";
import { DEFAULT_LOCALE, type Locale } from "@/i18n";
import { adminTranslator, srName } from "@/i18n/admin";
import { reverifierEcran, type AdminFormState } from "../gestion-actions";
import { outlineButton } from "../styles";

const idle: AdminFormState = { status: "idle" };

export function ReverifierButton({
  screenId,
  screenName,
  disabled,
  locale = DEFAULT_LOCALE,
}: {
  screenId: string;
  screenName: string;
  /** Une vérification est déjà demandée ou en cours. */
  disabled: boolean;
  /** Langue de l'admin connecté (T16c1). */
  locale?: Locale;
}) {
  const t = adminTranslator(locale);
  const [state, action, pending] = useActionState(reverifierEcran, idle);
  return (
    <form action={action} className="flex flex-col gap-2">
      <input type="hidden" name="screenId" value={screenId} />
      <button type="submit" disabled={pending || disabled} className={outlineButton}>
        {pending ? t("admin.sending") : t("admin.drifts.recheck")}
        <span className="sr-only">{srName(locale, screenName)}</span>
      </button>
      {state.status === "error" && (
        <p role="alert" className="rounded-lg bg-rose/15 px-3 py-2 text-sm font-medium text-prune-noir">
          {state.message}
        </p>
      )}
    </form>
  );
}
