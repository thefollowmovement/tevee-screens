import type { Metadata } from "next";
import Link from "next/link";
import { notFound, redirect } from "next/navigation";
import { Fragment, type ReactNode } from "react";
import { AutoRefresh } from "@/components/auto-refresh";
import { DEFAULT_LOCALE, interpolateParts } from "@/i18n";
import { adminTemplate, adminTranslator, translateAdmin, type AdminKey } from "@/i18n/admin";
import { loadAdminScreen } from "@/server/admin/overview";
import { NotFoundError } from "@/server/auth";
import { requireAdminSpace } from "@/server/auth/next";
import { getRequestLocale } from "@/server/i18n/request";
import { ParisTime } from "../../paris-time";
import { card, notice } from "../../styles";
import { AssignForm, MoveScreenForm, RemoveButton } from "../formulaires";
import { PrepareStatus } from "../prepare-status";
import { DeleteScreenButton } from "../suppression";

export async function generateMetadata(): Promise<Metadata> {
  return { title: translateAdmin(await getRequestLocale(), "admin.meta.screen") };
}

const REQUESTS: Record<string, AdminKey> = {
  attribution: "admin.screen.request.attribution",
  retrait: "admin.screen.request.retrait",
  relance: "admin.screen.request.relance",
};

/** Équipe Tevee : un écran, son client, le suivi de sa préparation et les actions possibles. */
export default async function AdminScreenPage({ params, searchParams }: PageProps<"/admin/ecrans/[id]">) {
  const session = await requireAdminSpace();
  const locale = session.user.locale ?? DEFAULT_LOCALE;
  const t = adminTranslator(locale);
  const { id } = await params;
  const { demande } = await searchParams;
  let detail;
  try {
    detail = await loadAdminScreen(session.ctx, id, new Date(), { locale });
  } catch (error) {
    if (error instanceof NotFoundError) {
      // T108b : écran supprimé à la fin de la tâche de suppression suivie ici → vue d'ensemble.
      if (demande === "suppression") redirect("/admin");
      notFound();
    }
    throw error;
  }
  const { screen, activeClients, deletion } = detail;
  const expected = { screenId: screen.id, clientId: screen.clientId, latestJobId: screen.latestJobId };
  const job = screen.latestJob;
  // Bandeau « … lancé » seulement tant que la tâche est active : jamais à côté de « Écran prêt ».
  const request =
    job?.active && typeof demande === "string" && Object.hasOwn(REQUESTS, demande)
      ? adminTemplate(locale, REQUESTS[demande]!)
      : null;
  // « Réessayer » seulement pour une tâche qui correspond à l'état actuel de l'écran.
  // T32 : pas de « Réessayer » pour un arrêt (client désactivé : la préparation lui est refusée).
  const jobMatchesScreen = job !== null && job.kind !== "suspend" && (job.kind === "release") === (screen.clientId === null);
  const others = activeClients.filter((c) => c.id !== screen.clientId);
  // Restaurants du client actuel : affichés (et changeables) seulement s'il en a plusieurs.
  const ownRestaurants = activeClients.find((c) => c.id === screen.clientId)?.restaurants ?? [];
  const restaurantName = ownRestaurants.find((r) => r.id === screen.restaurantId)?.name ?? null;
  const assignedTo = screen.clientId
    ? interpolateParts<ReactNode>(adminTemplate(locale, "admin.screen.assignedTo"), {
        client: (
          <Link
            href={`/admin/clients/${encodeURIComponent(screen.clientId)}`}
            className="inline-flex min-h-11 items-center font-semibold text-prune-noir underline"
          >
            {screen.clientName ?? t("admin.screen.unknownClient")}
          </Link>
        ),
      })
    : null;

  return (
    <>
      {(job?.active || deletion.active) && <AutoRefresh active />}
      <nav aria-label={t("admin.breadcrumb")} className="text-sm">
        <Link href="/admin" className="inline-flex min-h-11 items-center font-semibold text-prune-noir underline">
          {t("admin.screen.backToOverview")}
        </Link>
      </nav>
      <header className="flex flex-col gap-1">
        <h1 className="text-3xl font-bold tracking-tight break-words text-prune">{screen.name}</h1>
        <p className="text-prune/80">
          {t("admin.screenLine", { id: screen.xiboDisplayId, state: screen.stateLabel, lastContact: screen.lastContact })}
          {screen.lastSeenAt && screen.lastSeenAtIso && (
            <>
              {" "}
              <ParisTime locale={locale} text={screen.lastSeenAt} iso={screen.lastSeenAtIso} />
            </>
          )}
        </p>
        <p className="wrap-anywhere text-prune/80">
          {assignedTo ? (
            <>
              {assignedTo.map((part, i) => (
                <Fragment key={i}>{part}</Fragment>
              ))}
              {ownRestaurants.length > 1 && restaurantName && t("admin.restaurantSuffix", { name: restaurantName })}
            </>
          ) : (
            t("admin.screen.unassigned")
          )}
        </p>
      </header>

      {request && (
        <p role="status" className={notice}>
          {request}
        </p>
      )}

      <section aria-labelledby="suivi" className={`${card} flex flex-col gap-3`}>
        <h2 id="suivi" className="text-xl font-bold text-prune-noir">
          {t("admin.screen.setup")}
        </h2>
        {job ? (
          <PrepareStatus
            view={job}
            screenName={screen.name}
            expected={expected}
            canRetry={jobMatchesScreen}
            locale={locale}
          />
        ) : (
          <p className="text-prune/80">{t("admin.screen.noSetup")}</p>
        )}
      </section>

      {screen.clientId === null && deletion.deleting ? null : screen.clientId === null ? (
        <section aria-labelledby="attribuer" className={`${card} flex flex-col gap-3`}>
          <h2 id="attribuer" className="text-xl font-bold text-prune-noir">
            {t("admin.screen.assign")}
          </h2>
          <AssignForm
            expected={expected}
            screenName={screen.name}
            defaultName={screen.name}
            clients={activeClients}
            submitLabel={t("admin.overview.assignSubmit")}
            help={t("admin.overview.assignHelp")}
            locale={locale}
          />
        </section>
      ) : (
        <section aria-labelledby="gerer" className={`${card} flex flex-col gap-5`}>
          <h2 id="gerer" className="text-xl font-bold text-prune-noir">
            {ownRestaurants.length > 1 ? t("admin.screen.manageSeveral") : t("admin.screen.manage")}
          </h2>
          {ownRestaurants.length > 1 && (
            <div className="flex flex-col gap-2">
              <h3 className="font-semibold text-prune-noir">{t("admin.screen.changeRestaurant")}</h3>
              <p className="text-sm wrap-anywhere text-prune/80">
                {t("admin.screen.staysWith", { client: screen.clientName ?? t("admin.screen.thisClient") })}
              </p>
              <MoveScreenForm
                screenId={screen.id}
                screenName={screen.name}
                restaurantId={screen.restaurantId}
                restaurants={ownRestaurants}
                locale={locale}
              />
            </div>
          )}
          <div className="flex flex-col gap-2">
            <h3 className="font-semibold text-prune-noir">{t("admin.screen.changeClient")}</h3>
            <p className="text-sm wrap-anywhere text-prune/80">
              {t("admin.screen.changeClientHelp", { client: screen.clientName ?? t("admin.screen.previousClient") })}
            </p>
            <AssignForm
              expected={expected}
              screenName={screen.name}
              defaultName=""
              clients={others}
              submitLabel={t("admin.screen.changeClient")}
              locale={locale}
            />
          </div>
          <div className="flex flex-col gap-2">
            <h3 className="font-semibold text-prune-noir">{t("admin.screen.remove")}</h3>
            <RemoveButton
              expected={expected}
              screenName={screen.name}
              clientName={screen.clientName ?? t("admin.screen.thisClient")}
              locale={locale}
            />
          </div>
        </section>
      )}

      {/* T108b : supprimer un écran sans client (admin global : la page entière l'exige). */}
      {screen.clientId === null && (
        <section aria-labelledby="supprimer" className={`${card} flex flex-col gap-3`}>
          <h2 id="supprimer" className="text-xl font-bold text-prune-noir">
            {t("admin.screen.delete")}
          </h2>
          {deletion.deleting && deletion.active ? (
            <p role="status" className={notice}>
              {t("admin.screen.deleting")}
            </p>
          ) : (
            <>
              {deletion.deleting && (
                <div role="alert" className="flex flex-col gap-1 rounded-lg bg-rose/15 px-3 py-2 text-sm font-medium text-prune-noir">
                  <p>{t("admin.screen.deleteFailed")}</p>
                  {deletion.error && <p className="wrap-anywhere">{t("admin.screen.deleteDetail", { error: deletion.error })}</p>}
                </div>
              )}
              <p className="text-sm wrap-anywhere text-prune/80">{t("admin.screen.deleteHelp")}</p>
              <DeleteScreenButton
                screenId={screen.id}
                screenName={screen.name}
                missingInXibo={deletion.missingInXibo}
                retry={deletion.deleting}
                locale={locale}
              />
            </>
          )}
        </section>
      )}
    </>
  );
}
