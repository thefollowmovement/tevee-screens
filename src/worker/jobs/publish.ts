// Tâche « publish » (T08a) : publie « ce qui passe sur cet écran » dans la
// playlist Xibo dédiée de l'écran, puis suit le résultat en 3 étapes :
//   1. « Envoyée au serveur » : la playlist est relue dans Xibo (widgets
//      inclus), comparée à la liste demandée en base, et SEULS les appels
//      nécessaires sont envoyés (retraits, ajouts, durées, périodes, ordre).
//      Puis collectNow ; l'instantané publié n'est enregistré sur l'écran
//      qu'après (ou tout de suite si l'écran est hors ligne).
//   2. « Téléchargée par l'écran » : attente de `mediaInventoryStatus = 1`
//      (délai maximal réglable). Attente brève sur place, puis la tâche REND LA
//      MAIN (T50) : statut « en attente », étape toujours « en cours », reprise
//      toutes les `publishRecheckMs` avec une seule lecture de l'écran et sans
//      rien renvoyer. Le début de l'attente est dans le payload
//      (`PUBLISH_WAIT_KEY`). Écran hors ligne : tâche « en attente », jamais
//      en échec ; elle reprend (depuis l'étape 1, sans écriture si rien n'a
//      changé) quand l'écran revient.
//   3. « Affichage confirmé par capture » : capture demandée, attendue et
//      enregistrée (même mécanisme que la tâche « screenshot »).
//
// IDEMPOTENTE : avant de créer un widget, on cherche celui de l'élément
// (identifiant enregistré, sinon un widget du même média pas encore attribué :
// création faite mais réponse perdue). Chaque identifiant est enregistré dès
// qu'il est connu. Relancer la tâche après une panne ne crée aucun doublon.
//
// SÉCURITÉ (screen-guard.ts) : l'écran doit appartenir au client de la tâche
// au démarrage et avant CHAQUE écriture dans Xibo.
//
// T19a (video-loop.ts) : une liste d'UNE seule vidéo, sans durée choisie,
// est publiée avec la version longue de la vidéo (la même, répétée) ; dès
// qu'un 2e élément apparaît, le fichier d'origine revient. L'instantané publié
// reste celui de l'élément d'origine (le commerçant ne voit rien).
//
// T54 (queues.ts) : FABRIQUER cette version longue peut durer des minutes. Dans
// la file générale, la tâche se marque alors pour la file vidéo et rend la main.
// Là, `videoPass` fabrique, envoie et enregistre la version longue, sans rien
// écrire sur l'écran, puis rend la tâche à la file générale, qui publie. Un seul
// passage par vidéo et par demande : s'il n'a rien donné, l'original est publié.
// T118 : la marque « à fabriquer » retient le compteur de demandes ; une nouvelle
// demande arrivée pendant l'attente rend la tâche à la file générale, qui relit la liste.
//
// T58a (queues.ts, `PUBLISH_SENT_KEY`) : la tâche garde la marque « la liste est
// dans Xibo », écrite avec l'instantané publié et effacée juste avant la première
// écriture de l'envoi suivant. Client désactivé pendant l'attente : grâce à elle,
// la page ne dit pas « échec d'envoi » pour une liste déjà partie. T68 : la marque
// ne suffit pas pour dire « Publié » sans rien renvoyer : la playlist est relue.
//
// T117 (client-active.ts) : l'état du client est relu au début de CHAQUE envoi et
// juste avant la capture. Désactivé → rien n'est écrit dans Xibo, aucune capture ;
// seule exception, la liste demandée déjà dans Xibo (T58a) : la publication suit l'écran.
import { isDeepStrictEqual } from "node:util";
import { and, eq, sql } from "drizzle-orm";
import { PUBLISH_REQUESTS_KEY, type Media, type Screen, type ScreenItem } from "@/server/auth";
import { jobs, screenItems, screens, users, type JobStep } from "@/server/db/schema";
import {
  PUBLISH_CLIENT_INACTIVE,
  PUBLISH_MEDIA_DELETING,
  PUBLISH_MEDIA_NOT_READY,
  PUBLISH_MEDIA_PREPARING_TIMEOUT,
  PUBLISH_MEDIA_TOO_LARGE,
  PUBLISH_STEPS,
  PUBLISH_WAITING_MEDIA,
  SCREEN_NOT_READY,
  countPendingChanges,
  toPublishedItem,
  type PublishStepKey,
} from "@/server/publish/state";
import { isScreenOnline, parseXiboLastAccessed } from "@/server/screens/status";
import { formatXiboDate, XiboError, XiboNotFoundError, type XiboClient, type XiboDisplay, type XiboPlaylist, type XiboWidget } from "@/server/xibo";
import { isJobClientActive } from "./client-active";
import {
  assertMediaReady,
  MediaConvertingError,
  MediaTooLargeError,
  startConversionWait,
  usingMedia,
  waitForMedia,
} from "./media-ready";
import { publishedXiboMedia, takePublished } from "./published-list";
import { PUBLISH_SENT_KEY, PUBLISH_VIDEO_KEY } from "./queues";
import {
  JobLeaseLostError,
  JobRefusedError,
  JobRetryableError,
  recheckIfRequested,
  type JobHandler,
  type JobOutcome,
  type JobRun,
  type JobWriteDb,
} from "./runner";
import { assertScreenStillOwned, guardXiboWrites, ManualInterventionError, raiseAdminAlert } from "./screen-guard";
import { captureAndStore } from "./screenshot";
import { cleanUnusedVideoLoops, ensureVideoLoop, findVideoLoop, wantsVideoLoop, type VideoLoopOptions } from "./video-loop";

/** Durée d'affichage d'une image sans durée choisie (secondes). */
export const DEFAULT_IMAGE_DURATION_SECONDS = 10;

/** Même message que le refus de « Publier » côté dépôt (constante partagée). */
export const PUBLISH_SCREEN_NOT_READY = SCREEN_NOT_READY;
export const PUBLISH_OFFLINE =
  "L'écran est hors ligne\u00a0: la publication reprendra toute seule dès qu'il se reconnecte.";
export const PUBLISH_DOWNLOAD_TIMEOUT = "L'écran n'a pas fini de télécharger le contenu dans le délai prévu.";
/** T50 : message de la tâche pendant qu'elle attend le téléchargement (jamais montré : voir `publicationState`). */
export const PUBLISH_DOWNLOADING = "L'écran télécharge le contenu\u00a0: la publication continue.";
/** T54 : message de la tâche entre les deux files (jamais montré : voir `publicationState`). */
export const PUBLISH_PREPARING_VIDEO = "La vidéo de l'écran est en préparation\u00a0: la publication continue.";
export { PUBLISH_CLIENT_INACTIVE };
export const PUBLISH_ALERT = "publish_blocked";
/** T174 : message de `JobLeaseLostError` dans l'attente sur place (jamais montré : la tâche n'est plus à ce worker). */
const PUBLISH_LEASE_LOST = "Bail perdu\u00a0: attente de l'écran arrêtée.";
export const PUBLISH_REQUESTED_AGAIN = "Nouvelle publication demandée\u00a0: reprise avec le contenu le plus récent.";

/** Xibo : `toDt` « sans fin » (Widget::$DATE_MAX) et `fromDt` « sans début » (0). À vérifier sur le vrai Xibo. */
const XIBO_DATE_MAX = 2147483647;

/** Nombre maximal d'envois successifs dans une même exécution (republication pendant la tâche). */
const MAX_ROUNDS = 3;

type Statuses = Partial<Record<PublishStepKey, JobStep["status"]>>;

function stepsOf(statuses: Statuses): JobStep[] {
  return PUBLISH_STEPS.map((s) => ({ key: s.key, label: s.label, status: statuses[s.key] ?? "pending" }));
}

/**
 * Client désactivé (T32, T50, T54, T117) : publication arrêtée, sans alerte (c'est l'équipe
 * Tevee qui l'a voulu) ; `statuses` : étapes affichées (« Envoyée » réussie si la liste est dans Xibo).
 */
async function stoppedClientInactive(run: JobRun, statuses: Statuses): Promise<JobOutcome> {
  await run.setSteps(stepsOf(statuses), null);
  return { status: "failed", message: PUBLISH_CLIENT_INACTIVE, alert: false };
}

interface Entry {
  item: ScreenItem;
  media: Media;
  /** Média Xibo publié pour cet élément : l'original, ou sa version longue (T19a). */
  xiboMediaId: number;
}

/** Ce que Xibo doit avoir pour un élément : durée (useDuration) et période (secondes Unix). */
function desiredDuration(entry: Entry): { useDuration: boolean; duration?: number } {
  if (entry.item.durationSeconds !== null) return { useDuration: true, duration: entry.item.durationSeconds };
  if (entry.media.type === "image") return { useDuration: true, duration: DEFAULT_IMAGE_DURATION_SECONDS };
  // Vidéo sans durée choisie : sa durée naturelle.
  return { useDuration: false };
}

function sameDuration(widget: XiboWidget, want: { useDuration: boolean; duration?: number }): boolean {
  if (!want.useDuration) return Number(widget.useDuration) === 0;
  return Number(widget.useDuration) === 1 && Number(widget.duration) === want.duration;
}

/** Date d'un widget lue dans Xibo, en secondes Unix ; null = pas de limite ; undefined = illisible. */
function widgetEpoch(value: unknown): number | null | undefined {
  if (value === null || value === undefined || value === "" || value === 0 || value === "0") return null;
  const n = typeof value === "number" ? value : typeof value === "string" && /^\d+$/.test(value) ? Number(value) : NaN;
  if (!Number.isFinite(n)) return undefined;
  if (n >= XIBO_DATE_MAX) return null;
  return n;
}

/**
 * Date telle qu'elle est échangée avec Xibo : heure de Paris « AAAA-MM-JJ
 * HH:MM:SS » (c'est ce que le client envoie). Comparer sous cette forme, et
 * non en secondes Unix : l'heure ambiguë du dernier dimanche d'octobre
 * (02:30 existe deux fois) est relue par Xibo comme l'une des deux
 * occurrences ; la même chaîne envoyée ne doit pas être renvoyée à chaque
 * publication. Seule l'occurrence peut alors différer d'une heure (voir
 * docs/xibo-api.md, « À vérifier »).
 */
function widgetDate(value: unknown, timeZone: string): string | null | undefined {
  const epoch = widgetEpoch(value);
  return epoch === null || epoch === undefined ? epoch : formatXiboDate(new Date(epoch * 1000), timeZone);
}

const wantedDate = (d: Date | null, timeZone: string) => (d === null ? null : formatXiboDate(d, timeZone));

function samePeriod(widget: XiboWidget, entry: Entry, timeZone: string): boolean {
  return (
    widgetDate(widget.fromDt, timeZone) === wantedDate(entry.item.fromAt, timeZone) &&
    widgetDate(widget.toDt, timeZone) === wantedDate(entry.item.toAt, timeZone)
  );
}

const widgetHasMedia = (w: XiboWidget, xiboMediaId: number) =>
  Array.isArray(w.mediaIds) && w.mediaIds.map(Number).includes(xiboMediaId);

async function readPlaylist(xibo: XiboClient, playlistId: number): Promise<XiboPlaylist | undefined> {
  return (await xibo.listPlaylists({ playlistId, withWidgets: true })).find((p) => p.playlistId === playlistId);
}

const ordered = (p: XiboPlaylist) => [...(p.widgets ?? [])].sort((a, b) => Number(a.displayOrder) - Number(b.displayOrder));

async function readDisplay(xibo: XiboClient, displayId: number): Promise<XiboDisplay | undefined> {
  return (await xibo.listDisplays({ displayId })).find((d) => d.displayId === displayId);
}

function online(run: JobRun, display: XiboDisplay | undefined): boolean {
  return (
    display !== undefined &&
    isScreenOnline(
      { loggedIn: Number(display.loggedIn) === 1, lastSeenAt: parseXiboLastAccessed(display.lastAccessed) },
      run.deps.now(),
      run.deps.config.offlineAfterMinutes,
    )
  );
}

interface Ctx {
  run: JobRun;
  screen: Screen;
  xibo: XiboClient;
  playlistId: number;
  options: VideoLoopOptions;
  /** T19a : version longue choisie pour ce passage (identifiant Xibo), ou null. */
  loopId: number | null;
  /** T19a : version longue abandonnée pour cette tâche (pas prête à temps) → original. */
  skipLoop: boolean;
  /** T67 : auteur de la demande à laquelle répond ce passage (nul : inconnu). */
  requestedBy: string | null;
}

/** Enregistre le widget d'un élément (écriture système, seulement si l'écran a toujours le même client). */
async function saveWidgetId(c: Ctx, itemId: string, widgetId: number): Promise<void> {
  await assertScreenStillOwned(c.run, c.screen.id);
  await c.run.deps.db
    .update(screenItems)
    .set({ xiboWidgetId: widgetId })
    .where(and(eq(screenItems.id, itemId), eq(screenItems.screenId, c.screen.id)));
}

/** Liste demandée (relue via la garde) ; refus si un média n'est pas prêt. */
async function readEntries(c: Ctx): Promise<Entry[]> {
  const { run, screen } = c;
  const items = await run.data.screenItems.list(run.access, screen.id);
  const entries: Entry[] = [];
  for (const item of items) {
    const media = await run.data.media.get(run.access, item.mediaId);
    if (media.clientId !== screen.clientId) throw new JobRefusedError("Un média de cet écran appartient à un autre client.");
    // Refus métier montrés tels quels au commerçant (voir readableRefusal).
    if (media.deletingAt !== null) throw new JobRefusedError(PUBLISH_MEDIA_DELETING(media.name));
    if (media.xiboMediaId === null) throw new JobRefusedError(PUBLISH_MEDIA_NOT_READY(media.name));
    entries.push({ item, media, xiboMediaId: media.xiboMediaId });
  }
  return entries;
}

const tooLarge = (e: Entry) => ({ tooLarge: PUBLISH_MEDIA_TOO_LARGE(e.media.name) });

/** T20 : une attente de conversion porte le nom du média (message d'échec après la limite). */
async function mediaReady<T>(e: Entry, work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    if (error instanceof MediaConvertingError && error.mediaName === null) {
      throw new MediaConvertingError(error.xiboMediaId, error.message, e.media.name);
    }
    throw error;
  }
}

/**
 * Étape 1 : diff minimal entre la playlist Xibo et la liste demandée.
 * Renvoie le nombre d'écritures envoyées (0 = rien à changer).
 * T58a : la marque « liste dans Xibo » est effacée juste avant la première
 * écriture, quelle qu'elle soit (rien à changer : elle reste).
 * T117 : `beforeWrite` remplace ce geste (`requestedListInXibo` : refus de toute écriture).
 */
async function syncPlaylist(c: Ctx, entries: Entry[], beforeWrite?: () => Promise<void>): Promise<number> {
  const { playlistId } = c;
  let markCleared = false;
  const xibo = guardXiboWrites(
    c.xibo,
    beforeWrite ??
      (async () => {
        // T125 : bail perdu → `JobLeaseLostError`, aucune écriture Xibo avec la marque encore posée.
        if (!markCleared) await clearSentMark(c.run);
        markCleared = true;
      }),
  );
  const initial = await readPlaylist(xibo, playlistId);
  if (!initial) {
    throw new ManualInterventionError(
      PUBLISH_SCREEN_NOT_READY,
      `Playlist Xibo n° ${playlistId} introuvable\u00a0: relancer la préparation de l'écran.`,
    );
  }
  let writes = 0;
  const widgets = ordered(initial);
  const byId = new Map(widgets.map((w) => [w.widgetId, w]));
  const claimed = new Set<number>();
  const assigned = new Map<string, XiboWidget>();

  // a) Widget enregistré, toujours présent et du bon média.
  for (const e of entries) {
    const w = e.item.xiboWidgetId !== null ? byId.get(e.item.xiboWidgetId) : undefined;
    if (w && !claimed.has(w.widgetId) && widgetHasMedia(w, e.xiboMediaId)) {
      assigned.set(e.item.id, w);
      claimed.add(w.widgetId);
    }
  }
  // b) Sinon, un widget du même média pas encore attribué (création dont la réponse s'est perdue).
  for (const e of entries) {
    if (assigned.has(e.item.id)) continue;
    const w = widgets.find((x) => !claimed.has(x.widgetId) && widgetHasMedia(x, e.xiboMediaId));
    if (!w) continue;
    assigned.set(e.item.id, w);
    claimed.add(w.widgetId);
    await saveWidgetId(c, e.item.id, w.widgetId);
  }
  // T20 : avant toute écriture, chaque média à AJOUTER doit être prêt dans
  // Xibo (sinon attente) ; ceux déjà dans la liste ne sont pas relus.
  for (const e of entries) {
    if (!assigned.has(e.item.id)) await mediaReady(e, () => assertMediaReady(xibo, e.xiboMediaId, tooLarge(e)));
  }
  // c) Retraits : tout widget qui ne correspond à aucun élément demandé.
  for (const w of widgets) {
    if (claimed.has(w.widgetId)) continue;
    try {
      await xibo.deleteWidget(w.widgetId);
    } catch (error) {
      if (!(error instanceof XiboNotFoundError)) throw error;
    }
    writes += 1;
  }
  // d) Ajouts (durée et période posées ensuite si besoin).
  const created = new Set<string>();
  for (const e of entries) {
    if (assigned.has(e.item.id)) continue;
    const want = desiredDuration(e);
    const known = new Set([...claimed, ...widgets.map((w) => w.widgetId)]);
    const after = await mediaReady(e, () =>
      usingMedia(xibo, e.xiboMediaId, tooLarge(e), () =>
        xibo.assignMediaToPlaylist(playlistId, {
          mediaIds: [e.xiboMediaId],
          useDuration: want.useDuration,
          duration: want.duration,
        }),
      ),
    );
    writes += 1;
    const list = after.widgets ?? (await readPlaylist(xibo, playlistId))?.widgets ?? [];
    const w = list.find((x) => !known.has(x.widgetId) && widgetHasMedia(x, e.xiboMediaId));
    if (!w) throw new JobRetryableError("Ajout envoyé mais introuvable dans la liste de l'écran\u00a0: nouvel essai prévu.");
    assigned.set(e.item.id, w);
    claimed.add(w.widgetId);
    created.add(e.item.id);
    await saveWidgetId(c, e.item.id, w.widgetId);
  }
  // e) Durées et périodes.
  for (const e of entries) {
    const w = assigned.get(e.item.id)!;
    const want = desiredDuration(e);
    if (!sameDuration(w, want)) {
      await xibo.editWidget(w.widgetId, { useDuration: want.useDuration, duration: want.duration });
      writes += 1;
    }
    if (!samePeriod(w, e, xibo.timeZone)) {
      // Dates envoyées en heure de Paris par le client Xibo ; vide = sans limite.
      await xibo.setWidgetExpiry(w.widgetId, { fromDt: e.item.fromAt, toDt: e.item.toAt, deleteOnExpiry: false });
      writes += 1;
    }
  }
  // f) Ordre (seulement s'il diffère de celui de Xibo).
  const wanted = entries.map((e) => assigned.get(e.item.id)!.widgetId);
  let current = widgets.filter((w) => claimed.has(w.widgetId)).map((w) => w.widgetId);
  if (created.size > 0 || current.length !== widgets.length) {
    const fresh = await readPlaylist(xibo, playlistId);
    current = fresh ? ordered(fresh).map((w) => w.widgetId) : [];
  }
  if (wanted.length > 0 && wanted.join(",") !== current.join(",")) {
    await xibo.orderPlaylist(playlistId, wanted);
    writes += 1;
  }
  return writes;
}

/**
 * Compteur « republication demandée » de la tâche (`payload.publishRequests`,
 * incrémenté par `publications.request` à chaque demande sur une tâche
 * active), relu en base.
 */
async function publishRequestsCounter(run: JobRun): Promise<unknown> {
  return (await currentPayload(run))[PUBLISH_REQUESTS_KEY] ?? null;
}

/** T67 : auteur de la dernière demande, relu en base (nul : inconnu). */
async function currentRequester(run: JobRun): Promise<string | null> {
  const [row] = await run.deps.db
    .select({ requestedBy: jobs.requestedByUserId })
    .from(jobs)
    .where(eq(jobs.id, run.job.id));
  return row?.requestedBy ?? null;
}

/** Payload de la tâche relu en base (celui de `run.job` date de la prise de la tâche). */
async function currentPayload(run: JobRun): Promise<Record<string, unknown>> {
  const [row] = await run.deps.db.select({ payload: jobs.payload }).from(jobs).where(eq(jobs.id, run.job.id));
  return row?.payload ?? {};
}

/** T54 : la version longue est à fabriquer → la tâche passe dans la file vidéo. */
class VideoPassNeededError extends Error {
  override name = "VideoPassNeededError";
}

/** T54 : résultat du passage par la file vidéo, gardé dans le payload (`PUBLISH_VIDEO_KEY`). */
interface VideoPassDone {
  step: "done";
  /** Vidéo traitée ; null : la liste ne demandait plus de version longue. */
  mediaId: string | null;
  /** Compteur de demandes à la fin du passage. */
  requests: unknown;
}

/**
 * T54 / T118 : marque « à fabriquer » (`PUBLISH_VIDEO_KEY`) : la tâche passe dans la
 * file vidéo pour ces demandes (compteur lu avant la liste, null si absent).
 */
interface VideoPassBuild {
  step: "build";
  requests: unknown;
}

/**
 * T118 : marque « à fabriquer » vue par la file générale : périmée (une demande est
 * arrivée pendant l'attente, sinon la file vidéo l'aurait prise). Effacée dès le
 * début du passage, pour que la tâche en cours ne change pas de file (clause
 * `running` de queues.ts) ; la liste relue décide ensuite (`chooseVideoLoop`).
 */
async function clearStaleBuildMark(run: JobRun): Promise<void> {
  const raw = run.job.payload[PUBLISH_VIDEO_KEY];
  if (run.queue !== "general" || raw === null || typeof raw !== "object" || (raw as { step?: unknown }).step !== "build") return;
  await run.writePayloadKey(PUBLISH_VIDEO_KEY, undefined);
}

/** Passage par la file vidéo déjà terminé pour cette tâche, ou null. */
function videoPassDone(run: JobRun): VideoPassDone | null {
  const raw = run.job.payload[PUBLISH_VIDEO_KEY];
  if (raw === null || typeof raw !== "object" || (raw as { step?: unknown }).step !== "done") return null;
  return raw as VideoPassDone;
}

/**
 * T58a : marque « la liste de cette tâche est dans Xibo » (`PUBLISH_SENT_KEY`) ;
 * `requests` : compteur de demandes auquel cet envoi répond.
 */
interface SentMark {
  requests: unknown;
}

function sentMark(payload: Record<string, unknown>): SentMark | null {
  const raw = payload[PUBLISH_SENT_KEY];
  return raw !== null && typeof raw === "object" && "requests" in raw ? (raw as SentMark) : null;
}

/**
 * Écritures ciblées sur la seule clé de la marque, et seulement si ce worker
 * détient encore le bail de la tâche (T125 ; sinon `JobLeaseLostError`).
 * `tx` : dans cette transaction.
 */
async function saveSentMark(run: JobRun, counter: unknown, tx?: JobWriteDb): Promise<void> {
  const mark: SentMark = { requests: counter ?? null };
  await run.writePayloadKey(PUBLISH_SENT_KEY, mark, tx);
}

async function clearSentMark(run: JobRun): Promise<void> {
  await run.writePayloadKey(PUBLISH_SENT_KEY, undefined);
}

/**
 * T58a : la dernière liste DEMANDÉE est-elle déjà dans Xibo ? Oui si aucune
 * demande n'est arrivée depuis l'envoi (liste peut-être modifiée, mais sans
 * « Publier »), ou si la liste est encore exactement celle qui est publiée
 * (« Publier » recliqué sans rien changer).
 * `counter` : compteur de demandes lu avant la liste. La marque est relue en
 * base : elle a pu changer depuis la prise de la tâche.
 */
async function requestedListSent(c: Ctx, counter: unknown): Promise<boolean> {
  const { run, screen } = c;
  const mark = sentMark(await currentPayload(run));
  if (!mark) return false;
  if (isDeepStrictEqual(mark.requests, counter)) return true;
  const { publishedItems } = await run.data.screens.get(run.access, screen.id);
  const items = await run.data.screenItems.list(run.access, screen.id);
  return publishedItems !== null && countPendingChanges(items, publishedItems) === 0;
}

/**
 * T68 : tous les éléments de la liste publiée sont-ils encore dans la playlist
 * Xibo ? (Retirés à la main dans Xibo, playlist supprimée : non.) Lecture seule.
 */
async function publishedListInXibo(c: Ctx): Promise<boolean> {
  const { run, screen } = c;
  const playlist = await readPlaylist(c.xibo, c.playlistId);
  if (!playlist) return false;
  const missing = await publishedXiboMedia(run, await run.data.screens.get(run.access, screen.id));
  for (const widget of playlist.widgets ?? []) takePublished(missing, widget);
  return missing.length === 0;
}

/** T117 : écriture refusée pendant la comparaison en lecture seule. */
class WouldWriteError extends Error {
  override name = "WouldWriteError";
}

/**
 * T117 : client désactivé, sans marque `PUBLISH_SENT_KEY` pour cette demande. La
 * playlist Xibo est-elle déjà exactement la liste demandée ? (Envoi complet d'un
 * passage précédent dont collectNow, ou la réponse d'un ajout, s'est perdu.) Même
 * diff que l'envoi (`syncPlaylist`), en LECTURE SEULE : toute écriture dans Xibo est
 * refusée avant de partir, la marque n'est pas touchée. Il faudrait écrire, une
 * vidéo à fabriquer, un média pas prêt, une lecture impossible : non (null).
 * Oui : les entrées relues, pour « ce qui est publié » (T216, écrit par l'appelant).
 * Écritures possibles, en base seulement (comme à l'envoi) : le numéro d'un widget
 * retrouvé, et celui de la version longue d'une vidéo (`media.loopXiboMediaId`,
 * oublié ou enregistré par `findVideoLoop`, limité au client du média) ; le retrait
 * dans Xibo d'une version longue en trop (`deleteMedia`) est refusé ici.
 */
async function requestedListInXibo(c: Ctx, counter: unknown): Promise<Entry[] | null> {
  const refuse = async () => {
    throw new WouldWriteError();
  };
  const readOnly: Ctx = { ...c, xibo: guardXiboWrites(c.xibo, refuse), loopId: null };
  try {
    const entries = await readEntries(readOnly);
    // T166 : jamais de fabrication (ffmpeg) ici, même sans les deux files : version existante seulement.
    await chooseVideoLoop(readOnly, entries, counter, { findOnly: true });
    return (await syncPlaylist(readOnly, entries, refuse)) === 0 ? entries : null;
  } catch (error) {
    const expected = [WouldWriteError, VideoPassNeededError, JobRefusedError, MediaConvertingError, XiboError];
    if (!expected.some((type) => error instanceof type)) {
      c.run.deps.logger.warn(
        `Écran ${c.screen.id}\u00a0: relecture de la liste impossible (${error instanceof Error ? error.message : String(error)})\u00a0; « Envoyée » dite en échec.`,
      );
    }
    return null;
  }
}

const loneVideo = (entries: Entry[]): Entry | null =>
  wantsVideoLoop(entries.map((e) => ({ media: e.media, durationSeconds: e.item.durationSeconds }))) ? entries[0]! : null;

/**
 * T19a : une seule vidéo sans durée choisie → sa version longue (créée et
 * envoyée si besoin) ; sinon, ou si elle ne peut pas être faite, l'original.
 * T54 : dans la file générale, rien n'est fabriqué : `VideoPassNeededError`,
 * sauf si la file vidéo a déjà traité cette vidéo pour ces demandes (échec,
 * refus de Xibo…) → l'original, sans nouvel aller-retour.
 * T166 : `findOnly` (relecture en lecture seule) : même règle, quelle que soit la file.
 */
async function chooseVideoLoop(c: Ctx, entries: Entry[], counter: unknown, { findOnly = false } = {}): Promise<void> {
  c.loopId = null;
  if (c.skipLoop) return;
  const e = loneVideo(entries);
  if (!e) return;
  let loop: number | null;
  if (c.run.queue === "general" || findOnly) {
    const found = await findVideoLoop(c.run, c.xibo, e.media, c.options);
    if ("repeats" in found) {
      const done = videoPassDone(c.run);
      if (done?.mediaId !== e.media.id || !isDeepStrictEqual(done.requests, counter)) throw new VideoPassNeededError();
      loop = null;
    } else {
      loop = found.loop;
    }
  } else {
    loop = await ensureVideoLoop(c.run, c.xibo, e.media, c.options);
  }
  if (loop !== null) {
    e.xiboMediaId = loop;
    c.loopId = loop;
  }
}

/**
 * T54 : passage dans la file vidéo. Fabrique, envoie et enregistre la version
 * longue demandée par la liste ACTUELLE de l'écran (relue : elle a pu changer),
 * puis rend la tâche à la file générale. N'écrit rien sur l'écran. Xibo en
 * panne : l'erreur remonte, nouvel essai dans cette même file (règle T19a),
 * sauf si une demande est arrivée pendant ce temps : la file générale relit la
 * liste (T118).
 * T58a : liste demandée déjà dans Xibo et client désactivé (avant ou pendant) :
 * la tâche revient dans la file générale comme si rien n'avait été fabriqué ;
 * elle y attend l'écran, et la fabrication reprend si le client est réactivé.
 */
async function videoPass(c: Ctx): Promise<JobOutcome> {
  const { run } = c;
  // Marque lue à la prise de la tâche : ce passage n'envoie rien, elle ne change pas.
  const stopped = async () => sentMark(run.job.payload) !== null && !(await isJobClientActive(run));
  const nothingBuilt: VideoPassDone = { step: "done", mediaId: null, requests: null };
  if (await stopped()) return toQueue(nothingBuilt);
  await run.setSteps(stepsOf({ sent: "running" }), "sent");
  const media = loneVideo(await readEntries(c))?.media;
  if (media) {
    const loop = await ensureVideoLoop(run, c.xibo, media, c.options);
    // Toute neuve : peut-être encore en conversion dans Xibo, la suite l'attendra (T20).
    // T174 : sous bail ; bail perdu → `JobLeaseLostError`, la tâche s'arrête (rien d'autre demandé à Xibo).
    if (loop !== null && loop !== media.loopXiboMediaId) await startConversionWait(run, loop);
    // T119 : version longue peut-être pas envoyée (plus utile), donc garde de l'écran pas passée : vérifiée ici.
    await assertScreenStillOwned(run, c.screen.id);
  }
  // Lu à la fin : le résultat vaut aussi pour les demandes arrivées pendant ce passage.
  const done: VideoPassDone = { step: "done", mediaId: media?.id ?? null, requests: await publishRequestsCounter(run) };
  return toQueue((await stopped()) ? nothingBuilt : done);
}

/** Change la tâche de file (T54) : reprise immédiate, aucun essai compté. */
function toQueue(value: VideoPassBuild | VideoPassDone): JobOutcome {
  return {
    status: "waiting",
    message: PUBLISH_PREPARING_VIDEO,
    retryInMs: 0,
    payloadKey: { key: PUBLISH_VIDEO_KEY, value },
  };
}

/**
 * T19a : la version longue n'est pas utilisable À TEMPS (conversion Xibo plus
 * longue que la limite de T20, ou refusée « trop grande ») → true : le passage
 * est refait avec l'original (jamais de publication bloquée, jamais de message
 * qui accuse la vidéo du commerçant). Elle reste connue : une prochaine
 * publication ne l'attend pas (original tout de suite) et s'en sert une fois prête.
 * Conversion encore dans la limite → l'attente habituelle (outcome renvoyé).
 */
async function loopNotReady(c: Ctx, error: unknown): Promise<JobOutcome | true | null> {
  const loop = c.loopId;
  if (loop === null || c.skipLoop) return null;
  const { logger } = c.run.deps;
  if (error instanceof MediaTooLargeError && error.xiboMediaId === loop) {
    logger.warn(`Écran ${c.screen.id}\u00a0: version longue ${loop} refusée par Xibo (trop grande)\u00a0; fichier d'origine publié.`);
    return true;
  }
  if (!(error instanceof MediaConvertingError) || error.xiboMediaId !== loop) return null;
  try {
    const outcome = await waitForMedia(c.run, error, { waiting: PUBLISH_WAITING_MEDIA, timeout: "" });
    await c.run.setSteps(stepsOf({ sent: "waiting" }), "sent");
    return outcome;
  } catch (timeout) {
    if (!(timeout instanceof JobRefusedError)) throw timeout;
    logger.warn(
      `Écran ${c.screen.id}\u00a0: version longue ${loop} toujours pas prête dans Xibo après la limite d'attente\u00a0; fichier d'origine publié.`,
    );
    return true;
  }
}

/** Étape 1 complète : diff minimal envoyé à Xibo, entrées publiées renvoyées. */
async function sendContent(c: Ctx, counter: unknown): Promise<Entry[]> {
  const entries = await readEntries(c);
  await chooseVideoLoop(c, entries, counter);
  await syncPlaylist(c, entries);
  // T19a : versions longues du client devenues inutiles (n'échoue jamais la publication).
  await cleanUnusedVideoLoops(c.run, c.xibo, c.run.job.clientId!, {
    screenId: c.screen.id,
    list: entries.map((e) => ({ mediaId: e.media.id, durationSeconds: e.item.durationSeconds })),
  });
  return entries;
}

/**
 * Instantané « ce qui est publié » (pour « N modifications pas encore
 * publiées ») : écrit seulement une fois le contenu réellement parti vers
 * l'écran (collectNow réussi, ou écran hors ligne qui le récupérera à sa
 * reconnexion). Si collectNow échoue, rien n'est écrit : les modifications
 * restent « à publier ».
 * T58a : la marque « liste dans Xibo » est écrite dans la même transaction
 * (inutile sans les deux files : la version longue est faite sur place).
 * `entries` nul : rien n'a été envoyé cette fois, rien ne change.
 * T166, T216 : aussi aux arrêts « client désactivé » où la liste demandée est dans
 * Xibo (partie pendant l'envoi, ou retrouvée par la relecture en lecture seule).
 * T67 : l'auteur est écrit avec la date, jamais gardé d'une publication
 * précédente (compte supprimé entre-temps, ou inconnu : nul).
 */
async function savePublishedSnapshot(c: Ctx, entries: Entry[] | null, counter: unknown): Promise<void> {
  const { run, screen } = c;
  await assertScreenStillOwned(run, screen.id);
  if (!entries) return;
  await run.deps.db.transaction(async (tx) => {
    await tx
      .update(screens)
      .set({
        publishedItems: entries.map((e) => toPublishedItem(e.item)),
        publishedAt: run.deps.now(),
        publishedByUserId: sql`(SELECT ${users.id} FROM ${users} WHERE ${users.id} = ${c.requestedBy})`,
      })
      .where(and(eq(screens.id, screen.id), eq(screens.clientId, run.job.clientId!)));
    // T125 : bail perdu → `JobLeaseLostError` : la transaction est annulée, ni instantané ni marque.
    if (run.queue !== undefined) await saveSentMark(run, counter, tx);
  });
}

/**
 * T50 : clé du payload, présente seulement quand l'envoi est FAIT (playlist,
 * collectNow, instantané publié) et que l'écran n'a pas fini de télécharger :
 * `{ since: "<début de l'attente, ISO>", requests: <compteur de demandes lu avant cet envoi, ou null> }`.
 */
export const PUBLISH_WAIT_KEY = "publishWait";

interface DownloadWait {
  since: Date;
  requests: unknown;
}

/**
 * Attente enregistrée par un passage précédent. Absente, illisible ou dans le
 * futur (horloge reculée, valeur abîmée) → null : l'envoi est refait en entier
 * et une attente neuve commence (ni attente sans fin, ni « publié » à tort).
 */
function storedWait(run: JobRun): DownloadWait | null {
  const raw = run.job.payload[PUBLISH_WAIT_KEY];
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return null;
  const { since, requests } = raw as Record<string, unknown>;
  // `requests` seulement comparé : une valeur inattendue du compteur ne doit pas faire renvoyer sans fin.
  if (typeof since !== "string" || requests === undefined) return null;
  const date = new Date(since);
  if (Number.isNaN(date.getTime()) || date.getTime() > run.deps.now().getTime()) return null;
  return { since: date, requests };
}

/**
 * Écritures ciblées sur la seule clé de l'attente : le compteur de demandes, incrémenté par l'application, n'est jamais écrasé.
 * T125 : seulement si ce worker détient encore le bail (sinon `JobLeaseLostError`).
 */
async function startWait(run: JobRun, wait: DownloadWait): Promise<void> {
  await run.writePayloadKey(PUBLISH_WAIT_KEY, { since: wait.since.toISOString(), requests: wait.requests });
}

async function clearWait(run: JobRun): Promise<void> {
  await run.writePayloadKey(PUBLISH_WAIT_KEY, undefined);
}

/**
 * Issue de l'envoi pour un client actif (T216 : union étiquetée) : `sent`, les entrées
 * envoyées ; `outcome`, s'il faut fabriquer une vidéo (T54), le passage par la file
 * vidéo ; `alreadyInXibo` (T58a) : client désactivé entre-temps et liste demandée déjà
 * dans Xibo, rien n'est envoyé, on suit l'écran.
 */
type ActiveSend = { kind: "sent"; entries: Entry[] } | { kind: "outcome"; outcome: JobOutcome } | { kind: "alreadyInXibo" };

async function sendForActiveClient(c: Ctx, counter: unknown): Promise<ActiveSend> {
  const { run } = c;
  try {
    return { kind: "sent", entries: await sendContent(c, counter) };
  } catch (error) {
    if (!(error instanceof VideoPassNeededError)) throw error;
    // T58a : la marque suit la dernière liste DEMANDÉE ; une autre vidéo demandée l'efface,
    // pour que son échec soit dit si le client est désactivé avant qu'elle parte.
    const sent = await requestedListSent(c, counter);
    // T125 : bail perdu → `JobLeaseLostError`, ni changement de file ni suivi sans la marque à jour.
    await (sent ? saveSentMark(run, counter) : clearSentMark(run));
    if (!sent || (await isJobClientActive(run))) return { kind: "outcome", outcome: toQueue({ step: "build", requests: counter ?? null }) };
    // Client désactivé, rien n'est fabriqué ni envoyé ; la liste demandée est déjà
    // dans Xibo : on suit seulement l'écran. Réactivé, la fabrication reprend si besoin.
    return { kind: "alreadyInXibo" };
  }
}

/** Envoi complet puis suivi. `counter` : compteur de demandes lu avant la liste. */
async function publishOnce(c: Ctx, counter: unknown): Promise<JobOutcome> {
  const { run, screen, xibo } = c;
  const { deps } = run;
  const groupId = screen.xiboDisplayGroupId!;

  // T67 : lu AVANT la liste. Une demande arrivée ensuite sera renvoyée, avec son propre auteur.
  c.requestedBy = await currentRequester(run);
  // Une attente précédente ne vaut plus rien dès qu'un nouvel envoi commence.
  // T125 : bail perdu → `JobLeaseLostError`, aucun envoi tant que l'ancienne attente reste écrite.
  await clearWait(run);
  await run.setSteps(stepsOf({ sent: "running" }), "sent");
  let entries: Entry[] | null;
  if (!(await isJobClientActive(run))) {
    // T117 : client désactivé avant cet envoi (attente effacée, écran hors ligne dès l'envoi,
    // nouvel essai…) : rien n'est écrit dans Xibo pour lui, ni liste, ni collectNow, ni capture.
    // Liste demandée pas encore dans Xibo : arrêtée, « Envoyée » en échec, sans alerte.
    const sent = await requestedListSent(c, counter);
    if (!sent) {
      // Sans marque, si l'étape « Envoyée » a déjà commencé (passage précédent : envoi, ou passage
      // par la file vidéo), la playlist est relue sans rien écrire : liste déjà dans Xibo → « Envoyée »
      // réussie (après un simple passage vidéo : une lecture de plus, résultat juste). Xibo n'est pas
      // lu si l'étape « Envoyée » n'a jamais commencé, ni si une marque existe : rien n'a été écrit
      // depuis l'envoi qu'elle désigne, la playlist est donc cette liste-là, qui n'est pas la liste demandée.
      const started = run.job.steps.some((s) => s.key === "sent" && s.status !== "pending");
      const unmarked = sentMark(await currentPayload(run)) === null;
      const inXibo = started && unmarked ? await requestedListInXibo(c, counter) : null;
      if (!inXibo) return stoppedClientInactive(run, { sent: "failed" });
      // T216 : « ce qui est publié » suit alors ce qui est dans Xibo (entrées relues), comme l'arrêt
      // T166 avant collectNow ; en base seulement, toujours aucune écriture dans Xibo.
      await savePublishedSnapshot(c, inXibo, counter);
      return stoppedClientInactive(run, { sent: "succeeded", downloaded: "failed" });
    }
    // Déjà dans Xibo (T58a, marque `PUBLISH_SENT_KEY`) : rien n'est renvoyé, même une liste
    // modifiée sans « Publier » ; la publication suit l'écran, comme ci-dessous.
    // T125 : bail perdu → `JobLeaseLostError`, pas de suivi sans la marque.
    await saveSentMark(run, counter);
    entries = null;
  } else {
    const sent = await sendForActiveClient(c, counter);
    if (sent.kind === "outcome") return sent.outcome;
    entries = sent.kind === "sent" ? sent.entries : null;
  }

  let display: XiboDisplay | undefined;
  try {
    display = await readDisplay(xibo, screen.xiboDisplayId);
  } catch (error) {
    // Le contenu est déjà dans Xibo (l'écran le récupérera à sa prochaine
    // connexion) : c'est le suivi du téléchargement qui échoue.
    await savePublishedSnapshot(c, entries, counter);
    await run.setSteps(stepsOf({ sent: "succeeded", downloaded: "running" }), "downloaded");
    throw error;
  }
  // collectNow seulement si l'écran est en ligne ; sinon il récupérera tout à sa reconnexion.
  if (!online(run, display)) {
    await savePublishedSnapshot(c, entries, counter);
    await run.setSteps(stepsOf({ sent: "succeeded", downloaded: "waiting" }), "downloaded");
    return { status: "waiting", message: PUBLISH_OFFLINE };
  }
  // T68 : rien n'a été renvoyé (client désactivé) ; un élément publié a pu être retiré à la main
  // depuis l'envoi. Jamais « Publié » pour une liste vide ou incomplète. Écran encore hors ligne :
  // elle attend ; si le client est réactivé avant, la préparation fait refaire l'envoi (T58c).
  if (entries === null && !(await publishedListInXibo(c))) {
    if (!(await isJobClientActive(run))) return stoppedClientInactive(run, { sent: "failed" });
    // T77a : réactivé pendant ces lectures. La liste demandée n'est plus dans Xibo :
    // la marque ne vaut plus rien, la liste part en entier.
    // T125 : bail perdu → `JobLeaseLostError`, pas d'envoi avec la marque encore posée.
    await clearSentMark(run);
    // T166 : chemin normal du client actif, une seule fois (pas de boucle) : la file vidéo
    // seulement s'il faut fabriquer une vidéo (`requests` gardé). Sans marque, le cas « liste
    // déjà dans Xibo » (`alreadyInXibo`) ne peut pas revenir ; s'il revenait, le client est désactivé.
    const resent = await sendForActiveClient(c, counter);
    if (resent.kind === "alreadyInXibo") return stoppedClientInactive(run, { sent: "failed" });
    if (resent.kind === "outcome") return resent.outcome;
    entries = resent.entries;
  }
  if (entries !== null && !(await isJobClientActive(run))) {
    // T166 : désactivé pendant l'envoi (la liste est partie) : aucun collectNow, aucune capture.
    // « Ce qui est publié » suit ce qui est dans Xibo, comme pour un écran hors ligne.
    await savePublishedSnapshot(c, entries, counter);
    return stoppedClientInactive(run, { sent: "succeeded", downloaded: "failed" });
  }
  await xibo.collectNow(groupId);
  await savePublishedSnapshot(c, entries, counter);
  const since = deps.now();
  // T125 : bail perdu → `JobLeaseLostError`, pas de suivi (ni capture) sans l'attente écrite.
  await startWait(run, { since, requests: counter });
  return followDownload(c, since, true, entries === null);
}

/**
 * Étape 2 (téléchargement, au plus `publishDownloadTimeoutMs` depuis `since`)
 * puis étape 3 (capture). `justSent` : juste après l'envoi, attente brève sur
 * place ; sinon (reprise, T50), une seule lecture de l'écran sans attendre.
 * Pas encore téléchargé → la tâche rend la main (aucun essai compté).
 * T117 : l'état du client est relu juste avant la capture ; désactivé → pas de
 * capture. Sauf `followOnly` (T58a) : rien n'a été envoyé, le client était déjà
 * désactivé et la liste demandée déjà dans Xibo ; la publication se termine.
 */
async function followDownload(c: Ctx, since: Date, justSent: boolean, followOnly = false): Promise<JobOutcome> {
  const { run, screen, xibo } = c;
  const { deps } = run;
  const { publishPollMs, publishInlineWaitMs, publishRecheckMs, publishDownloadTimeoutMs } = deps.config;

  await run.setSteps(stepsOf({ sent: "succeeded", downloaded: "running" }), "downloaded");
  const deadline = since.getTime() + publishDownloadTimeoutMs;
  for (let reads = 1; ; reads += 1) {
    if (justSent) await deps.sleep(publishPollMs);
    const display = await readDisplay(xibo, screen.xiboDisplayId);
    if (!online(run, display)) {
      // À son retour, l'envoi est refait en entier.
      // T125 : bail perdu → `JobLeaseLostError` (la tâche est à un autre worker, qui décide).
      await clearWait(run);
      await run.setSteps(stepsOf({ sent: "succeeded", downloaded: "waiting" }), "downloaded");
      return { status: "waiting", message: PUBLISH_OFFLINE };
    }
    if (Number(display!.mediaInventoryStatus) === 1) break;
    const now = deps.now().getTime();
    if (now >= deadline) {
      // Le nouvel essai refait l'envoi et repart d'une attente neuve.
      // T125 : bail perdu → `JobLeaseLostError` (la tâche est à un autre worker, qui décide).
      await clearWait(run);
      await run.setSteps(stepsOf({ sent: "succeeded", downloaded: "failed" }), null);
      throw new JobRetryableError(PUBLISH_DOWNLOAD_TIMEOUT);
    }
    // Borné aussi en nombre de lectures (horloge reculée pendant l'attente).
    if (!justSent || now - since.getTime() >= publishInlineWaitMs || reads * publishPollMs >= publishInlineWaitMs) {
      return {
        status: "waiting",
        message: PUBLISH_DOWNLOADING,
        retryInMs: Math.max(1, Math.min(publishRecheckMs, deadline - now)),
      };
    }
    // T174 : bail perdu (tâche reprise par un autre worker, déjà dit au journal par le runner) → arrêt
    // tout de suite par `JobLeaseLostError` : le runner n'écrit plus rien, aucune capture n'est demandée
    // (une issue « en attente » ne serait de toute façon pas écrite, mais l'attente continuerait jusqu'à capturer).
    if (!(await run.extendLease())) throw new JobLeaseLostError(PUBLISH_LEASE_LOST);
  }

  if (!followOnly && !(await isJobClientActive(run))) {
    // T117 : désactivé pendant l'attente (sur place, ou depuis la lecture de la reprise) ;
    // la liste est dans Xibo et l'écran l'a téléchargée : seule la capture n'est pas prise.
    // T125 : bail perdu → `JobLeaseLostError` (la tâche est à un autre worker, qui décide).
    await clearWait(run);
    return stoppedClientInactive(run, { sent: "succeeded", downloaded: "succeeded", confirmed: "failed" });
  }
  // Étape 3 : capture plus récente que l'envoi.
  await run.setSteps(stepsOf({ sent: "succeeded", downloaded: "succeeded", confirmed: "running" }), "confirmed");
  await run.withLeaseHeartbeat(() => captureAndStore(deps, xibo, screen));
  return { status: "succeeded" };
}

/**
 * Passages successifs tant qu'une republication est demandée pendant l'envoi.
 * `wait` (T50) : envoi déjà fait, en attente de l'écran ; suivi sans rien
 * renvoyer, sauf si une nouvelle demande est arrivée depuis.
 */
async function publishRounds(c: Ctx, wait: DownloadWait | null): Promise<JobOutcome> {
  const { run } = c;
  for (let round = 0; round < MAX_ROUNDS; round += 1) {
    // Lu AVANT de lire la liste demandée : toute demande ultérieure le change.
    const counter = await publishRequestsCounter(run);
    const alreadySent = round === 0 && wait !== null && isDeepStrictEqual(counter, wait.requests);
    const outcome = alreadySent ? await followDownload(c, wait.since, false) : await publishOnce(c, counter);
    if (outcome.status !== "succeeded") return outcome;
    // Republication demandée pendant l'envoi : on renvoie le contenu le plus récent.
    if (!isDeepStrictEqual(await publishRequestsCounter(run), counter)) continue;
    // Le moteur ne déclare la réussite que si le compteur n'a toujours pas
    // bougé, dans la même écriture (une demande arrivée après cette
    // relecture remet la tâche « à faire » : rien n'est perdu).
    return {
      status: "succeeded",
      onlyIfPayload: { key: PUBLISH_REQUESTS_KEY, value: counter, requeueMessage: PUBLISH_REQUESTED_AGAIN },
    };
  }
  // Toujours redemandée : la tâche est reprise tout de suite (rien n'est perdu).
  return { status: "requeue", message: PUBLISH_REQUESTED_AGAIN };
}

export function createPublishHandler(options: VideoLoopOptions = {}): JobHandler {
  return {
    // Chaque élément cherche son widget avant d'en créer un : refaire la tâche
    // après un résultat incertain ne crée pas de doublon.
    verifyUncertain: async () => "retry",

    async run(run: JobRun) {
      const { job, access, data, deps } = run;
      const screenId = job.payload.screenId;
      if (typeof screenId !== "string" || screenId === "") {
        throw new JobRefusedError("Publication invalide\u00a0: écran non précisé.");
      }
      if (job.clientId === null) throw new JobRefusedError("Publication invalide\u00a0: aucun client.");
      // Relecture via la garde, limitée au client du job (payload non fiable).
      const screen = await data.screens.get(access, screenId);
      await assertScreenStillOwned(run, screen.id);
      if (screen.xiboPlaylistId === null || screen.xiboDisplayGroupId === null) {
        throw new JobRefusedError(PUBLISH_SCREEN_NOT_READY);
      }
      const wait = storedWait(run);
      if (wait && !(await isJobClientActive(run))) {
        // Ni nouvel envoi, ni capture ; ses écrans sont coupés par leurs propres tâches (T32).
        // T125 : bail perdu → `JobLeaseLostError` (la tâche est à un autre worker, qui décide).
        await clearWait(run);
        return stoppedClientInactive(run, { sent: "succeeded", downloaded: "failed" });
      }
      // T54 : même règle pour une publication passée par la file vidéo (l'arrêt des écrans a pu être fait pendant ce temps).
      // T58a : sauf si sa liste est déjà dans Xibo : elle attend l'écran comme toute autre publication.
      // T117 : seulement avant la fin du passage par la file vidéo (rien n'est encore écrit sur l'écran) ;
      // ensuite, un envoi a pu être fait : `publishOnce` relit la playlist en lecture seule.
      const videoPending = job.payload[PUBLISH_VIDEO_KEY] !== undefined && videoPassDone(run) === null;
      if (videoPending && !sentMark(job.payload) && !(await isJobClientActive(run))) {
        return stoppedClientInactive(run, { sent: "failed" });
      }
      // T118 : après ce contrôle (il lit la marque prise avec la tâche).
      // T125 : bail perdu → `JobLeaseLostError`, pas de passage avec la marque périmée encore posée.
      await clearStaleBuildMark(run);
      const xibo = guardXiboWrites(deps.xibo, () => assertScreenStillOwned(run, screen.id));
      // T184 : les attentes de visuel (version longue pas prête, média à ajouter en préparation)
      // sont revues tout de suite si une nouvelle demande est arrivée pendant le passage (compteur
      // lu au début). Les autres attentes (hors ligne, téléchargement, changement de file) gardent leur délai.
      const requests = job.payload[PUBLISH_REQUESTS_KEY];
      const c: Ctx = { run, screen, xibo, playlistId: screen.xiboPlaylistId, options, loopId: null, skipLoop: false, requestedBy: null };
      if (run.queue === "video") return videoPass(c);

      try {
        try {
          return await publishRounds(c, wait);
        } catch (error) {
          // T19a : version longue pas prête à temps → nouveau passage avec l'original.
          const notReady = await loopNotReady(c, error);
          if (notReady === null) throw error;
          if (notReady !== true) return recheckIfRequested(notReady, PUBLISH_REQUESTS_KEY, requests);
          c.skipLoop = true;
          return await publishRounds(c, null);
        }
      } catch (error) {
        if (error instanceof MediaConvertingError) {
          // T20 : un média à ajouter est en préparation dans Xibo : la publication attend. En général
          // rien n'a été écrit (vérification avant toute écriture) ; si Xibo refuse l'ajout lui-même
          // (étape d), des retraits ont pu être faits : le nouvel essai repart du diff, sans doublon.
          const outcome = await waitForMedia(run, error, {
            waiting: PUBLISH_WAITING_MEDIA,
            timeout: PUBLISH_MEDIA_PREPARING_TIMEOUT(error.mediaName ?? "?"),
          });
          await run.setSteps(stepsOf({ sent: "waiting" }), "sent");
          return recheckIfRequested(outcome, PUBLISH_REQUESTS_KEY, requests);
        }
        if (error instanceof ManualInterventionError) {
          await raiseAdminAlert(
            run,
            PUBLISH_ALERT,
            `Écran « ${screen.name} » (écran Xibo n° ${screen.xiboDisplayId})\u00a0: ${error.adminDetail}`,
          );
        }
        throw error;
      }
    },
  };
}

export const publishHandler: JobHandler = createPublishHandler();
