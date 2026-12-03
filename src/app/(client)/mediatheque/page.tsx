import type { Metadata } from "next";
import { EspaceClient } from "@/components/espace-shell";
import { DEFAULT_LOCALE, translate, translatePlural, translator, type Locale } from "@/i18n";
import { translateAdmin } from "@/i18n/admin";
import { cleanSearch, MAX_SEARCH_LENGTH } from "@/server/auth";
import { requireClientSpace } from "@/server/auth/next";
import type { LibraryItem, MediaState } from "@/server/media/library";
import { listLibrary } from "@/server/media/library";
import { getRequestLocale } from "@/server/i18n/request";
import { AutoRefresh } from "./auto-refresh";
import { formatAddedOn, formatDuration, formatSize, stateLabel } from "./format";
import { ImportZone } from "./import-zone";
import { MediaActions } from "./media-actions";

export async function generateMetadata(): Promise<Metadata> {
  return { title: translate(await getRequestLocale(), "meta.media") };
}

const STATE_STYLE: Record<MediaState["kind"], string> = {
  uploading: "bg-creme text-prune",
  ready: "bg-[#E3F1E8] text-[#17613A]",
  not_sent: "bg-creme text-prune",
  upload_failed: "bg-rose/15 text-prune-noir",
  deleting: "bg-creme text-prune",
  delete_failed: "bg-rose/15 text-prune-noir",
};

function PlayIcon({ className }: { className?: string }) {
  return (
    <svg width="22" height="22" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true" className={className}>
      <path d="M8 5v14l11-7z" />
    </svg>
  );
}

function ImageIcon({ className }: { className?: string }) {
  return (
    <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" className={className}>
      <rect x="3" y="4" width="18" height="16" rx="2" />
      <circle cx="9" cy="10" r="2" />
      <path d="M21 17l-5-5-9 8" />
    </svg>
  );
}

function Thumbnail({ item }: { item: LibraryItem }) {
  const src =
    item.preview === "thumbnail"
      ? `/api/medias/${item.id}/vignette`
      : item.preview === "original"
        ? `/api/medias/${item.id}/fichier`
        : null;
  return (
    <div className="relative flex aspect-video items-center justify-center overflow-hidden rounded-t-2xl bg-prune text-creme">
      {src ? (
        // Fichier servi par notre route protégée (session + garde) : pas d'optimisation d'image.
        // eslint-disable-next-line @next/next/no-img-element
        <img src={src} alt="" loading="lazy" className="h-full w-full object-cover" />
      ) : item.type === "video" ? (
        <PlayIcon className="h-10 w-10" />
      ) : (
        <ImageIcon className="h-10 w-10" />
      )}
      {item.type === "video" && src && (
        <span className="absolute right-2 bottom-2 flex h-8 w-8 items-center justify-center rounded-full bg-prune-noir/80">
          <PlayIcon className="h-4 w-4" />
        </span>
      )}
    </div>
  );
}

function MediaCard({
  item,
  clientId,
  isAdmin,
  actingAs,
  locale,
}: {
  item: LibraryItem;
  clientId: string;
  isAdmin: boolean;
  actingAs: boolean;
  locale: Locale;
}) {
  const t = translator(locale);
  const { state } = item;
  const details = [
    item.type === "image" ? t("editor.image") : t("editor.video"),
    ...(item.type === "video" && item.durationMs !== null ? [formatDuration(item.durationMs)] : []),
    formatSize(item.sizeBytes, locale),
  ].join(" · ");
  return (
    <li className="flex flex-col rounded-2xl border border-[#ECE1E6] bg-white" data-testid="carte-media">
      <Thumbnail item={item} />
      <div className="flex flex-1 flex-col gap-2 p-4">
        <h2 className="text-base font-semibold break-words">{item.name}</h2>
        <p className="text-sm text-prune/80">{details}</p>
        <p className="text-sm text-prune/80">{t("media.addedOn", { date: formatAddedOn(item.createdAt, locale) })}</p>
        <p className={`rounded-lg px-3 py-2 text-sm font-semibold ${STATE_STYLE[state.kind]}`} data-testid="etat-media">
          {stateLabel(state, locale)}
        </p>
        {isAdmin && (state.kind === "upload_failed" || state.kind === "delete_failed") && state.technical && (
          <details className="text-sm text-prune/80">
            <summary className="min-h-11 cursor-pointer py-2 font-medium">{t("media.technicalDetail")}</summary>
            <p className="break-words">{state.technical}</p>
          </details>
        )}
        {/* Réservé à l'équipe Tevee (nomme Xibo) : dictionnaire de l'équipe Tevee (T16c1). */}
        {isAdmin && actingAs && state.kind === "delete_failed" && state.blocked && (
          <p className="text-sm text-prune/80">{translateAdmin(locale, "admin.media.blockedNote")}</p>
        )}
        <div className="mt-auto pt-1">
          <MediaActions
            mediaId={item.id}
            name={item.name}
            clientId={clientId}
            canDelete={state.kind === "ready" || state.kind === "not_sent" || state.kind === "upload_failed"}
            retryUpload={
              state.kind === "upload_failed" ? t("media.retry") : state.kind === "not_sent" ? t("media.sendToScreens") : null
            }
            retryDelete={state.kind === "delete_failed"}
            locale={locale}
          />
        </div>
      </div>
    </li>
  );
}

/**
 * Borne du champ de recherche (T14x), en unités UTF-16 comme le compte le
 * navigateur (qui coupe aussi au collage). Large : une recherche de
 * `MAX_SEARCH_LENGTH` caractères collée en forme décomposée (jamos coréens,
 * accents séparés d'un nom de fichier de Mac) fait jusqu'à 6 unités par
 * caractère (3 pour une syllabe coréenne) et ne doit pas être coupée avant
 * `cleanSearch`, seul à couper.
 * Bornée quand même pour qu'un collage énorme ne donne pas une adresse trop
 * longue, refusée par le serveur (au pire ~9 Ko une fois encodée).
 */
const SEARCH_FIELD_MAX_LENGTH = 10 * MAX_SEARCH_LENGTH;

export default async function MediathequePage(props: Partial<PageProps<"/mediatheque">> = {}) {
  // Garde dans la page aussi (le layout ne suffit pas : ils s'exécutent en parallèle).
  const session = await requireClientSpace();
  const params = (await props.searchParams) ?? {};
  // Recherche nettoyée (T14x) : celle qui filtre réellement (`cleanSearch`
  // borne la longueur après la mise en forme NFC, sans séparer une lettre de
  // ses accents ou jamos), réaffichée telle quelle dans le message et le
  // champ. `cleanSearch` appliqué de nouveau par la garde la laisse identique.
  // `q` répété dans l'adresse (tableau) : ignoré.
  const search = cleanSearch(params.q);
  const items = await listLibrary(session.ctx, { search });
  const busy = items.some((i) => i.state.kind === "uploading" || i.state.kind === "deleting");
  const isAdmin = session.user.role === "admin";
  // Langue de la personne connectée (T16b1).
  const locale = session.user.locale ?? DEFAULT_LOCALE;
  const t = translator(locale);

  return (
    <EspaceClient session={session}>
      <div className="flex flex-wrap items-baseline justify-between gap-3">
        <h1 className="text-3xl font-bold tracking-tight text-prune">{t("media.title")}</h1>
        <p className="text-prune/80">
          {translatePlural(locale, search ? "media.found" : "media.count", items.length)}
        </p>
      </div>

      <ImportZone clientId={session.client.id} locale={locale} />

      <form method="get" role="search" className="flex flex-wrap items-end gap-2">
        <div className="flex min-w-0 flex-1 flex-col gap-1">
          <label htmlFor="recherche-media" className="font-semibold text-prune">
            {t("media.searchLabel")}
          </label>
          <input
            id="recherche-media"
            name="q"
            type="search"
            defaultValue={search}
            maxLength={SEARCH_FIELD_MAX_LENGTH}
            placeholder={t("media.searchPlaceholder")}
            className="min-h-11 w-full rounded-lg border border-prune/25 bg-white px-3 text-base focus:border-prune focus:outline-2 focus:outline-offset-1 focus:outline-rose"
          />
        </div>
        <button
          type="submit"
          className="min-h-11 rounded-lg bg-prune-noir px-5 font-semibold text-creme hover:bg-prune focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-rose"
        >
          {t("media.search")}
        </button>
        {search && (
          <a
            href="/mediatheque"
            className="inline-flex min-h-11 items-center rounded-lg px-3 font-medium text-prune underline underline-offset-2 hover:bg-creme"
          >
            {t("media.showAll")}
          </a>
        )}
      </form>

      {items.length === 0 ? (
        <div className="rounded-2xl bg-creme p-6 text-prune">
          {search ? (
            <p className="text-lg font-semibold">{t("media.noMatch", { search })}</p>
          ) : (
            <>
              <p className="text-lg font-semibold">{t("media.emptyTitle")}</p>
              <p className="mt-1 text-prune/80">{t("media.emptyHelp")}</p>
            </>
          )}
        </div>
      ) : (
        <ul aria-label={t("media.listLabel")} className="grid grid-cols-1 gap-4 min-[420px]:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4">
          {items.map((item) => (
            <MediaCard
              key={item.id}
              item={item}
              clientId={session.client.id}
              isAdmin={isAdmin}
              actingAs={session.actingAs}
              locale={locale}
            />
          ))}
        </ul>
      )}
      <AutoRefresh active={busy} />
    </EspaceClient>
  );
}
