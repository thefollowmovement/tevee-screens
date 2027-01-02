"use client";
// T108b : « Supprimer l'écran » (écran sans client, équipe Tevee hors de
// l'espace d'un client), avec confirmation dans la boîte <dialog> commune
// (T52). Le serveur refait tous les contrôles (écran sans client, aucun lien,
// aucune tâche en cours) : ce bouton n'est qu'une commodité.
import { useActionState, useRef } from "react";
import { ConfirmDialog, openConfirmDialog } from "@/components/confirm-dialog";
import { DEFAULT_LOCALE, type Locale } from "@/i18n";
import { adminTranslator, srName } from "@/i18n/admin";
import { supprimerEcran, type AdminFormState } from "../gestion-actions";
import { confirmLook, outlineButton } from "../styles";

const idle: AdminFormState = { status: "idle" };

export function DeleteScreenButton({
  screenId,
  screenName,
  missingInXibo,
  retry = false,
  locale = DEFAULT_LOCALE,
}: {
  screenId: string;
  screenName: string;
  /** Écran marqué introuvable dans Xibo : pas d'avertissement « il réapparaîtra ». */
  missingInXibo: boolean;
  /** Suppression précédente en échec : le bouton la relance. */
  retry?: boolean;
  locale?: Locale;
}) {
  const t = adminTranslator(locale);
  const [state, action, pending] = useActionState(supprimerEcran, idle);
  const dialogRef = useRef<HTMLDialogElement>(null);
  const text = missingInXibo ? t("admin.delete.text") : `${t("admin.delete.text")} ${t("admin.delete.textStillThere")}`;
  return (
    <div className="flex flex-col gap-2">
      <button type="button" className={outlineButton} disabled={pending} onClick={(event) => openConfirmDialog(dialogRef, event)}>
        {pending ? t("admin.delete.deleting") : retry ? t("admin.screen.deleteRetry") : t("admin.screen.delete")}
        <span className="sr-only">{srName(locale, screenName)}</span>
      </button>
      {state.status === "error" && (
        <p role="alert" className="rounded-lg bg-rose/15 px-3 py-2 text-sm font-medium text-prune-noir">
          {state.message}
          {/* T197 : campagnes d'un client qui retiennent l'écran, chacune avec la fiche de son client. */}
          {state.links?.map((link) => (
            <a key={link.id} href={link.href} className="flex min-h-11 items-center underline underline-offset-2">
              {link.label}
            </a>
          ))}
        </p>
      )}
      <ConfirmDialog
        dialogRef={dialogRef}
        look={confirmLook}
        action={action}
        pending={pending}
        title={t("admin.delete.title", { screen: screenName })}
        text={text}
        cancelLabel={t("admin.delete.cancel")}
        confirmLabel={t("admin.delete.confirm")}
        pendingLabel={t("admin.delete.deleting")}
      >
        <input type="hidden" name="screenId" value={screenId} />
      </ConfirmDialog>
    </div>
  );
}
