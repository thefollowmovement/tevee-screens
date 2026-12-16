"use client";
// Mot de passe initial d'un utilisateur : l'encadré qui l'affiche une seule
// fois (création d'un compte, et T52), et « Nouveau mot de passe initial »
// (T52, mot de passe perdu). Le mot de passe n'existe que dans la réponse de
// l'action : il disparaît au rechargement. Même fenêtre de confirmation que
// `DeactivateButton` (./desactivation.tsx) : rien n'est envoyé avant.
import { Fragment, useActionState, useId, useRef, type ReactNode } from "react";
import { DEFAULT_LOCALE, interpolateParts, type Locale } from "@/i18n";
import { adminTemplate, adminTranslator, srName } from "@/i18n/admin";
import type { UserFormState } from "../gestion-actions";
import { outlineButton, roseButton } from "../styles";

export function InitialPasswordNotice({
  title,
  password,
  locale,
  children,
}: {
  title: string;
  password: string;
  locale: Locale;
  children?: ReactNode;
}) {
  const t = adminTranslator(locale);
  return (
    <div
      role="status"
      data-testid="mot-de-passe-initial"
      className="flex flex-col gap-2 rounded-2xl border-2 border-prune-noir bg-creme p-4 text-prune-noir"
    >
      <p className="font-bold wrap-anywhere">{title}</p>
      {children}
      <p>
        {t("admin.newUser.password")}{" "}
        <code className="rounded bg-white px-2 py-1 font-mono text-base break-all select-all">{password}</code>
      </p>
      <p className="text-sm">
        {interpolateParts<ReactNode>(adminTemplate(locale, "admin.newUser.passwordNote"), {
          strong: <strong>{t("admin.newUser.passwordNoteStrong")}</strong>,
        }).map((part, i) => (
          <Fragment key={i}>{part}</Fragment>
        ))}
      </p>
    </div>
  );
}

export function NewPasswordButton({
  action,
  clientId,
  user,
  locale = DEFAULT_LOCALE,
}: {
  /** Action serveur `renouvelerMotDePasse`. */
  action: (previous: UserFormState, formData: FormData) => Promise<UserFormState>;
  clientId: string;
  user: { id: string; name: string; email: string };
  /** Langue de l'admin connecté. */
  locale?: Locale;
}) {
  const t = adminTranslator(locale);
  const [state, submit, pending] = useActionState<UserFormState, FormData>(action, { status: "idle" });
  const dialogRef = useRef<HTMLDialogElement>(null);
  const id = useId();
  const close = () => dialogRef.current?.close();
  return (
    <div className="flex min-w-0 flex-col items-start gap-2">
      <button type="button" className={outlineButton} disabled={pending} onClick={() => dialogRef.current?.showModal()}>
        {pending ? t("admin.newPassword.pending") : t("admin.newPassword.button")}
        <span className="sr-only">{srName(locale, user.name)}</span>
      </button>
      <dialog
        ref={dialogRef}
        aria-labelledby={`${id}-titre`}
        aria-describedby={`${id}-texte`}
        className="m-auto w-[min(30rem,calc(100vw-2rem))] rounded-2xl bg-white p-6 text-prune-noir shadow-xl backdrop:bg-prune-noir/60"
      >
        <h2 id={`${id}-titre`} className="text-xl font-bold wrap-anywhere">
          {t("admin.newPassword.title", { name: user.name })}
        </h2>
        <p id={`${id}-texte`} className="mt-2 wrap-anywhere text-prune/80">
          {t("admin.newPassword.text", { email: user.email })}
        </p>
        <form action={submit} onSubmit={close} className="mt-5 flex flex-wrap justify-end gap-2">
          <input type="hidden" name="clientId" value={clientId} />
          <input type="hidden" name="userId" value={user.id} />
          <button type="button" className={outlineButton} onClick={close}>
            {t("admin.newPassword.cancel")}
          </button>
          {/* Désactivé pendant l'envoi : un double clic n'envoie qu'une demande. */}
          <button type="submit" className={roseButton} disabled={pending}>
            {t("admin.newPassword.confirm")}
          </button>
        </form>
      </dialog>
      {/* Pendant un nouvel envoi, l'ancien résultat n'est plus montré : ce mot de passe ne marchera bientôt plus. */}
      {!pending && state.status === "error" && (
        <p role="alert" className="rounded-lg bg-rose/15 px-3 py-2 text-sm font-medium text-prune-noir">
          {state.message}
        </p>
      )}
      {!pending && state.status === "created" && (
        <InitialPasswordNotice
          title={t("admin.newPassword.done", { name: state.name, email: state.email })}
          password={state.initialPassword}
          locale={locale}
        />
      )}
    </div>
  );
}
