"use client";
// Invitations d'un utilisateur sur la fiche du client (T107b1) : état de
// chaque invitation (la plus récente d'abord) et « Renvoyer l'invitation ».
// Ni le lien ni le jeton ne sont connus ici : la page ne reçoit que l'état.
import { useActionState } from "react";
import { DEFAULT_LOCALE, type Locale } from "@/i18n";
import { adminTranslator, srName } from "@/i18n/admin";
import { formatDateTime } from "@/i18n/format";
import { renvoyerInvitation, type ResendFormState } from "../gestion-actions";
import { outlineButton } from "../styles";

/** Ce que la page transmet pour une invitation (rien qui permette d'ouvrir le lien). */
export interface InvitationLine {
  id: string;
  state: "envoyee" | "en_attente" | "echec" | "acceptee" | "expiree" | "remplacee" | "annulee";
  createdAt: string;
  error: string | null;
  stale: boolean;
}

const idle: ResendFormState = { status: "idle" };

/**
 * Raison sans son point final (T111, T160) : « Dernier essai échoué : {error}. »
 * ajoute déjà le sien (une raison qui finit par « . » donnerait « .. »), et
 * « {error} ; nouvel essai prévu. » donnerait « x. ; ».
 * Les points de suspension (« … », texte coupé) sont gardés.
 */
export function withoutFinalPeriod(text: string): string {
  return text.replace(/(?<!\.)\.\s*$/, "").trimEnd();
}

export function UserInvitations({
  clientId,
  user,
  invitations,
  canResend,
  staleMinutes,
  locale = DEFAULT_LOCALE,
}: {
  clientId: string;
  user: { id: string; name: string };
  invitations: readonly InvitationLine[];
  /** Compte et client actifs, SMTP réglé, aucune invitation acceptée ni fermée par un mot de passe initial. */
  canResend: boolean;
  staleMinutes: number;
  locale?: Locale;
}) {
  const t = adminTranslator(locale);
  const [state, action, pending] = useActionState(renvoyerInvitation, idle);
  if (invitations.length === 0) return null;
  return (
    <div className="flex flex-col gap-2" data-testid="invitations-utilisateur">
      <ul className="flex flex-col gap-1 text-sm" aria-label={t("admin.invitation.list", { name: user.name })}>
        {invitations.map((inv) => (
          <li key={inv.id} data-testid="invitation" data-etat={inv.state} className="flex flex-col gap-0.5">
            <p className={inv.state === "echec" || inv.error || inv.stale ? "font-semibold text-prune-noir" : "text-prune/80"}>
              {t(`admin.invitation.state.${inv.state}`)} · {t("admin.invitation.createdAt", { date: formatDateTime(locale, new Date(inv.createdAt)) })}
            </p>
            {inv.state === "echec" && inv.error && (
              <p className="wrap-anywhere text-prune-noir">{t("admin.invitation.error", { error: inv.error })}</p>
            )}
            {inv.state === "en_attente" && inv.error && (
              <p className="wrap-anywhere text-prune-noir" data-testid="invitation-essai-rate">
                {/* T111 : nouvel essai en retard → pas de « nouvel essai prévu ». */}
                {inv.stale
                  ? t("admin.invitation.lastError", { error: withoutFinalPeriod(inv.error) })
                  : t("admin.invitation.retryError", { error: withoutFinalPeriod(inv.error) })}
              </p>
            )}
            {inv.stale && (
              <p className="rounded-lg bg-rose/15 px-3 py-2 font-medium text-prune-noir" data-testid="invitation-en-attente-longue">
                {t(inv.error ? "admin.invitation.retryOverdue" : "admin.invitation.stale", { minutes: String(staleMinutes) })}
              </p>
            )}
          </li>
        ))}
      </ul>
      {canResend && (
        <form action={action} className="flex flex-col items-start gap-2">
          <input type="hidden" name="clientId" value={clientId} />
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
          className="rounded-lg bg-rose/15 px-3 py-2 text-sm font-medium text-prune-noir"
        >
          {state.message}
        </p>
      )}
    </div>
  );
}
