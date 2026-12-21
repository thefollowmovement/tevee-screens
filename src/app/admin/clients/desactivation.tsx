"use client";
// « Désactiver » un client ou un utilisateur (T51) : une vraie boîte <dialog>
// dit l'effet réel avant d'envoyer quoi que ce soit (`ConfirmDialog`,
// src/components/confirm-dialog.tsx). Réactiver reste en un clic.
import { unstable_rethrow } from "next/navigation";
import { useActionState, useRef } from "react";
import { DEFAULT_LOCALE, type Locale } from "@/i18n";
import { adminTranslator, srName } from "@/i18n/admin";
import { ConfirmDialog, openConfirmDialog } from "@/components/confirm-dialog";
import { confirmLook, outlineButton } from "../styles";
import { focusNextResult, forgetNextResult } from "./resultat";

/** Causes suivies au plus (T80) : au-delà, aucune erreur réelle n'en a autant. */
const MAX_CAUSES = 100;

/**
 * Erreur par laquelle Next annonce une navigation (redirection…), elle ou sa
 * cause. `unstable_rethrow` relance cette erreur ; mais si les causes forment
 * une boucle sans navigation, il finit par une erreur « pile pleine » : seule
 * compte une erreur de la chaîne, parcourue une fois au plus (T80).
 */
export function isNavigation(error: unknown): boolean {
  try {
    unstable_rethrow(error);
  } catch (thrown) {
    const seen = new Set<unknown>();
    for (let e: unknown = error; e !== undefined && !seen.has(e) && seen.size < MAX_CAUSES; e = e instanceof Error ? e.cause : undefined) {
      if (thrown === e) return true;
      seen.add(e);
    }
  }
  return false;
}

export function DeactivateButton({
  action,
  fields,
  label,
  srLabelName,
  title,
  text,
  describedBy,
  locale = DEFAULT_LOCALE,
}: {
  /** Action serveur : redirige vers la fiche du client (réussite ou refus). */
  action: (formData: FormData) => Promise<void>;
  /** Champs cachés envoyés (identifiants). */
  fields: Record<string, string>;
  label: string;
  /** Nom ajouté au bouton pour les lecteurs d'écran (plusieurs boutons identiques sur la page). */
  srLabelName?: string;
  title: string;
  text: string;
  describedBy?: string;
  /** Langue de l'admin connecté. */
  locale?: Locale;
}) {
  const t = adminTranslator(locale);
  const [, submit, pending] = useActionState(async (_previous: null, formData: FormData) => {
    focusNextResult();
    try {
      await action(formData);
    } catch (error) {
      // Échec imprévu (T79b) : aucun message n'arrive ; un résultat affiché plus
      // tard, pour une autre raison, ne doit pas attraper le focus. Une
      // redirection vers la fiche (réussite ou refus), que Next signale aussi
      // par une erreur, garde le drapeau : le message qui arrive prend le focus.
      if (!isNavigation(error)) forgetNextResult();
      throw error;
    }
    return null;
  }, null);
  const dialogRef = useRef<HTMLDialogElement>(null);
  return (
    <div>
      <button
        type="button"
        className={outlineButton}
        disabled={pending}
        aria-describedby={describedBy}
        onClick={(event) => openConfirmDialog(dialogRef, event)}
      >
        {pending ? t("admin.deactivate.pending") : label}
        {srLabelName !== undefined && <span className="sr-only">{srName(locale, srLabelName)}</span>}
      </button>
      <ConfirmDialog
        dialogRef={dialogRef}
        look={confirmLook}
        action={submit}
        pending={pending}
        title={title}
        text={text}
        cancelLabel={t("admin.deactivate.cancel")}
        confirmLabel={t("admin.deactivate.confirm")}
        pendingLabel={t("admin.deactivate.pending")}
      >
        {Object.entries(fields).map(([name, value]) => (
          <input key={name} type="hidden" name={name} value={value} />
        ))}
      </ConfirmDialog>
    </div>
  );
}
