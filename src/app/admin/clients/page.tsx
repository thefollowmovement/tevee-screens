import type { Metadata } from "next";
import Link from "next/link";
import { DEFAULT_LOCALE } from "@/i18n";
import { adminTemplate, adminTranslator, srName, translateAdmin, translateAdminPlural, type AdminKey } from "@/i18n/admin";
import { loadAdminClients } from "@/server/admin/overview";
import { requireAdminSpace } from "@/server/auth/next";
import { getRequestLocale } from "@/server/i18n/request";
import { card, notice } from "../styles";
import { NewClientForm } from "./formulaires";

export async function generateMetadata(): Promise<Metadata> {
  return { title: translateAdmin(await getRequestLocale(), "admin.meta.clients") };
}

const ERRORS: Record<string, AdminKey> = {
  "client-introuvable": "admin.clients.error.notFound",
  refuse: "admin.clients.error.refused",
};

/** Équipe Tevee : tous les clients (actifs et désactivés) et création d'un client. */
export default async function AdminClientsPage({ searchParams }: PageProps<"/admin/clients">) {
  const session = await requireAdminSpace();
  const locale = session.user.locale ?? DEFAULT_LOCALE;
  const t = adminTranslator(locale);
  const { erreur } = await searchParams;
  const clients = await loadAdminClients(session.ctx);
  const error = typeof erreur === "string" && Object.hasOwn(ERRORS, erreur) ? adminTemplate(locale, ERRORS[erreur]!) : null;
  return (
    <>
      <h1 className="text-3xl font-bold tracking-tight text-prune">{t("admin.clients.title")}</h1>
      {error && (
        <p role="alert" className={notice}>
          {error}
        </p>
      )}
      <div className="flex flex-wrap items-start gap-6">
        <section aria-labelledby="tous-clients" className={`${card} flex min-w-0 flex-[3_1_32rem] flex-col gap-3`}>
          <h2 id="tous-clients" className="text-xl font-bold text-prune-noir">
            {t("admin.clients.all", { count: clients.length })}
          </h2>
          {clients.length === 0 ? (
            <p className="text-prune/80">{t("admin.clients.none")}</p>
          ) : (
            <ul className="flex flex-col divide-y divide-prune/10" aria-label={t("admin.clients.list")}>
              {clients.map((c) => (
                <li key={c.id} className="flex flex-col gap-2 py-3 sm:flex-row sm:items-center sm:justify-between">
                  <div className="min-w-0">
                    <p className="font-semibold break-words text-prune-noir">
                      {c.name}
                      {!c.active && (
                        <span className="ml-2 rounded-full bg-prune/10 px-2 py-0.5 text-xs font-semibold text-prune">
                          {t("admin.deactivatedBadge")}
                        </span>
                      )}
                    </p>
                    <p className="text-sm text-prune/75">
                      {[
                        c.city,
                        translateAdminPlural(locale, "admin.clients.activeUsers", c.userCount),
                        translateAdminPlural(locale, "admin.clients.screens", c.screenCount),
                      ]
                        .filter(Boolean)
                        .join(" · ")}
                    </p>
                  </div>
                  <Link
                    href={`/admin/clients/${encodeURIComponent(c.id)}`}
                    className="inline-flex min-h-11 items-center justify-center rounded-xl border-2 border-prune-noir px-4 font-semibold text-prune-noir hover:bg-creme focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-prune-noir"
                  >
                    {t("admin.manage")}
                    <span className="sr-only">{srName(locale, c.name)}</span>
                  </Link>
                </li>
              ))}
            </ul>
          )}
        </section>
        <section id="nouveau-client" aria-labelledby="titre-nouveau-client" className={`${card} flex min-w-0 flex-[2_1_20rem] flex-col gap-3`}>
          <h2 id="titre-nouveau-client" className="text-xl font-bold text-prune-noir">
            {t("admin.clients.new")}
          </h2>
          <NewClientForm locale={locale} />
        </section>
      </div>
    </>
  );
}
