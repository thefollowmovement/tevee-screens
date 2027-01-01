import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { Fragment, type ReactNode } from "react";
import { AutoRefresh } from "@/components/auto-refresh";
import { RestaurantSettingsForm } from "@/components/restaurant-settings-form";
import { DEFAULT_LOCALE, interpolateParts, type Locale } from "@/i18n";
import { formatWallTime } from "@/i18n/format";
import {
  adminTemplate,
  adminTranslator,
  srName,
  translateAdmin,
  translateAdminPlural,
  type AdminKey,
} from "@/i18n/admin";
import { loadClientScreensStateWithLinks } from "@/server/admin/client-state";
import { loadAdminClient } from "@/server/admin/overview";
import { NotFoundError } from "@/server/auth";
import { INVITATION_STALE_MINUTES } from "@/server/auth/invitations";
import { getInvitationService, requireAdminSpace } from "@/server/auth/next";
import { getRequestLocale } from "@/server/i18n/request";
import { closingTimeNoteKind } from "@/server/restaurants/settings";
import { ouvrirEspace } from "../../actions";
import { MoveScreenForm, RemoveButton } from "../../ecrans/formulaires";
import {
  desactiverClient,
  desactiverUtilisateur,
  modifierRestaurant,
  reactiverClient,
  relancerArret,
  reactiverUtilisateur,
  renouvelerMotDePasse,
} from "../../gestion-actions";
import { card, darkButton, notice, outlineButton, roseButton } from "../../styles";
import { restaurantAccessLabel } from "../acces";
import { ChangeEmailButton } from "../adresse-email";
import { DeactivateButton } from "../desactivation";
import { NewInvitationForm, NewRestaurantForm, NewUserForm, UserRestaurantsForm } from "../formulaires";
import { UserInvitations, type InvitationLine } from "../invitations";
import { NewPasswordButton } from "../mot-de-passe";
import { ResultMessage } from "../resultat";

export async function generateMetadata(): Promise<Metadata> {
  return { title: translateAdmin(await getRequestLocale(), "admin.meta.client") };
}

const MESSAGES: Record<string, AdminKey> = {
  "client=cree": "admin.client.msg.created",
  "client=desactive": "admin.client.msg.deactivated",
  "client=reactive": "admin.client.msg.reactivated",
  "client=arret-relance": "admin.client.msg.stopRetried",
  "utilisateur=desactive": "admin.client.msg.userDeactivated",
  "utilisateur=reactive": "admin.client.msg.userReactivated",
};
const ERRORS: Record<string, AdminKey> = {
  "utilisateur-introuvable": "admin.client.error.userNotFound",
  refuse: "admin.clients.error.refused",
  "arret-client-actif": "admin.client.error.stopRetryClientActive",
  "arret-en-cours": "admin.client.error.stopRetryRunning",
  "arret-inutile": "admin.client.error.stopRetryNotNeeded",
  "arret-rien-a-arreter": "admin.client.error.stopRetryNothingLeft",
  "arret-ecran-ailleurs": "admin.client.error.stopRetryScreenElsewhere",
};

function pick(locale: Locale, table: Record<string, AdminKey>, key: string): string | null {
  return Object.hasOwn(table, key) ? adminTemplate(locale, table[key]!) : null;
}

/** « 2 écrans · ferme à 01:30 (dans la nuit, après minuit) » / « 2 screens · closes at 1:30 AM (during the night, after midnight) ». */
function closingSummary(locale: Locale, r: { closingTime: string | null; openAllDay: boolean }): string {
  if (r.openAllDay) return translateAdmin(locale, "admin.client.openAllDay");
  if (r.closingTime === null) return translateAdmin(locale, "admin.client.closingNotSet");
  const time = formatWallTime(locale, r.closingTime);
  const note = closingTimeNoteKind(r.closingTime);
  if (note === "afterMidnight") return translateAdmin(locale, "admin.client.closesAtAfterMidnight", { time });
  if (note === "nextMorning") return translateAdmin(locale, "admin.client.closesAtNextMorning", { time });
  return translateAdmin(locale, "admin.client.closesAt", { time });
}

/** Équipe Tevee : un client, ses utilisateurs et ses écrans. */
export default async function AdminClientPage({ params, searchParams }: PageProps<"/admin/clients/[id]">) {
  const session = await requireAdminSpace();
  const locale = session.user.locale ?? DEFAULT_LOCALE;
  const t = adminTranslator(locale);
  const { id } = await params;
  const query = await searchParams;
  let detail;
  try {
    detail = await loadAdminClient(session.ctx, id, new Date(), { locale });
  } catch (error) {
    if (error instanceof NotFoundError) notFound();
    throw error;
  }
  const { client, users, screens, restaurants, restaurantAccess, usersWithPassword } = detail;
  // T32 : ce qui se passe sur ses écrans après sa désactivation / réactivation.
  // T33b : avec les liens vers la page des écrans partis à nettoyer.
  const { view: screensState, screensToCleanUp } = await loadClientScreensStateWithLinks(session.ctx, client, new Date(), {
    locale,
  });
  // T107b1 : invitations par e-mail (état de chaque invitation, SMTP réglé ou non).
  const invitationService = getInvitationService();
  const [emailAvailability, invitationList] = await Promise.all([
    invitationService.emailAvailability(session.ctx),
    invitationService.listInvitations(session.ctx, client.id),
  ]);
  const invitationsByUser = new Map<string, InvitationLine[]>();
  for (const inv of invitationList) {
    const lines = invitationsByUser.get(inv.userId) ?? [];
    lines.push({ id: inv.id, state: inv.state, createdAt: inv.createdAt.toISOString(), error: inv.error, stale: inv.stale });
    invitationsByUser.set(inv.userId, lines);
  }
  const restaurantNames = new Map(restaurants.map((r) => [r.id, r.name]));
  const restaurantChoices = restaurants.map((r) => ({ id: r.id, name: r.name }));
  const severalRestaurants = restaurants.length > 1;
  const message =
    (typeof query.client === "string" && pick(locale, MESSAGES, `client=${query.client}`)) ||
    (typeof query.utilisateur === "string" && pick(locale, MESSAGES, `utilisateur=${query.utilisateur}`)) ||
    null;
  const error = typeof query.erreur === "string" ? pick(locale, ERRORS, query.erreur) : null;
  const noScreens = interpolateParts<ReactNode>(adminTemplate(locale, "admin.client.noScreens"), {
    link: (
      <Link href="/admin" className="inline-flex min-h-11 items-center font-semibold underline">
        {t("admin.client.overviewLink")}
      </Link>
    ),
  });
  const preparing = screens.some((s) => s.latestJob?.active) || screensState.active;

  return (
    <>
      {preparing && <AutoRefresh active />}
      <nav aria-label={t("admin.breadcrumb")} className="text-sm">
        <Link href="/admin/clients" className="inline-flex min-h-11 items-center font-semibold text-prune-noir underline">
          {t("admin.client.allClients")}
        </Link>
      </nav>
      <header className="flex flex-wrap items-end justify-between gap-4">
        <div className="flex min-w-0 flex-col gap-1">
          <h1 className="text-3xl font-bold tracking-tight break-words text-prune">{client.name}</h1>
          <p className="text-prune/80">
            {[client.city, client.active ? t("admin.client.active") : t("admin.client.inactive")].filter(Boolean).join(" · ")}
          </p>
        </div>
        <div className="flex flex-wrap gap-2">
          {client.active && (
            <form action={ouvrirEspace}>
              <input type="hidden" name="clientId" value={client.id} />
              <button type="submit" className={darkButton}>
                {t("admin.openSpace")}
                <span className="sr-only">{srName(locale, client.name)}</span>
              </button>
            </form>
          )}
          {client.active ? (
            <DeactivateButton
              action={desactiverClient}
              fields={{ clientId: client.id }}
              label={t("admin.client.deactivate")}
              title={t("admin.deactivate.title", { name: client.name })}
              text={t("admin.deactivate.clientText")}
              describedBy="etat-client-aide"
              locale={locale}
            />
          ) : (
            <form action={reactiverClient}>
              <input type="hidden" name="clientId" value={client.id} />
              <button type="submit" className={outlineButton} aria-describedby="etat-client-aide">
                {t("admin.client.reactivate")}
              </button>
            </form>
          )}
        </div>
        {/* T32 : ce que fait le bouton sur les écrans du client. */}
        <p id="etat-client-aide" className="w-full text-sm text-prune/80" data-testid="aide-etat-client">
          {client.active ? t("admin.client.deactivateHelp") : t("admin.client.reactivateHelp")}
        </p>
      </header>

      {message && (
        <ResultMessage role="status" className={notice}>
          {message}
        </ResultMessage>
      )}
      {error && (
        <ResultMessage role="alert" className={notice}>
          {error}
        </ResultMessage>
      )}

      {(screensState.text || screensState.suspendedText) && (
        <section aria-labelledby="etat-ecrans-client" className={`${card} flex flex-col gap-2`} data-testid="etat-ecrans-client">
          <h2 id="etat-ecrans-client" className="text-xl font-bold text-prune-noir">
            {t("admin.client.screensState.title")}
          </h2>
          {screensState.text && (
            <p role="status" className="font-semibold text-prune-noir" data-etat={screensState.kind ?? undefined}>
              {screensState.text}
            </p>
          )}
          {/* T33b : écran qui n'est plus au client, pas nettoyé dans Xibo → sa page, où se trouve « Réessayer ». */}
          {screensToCleanUp.length > 0 && (
            <ul className="flex flex-wrap gap-2" aria-label={t("admin.client.screensState.cleanUpLinks")} data-testid="ecrans-a-nettoyer">
              {screensToCleanUp.map((link) => (
                <li key={link.href}>
                  <Link href={link.href} className={outlineButton}>
                    {link.label}
                  </Link>
                </li>
              ))}
            </ul>
          )}
          {screensState.suspendedText && <p className="text-sm text-prune/80">{screensState.suspendedText}</p>}
          {/* T33 : client désactivé, arrêt incomplet → relancer le retrait sans le réactiver. */}
          {screensState.canRetryStop && (
            <form action={relancerArret} className="flex flex-col items-start gap-2" data-testid="relancer-arret">
              <input type="hidden" name="clientId" value={client.id} />
              <button type="submit" className={roseButton} aria-describedby="relancer-arret-aide">
                {t("admin.client.retryStop")}
              </button>
              <p id="relancer-arret-aide" className="text-sm text-prune/80">
                {t("admin.client.retryStopHelp")}
              </p>
            </form>
          )}
        </section>
      )}

      <div className="flex flex-wrap items-start gap-6">
        <section aria-labelledby="utilisateurs" className={`${card} flex min-w-0 flex-[3_1_28rem] flex-col gap-3`}>
          <h2 id="utilisateurs" className="text-xl font-bold text-prune-noir">
            {t("admin.client.users", { count: users.length })}
          </h2>
          {users.length === 0 ? (
            <p className="text-prune/80">{t("admin.client.noUsers")}</p>
          ) : (
            <ul className="flex flex-col divide-y divide-prune/10" aria-label={t("admin.client.usersList")}>
              {users.map((u) => (
                <li key={u.id} data-testid="utilisateur" className="flex flex-col gap-2 py-3">
                  <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
                    <div className="min-w-0">
                      <p className="font-semibold break-words text-prune-noir">
                        {u.name}
                        {!u.active && (
                          <span className="ml-2 rounded-full bg-prune/10 px-2 py-0.5 text-xs font-semibold text-prune">
                            {t("admin.deactivatedBadge")}
                          </span>
                        )}
                      </p>
                      <p className="text-sm break-all text-prune/75">{u.email}</p>
                      {/* Accès en clair (T15c3) ; client à un seul restaurant : seulement un compte limité. */}
                      {(severalRestaurants || u.limitedToRestaurants) && (
                        <p className="text-sm font-semibold break-words text-prune" data-testid="acces-utilisateur">
                          {restaurantAccessLabel(u.limitedToRestaurants, restaurantAccess.get(u.id) ?? [], restaurantNames, {
                            singleRestaurant: !severalRestaurants,
                            locale,
                          })}
                        </p>
                      )}
                    </div>
                    {u.active ? (
                      <DeactivateButton
                        action={desactiverUtilisateur}
                        fields={{ clientId: client.id, userId: u.id }}
                        label={t("admin.client.deactivateUser")}
                        srLabelName={u.name}
                        title={t("admin.deactivate.title", { name: u.name })}
                        text={t("admin.deactivate.userText")}
                        locale={locale}
                      />
                    ) : (
                      <form action={reactiverUtilisateur}>
                        <input type="hidden" name="clientId" value={client.id} />
                        <input type="hidden" name="userId" value={u.id} />
                        <button type="submit" className={outlineButton}>
                          {t("admin.client.reactivateUser")}
                          <span className="sr-only">{srName(locale, u.name)}</span>
                        </button>
                      </form>
                    )}
                  </div>
                  {/* T52 : mot de passe perdu. Client désactivé : absent, comme « Nouvel utilisateur ». */}
                  {client.active && u.active && (
                    <NewPasswordButton
                      action={renouvelerMotDePasse}
                      clientId={client.id}
                      user={{ id: u.id, name: u.name, email: u.email }}
                      locale={locale}
                    />
                  )}
                  {/* T151b : pour chaque compte, même désactivé (il le reste). T201 : le renvoi
                      d'une invitation après le changement passe par « Renvoyer l'invitation » juste en dessous. */}
                  <ChangeEmailButton user={{ id: u.id, name: u.name }} hasPassword={usersWithPassword.has(u.id)} locale={locale} />
                  <UserInvitations
                    clientId={client.id}
                    user={{ id: u.id, name: u.name }}
                    invitations={invitationsByUser.get(u.id) ?? []}
                    canResend={
                      client.active &&
                      u.active &&
                      emailAvailability.canSend &&
                      !(invitationsByUser.get(u.id) ?? []).some((inv) => inv.state === "acceptee" || inv.state === "annulee")
                    }
                    staleMinutes={INVITATION_STALE_MINUTES}
                    locale={locale}
                  />
                  <UserRestaurantsForm
                    clientId={client.id}
                    user={{ id: u.id, name: u.name }}
                    restaurants={restaurantChoices}
                    limited={u.limitedToRestaurants}
                    restaurantIds={restaurantAccess.get(u.id) ?? []}
                    locale={locale}
                  />
                </li>
              ))}
            </ul>
          )}
        </section>
        {client.active && (
          <section aria-labelledby="nouvel-utilisateur" className={`${card} flex min-w-0 flex-[2_1_20rem] flex-col gap-3`}>
            <h2 id="nouvel-utilisateur" className="text-xl font-bold text-prune-noir">
              {t("admin.client.newUser")}
            </h2>
            {/* T107b1 : par e-mail si le SMTP est réglé ; sinon l'admin le voit, et la création avec mot de passe initial reste. */}
            {emailAvailability.canSend ? (
              <>
                <h3 className="text-lg font-bold text-prune-noir">{t("admin.invite.title")}</h3>
                <NewInvitationForm clientId={client.id} clientName={client.name} restaurants={restaurantChoices} locale={locale} />
                <p className="text-sm font-semibold text-prune-noir">{t("admin.invite.passwordInstead")}</p>
              </>
            ) : (
              <p className={notice} data-testid="invitation-smtp">
                {t(emailAvailability.reason === "off" ? "admin.error.invitationEmailOff" : "admin.error.invitationEmailUnknown")}
              </p>
            )}
            <NewUserForm clientId={client.id} clientName={client.name} restaurants={restaurantChoices} locale={locale} />
          </section>
        )}
      </div>

      <section aria-labelledby="restaurants-client" className={`${card} flex flex-col gap-3`}>
        <h2 id="restaurants-client" className="text-xl font-bold text-prune-noir">
          {t("admin.client.restaurants", { count: restaurants.length })}
        </h2>
        <p className="text-sm text-prune/80">{t("admin.client.closingHelp")}</p>
        <ul className="flex flex-col divide-y divide-prune/10" aria-label={t("admin.client.restaurantsList")}>
          {restaurants.map((r) => (
            <li key={r.id} data-testid="restaurant" className="flex flex-col gap-2 py-3">
              <p className="font-semibold break-words text-prune-noir">{r.name}</p>
              <p className="text-sm text-prune/75">
                {translateAdminPlural(locale, "admin.clients.screens", r.screenCount)} · {closingSummary(locale, r)}
              </p>
              <RestaurantSettingsForm
                action={modifierRestaurant}
                restaurant={{ id: r.id, name: r.name, closingTime: r.closingTime, openAllDay: r.openAllDay }}
                showName
                formLabel={t("admin.client.restaurantForm", { name: r.name })}
                locale={locale}
              />
            </li>
          ))}
        </ul>
        <NewRestaurantForm clientId={client.id} clientName={client.name} locale={locale} />
      </section>

      <section aria-labelledby="ecrans-client" className={`${card} flex flex-col gap-3`}>
        <h2 id="ecrans-client" className="text-xl font-bold text-prune-noir">
          {t("admin.client.screens", { count: screens.length })}
        </h2>
        {screens.length === 0 ? (
          <p className="text-prune/80">
            {noScreens.map((part, i) => (
              <Fragment key={i}>{part}</Fragment>
            ))}
          </p>
        ) : (
          <ul className="flex flex-col divide-y divide-prune/10" aria-label={t("admin.client.screensList")}>
            {screens.map((s) => (
              <li key={s.id} className="flex flex-col gap-3 py-3 md:flex-row md:items-center md:justify-between">
                <div className="min-w-0">
                  <p className="font-semibold break-words text-prune-noir">{s.name}</p>
                  {severalRestaurants && (
                    <p className="text-sm font-semibold break-words text-prune" data-testid="restaurant-ecran">
                      {t("admin.client.screenRestaurant", {
                        name: (s.restaurantId && restaurantNames.get(s.restaurantId)) ?? t("admin.client.noRestaurant"),
                      })}
                    </p>
                  )}
                  <p className="text-sm text-prune/75">
                    {t("admin.screenLine", { id: s.xiboDisplayId, state: s.stateLabel, lastContact: s.lastContact })}
                  </p>
                  {s.latestJob && (
                    <p className="text-sm font-semibold text-prune-noir" data-testid="etat-preparation">
                      {s.latestJob.title}
                    </p>
                  )}
                </div>
                <div className="flex flex-wrap items-start gap-2">
                  {severalRestaurants && (
                    <MoveScreenForm
                      screenId={s.id}
                      screenName={s.name}
                      restaurantId={s.restaurantId}
                      restaurants={restaurantChoices}
                      locale={locale}
                    />
                  )}
                  <Link
                    href={`/admin/ecrans/${encodeURIComponent(s.id)}`}
                    className={outlineButton}
                  >
                    {t("admin.client.manageScreen")}
                    <span className="sr-only">{srName(locale, s.name)}</span>
                  </Link>
                  <RemoveButton
                    expected={{ screenId: s.id, clientId: s.clientId, latestJobId: s.latestJobId }}
                    screenName={s.name}
                    clientName={client.name}
                    locale={locale}
                  />
                </div>
              </li>
            ))}
          </ul>
        )}
      </section>
    </>
  );
}
