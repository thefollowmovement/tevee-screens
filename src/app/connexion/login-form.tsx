"use client";

import { useActionState } from "react";
import { DEFAULT_LOCALE, translate, type Locale } from "@/i18n";
import { seConnecter, type ConnexionState } from "./actions";

const initialState: ConnexionState = { error: null, email: "" };

const inputClass =
  "min-h-12 w-full rounded-xl border border-prune/25 bg-white px-4 text-base text-prune-noir placeholder:text-prune/45 focus:border-prune focus:outline-2 focus:outline-offset-1 focus:outline-rose";

export function LoginForm({ locale = DEFAULT_LOCALE }: { locale?: Locale }) {
  const [state, formAction, pending] = useActionState(seConnecter, initialState);
  return (
    <form action={formAction} className="flex flex-col gap-5" noValidate>
      {state.error && (
        <p role="alert" className="rounded-xl bg-rose/15 px-4 py-3 font-medium text-prune-noir">
          {state.error}
        </p>
      )}
      <div className="flex flex-col gap-2">
        <label htmlFor="email" className="font-semibold text-prune">
          {translate(locale, "login.email")}
        </label>
        <input
          id="email"
          name="email"
          type="email"
          autoComplete="username"
          inputMode="email"
          required
          defaultValue={state.email}
          key={state.email}
          className={inputClass}
        />
      </div>
      <div className="flex flex-col gap-2">
        <label htmlFor="password" className="font-semibold text-prune">
          {translate(locale, "login.password")}
        </label>
        <input
          id="password"
          name="password"
          type="password"
          autoComplete="current-password"
          required
          className={inputClass}
        />
      </div>
      <button
        type="submit"
        disabled={pending}
        className="min-h-12 rounded-xl bg-rose px-5 text-lg font-bold text-prune-noir hover:bg-rose/90 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-prune-noir disabled:opacity-70"
      >
        {pending ? translate(locale, "login.submitting") : translate(locale, "login.submit")}
      </button>
    </form>
  );
}
