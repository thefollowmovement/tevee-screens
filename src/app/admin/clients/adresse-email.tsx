"use client";
// « Modifier l'adresse e-mail » d'un compte (T151b) : fiche d'un client (pour
// chacun de ses comptes) et « Mon compte » de l'admin connecté (`own` : son
// mot de passe actuel est demandé). Réutilisable pour n'importe quel compte
// (`user.id`) : la page « Équipe Tevee » (T152b) s'en sert (`teamMember`, T199).
// Le moteur (T151a) revérifie tout côté serveur ; ici, seulement le formulaire
// et le message. Après l'envoi, le message (réussite ou refus) prend le focus.
// T201 : plus de « Renvoyer l'invitation » ici : celui de la fiche (ou de la
// carte, page Équipe) suffit, le message y renvoie.
import { startTransition, useActionState, useEffect, useId, useRef, useState, type FormEvent } from "react";
import { DEFAULT_LOCALE, type Locale } from "@/i18n";
import { adminTranslator, srName } from "@/i18n/admin";
import { modifierAdresseEmail, type EmailChangeFormState } from "../gestion-actions";
import { darkButton, field, outlineButton } from "../styles";

const idle: EmailChangeFormState = { status: "idle" };

type Changed = Extract<EmailChangeFormState, { status: "changed" }>;

/** Compte ou client désactivé (ce qui retient l'invitation ou cache les boutons de la fiche). */
type Held = "Account" | "Client" | "Both";

/** Phrases du message de réussite (sans paramètre). */
export type EmailChangeLine =
  | "admin.emailChange.ownSignedIn"
  | "admin.emailChange.needsInvitation"
  | "admin.emailChange.neverInvited"
  | "admin.emailChange.invitationResent"
  | "admin.emailChange.invitationPrepared"
  | `admin.emailChange.invitationHeld${Held}`
  | "admin.emailChange.signedOut"
  | "admin.emailChange.stillDeactivated"
  | "admin.emailChange.resendHint"
  | `admin.emailChange.resendAfterReactivation${Held}`
  | "admin.emailChange.initialPasswordHint"
  | `admin.emailChange.initialPasswordAfterReactivation${Held}`
  | "admin.emailChange.noticesQueued"
  | "admin.emailChange.noticesQueuedOld"
  | "admin.emailChange.noticesQueuedOldHeld"
  | "admin.emailChange.noticesOff"
  | "admin.emailChange.noticesOffTell"
  | "admin.emailChange.invitationWaiting"
  | "admin.emailChange.invitationWaitingHeld"
  | "admin.emailChange.needsInvitationEmailOff"
  | "admin.emailChange.teamResendHint"
  | "admin.emailChange.teamResendAfterReactivation"
  | "admin.emailChange.teamNeedsInvitationEmailOff"
  | "admin.emailChange.teamNeedsInvitationEmailOffDeactivated";

/**
 * Phrases du message de réussite, dans l'ordre :
 * 1. ce qui arrive à la personne : déconnectée, invitation repartie (et ce qui
 *    la retient : compte ou client désactivé), ou invitation à lui donner ;
 * 2. « le compte reste désactivé », sauf si la phrase de l'invitation retenue le dit déjà ;
 * 3. fiche d'un client, invitation à lui donner (T201) : le bouton à utiliser,
 *    et d'abord la réactivation tant que ce bouton est caché (après la phrase
 *    « pas réglé » quand l'envoi d'e-mails ne l'est pas) ;
 * 4. les e-mails d'information, sans jamais dire qu'un e-mail est parti quand
 *    l'envoi n'est pas réglé, et en ne le disant qu'une fois.
 * `team` (page « Équipe Tevee », T199) : invitation à renvoyer → comment la
 * renvoyer depuis cette page (aucun « Nouveau mot de passe initial » pour un
 * membre de l'équipe) ; rien ne change dans les autres cas.
 */
export function emailChangeLines(state: Changed, options: { team?: boolean } = {}): EmailChangeLine[] {
  const lines: EmailChangeLine[] = [];
  const sending = state.notices === "queued";
  const teamInvite = options.team === true && !state.own && state.needsInvitation;
  // Commerçant (fiche du client) sans mot de passe ni invitation valable (T201).
  const clientInvite = options.team !== true && !state.own && state.needsInvitation;
  const neverInvited = clientInvite && state.neverInvited === true;
  // Le worker n'envoie pas d'invitation pour un compte ou un client désactivé ; la
  // fiche ne montre alors ni « Renvoyer l'invitation » ni « Nouveau mot de passe initial ».
  const clientOff = state.clientDeactivated === true;
  const held: Held | null = !state.active && clientOff ? "Both" : !state.active ? "Account" : clientOff ? "Client" : null;
  // Fiche d'un client : comment lui permettre de se connecter (T201).
  let advice: EmailChangeLine | null = null;
  if (neverInvited) advice = held === null ? "admin.emailChange.initialPasswordHint" : `admin.emailChange.initialPasswordAfterReactivation${held}`;
  else if (clientInvite && sending) advice = held === null ? "admin.emailChange.resendHint" : `admin.emailChange.resendAfterReactivation${held}`;
  else if (clientInvite && held !== null) advice = `admin.emailChange.initialPasswordAfterReactivation${held}`;
  // Invitation repartie mais retenue : sa phrase dit déjà ce qui est désactivé (T201).
  let heldInvitation = false;
  if (state.own) lines.push("admin.emailChange.ownSignedIn");
  else if (state.needsInvitation) lines.push(neverInvited ? "admin.emailChange.neverInvited" : "admin.emailChange.needsInvitation");
  else if (state.invitation) {
    const goes = sending && state.invitation.emailSending && held === null;
    lines.push(goes ? "admin.emailChange.invitationResent" : "admin.emailChange.invitationPrepared");
    if (held !== null) lines.push(`admin.emailChange.invitationHeld${held}`);
    heldInvitation = held !== null;
  } else lines.push("admin.emailChange.signedOut");
  if (!state.active && !heldInvitation) lines.push("admin.emailChange.stillDeactivated");
  // Bouton « Renvoyer l'invitation » de sa carte : seulement compte actif et envoi réglé.
  if (teamInvite && sending) lines.push(state.active ? "admin.emailChange.teamResendHint" : "admin.emailChange.teamResendAfterReactivation");
  if (advice !== null && sending) lines.push(advice);
  if (sending) {
    // Invitation retenue : « aussi » se lirait mal après « a été préparée » (T201).
    const old = heldInvitation ? "admin.emailChange.noticesQueuedOldHeld" : "admin.emailChange.noticesQueuedOld";
    lines.push(state.invitation ? old : "admin.emailChange.noticesQueued");
  } else if (state.invitation) {
    // Une seule phrase : ni l'e-mail d'information ni l'invitation ne sont partis.
    lines.push(heldInvitation ? "admin.emailChange.invitationWaitingHeld" : "admin.emailChange.invitationWaiting");
  } else if (teamInvite) {
    lines.push(state.active ? "admin.emailChange.teamNeedsInvitationEmailOff" : "admin.emailChange.teamNeedsInvitationEmailOffDeactivated");
  } else if (state.needsInvitation) {
    // Conseil à part (T201) : seulement « pas réglé » et « prévenez-la » ici.
    lines.push(advice === null ? "admin.emailChange.needsInvitationEmailOff" : "admin.emailChange.noticesOffTell");
  } else {
    lines.push(state.own ? "admin.emailChange.noticesOff" : "admin.emailChange.noticesOffTell");
  }
  if (advice !== null && !sending) lines.push(advice);
  return lines;
}

const focusRing = "focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-prune-noir";

export function ChangeEmailButton({
  user,
  own = false,
  hasPassword = true,
  teamMember = false,
  locale = DEFAULT_LOCALE,
}: {
  user: { id: string; name: string };
  /** Compte de l'admin connecté : champ « mot de passe actuel ». */
  own?: boolean;
  /** Faux : le compte n'a pas encore de mot de passe (invité), l'aide le dit (T201). */
  hasPassword?: boolean;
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
            {t(own ? "admin.emailChange.ownHelp" : hasPassword ? "admin.emailChange.help" : "admin.emailChange.helpNoPassword")}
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
    </div>
  );
}
