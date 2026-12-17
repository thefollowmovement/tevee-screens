"use client";
// « Changer mon mot de passe » (T67). Les champs se vident après chaque envoi :
// aucun mot de passe n'est gardé dans l'état ni renvoyé par le serveur.
import { useActionState, useEffect, useId, useRef } from "react";
import { acceptFirstClickOnly } from "@/components/double-click";
import { translate, type Locale } from "@/i18n";
import { PASSWORD_FORM_IDLE, type PasswordFormState } from "./password-form-state";

const inputClass =
  "min-h-11 w-full rounded-xl border border-prune/25 bg-white px-3 text-base font-normal text-prune-noir focus-visible:outline-2 focus-visible:outline-prune-noir aria-invalid:border-2 aria-invalid:border-[#A11A10]";

const FIELDS = [
  { field: "current", name: "motDePasseActuel", autoComplete: "current-password", label: "settings.password.current" },
  { field: "new", name: "nouveauMotDePasse", autoComplete: "new-password", label: "settings.password.new" },
  { field: "confirm", name: "confirmation", autoComplete: "new-password", label: "settings.password.confirm" },
] as const;

export function PasswordForm({
  action,
  email,
  espaceClientId,
  minLength,
  locale,
}: {
  action: (previous: PasswordFormState, formData: FormData) => Promise<PasswordFormState>;
  /** E-mail du compte, pour le gestionnaire de mots de passe du navigateur ; jamais envoyé. */
  email: string;
  espaceClientId: string;
  minLength: number;
  locale: Locale;
}) {
  const [state, formAction, pending] = useActionState(action, PASSWORD_FORM_IDLE);
  const form = useRef<HTMLFormElement>(null);
  const id = useId();

  // Refus : le curseur va dans le champ à corriger.
  useEffect(() => {
    if (state.status === "error" && state.field) {
      form.current?.querySelector<HTMLInputElement>(`[data-champ="${state.field}"]`)?.focus();
    }
  }, [state]);

  return (
    <form ref={form} action={formAction} noValidate aria-labelledby="titre-mot-de-passe" className="flex max-w-md flex-col gap-4">
      <input type="hidden" name="espaceClientId" value={espaceClientId} />
      <input type="text" autoComplete="username" value={email} readOnly hidden />
      {FIELDS.map(({ field, name, autoComplete, label }) => {
        const error = state.status === "error" && state.field === field ? state.message : null;
        const help = field === "new" ? translate(locale, "settings.password.newHelp", { min: minLength }) : null;
        const describedBy = [help && `${id}-${field}-aide`, error && `${id}-${field}-erreur`].filter(Boolean).join(" ");
        return (
          <div key={field} className="flex flex-col gap-1.5">
            <label htmlFor={`${id}-${field}`} className="text-sm font-semibold text-prune-noir">
              {translate(locale, label)}
            </label>
            <input
              id={`${id}-${field}`}
              data-champ={field}
              name={name}
              type="password"
              autoComplete={autoComplete}
              required
              aria-invalid={error !== null}
              aria-describedby={describedBy || undefined}
              className={inputClass}
            />
            {help && (
              <p id={`${id}-${field}-aide`} className="text-sm text-[#5E4F59]">
                {help}
              </p>
            )}
            {error && (
              <p id={`${id}-${field}-erreur`} role="alert" className="text-sm font-medium text-[#A11A10]">
                {error}
              </p>
            )}
          </div>
        );
      })}
      <button
        type="submit"
        disabled={pending}
        onClick={acceptFirstClickOnly}
        className="inline-flex min-h-11 items-center justify-center self-start rounded-xl bg-prune-noir px-5 font-bold text-creme hover:bg-prune focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-prune-noir disabled:opacity-60"
      >
        {translate(locale, pending ? "settings.password.submitting" : "settings.password.submit")}
      </button>
      {state.status === "ok" && (
        <p role="status" className="rounded-lg bg-[#E2F3E6] px-3 py-2 text-sm font-medium text-[#17613A]">
          {state.message}
        </p>
      )}
      {state.status === "error" && state.field === null && (
        <p role="alert" className="rounded-lg bg-rose/15 px-3 py-2 text-sm font-medium text-prune-noir">
          {state.message}
        </p>
      )}
    </form>
  );
}
