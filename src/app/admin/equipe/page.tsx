import type { Metadata } from "next";
import { Fragment, type ReactNode } from "react";
import { DEFAULT_LOCALE, interpolateParts, type Locale } from "@/i18n";
import { adminTemplate, adminTranslator, srName, translateAdmin } from "@/i18n/admin";
import { adminDateTime } from "@/server/admin/format";
import { requireAdminSpace, getTeamService } from "@/server/auth/next";
import type { TeamMember } from "@/server/auth/team";
import { getRequestLocale } from "@/server/i18n/request";
import { ChangeEmailButton } from "../clients/adresse-email";
import { DeactivateButton } from "../clients/desactivation";
import { ResultMessage } from "../clients/resultat";
import { ParisTime } from "../paris-time";
import { card, notice, outlineButton } from "../styles";
import { desactiverMembre, reactiverMembre } from "./actions";
import { NewTeamMemberForm, ResendTeamInvitation } from "./formulaires";

export async function generateMetadata(): Promise<Metadata> {
  return { title: translateAdmin(await getRequestLocale(), "admin.meta.team") };
}

/** Résultat d'une désactivation / réactivation (adresse de la page), par code connu seulement. */
type ResultKey = "admin.team.deactivated" | "admin.team.alreadyDeactivated" | "admin.team.reactivated" | "admin.team.alreadyActive";
const RESULTS: Record<string, ResultKey> = {
  desactive: "admin.team.deactivated",
  "deja-desactive": "admin.team.alreadyDeactivated",
  reactive: "admin.team.reactivated",
  "deja-actif": "admin.team.alreadyActive",
};
type ErrorKey = "admin.error.teamSelfDeactivate" | "admin.error.teamLastActiveAdmin" | "admin.team.notFound" | "admin.team.refused";
const ERRORS: Record<string, ErrorKey> = {
  "soi-meme": "admin.error.teamSelfDeactivate",
  dernier: "admin.error.teamLastActiveAdmin",
  introuvable: "admin.team.notFound",
  refuse: "admin.team.refused",
};

/**
 * Équipe Tevee (T152b) : les comptes qui ont accès à l'administration, avec
 * leur dernière connexion, leur état et celui de leur invitation ; ajouter un
 * membre, renvoyer son invitation, le désactiver / réactiver, changer son
 * adresse e-mail (T151b). Réservée à l'équipe Tevee hors de l'espace d'un client.
 */
export default async function AdminTeamPage({ searchParams }: PageProps<"/admin/equipe">) {
  const session = await requireAdminSpace();
  const locale = session.user.locale ?? DEFAULT_LOCALE;
  const t = adminTranslator(locale);
  const query = await searchParams;
  const service = getTeamService();
  const [members, availability] = await Promise.all([service.listMembers(session.ctx), service.emailAvailability(session.ctx)]);
  const target = typeof query.compte === "string" ? members.find((m) => m.id === query.compte) : undefined;
  const resultKey = typeof query.resultat === "string" && Object.hasOwn(RESULTS, query.resultat) ? RESULTS[query.resultat] : undefined;
  const errorKey = typeof query.erreur === "string" && Object.hasOwn(ERRORS, query.erreur) ? ERRORS[query.erreur] : undefined;
  const emailOff = availability.canSend ? null : t(availability.reason === "off" ? "admin.team.emailOff" : "admin.team.emailUnknown");

  return (
    <>
      <header className="flex flex-col gap-1">
        <h1 className="text-3xl font-bold tracking-tight text-prune">{t("admin.team.title")}</h1>
        <p className="text-prune/80">{t("admin.team.intro")}</p>
      </header>
      {resultKey && target && (
        <ResultMessage role="status" className={`${notice} wrap-anywhere`}>
          {t(resultKey, { name: target.name })}
        </ResultMessage>
      )}
      {errorKey && (
        <ResultMessage role="alert" className="rounded-xl bg-rose/15 px-4 py-3 font-medium text-prune-noir">
          {t(errorKey)}
        </ResultMessage>
      )}
      {emailOff && (
        <p data-testid="envoi-non-regle" className={notice}>
          {emailOff}
        </p>
      )}
      <section aria-labelledby="titre-comptes-equipe" className="flex flex-col gap-3">
        <h2 id="titre-comptes-equipe" className="text-xl font-bold text-prune-noir">
          {t("admin.team.list")}
        </h2>
        <ul className="flex flex-col gap-4">
          {members.map((m) => (
            <MemberCard key={m.id} member={m} canSend={availability.canSend} locale={locale} />
          ))}
        </ul>
      </section>
      <section aria-labelledby="titre-nouveau-membre" className={`${card} flex flex-col gap-3`}>
        <h2 id="titre-nouveau-membre" className="text-xl font-bold text-prune-noir">
          {t("admin.team.new.title")}
        </h2>
        <NewTeamMemberForm canInvite={availability.canSend} locale={locale} />
      </section>
    </>
  );
}

/**
 * Date d'une carte, dite « heure de Paris » comme le reste de l'administration
 * (T199) : « 18/11/2026 09:12 (heure de Paris) », « (heure d'été, heure de
 * Paris) » pendant l'heure répétée d'octobre (T45), instant exact dans `<time>`.
 */
function MemberDate({ locale, date }: { locale: Locale; date: Date }) {
  return <ParisTime locale={locale} text={adminDateTime(locale, date)} iso={date.toISOString()} template="admin.parisTimeAfter" parentheses={false} />;
}

function invitationLine(member: TeamMember, locale: Locale): ReactNode {
  const t = adminTranslator(locale);
  const inv = member.invitation;
  if (!inv) return t(member.hasPassword ? "admin.team.invitationNone" : "admin.team.invitationMissing");
  // « créée le {date} » : la date (avec « heure de Paris ») est un élément, le reste du texte est échappé par React.
  const created = interpolateParts<ReactNode>(adminTemplate(locale, "admin.invitation.createdAt"), {
    date: <MemberDate locale={locale} date={inv.createdAt} />,
  }).map((part, i) => <Fragment key={i}>{part}</Fragment>);
  return (
    <>
      {t(`admin.invitation.state.${inv.state}`)} · {created}
      {inv.state === "echec" && inv.error ? ` · ${t("admin.invitation.error", { error: inv.error })}` : null}
    </>
  );
}

function MemberCard({ member: m, canSend, locale }: { member: TeamMember; canSend: boolean; locale: Locale }) {
  const t = adminTranslator(locale);
  const titleId = `membre-${m.id}`;
  // Renvoi : membre actif qui n'a pas encore choisi son mot de passe, envoi d'e-mails réglé.
  const waiting = m.active && !m.hasPassword;
  const note = !m.active ? null : m.self ? t("admin.team.selfNote") : m.canDeactivate ? null : t("admin.team.lastNote");
  return (
    <li data-testid="membre-equipe" data-membre={m.id} className={`${card} flex min-w-0 flex-col gap-3`}>
      <section aria-labelledby={titleId} className="flex min-w-0 flex-col gap-3">
        <header className="flex min-w-0 flex-wrap items-center gap-2">
          <h3 id={titleId} className="text-lg font-bold wrap-anywhere text-prune-noir">
            {m.name}
            {m.self && <span className="font-medium text-prune/80"> {t("admin.team.you")}</span>}
          </h3>
          <span
            data-testid="etat-membre"
            className={`rounded-full border px-3 py-0.5 text-sm font-semibold text-prune-noir ${m.active ? "border-[#9FD3AC] bg-[#E2F3E6]" : "border-[#F2B8B1] bg-[#FDE7E4]"}`}
          >
            {t(m.active ? "admin.team.active" : "admin.team.inactive")}
          </span>
        </header>
        <dl className="grid gap-1 text-sm text-prune-noir sm:grid-cols-[auto_1fr] sm:gap-x-4">
          <dt className="font-semibold">{t("admin.team.emailLabel")}</dt>
          <dd className="wrap-anywhere">{m.email}</dd>
          <dt className="font-semibold">{t("admin.team.lastSignInLabel")}</dt>
          <dd>{m.lastSignInAt ? <MemberDate locale={locale} date={m.lastSignInAt} /> : t("admin.team.lastSignInNone")}</dd>
          <dt className="font-semibold">{t("admin.team.invitationLabel")}</dt>
          <dd data-testid="invitation-membre" data-etat={m.invitation?.state ?? "aucune"} className="wrap-anywhere">
            {invitationLine(m, locale)}
          </dd>
        </dl>
        {note && (
          <p data-testid="note-desactivation" className="text-sm text-prune/80">
            {note}
          </p>
        )}
        <div className="flex flex-wrap items-start gap-2">
          <ChangeEmailButton user={{ id: m.id, name: m.name }} own={m.self} hasPassword={m.hasPassword} teamMember locale={locale} />
          {waiting && canSend && <ResendTeamInvitation user={{ id: m.id, name: m.name }} locale={locale} />}
          {m.active && m.canDeactivate && (
            <DeactivateButton
              action={desactiverMembre}
              fields={{ userId: m.id }}
              label={t("admin.team.deactivate")}
              srLabelName={m.name}
              title={t("admin.deactivate.title", { name: m.name })}
              text={t("admin.team.deactivateText")}
              locale={locale}
            />
          )}
          {!m.active && (
            <form action={reactiverMembre}>
              <input type="hidden" name="userId" value={m.id} />
              <button type="submit" className={outlineButton}>
                {t("admin.team.reactivate")}
                <span className="sr-only">{srName(locale, m.name)}</span>
              </button>
            </form>
          )}
        </div>
        {waiting && !canSend && <p className="text-sm text-prune/80">{t("admin.team.resendEmailOff")}</p>}
      </section>
    </li>
  );
}
