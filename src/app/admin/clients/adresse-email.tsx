"use client";
// « Modifier l'adresse e-mail » d'un compte (T151b) : fiche d'un client (pour
// chacun de ses comptes) et « Mon compte » de l'admin connecté (`own` : son
// mot de passe actuel est demandé). Réutilisable pour n'importe quel compte
// (`user.id`) : la page « Équipe Tevee » (T152b) s'en sert (`teamMember`, T199). Le moteur
// (T151a) revérifie tout côté serveur ; ici, seulement le formulaire et le
// message. Après l'envoi, le message (réussite ou refus) prend le focus.
import { startTransition, useActionState, useEffect, useId, useRef, useState, type FormEvent } from "react";
import { DEFAULT_LOCALE, type Locale } from "@/i18n";
import { adminTranslator, srName } from "@/i18n/admin";
import { modifierAdresseEmail, renvoyerInvitation, type EmailChangeFormState, type ResendFormState } from "../gestion-actions";
import { darkButton, field, outlineButton } from "../styles";

const idle: EmailChangeFormState = { status: "idle" };
const resendIdle: ResendFormState = { status: "idle" };

type Changed = Extract<EmailChangeFormState, { status: "changed" }>;

/** Phrases du message de réussite (sans paramètre). */
export type EmailChangeLine =
  | "admin.emailChange.ownSignedIn"
  | "admin.emailChange.needsInvitation"
  | "admin.emailChange.invitationResent"
  | "admin.emailChange.invitationPrepared"
  | "admin.emailChange.invitationHeldAccount"
  | "admin.emailChange.invitationHeldClient"
  | "admin.emailChange.invitationHeldBoth"
  | "admin.emailChange.signedOut"
  | "admin.emailChange.stillDeactivated"
  | "admin.emailChange.noticesQueued"
  | "admin.emailChange.noticesQueuedOld"
  | "admin.emailChange.noticesOff"
  | "admin.emailChange.noticesOffTell"
  | "admin.emailChange.invitationWaiting"
  | "admin.emailChange.needsInvitationEmailOff"
  | "admin.emailChange.teamResendHint"
  | "admin.emailChange.teamResendAfterReactivation"
  | "admin.emailChange.teamNeedsInvitationEmailOff"
  | "admin.emailChange.teamNeedsInvitationEmailOffDeactivated";

/**
 * Phrases du message de réussite, dans l'ordre : déconnexion (ou invitation,
 * et ce qui la retient : compte ou client désactivé), compte désactivé, e-mails d'information — sans jamais dire qu'un e-mail est
 * parti quand l'envoi n'est pas réglé, et en ne le disant qu'une fois.
 * `team` (page « Équipe Tevee », T199) : invitation à renvoyer → comment la
 * renvoyer depuis cette page (aucun « Nouveau mot de passe initial » pour un
 * membre de l'équipe) ; rien ne change dans les autres cas.
 */
export function emailChangeLines(state: Changed, options: { team?: boolean } = {}): EmailChangeLine[] {
  const lines: EmailChangeLine[] = [];
  const sending = state.notices === "queued";
  const teamInvite = options.team === true && !state.own && state.needsInvitation;
  if (state.own) lines.push("admin.emailChange.ownSignedIn");
  else if (state.needsInvitation) lines.push("admin.emailChange.needsInvitation");
  else if (state.invitation) {
    // Le worker n'envoie pas d'invitation pour un compte ou un client désactivé.
    const clientOff = state.clientDeactivated === true;
    const held = !state.active && clientOff ? "Both" : !state.active ? "Account" : clientOff ? "Client" : null;
    const goes = sending && state.invitation.emailSending && held === null;
    lines.push(goes ? "admin.emailChange.invitationResent" : "admin.emailChange.invitationPrepared");
    if (held !== null) lines.push(`admin.emailChange.invitationHeld${held}`);
  } else lines.push("admin.emailChange.signedOut");
  if (!state.active) lines.push("admin.emailChange.stillDeactivated");
  // Bouton « Renvoyer l'invitation » de sa carte : seulement compte actif et envoi réglé.
  if (teamInvite && sending) lines.push(state.active ? "admin.emailChange.teamResendHint" : "admin.emailChange.teamResendAfterReactivation");
  if (sending) {
    lines.push(state.invitation ? "admin.emailChange.noticesQueuedOld" : "admin.emailChange.noticesQueued");
  } else if (state.invitation) {
    // Une seule phrase : ni l'e-mail d'information ni l'invitation ne sont partis.
    lines.push("admin.emailChange.invitationWaiting");
  } else if (teamInvite) {
    lines.push(state.active ? "admin.emailChange.teamNeedsInvitationEmailOff" : "admin.emailChange.teamNeedsInvitationEmailOffDeactivated");
  } else if (state.needsInvitation) {
    lines.push("admin.emailChange.needsInvitationEmailOff");
  } else {
    lines.push(state.own ? "admin.emailChange.noticesOff" : "admin.emailChange.noticesOffTell");
  }
  return lines;
}

const focusRing = "focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-prune-noir";

export function ChangeEmailButton({
  user,
  own = false,
  resendClientId,
  teamMember = false,
  locale = DEFAULT_LOCALE,
}: {
  user: { id: string; name: string };
  /** Compte de l'admin connecté : champ « mot de passe actuel ». */
  own?: boolean;
  /**
   * Client actif du compte : « Renvoyer l'invitation » proposé à côté du
   * message quand le compte n'a ni mot de passe ni invitation valable.
   */
  resendClientId?: string;
  /**
   * Compte de l'équipe Tevee, sur la page « Équipe Tevee » (T199) : invitation
   * à renvoyer → le message renvoie au bouton « Renvoyer l'invitation » de sa
   * carte (montré par la page, rafraîchie après le changement).
   */
  teamMember?: boolean;
  /** Langue de l'admin connecté. */
  locale?: Locale;
}) {
  const t = adminTranslator(locale);
  const [state, action, pending] = useActionState(modifierAdresseEmail, idle);
  const [resent, resend, resending] = useActionState(renvoyerInvitation, resendIdle);
  const [open, setOpen] = useState(false);
  // Réponse déjà vue quand le formulaire a été rouvert : son message n'est plus montré.
  const [dismissed, setDismissed] = useState<EmailChangeFormState>(idle);
  const [seen, setSeen] = useState(state);
  if (state !== seen) {
    setSeen(state);
    // Réussite : le formulaire se ferme, le message reste.
    if (state.status === "changed") setOpen(false);
  }
  const id = useId();
  const formId = `${id}-formulaire`;
  const errorId = `${id}-erreur`;
  const helpId = `${id}-aide`;
  const toggle = useRef<HTMLButtonElement>(null);
  const errorRef = useRef<HTMLParagraphElement>(null);
  const doneRef = useRef<HTMLDivElement>(null);
  // Après chaque réponse (T79b) : le message prend le focus (formulaire refermé, ou saisie refusée).
  useEffect(() => {
    if (state.status === "error") errorRef.current?.focus();
    if (state.status === "changed") doneRef.current?.focus();
  }, [state]);
  const submit = (event: FormEvent<HTMLFormElement>) => {
    // La saisie reste après un refus (pas de remise à zéro automatique de React) ; jamais deux envois.
    event.preventDefault();
    if (pending) return;
    const formData = new FormData(event.currentTarget);
    startTransition(() => action(formData));
  };
  const close = () => {
    setOpen(false);
    toggle.current?.focus();
  };
  const error = state.status === "error" ? state : null;
  const done = state.status === "changed" && !open && state !== dismissed ? state : null;
  const canResend = done !== null && done.needsInvitation && done.notices === "queued" && done.active && resendClientId !== undefined;
  return (
    <div className="flex min-w-0 flex-col items-start gap-2" data-testid="modifier-adresse">
      <button
        ref={toggle}
        type="button"
        className={outlineButton}
        disabled={pending}
        aria-expanded={open}
        aria-controls={open ? formId : undefined}
        onClick={() => {
          if (open) {
            close();
            return;
          }
          setDismissed(state);
          setOpen(true);
        }}
      >
        {t("admin.emailChange.button")}
        <span className="sr-only">{srName(locale, user.name)}</span>
      </button>
      {open && (
        <form
          id={formId}
          action={action}
          onSubmit={submit}
          className="flex w-full max-w-md flex-col gap-3 rounded-xl border border-prune/15 bg-white p-4"
          aria-label={t("admin.emailChange.form", { name: user.name })}
        >
          <input type="hidden" name="userId" value={user.id} />
          <label htmlFor={`${id}-email`} className="flex flex-col gap-1.5 text-sm font-semibold text-prune-noir">
            {t("admin.emailChange.newEmail")}
            <input
              id={`${id}-email`}
              name="email"
              type="email"
              required
              maxLength={254}
              autoComplete="off"
              aria-invalid={error?.field === "email" ? true : undefined}
              aria-describedby={error?.field === "email" ? `${errorId} ${helpId}` : helpId}
              className={field}
            />
          </label>
          {own && (
            <label htmlFor={`${id}-mot-de-passe`} className="flex flex-col gap-1.5 text-sm font-semibold text-prune-noir">
              {t("admin.emailChange.currentPassword")}
              <input
                id={`${id}-mot-de-passe`}
                name="motDePasseActuel"
                type="password"
                required
                autoComplete="current-password"
                aria-invalid={error?.field === "password" ? true : undefined}
                aria-describedby={error?.field === "password" ? errorId : undefined}
                className={field}
              />
            </label>
          )}
          <p id={helpId} className="text-sm text-prune/80">
            {t(own ? "admin.emailChange.ownHelp" : "admin.emailChange.help")}
          </p>
          <div className="flex flex-wrap gap-2">
            <button type="submit" disabled={pending} className={darkButton}>
              {pending ? t("admin.emailChange.pending") : t("admin.emailChange.submit")}
            </button>
            <button type="button" disabled={pending} className={outlineButton} onClick={close}>
              {t("admin.emailChange.cancel")}
            </button>
          </div>
          {!pending && error && (
            <p
              id={errorId}
              ref={errorRef}
              role="alert"
              tabIndex={-1}
              className={`rounded-lg bg-rose/15 px-3 py-2 text-sm font-medium text-prune-noir ${focusRing}`}
            >
              {error.message}
            </p>
          )}
        </form>
      )}
      {done && (
        <div
          ref={doneRef}
          role="status"
          tabIndex={-1}
          data-testid="adresse-changee"
          className={`flex flex-col gap-1 rounded-2xl border-2 border-prune-noir bg-creme p-4 text-prune-noir ${focusRing}`}
        >
          <p className="font-bold wrap-anywhere">
            {done.own
              ? t("admin.emailChange.doneOwn", { email: done.email })
              : t("admin.emailChange.done", { name: done.name, email: done.email })}
          </p>
          {emailChangeLines(done, { team: teamMember }).map((key) => (
            <p key={key} className="text-sm">
              {t(key)}
            </p>
          ))}
        </div>
      )}
      {canResend && resent.status !== "resent" && (
        <form action={resend} data-testid="renvoyer-apres-changement">
          <input type="hidden" name="clientId" value={resendClientId} />
          <input type="hidden" name="userId" value={user.id} />
          <button type="submit" disabled={resending} className={darkButton}>
            {t("admin.invitation.resend")}
            <span className="sr-only">{srName(locale, user.name)}</span>
          </button>
        </form>
      )}
      {canResend && resent.status !== "idle" && (
        <p
          role={resent.status === "error" ? "alert" : "status"}
          className="rounded-lg bg-rose/15 px-3 py-2 text-sm font-medium text-prune-noir"
        >
          {resent.message}
        </p>
      )}
    </div>
  );
}
