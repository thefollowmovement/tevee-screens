import type { Metadata } from "next";
import { AutoRefresh } from "@/components/auto-refresh";
import { EspaceClient } from "@/components/espace-shell";
import { DEFAULT_LOCALE, translate, translator, type Locale, type Translator } from "@/i18n";
import { requireClientSpace } from "@/server/auth/next";
import type { ExpressView } from "@/server/express/overview";
import { loadExpressPage } from "@/server/express/page-data";
import { getRequestLocale } from "@/server/i18n/request";
import { screensLine } from "@/server/restaurants/shared-labels";
import { ExpressForm } from "./express-form";
import { ExpressRowActions } from "./row-actions";

export async function generateMetadata(): Promise<Metadata> {
  return { title: translate(await getRequestLocale(), "meta.express") };
}

/** Rafraîchissement tant qu'une tâche tourne pour une diffusion pas encore « En cours » ou pas encore retirée. */
const REFRESH_MS = 5_000;

const STATUS_STYLE: Record<ExpressView["status"], string> = {
  live: "bg-[#E2F3E6] text-[#17613A]",
  preparing: "bg-[#FFEFD4] text-[#7A4300]",
  updating: "bg-[#FFEFD4] text-[#7A4300]",
  uncertain: "bg-[#FFEFD4] text-[#7A4300]",
  stopping: "bg-[#FFEFD4] text-[#7A4300]",
  ended: "bg-[#EFE6EA] text-[#5E4F59]",
  cancelled: "bg-[#EFE6EA] text-[#5E4F59]",
  replaced: "bg-[#EFE6EA] text-[#5E4F59]",
  failed: "bg-[#FDE7E4] text-[#A11A10]",
};

/** Statuts dont le message explique une attente ou un doute, pas un échec. */
const NOT_AN_ERROR = new Set<ExpressView["status"]>(["preparing", "updating", "uncertain"]);

/**
 * Page « Diffusion express » (T10b2a) : les trois étapes (visuel, écrans,
 * durée), le récapitulatif et « Diffuser maintenant », puis la liste des
 * diffusions du client avec « Arrêter ». Toutes les données sont lues par la
 * garde pour le client de la session (ou le client ouvert par l'admin).
 * Textes dans la langue de la personne connectée (T16b3, français par défaut).
 */
export default async function DiffusionExpressPage() {
  const session = await requireClientSpace();
  const locale: Locale = session.user.locale ?? DEFAULT_LOCALE;
  const t = translator(locale);
  const now = new Date();
  const data = await loadExpressPage(session.ctx, now, { locale });
  const espaceClientId = session.client.id;
  const { current, upcoming, recent } = data.overview;
  // « Arrêt en cours » et « Peut-être en cours » (T74) : peut-être encore à l'écran, jamais dans l'historique.
  const maybeOnAir = (b: ExpressView) => b.status === "stopping" || b.status === "uncertain";
  const active = [...current, ...upcoming, ...recent.filter(maybeOnAir)];
  const history = recent.filter((b) => !maybeOnAir(b));
  const thumbnails = new Map(data.media.map((m) => [m.id, m.thumbnailUrl]));
  // Rechargement seulement tant qu'une tâche tourne encore (jamais sans fin
  // sur une diffusion dont la dernière tâche a échoué pour de bon).
  const refreshing = [...active, ...history].some(
    (b) => (b.status === "preparing" || b.status === "updating" || maybeOnAir(b)) && b.syncing,
  );

  return (
    <EspaceClient session={session}>
      <header className="flex flex-col gap-1">
        <h1 className="text-3xl font-bold tracking-tight text-prune-noir md:text-4xl">{t("express.title")}</h1>
        <p className="text-prune/80">{t("express.intro")}</p>
      </header>

      <ExpressForm
        espaceClientId={espaceClientId}
        media={data.media}
        screens={data.screens}
        restaurants={data.restaurants}
        multiRestaurant={data.multiRestaurant}
        replacements={data.replacements.map((r) => ({ mediaName: r.mediaName, screenIds: r.screenIds }))}
        defaults={data.defaults}
        nowIso={now.toISOString()}
        locale={locale}
      />

      <section aria-labelledby="titre-en-cours" className="flex flex-col gap-3">
        <h2 id="titre-en-cours" className="text-2xl font-bold text-prune-noir">
          {t("express.nowTitle")}
        </h2>
        {active.length === 0 ? (
          <p data-testid="aucune-diffusion" className="rounded-2xl bg-white p-4 text-prune">
            {t("express.noneNow")}
          </p>
        ) : (
          <ul aria-label={t("express.nowListLabel")} className="flex flex-col gap-3">
            {active.map((b) => (
              <BroadcastLine key={b.id} b={b} thumbnail={(b.mediaId !== null ? thumbnails.get(b.mediaId) : undefined) ?? null} espaceClientId={espaceClientId} locale={locale} t={t} />
            ))}
          </ul>
        )}
      </section>

      {history.length > 0 && (
        <section aria-labelledby="titre-historique" className="flex flex-col gap-3">
          <h2 id="titre-historique" className="text-2xl font-bold text-prune-noir">
            {t("express.historyTitle")}
          </h2>
          <ul aria-label={t("express.historyTitle")} className="flex flex-col gap-3">
            {history.map((b) => (
              <BroadcastLine key={b.id} b={b} thumbnail={(b.mediaId !== null ? thumbnails.get(b.mediaId) : undefined) ?? null} espaceClientId={espaceClientId} locale={locale} t={t} />
            ))}
          </ul>
        </section>
      )}
      <AutoRefresh active={refreshing} intervalMs={REFRESH_MS} />
    </EspaceClient>
  );
}

function BroadcastLine({
  b,
  thumbnail,
  espaceClientId,
  locale,
  t,
}: {
  b: ExpressView;
  thumbnail: string | null;
  espaceClientId: string;
  locale: Locale;
  t: Translator;
}) {
  return (
    <li data-testid="diffusion" data-statut={b.status} className="flex flex-col gap-3 rounded-2xl border border-[#ECE1E6] bg-white p-4 sm:flex-row">
      {thumbnail ? (
        // eslint-disable-next-line @next/next/no-img-element -- image privée servie par notre route (cookie de session), pas d'optimisation Next
        <img src={thumbnail} alt="" className="aspect-video w-full shrink-0 rounded-lg bg-prune-noir object-cover sm:w-32" />
      ) : (
        <div aria-hidden="true" className="flex aspect-video w-full shrink-0 items-center justify-center rounded-lg bg-[#EFE6EA] text-sm text-[#6E5F69] sm:w-32">
          {t("express.noPreview")}
        </div>
      )}
      <div className="flex min-w-0 flex-1 flex-col gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <h3 className="min-w-0 text-lg font-bold wrap-anywhere text-prune-noir">{b.mediaName}</h3>
          <span data-testid="statut-diffusion" className={`rounded-full px-3 py-0.5 text-[13px] font-semibold ${STATUS_STYLE[b.status]}`}>
            {b.statusLabel}
          </span>
        </div>
        <dl className="grid grid-cols-1 gap-x-4 gap-y-1 text-sm text-[#5E4F59] sm:grid-cols-[auto_minmax(0,1fr)]">
          <dt className="font-semibold">{t("express.screens")}</dt>
          <dd className="wrap-anywhere">
            {/* Une diffusion a toujours au moins un écran à son lancement : aucun = écran parti du client depuis (T53). */}
            {b.screenNames.length === 0 && b.otherScreenCount === 0
              ? t("express.screensRemoved")
              : screensLine(b.screenNames, b.otherScreenCount, locale)}
          </dd>
          <dt className="font-semibold">{t("express.start")}</dt>
          <dd>{b.startLabel}</dd>
          <dt className="font-semibold">{t("express.end")}</dt>
          <dd>{b.endLabel}</dd>
        </dl>
        {b.message && (
          <p
            data-testid="message-diffusion"
            className={`text-sm font-semibold wrap-anywhere ${NOT_AN_ERROR.has(b.status) ? "text-[#7A4300]" : "text-[#A11A10]"}`}
          >
            {b.message}
          </p>
        )}
        {b.warning && (
          <p data-testid="avertissement-diffusion" role="note" className="rounded-lg bg-[#FFEFD4] px-3 py-2 text-sm font-semibold wrap-anywhere text-[#7A4300]">
            {b.warning}
          </p>
        )}
        {b.stopReservedToOwner && (
          <p data-testid="diffusion-partagee" className="text-sm wrap-anywhere text-[#5E4F59]">
            {t("express.sharedNote")}
          </p>
        )}
        {b.canCancel && (
          <ExpressRowActions
            broadcastId={b.id}
            mediaName={b.mediaName}
            espaceClientId={espaceClientId}
            stopping={b.status === "stopping"}
            waitingReplacement={b.waitingReplacement}
            locale={locale}
          />
        )}
      </div>
    </li>
  );
}
