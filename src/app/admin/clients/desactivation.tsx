"use client";
// « Désactiver » un client ou un utilisateur (T51) : une vraie boîte <dialog>
// dit l'effet réel avant d'envoyer quoi que ce soit (même modèle que
// `RemoveButton`, ../ecrans/formulaires.tsx). Réactiver reste en un clic.
import { useActionState, useId, useRef } from "react";
import { DEFAULT_LOCALE, type Locale } from "@/i18n";
import { adminTranslator, srName } from "@/i18n/admin";
import { outlineButton, roseButton } from "../styles";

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
    await action(formData);
    return null;
  }, null);
  const dialogRef = useRef<HTMLDialogElement>(null);
  const id = useId();
  const close = () => dialogRef.current?.close();
  return (
    <div>
      <button
        type="button"
        className={outlineButton}
        disabled={pending}
        aria-describedby={describedBy}
        onClick={() => dialogRef.current?.showModal()}
      >
        {pending ? t("admin.deactivate.pending") : label}
        {srLabelName !== undefined && <span className="sr-only">{srName(locale, srLabelName)}</span>}
      </button>
      <dialog
        ref={dialogRef}
        aria-labelledby={`${id}-titre`}
        aria-describedby={`${id}-texte`}
        className="m-auto w-[min(30rem,calc(100vw-2rem))] rounded-2xl bg-white p-6 text-prune-noir shadow-xl backdrop:bg-prune-noir/60"
      >
        <h2 id={`${id}-titre`} className="text-xl font-bold wrap-anywhere">
          {title}
        </h2>
        <p id={`${id}-texte`} className="mt-2 text-prune/80">
          {text}
        </p>
        <form action={submit} onSubmit={close} className="mt-5 flex flex-wrap justify-end gap-2">
          {Object.entries(fields).map(([name, value]) => (
            <input key={name} type="hidden" name={name} value={value} />
          ))}
          <button type="button" className={outlineButton} onClick={close}>
            {t("admin.deactivate.cancel")}
          </button>
          <button type="submit" className={roseButton}>
            {t("admin.deactivate.confirm")}
          </button>
        </form>
      </dialog>
    </div>
  );
}
