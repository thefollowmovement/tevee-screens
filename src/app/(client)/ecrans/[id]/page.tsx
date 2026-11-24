import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { EspaceClient } from "@/components/espace-shell";
import { NotFoundError } from "@/server/auth";
import { requireClientSpace } from "@/server/auth/next";
import { listLibrary, type LibraryItem } from "@/server/media/library";
import { getScreenContent, type PublicationState, type ScreenContent, type ScreenContentItem } from "@/server/publish";
import { formatPeriod, toParisInputValue } from "@/server/publish/period";
import { formatParisDateTime } from "@/server/screens/format";
import { loadScreenCard, type ScreenCard } from "@/server/screens/overview";
import { stateLabel } from "../../mediatheque/format";
import { AutoRefresh } from "../auto-refresh";
import { CaptureButton } from "../capture-button";
import { DepotFichier } from "./depot-fichier";
import { ItemsList, MiniLibrary, PublishBar, type EditorItem, type MiniMedia } from "./editor";
import { AUTO_IMAGE_SECONDS } from "./editor-state";

export const metadata: Metadata = { title: "Modifier un écran — Tevee Screens" };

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

function durationLabel(item: ScreenContentItem): string {
  if (item.durationSeconds !== null) return `${item.durationSeconds} s`;
  return item.mediaType === "video" ? "automatique (vidéo en entier)" : `automatique (${AUTO_IMAGE_SECONDS} s)`;
}

function notReadyNote(item: ScreenContentItem, media: LibraryItem | undefined): string | null {
  if (item.mediaReady) return null;
  if (media?.state.kind === "deleting" || media?.state.kind === "delete_failed") {
    return "Ce média est en cours de suppression : retirez-le de l'écran avant de publier.";
  }
  const detail = media ? ` (${stateLabel(media.state)})` : "";
  return `Pas encore prêt${detail} : la publication sera refusée tant qu'il n'est pas prêt ou retiré.`;
}

function toEditorItems(content: ScreenContent, library: Map<string, LibraryItem>, now: Date): EditorItem[] {
  return content.items.map((item) => {
    const media = library.get(item.mediaId);
    return {
      id: item.id,
      name: item.mediaName,
      type: item.mediaType,
      thumbnailUrl: thumbnailUrl(media),
      durationSeconds: item.durationSeconds,
      durationLabel: durationLabel(item),
      periodLabel: formatPeriod(item.fromAt, item.toAt),
      fromValue: toParisInputValue(item.fromAt),
      toValue: toParisInputValue(item.toAt),
      notReadyNote: notReadyNote(item, media),
      periodEnded: item.toAt !== null && item.toAt.getTime() <= now.getTime(),
      revision: item.settingsUpdatedAt.toISOString(),
    };
  });
}

function toMiniMedia(items: readonly LibraryItem[]): MiniMedia[] {
  return items.map((m) => ({
    id: m.id,
    name: m.name,
    type: m.type,
    thumbnailUrl: thumbnailUrl(m),
    ready: m.state.kind === "ready",
    stateLabel: m.state.kind === "deleting" || m.state.kind === "delete_failed" ? "En cours de suppression" : stateLabel(m.state),
  }));
}

/** Page « Modifier un écran » (T08b). Garde : écran d'un autre client → 404. */
export default async function EcranPage(props: PageProps<"/ecrans/[id]">) {
  const session = await requireClientSpace();
  const { id } = await props.params;
  const now = new Date();
  let content: ScreenContent;
  let card: ScreenCard;
  try {
    content = await getScreenContent(session.ctx, id);
    card = await loadScreenCard(session.ctx, id, now);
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
        ← Mes écrans
      </Link>
      <header className="flex flex-wrap items-center gap-3">
        <h1 className="min-w-0 text-3xl font-bold tracking-tight break-words text-prune-noir md:text-4xl">
          {`Modifier l'écran « ${content.screen.name} »`}
        </h1>
        <span data-testid="voyant" data-etat={card.state} className="rounded-full bg-white px-3 py-1 text-[13px] font-semibold text-prune">
          {card.stateLabel}
        </span>
      </header>

      <div className="grid items-start gap-6 lg:grid-cols-[minmax(0,1fr)_22rem]">
        <ItemsList screenId={content.screen.id} espaceClientId={espaceClientId} items={toEditorItems(content, libraryById, now)} />
        <div className="flex flex-col gap-6">
          <ScreenNow card={card} espaceClientId={espaceClientId} />
          <PublicationSteps publication={publication} />
          <DepotFichier screenId={content.screen.id} espaceClientId={espaceClientId} />
          <MiniLibrary screenId={content.screen.id} espaceClientId={espaceClientId} media={toMiniMedia(library)} />
        </div>
      </div>

      <PublishBar
        screenId={content.screen.id}
        espaceClientId={espaceClientId}
        pendingChanges={content.pendingChanges}
        publishing={publication.status === "in_progress" && publication.started}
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
function ScreenNow({ card, espaceClientId }: { card: ScreenCard; espaceClientId: string }) {
  return (
    <section aria-labelledby="titre-a-l-ecran" className="flex flex-col gap-3 rounded-2xl border border-[#ECE1E6] bg-white p-4">
      <h2 id="titre-a-l-ecran" className="text-lg font-bold">
        À l&apos;écran en ce moment
      </h2>
      {card.screenshot ? (
        <figure className="flex flex-col gap-1.5">
          {/* eslint-disable-next-line @next/next/no-img-element -- image privée servie par notre route (cookie de session), pas d'optimisation Next */}
          <img
            src={card.screenshot.url}
            alt={`Dernière capture de l'écran ${card.name}`}
            className="aspect-video w-full rounded-lg bg-prune-noir object-cover"
          />
          <figcaption className="text-sm text-[#5E4F59]">
            Capture de {card.screenshot.takenAt}
            {card.capture && card.capture.kind !== "failed" && ` · ${card.capture.note}`}
          </figcaption>
        </figure>
      ) : (
        <p className="flex aspect-video items-center justify-center rounded-lg bg-[#EFE6EA] px-3 text-center text-sm font-medium text-[#6E5F69]">
          Pas encore de capture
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
        espaceClientId={espaceClientId}
      />
    </section>
  );
}

const STEP_TEXT: Record<PublicationState["steps"][number]["state"], string> = {
  todo: "À faire",
  in_progress: "En cours…",
  done: "Fait",
  waiting: "En attente : écran éteint ou hors ligne",
  failed: "Échec",
};

const STEP_STYLE: Record<PublicationState["steps"][number]["state"], string> = {
  todo: "bg-[#EFE6EA] text-[#5E4F59]",
  in_progress: "bg-[#FFEFD4] text-[#7A4300]",
  done: "bg-[#E2F3E6] text-[#17613A]",
  waiting: "bg-[#FFEFD4] text-[#7A4300]",
  failed: "bg-[#FDE7E4] text-[#A11A10]",
};

/** Suivi de la dernière publication en 3 étapes (état réel de la publication en base). */
function PublicationSteps({ publication }: { publication: PublicationState }) {
  return (
    <section aria-labelledby="titre-publication" className="flex flex-col gap-3 rounded-2xl border border-[#ECE1E6] bg-white p-4">
      <h2 id="titre-publication" className="text-lg font-bold">
        Dernière publication
      </h2>
      {publication.requestedAt && (
        <p className="text-sm text-[#5E4F59]">
          Demandée le{" "}
          <time dateTime={publication.requestedAt.toISOString()}>{formatParisDateTime(publication.requestedAt)}</time>
        </p>
      )}
      <ol aria-label="Étapes de la dernière publication" className="flex flex-col gap-2">
        {publication.steps.map((step, index) => (
          <li key={step.key} data-testid="etape-publication" data-etat={step.state} className="flex flex-col gap-1 rounded-lg bg-fond px-3 py-2">
            <span className="text-sm font-semibold">
              {index + 1}. {step.label}
            </span>
            <span className={`self-start rounded-full px-2.5 py-0.5 text-[13px] font-semibold ${STEP_STYLE[step.state]}`}>
              {STEP_TEXT[step.state]}
            </span>
          </li>
        ))}
      </ol>
      <p
        data-testid="message-publication"
        className={`text-sm ${publication.status === "failed" ? "font-semibold text-[#A11A10]" : "text-[#5E4F59]"}`}
      >
        {publication.message}
      </p>
    </section>
  );
}
