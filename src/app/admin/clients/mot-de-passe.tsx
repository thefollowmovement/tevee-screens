"use client";
// Mot de passe initial d'un utilisateur : l'encadré qui l'affiche une seule
// fois (création d'un compte, et T52), et « Nouveau mot de passe initial »
// (T52, mot de passe perdu). Le mot de passe n'existe que dans la réponse de
// l'action : il disparaît au rechargement. Rien n'est envoyé avant la
// confirmation (`ConfirmDialog`, src/components/confirm-dialog.tsx).
import { Fragment, useActionState, useLayoutEffect, useRef, type ReactNode } from "react";
import { DEFAULT_LOCALE, interpolateParts, type Locale } from "@/i18n";
import { adminTemplate, adminTranslator, srName } from "@/i18n/admin";
import type { UserFormState } from "../gestion-actions";
import { ConfirmDialog, openConfirmDialog } from "@/components/confirm-dialog";
import { confirmLook, outlineButton } from "../styles";

export function InitialPasswordNotice({
  title,
  password,
  locale,
  hint,
  children,
}: {
  title: string;
  password: string;
  locale: Locale;
  /** Conseil ajouté en bas de l'encadré. */
  hint?: string;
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
      {hint !== undefined && <p className="text-sm">{hint}</p>}
    </div>
  );
}

/**
 * Nouveau mot de passe obtenu pour cette adresse e-mail (unique par compte) :
 * l'encadré de création du même utilisateur, encore affiché dans une autre
 * partie de la page, montre un mot de passe qui ne marche plus (T78). Seule
 * l'adresse e-mail circule, jamais le mot de passe.
 */
const PASSWORD_RENEWED = "tevee:mot-de-passe-renouvele";

/** Appelle `listener` avec l'adresse e-mail à chaque nouveau mot de passe ; renvoie de quoi arrêter. */
export function onPasswordRenewed(listener: (email: string) => void): () => void {
  const handle = (event: Event) => listener((event as CustomEvent<string>).detail);
  window.addEventListener(PASSWORD_RENEWED, handle);
  return () => window.removeEventListener(PASSWORD_RENEWED, handle);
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
  // Avant que le navigateur dessine la page (T81) : l'ancien et le nouveau mot de passe ne sont jamais visibles ensemble.
  useLayoutEffect(() => {
    if (state.status === "created") window.dispatchEvent(new CustomEvent(PASSWORD_RENEWED, { detail: state.email }));
  }, [state]);
  return (
    <div className="flex min-w-0 flex-col items-start gap-2">
      <button type="button" className={outlineButton} disabled={pending} onClick={(event) => openConfirmDialog(dialogRef, event)}>
        {pending ? t("admin.newPassword.pending") : t("admin.newPassword.button")}
        <span className="sr-only">{srName(locale, user.name)}</span>
      </button>
      <ConfirmDialog
        dialogRef={dialogRef}
        look={confirmLook}
        action={submit}
        pending={pending}
        title={t("admin.newPassword.title", { name: user.name })}
        text={t("admin.newPassword.text", { email: user.email })}
        cancelLabel={t("admin.newPassword.cancel")}
        confirmLabel={t("admin.newPassword.confirm")}
        pendingLabel={t("admin.newPassword.pending")}
      >
        <input type="hidden" name="clientId" value={clientId} />
        <input type="hidden" name="userId" value={user.id} />
      </ConfirmDialog>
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
          hint={t("admin.newPassword.waitHint")}
        />
      )}
    </div>
  );
}
