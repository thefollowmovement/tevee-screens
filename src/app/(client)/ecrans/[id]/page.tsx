import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { EspaceClient } from "@/components/espace-shell";
import { DEFAULT_LOCALE, interpolateParts, translate, translateRef, translator, type Locale, type Translator } from "@/i18n";
import { NotFoundError } from "@/server/auth";
import { requireClientSpace } from "@/server/auth/next";
import { listLibrary, type LibraryItem } from "@/server/media/library";
import { getScreenContent, type PublicationState, type ScreenContent, type ScreenContentItem } from "@/server/publish";
import { formatPeriod, formatPeriodDate, toParisInputValue } from "@/server/publish/period";
import { getRequestLocale } from "@/server/i18n/request";
import { loadScreenCard, type ScreenCard } from "@/server/screens/overview";
import { stateLabel } from "../../mediatheque/format";
import { AutoRefresh } from "../auto-refresh";
import { CaptureButton } from "../capture-button";
import { DepotFichier } from "./depot-fichier";
import { ItemsList, MiniLibrary, PublishBar, type EditorItem, type MiniMedia } from "./editor";
import { AUTO_IMAGE_SECONDS } from "./editor-state";

export async function generateMetadata(): Promise<Metadata> {
  return { title: translate(await getRequestLocale(), "meta.editScreen") };
}

/** Rafraîchissement pendant une publication (ou une capture) en cours, et quand elle attend l'écran. */
const REFRESH_RUNNING_MS = 5_000;
const REFRESH_WAITING_MS = 30_000;
const REFRESH_MAX_MS = 20 * 60_000;
/** Après 20 min, une publication qui attend un écran hors ligne est encore suivie, plus lentement. */
const REFRESH_WAITING_SLOW_MS = 60_000;

function thumbnailUrl(media: LibraryItem | undefined): string | null {
  if (!media) return null;
  if (media.preview === "thumbnail") return `/api/medias/${encodeURIComponent(media.id)}/vignette`;
  if (media.preview === "original") return `/api/medias/${encodeURIComponent(media.id)}/fichier`;
  return null;
}

function durationLabel(item: ScreenContentItem, t: Translator): string {
  if (item.durationSeconds !== null) return t("editScreen.durationSeconds", { count: item.durationSeconds });
  return item.mediaType === "video"
    ? t("editScreen.durationAutoVideo")
    : t("editScreen.durationAutoImage", { count: AUTO_IMAGE_SECONDS });
}

function notReadyNote(item: ScreenContentItem, media: LibraryItem | undefined, locale: Locale): string | null {
  if (item.mediaReady) return null;
  if (media?.state.kind === "deleting" || media?.state.kind === "delete_failed") {
    return translate(locale, "editScreen.mediaDeleting");
  }
  return media
    ? translate(locale, "editScreen.notReadyDetail", { state: stateLabel(media.state, locale) })
    : translate(locale, "editScreen.notReady");
}

function toEditorItems(content: ScreenContent, library: Map<string, LibraryItem>, now: Date, locale: Locale): EditorItem[] {
  const t = translator(locale);
  return content.items.map((item) => {
    const media = library.get(item.mediaId);
    return {
      id: item.id,
      name: item.mediaName,
      type: item.mediaType,
      thumbnailUrl: thumbnailUrl(media),
      durationSeconds: item.durationSeconds,
      durationLabel: durationLabel(item, t),
      periodLabel: formatPeriod(item.fromAt, item.toAt, locale),
      fromValue: toParisInputValue(item.fromAt),
      toValue: toParisInputValue(item.toAt),
      notReadyNote: notReadyNote(item, media, locale),
      periodEnded: item.toAt !== null && item.toAt.getTime() <= now.getTime(),
      revision: item.settingsUpdatedAt.toISOString(),
    };
  });
}

function toMiniMedia(items: readonly LibraryItem[], locale: Locale): MiniMedia[] {
  return items.map((m) => ({
    id: m.id,
    name: m.name,
    type: m.type,
    thumbnailUrl: thumbnailUrl(m),
    ready: m.state.kind === "ready",
    stateLabel:
      m.state.kind === "deleting" || m.state.kind === "delete_failed"
        ? translate(locale, "editScreen.deletingLabel")
        : stateLabel(m.state, locale),
  }));
}

/** Page « Modifier un écran » (T08b). Garde : écran d'un autre client → 404. */
export default async function EcranPage(props: PageProps<"/ecrans/[id]">) {
  const session = await requireClientSpace();
  const { id } = await props.params;
  // Langue de la personne connectée (T16b1).
  const locale = session.user.locale ?? DEFAULT_LOCALE;
  const t = translator(locale);
  const now = new Date();
  let content: ScreenContent;
  let card: ScreenCard;
  try {
    content = await getScreenContent(session.ctx, id);
    card = await loadScreenCard(session.ctx, id, now, { locale });
  } catch (error) {
    if (error instanceof NotFoundError) notFound();
    throw error;
  }
  const library = await listLibrary(session.ctx);
  const libraryById = new Map(library.map((m) => [m.id, m]));
  const { publication } = content;
  const espaceClientId = session.client.id;
  const running = publication.status === "in_progress" || card.capture?.kind === "running";
  const waiting = publication.status === "waiting";

  return (
    <EspaceClient session={session}>
      <Link
        href="/ecrans"
        className="inline-flex min-h-11 items-center self-start text-sm font-semibold underline underline-offset-2 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-rose"
      >
        {t("editScreen.back")}
      </Link>
      <header className="flex flex-wrap items-center gap-3">
        <h1 className="min-w-0 text-3xl font-bold tracking-tight break-words text-prune-noir md:text-4xl">
          {t("editScreen.title", { name: content.screen.name })}
        </h1>
        <span data-testid="voyant" data-etat={card.state} className="rounded-full bg-white px-3 py-1 text-[13px] font-semibold text-prune">
          {card.stateLabel}
        </span>
        {(card.state === "missing" || card.state === "unknown") && (
          // T70 : écran introuvable (contacter l'équipe) ou état inconnu (cause non affirmée).
          <p data-testid="explication-etat" className="w-full rounded-2xl border border-[#ECE1E6] bg-white px-5 py-4 text-[15px] text-prune">
            {t(card.state === "missing" ? "screenState.missingHelp" : "screenState.unknownHelp")}
          </p>
        )}
      </header>

      <div className="grid grid-cols-1 items-start gap-6 lg:grid-cols-[minmax(0,1fr)_22rem]">
        <ItemsList
          screenId={content.screen.id}
          espaceClientId={espaceClientId}
          items={toEditorItems(content, libraryById, now, locale)}
          locale={locale}
        />
        <div className="flex flex-col gap-6">
          <ScreenNow card={card} espaceClientId={espaceClientId} locale={locale} />
          <PublicationSteps publication={publication} stateUnknown={card.state === "unknown"} locale={locale} />
          <DepotFichier screenId={content.screen.id} espaceClientId={espaceClientId} locale={locale} />
          <MiniLibrary
            screenId={content.screen.id}
            espaceClientId={espaceClientId}
            media={toMiniMedia(library, locale)}
            locale={locale}
          />
        </div>
      </div>

      <PublishBar
        screenId={content.screen.id}
        espaceClientId={espaceClientId}
        pendingChanges={content.pendingChanges}
        publishing={publication.status === "in_progress" && publication.started}
        locale={locale}
      />
      <AutoRefresh
        active={running || waiting}
        everyMs={running ? REFRESH_RUNNING_MS : REFRESH_WAITING_MS}
        maxMs={REFRESH_MAX_MS}
        thenEveryMs={waiting ? REFRESH_WAITING_SLOW_MS : undefined}
      />
    </EspaceClient>
  );
}

/** « À l'écran en ce moment » : dernière capture + nouvelle capture. */
function ScreenNow({ card, espaceClientId, locale }: { card: ScreenCard; espaceClientId: string; locale: Locale }) {
  const t = translator(locale);
  return (
    <section aria-labelledby="titre-a-l-ecran" className="flex flex-col gap-3 rounded-2xl border border-[#ECE1E6] bg-white p-4">
      <h2 id="titre-a-l-ecran" className="text-lg font-bold">
        {t("editScreen.now")}
      </h2>
      {card.screenshot ? (
        <figure className="flex flex-col gap-1.5">
          {/* eslint-disable-next-line @next/next/no-img-element -- image privée servie par notre route (cookie de session), pas d'optimisation Next */}
          <img
            src={card.screenshot.url}
            alt={t("capture.imageAlt", { name: card.name })}
            className="aspect-video w-full rounded-lg bg-prune-noir object-cover"
          />
          <figcaption className="text-sm text-[#5E4F59]">
            {t("capture.takenAt", { time: card.screenshot.takenAt })}
            {card.capture && card.capture.kind !== "failed" && ` · ${card.capture.note}`}
          </figcaption>
        </figure>
      ) : (
        <p className="flex aspect-video items-center justify-center rounded-lg bg-[#EFE6EA] px-3 text-center text-sm font-medium text-[#6E5F69]">
          {t("capture.none")}
          {card.capture && card.capture.kind !== "failed" && ` · ${card.capture.note}`}
        </p>
      )}
      {card.capture?.kind === "failed" && (
        <p data-testid="capture-echec" className="text-sm font-medium break-words text-[#A11A10]">
          {card.capture.note}
        </p>
      )}
      <CaptureButton
        key={card.screenshot?.url ?? "sans-capture"}
        screenId={card.id}
        screenName={card.name}
        failureId={card.captureFailureId}
        espaceClientId={espaceClientId}
        locale={locale}
      />
    </section>
  );
}

const STEP_TEXT = {
  todo: "step.todo",
  in_progress: "step.inProgress",
  done: "step.done",
  waiting: "step.waiting",
  failed: "step.failed",
} as const satisfies Record<PublicationState["steps"][number]["state"], string>;

const STEP_LABEL = {
  sent: "publishStep.sent",
  downloaded: "publishStep.downloaded",
  confirmed: "publishStep.confirmed",
} as const satisfies Record<PublicationState["steps"][number]["key"], string>;

const STEP_STYLE: Record<PublicationState["steps"][number]["state"], string> = {
  todo: "bg-[#EFE6EA] text-[#5E4F59]",
  in_progress: "bg-[#FFEFD4] text-[#7A4300]",
  done: "bg-[#E2F3E6] text-[#17613A]",
  waiting: "bg-[#FFEFD4] text-[#7A4300]",
  failed: "bg-[#FDE7E4] text-[#A11A10]",
};

/**
 * Suivi de la dernière publication en 3 étapes (état réel de la publication en
 * base). État de l'écran inconnu (T65) : elle attend, sans dire « hors ligne ».
 */
function PublicationSteps({
  publication,
  stateUnknown,
  locale,
}: {
  publication: PublicationState;
  stateUnknown: boolean;
  locale: Locale;
}) {
  const t = translator(locale);
  const requestedAt = publication.requestedAt;
  return (
    <section aria-labelledby="titre-publication" className="flex flex-col gap-3 rounded-2xl border border-[#ECE1E6] bg-white p-4">
      <h2 id="titre-publication" className="text-lg font-bold">
        {t("editScreen.lastPublication")}
      </h2>
      {requestedAt && (
        <p className="text-sm text-[#5E4F59]">
          {interpolateParts(t("editScreen.requestedOn", { date: "{date}" }), {
            date: (
              <time key="demande" dateTime={requestedAt.toISOString()}>
                {formatPeriodDate(requestedAt, locale)}
              </time>
            ),
          })}
        </p>
      )}
      <ol aria-label={t("editScreen.stepsLabel")} className="flex flex-col gap-2">
        {publication.steps.map((step, index) => (
          <li key={step.key} data-testid="etape-publication" data-etat={step.state} className="flex flex-col gap-1 rounded-lg bg-fond px-3 py-2">
            <span className="text-sm font-semibold">
              {index + 1}. {t(STEP_LABEL[step.key])}
            </span>
            <span className={`self-start rounded-full px-2.5 py-0.5 text-[13px] font-semibold ${STEP_STYLE[step.state]}`}>
              {t(stateUnknown && step.state === "waiting" ? "step.waitingUnknown" : STEP_TEXT[step.state])}
            </span>
          </li>
        ))}
      </ol>
      <p
        data-testid="message-publication"
        className={`text-sm ${publication.status === "failed" ? "font-semibold text-[#A11A10]" : "text-[#5E4F59]"}`}
      >
        {stateUnknown && publication.status === "waiting"
          ? t("publication.waitingUnknown")
          : translateRef(locale, publication.messageRef)}
      </p>
    </section>
  );
}
