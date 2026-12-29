"use client";
// Formulaires de la page « Équipe Tevee » (T152b) : « Ajouter un membre de
// l'équipe » (invitation par e-mail, ou mot de passe initial quand l'envoi
// d'e-mails n'est pas réglé) et « Renvoyer l'invitation ». Le mot de passe
// initial n'existe que dans la réponse de l'action : montré une seule fois.
import { startTransition, useActionState, useId, useState, type FormEvent } from "react";
import { DEFAULT_LOCALE, LOCALE_NAMES, LOCALES, type Locale } from "@/i18n";
import { adminTranslator, srName } from "@/i18n/admin";
import { InitialPasswordNotice } from "../clients/mot-de-passe";
import { darkButton, field, outlineButton } from "../styles";
import { creerMembre, inviterMembre, renvoyerInvitationMembre, type TeamMemberFormState, type TeamResendState } from "./actions";

const idle: TeamMemberFormState = { status: "idle" };
const resendIdle: TeamResendState = { status: "idle" };

export function NewTeamMemberForm({ canInvite, locale = DEFAULT_LOCALE }: { canInvite: boolean; locale?: Locale }) {
  const t = adminTranslator(locale);
  const [invited, invite, inviting] = useActionState(inviterMembre, idle);
  const [created, create, creating] = useActionState(creerMembre, idle);
  // Dernière réponse reçue (invitation ou création) : la seule montrée.
  const [last, setLast] = useState<TeamMemberFormState>(idle);
  const [seen, setSeen] = useState({ invited, created });
  const [round, setRound] = useState(0);
  if (invited !== seen.invited || created !== seen.created) {
    const fresh = invited !== seen.invited ? invited : created;
    setSeen({ invited, created });
    setLast(fresh);
    // Réussite : les champs repartent de zéro. Refus : la saisie reste.
    if (fresh.status !== "error") setRound(round + 1);
  }
  const pending = inviting || creating;
  const id = useId();
  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (pending) return;
    const formData = new FormData(event.currentTarget);
    // Bouton utilisé : « Envoyer l'invitation » ou « Créer avec un mot de passe initial ».
    const submitter = (event.nativeEvent as SubmitEvent).submitter;
    const withPassword = submitter?.getAttribute("value") === "mot-de-passe" || !canInvite;
    startTransition(() => (withPassword ? create(formData) : invite(formData)));
  };
  return (
    <div className="flex flex-col gap-3">
      <form
        action={canInvite ? invite : create}
        onSubmit={submit}
        className="flex flex-col gap-3"
        aria-label={t("admin.team.new.title")}
        data-testid="nouveau-membre"
      >
        <div key={round} className="flex min-w-0 flex-col gap-3">
          <label htmlFor={`${id}-nom`} className="flex flex-col gap-1.5 text-sm font-semibold text-prune-noir">
            {t("admin.team.new.name")}
            <input id={`${id}-nom`} name="nom" type="text" required maxLength={100} autoComplete="off" className={field} />
          </label>
          <label htmlFor={`${id}-email`} className="flex flex-col gap-1.5 text-sm font-semibold text-prune-noir">
            {t("admin.team.new.email")}
            <input id={`${id}-email`} name="email" type="email" required maxLength={254} autoComplete="off" className={field} />
          </label>
          <label htmlFor={`${id}-langue`} className="flex flex-col gap-1.5 text-sm font-semibold text-prune-noir">
            {t("admin.team.new.language")}
            <select id={`${id}-langue`} name="langue" defaultValue={locale} className={field}>
              {LOCALES.map((value) => (
                <option key={value} value={value} lang={value}>
                  {LOCALE_NAMES[value]}
                </option>
              ))}
            </select>
          </label>
        </div>
        <p className="text-sm text-prune/80">{t(canInvite ? "admin.team.new.inviteHelp" : "admin.team.new.passwordHelp")}</p>
        <div className="flex flex-wrap gap-2">
          {canInvite && (
            <button type="submit" name="mode" value="invitation" disabled={pending} className={darkButton}>
              {inviting ? t("admin.creating") : t("admin.team.new.invite")}
            </button>
          )}
          <button
            type="submit"
            name="mode"
            value="mot-de-passe"
            // Avant le chargement du script : ce bouton envoie bien à la création.
            formAction={canInvite ? create : undefined}
            disabled={pending} className={canInvite ? outlineButton : darkButton}>
            {creating ? t("admin.creating") : t("admin.team.new.withPassword")}
          </button>
        </div>
        {!pending && last.status === "error" && (
          <p role="alert" className="rounded-lg bg-rose/15 px-3 py-2 text-sm font-medium text-prune-noir">
            {last.message}
          </p>
        )}
      </form>
      {last.status === "invited" && (
        <p role="status" data-testid="membre-invite" className="rounded-xl bg-creme px-4 py-3 font-medium wrap-anywhere text-prune">
          {t("admin.team.invited", { name: last.name, email: last.email })}
        </p>
      )}
      {last.status === "created" && (
        <InitialPasswordNotice
          title={t("admin.team.created", { name: last.name, email: last.email })}
          password={last.initialPassword}
          locale={locale}
        />
      )}
    </div>
  );
}

export function ResendTeamInvitation({ user, locale = DEFAULT_LOCALE }: { user: { id: string; name: string }; locale?: Locale }) {
  const t = adminTranslator(locale);
  const [state, action, pending] = useActionState(renvoyerInvitationMembre, resendIdle);
  return (
    <div className="flex flex-col items-start gap-2">
      {state.status !== "resent" && (
        <form action={action}>
          <input type="hidden" name="userId" value={user.id} />
          <button type="submit" disabled={pending} className={outlineButton}>
            {t("admin.invitation.resend")}
            <span className="sr-only">{srName(locale, user.name)}</span>
          </button>
        </form>
      )}
      {state.status !== "idle" && (
        <p
          role={state.status === "error" ? "alert" : "status"}
          className={`rounded-lg px-3 py-2 text-sm font-medium ${state.status === "error" ? "bg-rose/15 text-prune-noir" : "bg-creme text-prune"}`}
        >
          {state.message}
        </p>
      )}
    </div>
  );
}
