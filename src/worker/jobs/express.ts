// Tâche « sync_express » (T10a) : fait converger Xibo vers notre base, qui
// fait foi, pour UNE diffusion express. Une seule tâche active par diffusion
// (index jobs_express_active_idx) ; une demande arrivée pendant l'exécution
// (ex. annulation pendant le lancement) incrémente `syncRequests` et la tâche
// recommence avec l'état le plus récent (réussite conditionnelle du runner).
//
// Diffusion à lancer (en attente ou en cours, fin pas encore passée) :
//   1. contenu PLEIN ÉCRAN (T22, fullscreen-content.ts) : une playlist dédiée
//      `tevee-express-<id>` (le média seul) dans le dossier du client, et un
//      layout `type=playlist` du même nom, publié. Un ancien layout `type=media`
//      (avant T22, affiché en petit au centre) est retiré APRÈS que
//      l'événement a été basculé sur le nouveau layout (pas de coupure) ;
//   2. UN événement de type layout (campagne propre au layout), priorité 10,
//      `fromDt` = début, `toDt` = fin (heures murales de Paris, comme T09a),
//      sur les groupes d'écrans dédiés de tous les écrans ; enregistré dans
//      `xibo_event_id`, statut « en cours » ;
//   3. collectNow sur chaque groupe (un échec ne fait pas échouer la
//      diffusion : l'écran la prendra à sa prochaine connexion).
// Diffusion annulée ou finie : événement(s) retiré(s) (404 = déjà parti),
// collectNow, layout(s) puis playlist dédiée supprimés, `xibo_event_id`
// effacé, statut « terminée » si la fin est passée (une annulation reste
// « annulée »).
//
// IDEMPOTENT : la playlist est retrouvée par son nom exact dans le dossier du
// client, le layout par le rapport d'utilisation de la playlist (Xibo cache
// les layouts plein écran de GET /layout), l'événement par la campagne propre
// du layout (un événement créé dont la réponse s'est perdue est repris, pas
// recréé). Écritures en base : accès système, toujours limitées au client
// de la tâche. Lectures : via la garde, avec le contexte du job.
//
// Remplacement (T10b1b) : une diffusion plus récente du même client qui
// reprend des écrans les marque « repris » ; la tâche de l'ancienne met alors
// son événement à jour pour les écrans qui lui restent (ou le retire si elle
// est annulée « remplacée »), puis prévient aussi les écrans repris.
//
// T86 : après cette mise à jour, l'événement est relu ; s'il est prouvé que
// Xibo l'a ignorée, la tâche échoue avant de retirer l'ancien layout
// (`updateEvent`).
//
// Client désactivé (T32) : une diffusion encore à l'antenne est arrêtée puis
// retirée (jamais lancée), même si sa tâche était déjà en file.
//
// T133 : une diffusion reprise (en partie ou partout) reste sur les écrans
// repris tant que TOUTES les diffusions vivantes qui les lui ont repris
// (`replacedBy` du payload, reprises en chaîne comprises) sont encore « en
// attente », commencées, avec leur visuel en préparation dans Xibo, dans leur
// plafond (`replacementWaitLimitMs`) : la tâche rend la main (« en attente »,
// `waitForReplacement`) au lieu de la retirer. Une seule à l'antenne ou prête
// suffit à la retirer (T74). Réveillée dès que la tâche d'une d'elles finit
// (`wakeReplacedJobs`), ou qu'une d'elles est annulée ou reprise. Client
// désactivé, fin passée, arrêt demandé : retrait sans attendre. T135 : la
// liste est complétée au moment de la vérification par les diffusions qui ont
// repris celles-ci, de proche en proche (`expressReplacementChain`), et le
// réveil remonte la chaîne dans l'autre sens.
//
// Fin naturelle : `scheduleExpressCleanups` (appelée par la boucle du worker
// après chaque synchro) crée une tâche quand la fin d'une diffusion est passée.
//
// T19b1 (video-loop.ts) : visuel vidéo → la playlist dédiée contient la
// VERSION LONGUE de la vidéo (T19a) si elle existe déjà et est prête dans
// Xibo ; sinon l'original, tout de suite (une diffusion express n'attend
// jamais la version longue). S'il faut la fabriquer, la diffusion est d'abord
// lancée avec l'original, puis la tâche passe dans la file vidéo (T54,
// `EXPRESS_VIDEO_KEY`) qui la fabrique et l'envoie, puis revient dans la file
// générale : version longue déjà prête → la playlist bascule dessus ; sinon
// rien ne change (une diffusion suivante s'en servira). Une nouvelle demande
// (annulation, remplacement) pendant l'attente rend la tâche à la file
// générale aussitôt. Ménage des versions longues après chaque retrait.
// Mécanique commune avec les campagnes (T19b2) : video-loop-pass.ts.
import { and, count, desc, eq, inArray, sql } from "drizzle-orm";
import {
  AccessDeniedError,
  EXPRESS_AFTER_FAILURE_KEY,
  EXPRESS_AUTO_RETRY_KEY,
  EXPRESS_CANCEL_CLIENT_INACTIVE,
  EXPRESS_CANCEL_REPLACED,
  EXPRESS_EVENT_MAYBE_KEY,
  EXPRESS_REPLACED_BY_KEY,
  EXPRESS_SYNC_REQUESTS_KEY,
  expressJobOfBroadcast,
  hasActiveExpressJob,
  insertExpressJobUnlessActive,
  lastExpressJobFailed,
  expressReplacementChain,
  NotFoundError,
  wakeExpressJobsWaitingForChain,
  ValidationError,
  type ExpressBroadcast,
} from "@/server/auth";
import { translate } from "@/i18n";
import { auditLog, expressBroadcasts, jobs, type JobStep } from "@/server/db/schema";
import { EXPRESS_MESSAGES, EXPRESS_PRIORITY } from "@/server/express/rules";
import { parisWallCandidates, toParisInputValue } from "@/server/publish/period";
import {
  findClientFolder,
  findOrCreateClientFolder,
  formatXiboDate,
  isXiboRefusal,
  readDisplayGroupId,
  readXiboId,
  XIBO_EVENT_TYPE,
  XiboError,
  XiboNotFoundError,
  XiboUnavailableError,
  XiboUnexpectedResponseError,
  XiboValidationError,
  type XiboClient,
  type XiboLayout,
  type XiboLayoutUsage,
  type XiboScheduleEvent,
  type XiboScheduleInput,
} from "@/server/xibo";
import type { WorkerConfig } from "../config";
import type { WorkerDeps } from "../deps";
import { logError, logNamedError } from "../log-text";
import {
  createdLayoutIds,
  ensureFullscreenContent,
  exactly,
  findDedicatedPlaylists,
  findLegacyLayouts,
  ignoreNotFound,
  layoutsOfPlaylist,
  legacyName,
  named,
  rememberCreatedLayout,
  type Ownership,
} from "./fullscreen-content";
import { isJobClientActive } from "./client-active";
import { MediaConvertingError, readMediaState, waitForMedia } from "./media-ready";
import { EXPRESS_VIDEO_KEY } from "./queues";
import { JobLeaseLostError, JobRefusedError, JobRetryableError, type JobHandler, type JobOutcome, type JobRun } from "./runner";
import { ignoredTeamText, KEPT_OLD_CONTENT, KEPT_OLD_SCREENS } from "./schedule-check";
import type { VideoLoopOptions } from "./video-loop";
import {
  buildLoopPass,
  chooseLoop,
  cleanLoopsQuietly,
  clearLoopMark,
  isLoopVideoPass,
  readLoopMark,
  sameLoopRequests,
  toLoopQueue,
  withLoopFallback,
  type LoopPassMark,
} from "./video-loop-pass";

export { EXPRESS_MESSAGES };

/** Nom stable de la playlist et du layout d'une diffusion (retrouvés après une interruption). */
export function expressLayoutName(broadcastId: string): string {
  return `tevee-express-${broadcastId}`;
}

/**
 * Dates envoyées à Xibo (heure murale de Paris, `syncTimezone` = false comme
 * T09a). Début : si son heure murale existe deux fois (dernier dimanche
 * d'octobre, 02:00–02:59), on envoie deux heures plus tôt : Xibo pourrait
 * choisir la seconde occurrence et retarder le début d'une heure ; un début
 * dans le passé est sans effet. Fin : envoyée telle quelle (si Xibo choisit
 * l'autre occurrence, le retrait par le worker à la fin réelle corrige un
 * dépassement ; une fin plus tôt d'une heure reste possible — à vérifier).
 */
export function expressXiboWindow(startsAt: Date, endsAt: Date): { fromDt: string; toDt: string } {
  const ambiguous = (parisWallCandidates(toParisInputValue(startsAt))?.length ?? 1) > 1;
  const from = ambiguous ? new Date(startsAt.getTime() - 2 * 3_600_000) : startsAt;
  return { fromDt: formatXiboDate(from), toDt: formatXiboDate(endsAt) };
}

const lowest = <T>(items: T[], id: (item: T) => number): T | undefined => [...items].sort((a, b) => id(a) - id(b))[0];

interface Ctx {
  run: JobRun;
  xibo: XiboClient;
  broadcast: ExpressBroadcast;
  clientId: string;
  /** T19b1 : outils et limites de la version longue (réduits dans les tests). */
  options: VideoLoopOptions;
}

const broadcastOfJob = (c: Ctx) =>
  and(eq(expressBroadcasts.id, c.broadcast.id), eq(expressBroadcasts.clientId, c.clientId));

/** Enregistre l'événement Xibo (et passe « en attente » → « en cours »). */
async function recordEvent(c: Ctx, xiboEventId: number): Promise<void> {
  const rows = await c.run.deps.db
    .update(expressBroadcasts)
    .set({
      xiboEventId,
      status: sql`CASE WHEN ${expressBroadcasts.status} = 'pending' THEN 'active'::express_status ELSE ${expressBroadcasts.status} END`,
    })
    .where(broadcastOfJob(c))
    .returning();
  if (rows.length === 0) throw new JobRefusedError("La diffusion n'existe plus.");
  c.broadcast = rows[0]!;
}

/** Diffusion retirée de Xibo : événement oublié, « terminée » si la fin est passée. */
async function recordRemoved(c: Ctx, now: Date): Promise<void> {
  await c.run.deps.db
    .update(expressBroadcasts)
    .set({
      xiboEventId: null,
      status: sql`CASE WHEN ${expressBroadcasts.status} IN ('pending', 'active') AND ${expressBroadcasts.endsAt} <= ${now.toISOString()}::timestamptz THEN 'ended'::express_status ELSE ${expressBroadcasts.status} END`,
    })
    .where(broadcastOfJob(c));
}

/** T20 : messages du visuel en cours de préparation dans Xibo. */
const MEDIA_READY_MESSAGES = {
  tooLarge: EXPRESS_MESSAGES.mediaTooLarge,
  waiting: EXPRESS_MESSAGES.mediaPreparing,
  timeout: EXPRESS_MESSAGES.mediaPreparingTimeout,
} as const;

const warnOf = (c: Ctx) => (message: string) => c.run.deps.logger.warn(`Tâche ${c.run.job.id} (sync_express)\u00a0: ${message}`);

/** Ce qui fait qu'un layout est à cette diffusion (nom, dossier du client, ou créé par cette tâche). */
const ownershipOf = (c: Ctx, folderId: number): Ownership => ({
  folderId,
  matches: named(expressLayoutName(c.broadcast.id)),
  exact: exactly(expressLayoutName(c.broadcast.id)),
  createdIds: createdLayoutIds(c.run),
  warn: warnOf(c),
});

/**
 * Objets Xibo de la diffusion : ses playlists dédiées (nom exact, dossier du
 * client), les layouts À ELLE qui les diffusent, et les anciens layouts
 * `type=media` du même nom (avant T22), jamais l'un des précédents.
 */
async function xiboObjects(c: Ctx, folderId: number | null, xiboMediaId: number | null) {
  const name = expressLayoutName(c.broadcast.id);
  const { playlists, layouts } =
    folderId === null ? { playlists: [], layouts: [] } : await dedicatedObjects(c.xibo, folderId, name, ownershipOf(c, folderId));
  const legacy = await findLegacyLayouts(c.xibo, {
    name,
    folderId,
    xiboMediaId,
    exclude: new Set(layouts.map((l) => l.layoutId)),
    excludeCampaignIds: new Set(layouts.flatMap((l) => (l.campaignId === undefined ? [] : [l.campaignId]))),
    warn: warnOf(c),
  });
  return { playlists, layouts, legacy };
}

/**
 * Playlists dédiées de la diffusion (nom stable `name`, dossier `folderId` du
 * client) et layouts à nous qui les diffusent (`ownership`). Commun au retrait
 * (`xiboObjects`) et à la préparation d'un écran (`expressCampaignIds`, T94).
 * Lectures seules.
 */
async function dedicatedObjects(xibo: XiboClient, folderId: number, name: string, ownership: Ownership) {
  const playlists = await findDedicatedPlaylists(xibo, folderId, name, (n) => n === name);
  const layouts: XiboLayoutUsage[] = [];
  for (const p of playlists) layouts.push(...(await layoutsOfPlaylist(xibo, p.playlistId, ownership)));
  return { playlists, layouts };
}

/**
 * T92 : campagnes propres des layouts plein écran de la diffusion
 * `broadcastId` (playlist dédiée au nom stable dans le dossier `folderId` du
 * client, layouts à nous qui la diffusent : mêmes règles que `xiboObjects`).
 * Pour la préparation d'un écran : un passage resté dans Xibo sur l'une
 * d'elles est à cette diffusion. Lectures seules.
 */
export async function expressCampaignIds(
  xibo: XiboClient,
  folderId: number,
  broadcastId: string,
  warn: (message: string) => void,
): Promise<number[]> {
  const name = expressLayoutName(broadcastId);
  const ownership: Ownership = { folderId, matches: named(name), exact: exactly(name), warn };
  const { layouts } = await dedicatedObjects(xibo, folderId, name, ownership);
  return layouts.flatMap((l) => (l.campaignId === undefined ? [] : [l.campaignId]));
}

/**
 * T22 : playlist dédiée + layout plein écran `type=playlist` (voir
 * fullscreen-content.ts). Un ancien layout `type=media` qui porte encore le
 * nom stable est d'abord renommé `…-ancien-<id>` (Xibo refuse sans doute deux
 * layouts du même nom) ; il est retiré après la bascule de l'événement.
 */
async function ensureLayout(
  c: Ctx,
  xiboMediaId: number,
  /** T19b1 : média d'origine (les anciens layouts `type=media` le montrent) ; défaut : `xiboMediaId`. */
  originalXiboMediaId: number = xiboMediaId,
): Promise<{ layout: XiboLayout; legacy: XiboLayoutUsage[] }> {
  const folder = await findOrCreateClientFolder(c.xibo, c.clientId);
  const name = expressLayoutName(c.broadcast.id);
  const { legacy } = await xiboObjects(c, folder.id, originalXiboMediaId);
  for (const old of legacy) {
    if (old.layout !== name) continue;
    try {
      await c.xibo.editLayout(old.layoutId, { name: legacyName(name, old.layoutId), folderId: folder.id });
    } catch (error) {
      if (!(error instanceof XiboNotFoundError || error instanceof XiboValidationError)) throw error;
      warnOf(c)(`ancien layout n° ${old.layoutId} non renommé (${logError(error)}).`);
    }
  }
  const { layout } = await ensureFullscreenContent(c.xibo, {
    folderId: folder.id,
    name,
    xiboMediaId,
    messages: MEDIA_READY_MESSAGES,
    createdIds: createdLayoutIds(c.run),
    onLayoutCreated: (layoutId) => rememberCreatedLayout(c.run, layoutId),
    warn: warnOf(c),
  });
  return { layout, legacy };
}

/**
 * Supprime les événements de la campagne propre d'un layout (si on la
 * connaît). `protect` : jamais l'événement enregistré de la diffusion ni un
 * événement qui vise la campagne du layout courant.
 */
async function removeEventsOfLayout(
  c: Ctx,
  layout: XiboLayoutUsage,
  protect?: { eventId: number | null; campaignId: number },
): Promise<boolean> {
  if (layout.campaignId === undefined) return false;
  if (protect && layout.campaignId === protect.campaignId) return false;
  let removed = false;
  for (const e of await eventsOfLayout(c, layout.campaignId)) {
    if (protect && (e.eventId === protect.eventId || e.campaignId === protect.campaignId)) continue;
    await ignoreNotFound(() => c.xibo.deleteScheduleEvent(e.eventId));
    removed = true;
  }
  return removed;
}

/**
 * T22 : anciens layouts `type=media` de la diffusion : retirés une fois
 * l'événement basculé sur le nouveau layout plein écran `current` (la
 * diffusion en cours ne s'arrête pas). Jamais `current`, ni un layout de sa
 * campagne, ni l'événement enregistré.
 */
async function removeLegacyLayouts(c: Ctx, legacy: XiboLayoutUsage[], current: XiboLayout): Promise<void> {
  const protect = { eventId: c.broadcast.xiboEventId, campaignId: current.campaignId };
  for (const layout of legacy) {
    if (layout.layoutId === current.layoutId || layout.campaignId === current.campaignId) continue;
    await removeEventsOfLayout(c, layout, protect);
    await ignoreNotFound(() => c.xibo.deleteLayout(layout.layoutId));
  }
}

/**
 * Événements de type layout qui visent la campagne propre au layout de la
 * diffusion. T23 : Xibo peut ignorer des filtres de `GET /schedule` (il ignore
 * `eventId`) et renvoyer tous les événements du CMS : campagne ET type sont
 * revérifiés ici, avant toute reprise, modification ou suppression.
 */
async function eventsOfLayout(c: Ctx, layoutCampaignId: number) {
  return (await c.xibo.listScheduleEvents({ campaignId: layoutCampaignId, eventTypeId: XIBO_EVENT_TYPE.layout })).filter(
    (e) => Number(e.campaignId) === layoutCampaignId && Number(e.eventTypeId) === XIBO_EVENT_TYPE.layout,
  );
}

/**
 * T72 : note (avant la demande) que le passage existe peut-être. Lue par
 * l'affichage (« passe peut-être ») et, depuis T94, par la préparation d'écran
 * (`prepare-screen.ts`, `expressEventMaybeLeft`) : seules les diffusions qui la
 * portent sont reconnues comme ayant pu laisser un passage dans Xibo.
 */
async function noteEventMaybe(c: Ctx): Promise<void> {
  // T174 : sous bail ; bail perdu → `JobLeaseLostError` (rien n'est écrit).
  await c.run.writePayloadKey(EXPRESS_EVENT_MAYBE_KEY, true);
}

/** T72 : retire la marque (Xibo a refusé la création : rien n'a été créé par cette demande). */
async function forgetEventMaybe(c: Ctx): Promise<void> {
  // T174 : sous bail ; bail perdu → `JobLeaseLostError` (la marque reste, rien n'est écrit).
  await c.run.writePayloadKey(EXPRESS_EVENT_MAYBE_KEY, undefined);
}

/**
 * T86 : ce que l'événement a pu viser avant et ne doit plus viser : groupes
 * des écrans repris, campagnes propres des anciens layouts (T22). Rien d'autre
 * ne change dans une diffusion lancée (début, fin et priorité sont fixes).
 */
interface OldTargets {
  groupIds: number[];
  campaignIds: number[];
}

/** Lignes de cet événement (T23 : refiltrées ici) ; `[]` si absent ou lecture en panne : on ne conclut pas. */
async function rowsOfEvent(c: Ctx, eventId: number, groupIds: number[]): Promise<XiboScheduleEvent[]> {
  try {
    const rows = await c.xibo.listScheduleEvents({ displayGroupIds: groupIds, eventTypeId: XIBO_EVENT_TYPE.layout });
    return rows.filter((e) => readXiboId(e.eventId) === eventId && readXiboId(e.eventTypeId) === XIBO_EVENT_TYPE.layout);
  } catch (error) {
    warnOf(c)(`événement Xibo n° ${eventId}\u00a0: modification non vérifiée (planning illisible\u00a0: ${logError(error)}).`);
    return [];
  }
}

/** Ancienne cible encore visée : texte du journal, et texte de l'alerte de l'équipe Tevee (T87a). */
interface KeptTarget {
  log: string;
  team: string;
}

/** Anciennes cibles encore visées d'après ces lignes. */
function oldTargetsIn(rows: XiboScheduleEvent[], old: OldTargets): KeptTarget[] {
  const groups = new Set(rows.flatMap((e) => (Array.isArray(e.displayGroups) ? (e.displayGroups as unknown[]).map(readDisplayGroupId) : [])));
  return [
    ...old.groupIds.filter((id) => groups.has(id)).map((id) => ({ log: `groupe d'écrans ${id}`, team: KEPT_OLD_SCREENS })),
    ...old.campaignIds
      .filter((id) => rows.length > 0 && rows.every((e) => readXiboId(e.campaignId) === id))
      .map((id) => ({ log: `campagne Xibo n° ${id}`, team: KEPT_OLD_CONTENT })),
  ];
}

/**
 * T86 : modifie l'événement et vérifie que Xibo ne l'a pas ignoré (il répond
 * `[]` sans rien prouver). Preuve : une ancienne cible visée avant, encore
 * visée après, et toujours après une courte attente (réponse en cache) →
 * erreur, la tâche réessaie puis finit en échec avec son alerte. Rien à
 * changer → aucune lecture. Absent, illisible ou en panne → on ne conclut pas.
 */
async function updateEvent(c: Ctx, eventId: number, input: XiboScheduleInput, old: OldTargets): Promise<void> {
  const nothingOld = old.groupIds.length + old.campaignIds.length === 0;
  const groupIds = [...new Set([...input.displayGroupIds, ...old.groupIds])];
  const before = nothingOld ? [] : oldTargetsIn(await rowsOfEvent(c, eventId, groupIds), old);
  await c.xibo.updateScheduleEvent(eventId, input);
  if (before.length === 0) return;
  const kept = async () =>
    oldTargetsIn(await rowsOfEvent(c, eventId, groupIds), old).filter((target) => before.some((b) => b.log === target.log));
  if ((await kept()).length === 0) return;
  await c.run.deps.sleep(c.run.deps.config.scheduleRecheckMs);
  const proof = await kept();
  if (proof.length === 0) return;
  throw new XiboUnexpectedResponseError(`Xibo a ignoré la modification de l'événement n° ${eventId}, toujours sur\u00a0: ${proof.map((p) => p.log).join(", ")}.`, {
    operation: "PUT /schedule/{eventId}",
    teamDetail: ignoredTeamText(proof.map((p) => p.team)),
  });
}

async function ensureEvent(c: Ctx, layout: XiboLayout, displayGroupIds: number[], old: OldTargets): Promise<number> {
  const input: XiboScheduleInput = {
    eventTypeId: XIBO_EVENT_TYPE.layout,
    campaignId: layout.campaignId,
    displayGroupIds,
    isPriority: EXPRESS_PRIORITY,
    displayOrder: 0,
    syncTimezone: false,
    ...expressXiboWindow(c.broadcast.startsAt, c.broadcast.endsAt),
  };
  const recorded = c.broadcast.xiboEventId;
  if (recorded !== null) {
    try {
      await updateEvent(c, recorded, input, old);
      return recorded;
    } catch (error) {
      // Supprimé à la main dans Xibo : recréé ci-dessous.
      if (!(error instanceof XiboNotFoundError)) throw error;
    }
  }
  // Événement créé dont la réponse s'est perdue : on le reprend (pas de doublon).
  const existing = (await eventsOfLayout(c, layout.campaignId)).filter((e) => e.eventId !== recorded);
  const lost = lowest(existing, (e) => e.eventId);
  if (lost) {
    await recordEvent(c, lost.eventId);
    await updateEvent(c, lost.eventId, input, old);
    for (const extra of existing) {
      if (extra.eventId !== lost.eventId) await ignoreNotFound(() => c.xibo.deleteScheduleEvent(extra.eventId));
    }
    return lost.eventId;
  }
  // T95 : marque déjà posée par un essai précédent de cette tâche (panne, réponse perdue) : le passage
  // demandé alors existe peut-être, même si Xibo ne le montre pas ci-dessus. Un refus de CETTE demande
  // ne prouve rien pour celui-là : la marque reste.
  const notedBefore = c.run.job.payload[EXPRESS_EVENT_MAYBE_KEY] === true;
  // T174 : note écrite AVANT la création : bail perdu → `JobLeaseLostError`, pas de création.
  await noteEventMaybe(c);
  let created;
  try {
    created = await c.xibo.createScheduleEvent(input);
  } catch (error) {
    // Refusé par Xibo : rien n'a été créé par cette demande. Panne ou réponse perdue : la note reste.
    // T174 : bail perdu ici → `JobLeaseLostError` à la place du refus (non définitive, `isFinal`) ; plus d'appel Xibo.
    if (isXiboRefusal(error) && !notedBefore) await forgetEventMaybe(c);
    throw error;
  }
  await recordEvent(c, created.eventId);
  return created.eventId;
}

/** collectNow sur chaque groupe : un échec est journalisé, jamais bloquant. */
async function collectNow(c: Ctx, displayGroupIds: number[]): Promise<void> {
  for (const id of displayGroupIds) {
    try {
      await c.xibo.collectNow(id);
    } catch (error) {
      c.run.deps.logger.warn(
        `Tâche ${c.run.job.id} (sync_express)\u00a0: collectNow impossible sur le groupe ${id} (${logError(error)})\u00a0; l'écran prendra la diffusion à sa prochaine connexion.`,
      );
    }
  }
}

async function targets(c: Ctx, screenIds: string[]) {
  const { data, access } = c.run;
  // T112 : visuel supprimé (seulement après la fin et le retrait) : jamais relancée.
  if (c.broadcast.mediaId === null) throw new JobRefusedError(EXPRESS_MESSAGES.mediaNotReady);
  const m = await data.media.get(access, c.broadcast.mediaId);
  if (m.clientId !== c.clientId || m.xiboMediaId === null || m.deletingAt !== null) {
    throw new JobRefusedError(EXPRESS_MESSAGES.mediaNotReady);
  }
  const displayGroupIds: number[] = [];
  for (const screenId of screenIds) {
    const screen = await data.screens.get(access, screenId);
    if (screen.clientId !== c.clientId || screen.xiboDisplayGroupId === null) {
      throw new JobRefusedError(EXPRESS_MESSAGES.screenNotReady);
    }
    displayGroupIds.push(screen.xiboDisplayGroupId);
  }
  if (displayGroupIds.length === 0) throw new JobRefusedError(EXPRESS_MESSAGES.screenNotReady);
  return { xiboMediaId: m.xiboMediaId, displayGroupIds, media: m };
}

/** T19b1 : message de la tâche entre les deux files (jamais montré : la diffusion est déjà « en cours »). */
export const EXPRESS_PREPARING_LOOP = "Diffusion lancée\u00a0; version longue de la vidéo en préparation.";

/** T19b1 : contenu plein écran avec la version longue `loop` si elle est donnée (repli sur l'original : video-loop-pass.ts). */
async function ensureContent(c: Ctx, original: number, loop: number | null) {
  return withLoopFallback(original, loop, (xiboMediaId) => ensureLayout(c, xiboMediaId, original), warnOf(c));
}

/**
 * T19b1 : passage dans la file vidéo (diffusion déjà lancée avec l'original) :
 * fabrique et envoie la version longue (`buildLoopPass`), sans rien changer à
 * la diffusion, puis rend la tâche à la file générale. Diffusion plus à
 * l'antenne, client désactivé, visuel supprimé : rien n'est fabriqué.
 */
async function videoPass(c: Ctx, mark: LoopPassMark | null, now: Date): Promise<JobOutcome> {
  const { run } = c;
  const mediaId = c.broadcast.mediaId;
  // T112 : visuel supprimé : rien à fabriquer.
  if (mediaId !== null) {
    await buildLoopPass(
      run,
      c.xibo,
      mediaId,
      async () => {
        if (!isLive(c.broadcast, now) || !(await isJobClientActive(run))) return null;
        const m = await run.data.media.get(run.access, mediaId);
        return m.clientId === c.clientId && m.xiboMediaId !== null && m.deletingAt === null ? m : null;
      },
      c.options,
      warnOf(c),
      "la diffusion garde le fichier d'origine",
    );
  }
  // Demandes de la marque « à fabriquer » (jamais le compteur actuel) : une
  // demande arrivée pendant la fabrication est appliquée par la file générale.
  return toLoopQueue(EXPRESS_VIDEO_KEY, EXPRESS_PREPARING_LOOP, {
    step: "done",
    mediaId: mediaId ?? "",
    requests: mark?.requests ?? null,
  });
}

/** Média Xibo de la diffusion (pour retrouver un ancien layout `type=media`), s'il existe encore. */
async function mediaForCleanup(c: Ctx): Promise<number | null> {
  if (c.broadcast.mediaId === null) return null; // T112 : visuel supprimé.
  try {
    const m = await c.run.data.media.get(c.run.access, c.broadcast.mediaId);
    return m.clientId === c.clientId ? m.xiboMediaId : null;
  } catch (error) {
    if (!(error instanceof NotFoundError)) throw error;
    return null;
  }
}

async function displayGroupsForCleanup(c: Ctx, screenIds: string[]): Promise<number[]> {
  const ids: number[] = [];
  for (const screenId of screenIds) {
    try {
      const screen = await c.run.data.screens.get(c.run.access, screenId);
      if (screen.clientId === c.clientId && screen.xiboDisplayGroupId !== null) ids.push(screen.xiboDisplayGroupId);
    } catch (error) {
      if (!(error instanceof NotFoundError)) throw error;
    }
  }
  return ids;
}

/**
 * T32 : arrêt par le worker d'une diffusion d'un client désactivé (créée
 * pendant la désactivation : la transaction ne l'a pas vue). Même trace au
 * journal d'audit que l'arrêt fait dans la transaction (`express.cancel`,
 * raison `client_inactive`), dans la même écriture que le statut. Le journal
 * exige un auteur réel (clé étrangère vers `users`) : c'est l'admin qui a
 * désactivé le client (dernière ligne `client.update` « désactivé »), avec
 * `stoppedBy: "worker"`. Sans cette ligne (désactivation hors de l'interface),
 * pas d'entrée d'audit : le journal du worker le note.
 */
async function stopForInactiveClient(c: Ctx, broadcast: ExpressBroadcast): Promise<ExpressBroadcast | undefined> {
  return c.run.deps.db.transaction(async (tx) => {
    const [stopped] = await tx
      .update(expressBroadcasts)
      .set({ status: "cancelled" })
      .where(and(broadcastOfJob(c), inArray(expressBroadcasts.status, ["pending", "active"])))
      .returning();
    if (!stopped) return undefined;
    const [deactivation] = await tx
      .select({ actorUserId: auditLog.actorUserId })
      .from(auditLog)
      .where(
        and(
          eq(auditLog.clientId, c.clientId),
          eq(auditLog.action, "client.update"),
          sql`${auditLog.details} ->> 'active' = 'false'`,
        ),
      )
      .orderBy(desc(auditLog.createdAt), desc(auditLog.id))
      .limit(1);
    if (!deactivation) {
      warnOf(c)(`diffusion ${broadcast.id} arrêtée (client désactivé)\u00a0: pas d'auteur de la désactivation, pas d'entrée d'audit.`);
      return stopped;
    }
    await tx.insert(auditLog).values({
      actorUserId: deactivation.actorUserId,
      clientId: c.clientId,
      action: "express.cancel",
      targetType: "express_broadcast",
      targetId: broadcast.id,
      details: { previousStatus: broadcast.status, reason: EXPRESS_CANCEL_CLIENT_INACTIVE, stoppedBy: "worker" },
    });
    return stopped;
  });
}

const isLive = (b: ExpressBroadcast, now: Date) =>
  (b.status === "pending" || b.status === "active") && b.endsAt.getTime() > now.getTime();

/**
 * T133 : marge ajoutée à l'attente du visuel (`mediaConversionWaitMs`) pour
 * le plafond d'attente d'une diffusion reprise : la tâche de la nouvelle peut
 * commencer un peu après son début (file occupée, nouvel essai).
 */
export const EXPRESS_REPLACEMENT_MARGIN_MS = 5 * 60_000;

/** T133 : au-delà de ce délai après le début de la nouvelle diffusion, l'ancienne n'attend plus (20 min par défaut). */
export function replacementWaitLimitMs(config: Pick<WorkerConfig, "mediaConversionWaitMs">): number {
  return config.mediaConversionWaitMs + EXPRESS_REPLACEMENT_MARGIN_MS;
}

/** T133 : étape montrée pendant l'attente (texte français, comme les autres étapes). */
export const EXPRESS_REPLACEMENT_STEP = translate("fr", "expressSync.waitingReplacementStep");

/** T133 : diffusions qui ont repris des écrans à celle de la tâche (payload, non fiable : relues via la garde). */
function replacedByOf(run: JobRun): string[] {
  const stored = run.job.payload[EXPRESS_REPLACED_BY_KEY];
  return Array.isArray(stored) ? [...new Set(stored.filter((id): id is string => typeof id === "string"))] : [];
}

/**
 * T133 : la diffusion de la tâche doit-elle rester sur les écrans repris ?
 * Seulement si elle est à l'écran (événement enregistré), fin pas passée,
 * client actif, et que TOUTES les diffusions vivantes (commencées, pas
 * finies, en attente ou en cours) de `replacedBy` et, de proche en proche
 * (T135, `expressReplacementChain`), de celles qui les ont reprises (relues
 * via la garde : du client de la tâche seulement) sont encore « en
 * attente », dans leur plafond, avec leur visuel en préparation dans Xibo.
 * Une seule déjà à l'antenne, ou
 * prête à démarrer, suffit à retirer l'ancienne tout de suite (règle T74 :
 * jamais deux diffusions en alternance sur son écran). Renvoie le délai avant
 * la prochaine vérification, ou `null` (retrait sans attendre).
 */
async function replacementWait(c: Ctx, now: Date): Promise<number | null> {
  const direct = replacedByOf(c.run).filter((id) => id !== c.broadcast.id);
  if (direct.length === 0 || c.broadcast.xiboEventId === null) return null;
  const t = now.getTime();
  if (c.broadcast.endsAt.getTime() <= t || !(await isJobClientActive(c.run))) return null;
  // T135 : plus, de proche en proche, les diffusions qui ont repris celles-ci (lues au moment de la
  // vérification : une reprise faite pendant le passage de cette tâche, qui ne l'a pas modifiée, est vue).
  const ids = await expressReplacementChain(c.run.deps.db, c.clientId, c.broadcast.id, direct);
  const limit = replacementWaitLimitMs(c.run.deps.config);
  let next = Math.min(c.run.deps.config.waitingRecheckMs, c.broadcast.endsAt.getTime() - t);
  let waiting = false;
  for (const id of ids) {
    let fresh: ExpressBroadcast;
    try {
      fresh = await c.run.data.expressBroadcasts.get(c.run.access, id);
    } catch (error) {
      if (error instanceof NotFoundError) continue; // Supprimée, ou d'un autre client : jamais attendue.
      throw error;
    }
    const started = fresh.startsAt.getTime();
    const live =
      fresh.clientId === c.clientId &&
      (fresh.status === "pending" || fresh.status === "active") &&
      started <= t &&
      fresh.endsAt.getTime() > t;
    if (!live) continue; // Annulée, en échec, finie, pas commencée : rien à attendre pour elle.
    const awaited = fresh.status === "pending" && t < started + limit && (await visualPreparing(c, fresh));
    // À l'antenne, prête, ou plafond passé : l'ancienne laisse la place tout de suite.
    if (!awaited) return null;
    waiting = true;
    next = Math.min(next, started + limit - t, fresh.endsAt.getTime() - t);
  }
  return waiting ? Math.max(1, next) : null;
}

/**
 * T133 : le visuel de la nouvelle diffusion est-il encore en préparation dans
 * Xibo ? Sinon elle passe dans quelques secondes : l'ancienne est retirée
 * d'abord, comme avant (T74, jamais les deux en alternance). Visuel du client
 * de la tâche seulement (relu via la garde) ; lecture de Xibo en panne : pas
 * d'attente (retrait comme avant T133).
 */
async function visualPreparing(c: Ctx, fresh: ExpressBroadcast): Promise<boolean> {
  if (fresh.mediaId === null) return false;
  let xiboMediaId: number | null;
  try {
    const m = await c.run.data.media.get(c.run.access, fresh.mediaId);
    xiboMediaId = m.clientId === c.clientId ? m.xiboMediaId : null;
  } catch (error) {
    if (error instanceof NotFoundError) return false;
    throw error;
  }
  if (xiboMediaId === null) return false;
  try {
    return (await readMediaState(c.xibo, xiboMediaId)) === "converting";
  } catch (error) {
    if (!(error instanceof XiboError)) throw error;
    warnOf(c)(`visuel de la diffusion ${fresh.id} illisible (${logError(error)})\u00a0: retrait sans attendre.`);
    return false;
  }
}

/**
 * T133 : attente de la nouvelle diffusion, sans bloquer la file (« en
 * attente », revérifiée plus tard ou réveillée par `wakeReplacedJobs`).
 * Diffusion partiellement reprise (encore à l'antenne) : seulement si des
 * écrans lui ont été repris ; reprise partout : seulement si elle a été
 * annulée parce que remplacée. `null` : la tâche continue.
 */
async function waitForReplacement(
  c: Ctx,
  screenIds: string[],
  allScreenIds: string[],
  now: Date,
): Promise<JobOutcome | null> {
  const b = c.broadcast;
  const live = isLive(b, now);
  const applies = live
    ? allScreenIds.some((id) => !screenIds.includes(id))
    : b.status === "cancelled" && b.cancelReason === EXPRESS_CANCEL_REPLACED;
  if (!applies) return null;
  const retryInMs = await replacementWait(c, now);
  if (retryInMs === null) return null;
  const steps: JobStep[] = live
    ? [
        { key: "replacement", label: EXPRESS_REPLACEMENT_STEP, status: "waiting" },
        { key: "event", label: "Diffusion programmée sur les écrans", status: "pending" },
        { key: "collect", label: "Écrans prévenus", status: "pending" },
      ]
    : [
        { key: "replacement", label: EXPRESS_REPLACEMENT_STEP, status: "waiting" },
        { key: "remove", label: "Diffusion retirée des écrans", status: "pending" },
      ];
  await c.run.setSteps(steps, "replacement");
  c.run.deps.logger.info(
    `Tâche ${c.run.job.id} (sync_express)\u00a0: diffusion ${b.id} gardée sur les écrans repris jusqu'au démarrage de la nouvelle\u00a0; nouvel essai prévu.`,
  );
  return { status: "waiting", message: EXPRESS_MESSAGES.waitingReplacement, retryInMs };
}

/**
 * T133 : la tâche de cette diffusion a fini (à l'antenne, retirée, en échec) :
 * les tâches du même client qui attendent qu'elle démarre sont reprises tout
 * de suite (`run_after` effacé), pas au prochain délai. Elles revérifient
 * elles-mêmes l'état de la diffusion. T135 : aussi celles qui attendent une
 * diffusion reprise par celle-ci, de proche en proche (tâche de A en plein
 * passage quand C a repris B : elle ne connaît que B).
 */
async function wakeReplacedJobs(run: JobRun): Promise<void> {
  const broadcastId = run.job.payload.broadcastId;
  if (typeof broadcastId !== "string" || !run.job.clientId) return;
  // Jamais bloquant : ne masque pas l'erreur d'origine, ne fait pas réessayer une tâche réussie
  // (l'ancienne revérifie de toute façon au prochain délai).
  try {
    await wakeExpressJobsWaitingForChain(run.deps.db, run.job.clientId, broadcastId);
  } catch (error) {
    run.deps.logger.warn(`Tâche ${run.job.id} (sync_express)\u00a0: diffusions qui attendaient celle-ci non réveillées (${logNamedError(error)}).`);
  }
}

async function sync(run: JobRun, options: VideoLoopOptions): Promise<JobOutcome> {
  const { job, deps } = run;
  const broadcastId = job.payload.broadcastId;
  if (typeof broadcastId !== "string" || broadcastId === "" || !job.clientId) {
    throw new JobRefusedError("Diffusion express invalide\u00a0: diffusion non précisée.");
  }
  const requests = job.payload[EXPRESS_SYNC_REQUESTS_KEY];
  const succeeded: JobOutcome = {
    status: "succeeded",
    onlyIfPayload: { key: EXPRESS_SYNC_REQUESTS_KEY, value: requests, requeueMessage: EXPRESS_MESSAGES.requestedAgain },
  };

  let broadcast: ExpressBroadcast;
  let screenIds: string[];
  let allScreenIds: string[];
  try {
    broadcast = await run.data.expressBroadcasts.get(run.access, broadcastId);
    // Écrans encore visés, et tous les écrans (y compris repris par une diffusion plus récente).
    screenIds = await run.data.expressBroadcasts.listScreens(run.access, broadcastId);
    allScreenIds = await run.data.expressBroadcasts.listScreens(run.access, broadcastId, { includeReleased: true });
  } catch (error) {
    // Diffusion d'un autre client (payload non fiable) ou supprimée : rien à faire.
    if (error instanceof NotFoundError) return { status: "succeeded" };
    throw error;
  }
  const c: Ctx = { run, xibo: deps.xibo, broadcast, clientId: job.clientId, options };
  const now = deps.now();

  // T19b1 : passage dans la file vidéo (sans files, dans les tests : marque « à fabriquer » à jour).
  const mark = readLoopMark(run, EXPRESS_VIDEO_KEY);
  if (isLoopVideoPass(run, mark, requests)) return videoPass(c, mark, now);
  // T167 : bail perdu → `JobLeaseLostError`, rien d'autre n'est fait (la marque de l'autre worker reste).
  if (mark?.step === "build") await clearLoopMark(run, EXPRESS_VIDEO_KEY);

  // T32 : client désactivé → une diffusion encore à l'antenne est arrêtée
  // (elle ne reviendra pas à la réactivation), puis retirée ci-dessous.
  if (isLive(broadcast, now) && !(await isJobClientActive(run))) {
    const stopped = await stopForInactiveClient(c, broadcast);
    // Rien de modifié : son statut a déjà changé (plus à l'antenne) ; retirée quand même.
    c.broadcast = broadcast = stopped ?? { ...broadcast, status: "cancelled" };
    warnOf(c)(`client désactivé\u00a0: diffusion ${broadcast.id} arrêtée et retirée des écrans.`);
  }

  // T133 : écrans repris par une diffusion pas encore à l'antenne : l'ancienne y reste en attendant.
  const replacing = await waitForReplacement(c, screenIds, allScreenIds, now);
  if (replacing) return replacing;

  if (isLive(broadcast, now)) {
    const { xiboMediaId, displayGroupIds, media: m } = await targets(c, screenIds);
    // Une diffusion n'a qu'un visuel, jamais de durée choisie : la règle de T19a.
    const content = await chooseLoop(run, c.xibo, [m], mark, requests, c.options, warnOf(c));
    // Retour de la file vidéo sans nouvelle demande : rien à changer si la version longue n'est pas prête.
    if (mark?.step === "done" && sameLoopRequests(mark, requests) && content.loop === null) return succeeded;
    await run.setSteps([
      { key: "content", label: "Visuel préparé", status: "running" },
      { key: "event", label: "Diffusion programmée sur les écrans", status: "pending" },
      { key: "collect", label: "Écrans prévenus", status: "pending" },
    ], "content");
    const { layout, legacy } = await ensureContent(c, xiboMediaId, content.loop);
    await run.setSteps([
      { key: "content", label: "Visuel préparé", status: "succeeded" },
      { key: "event", label: "Diffusion programmée sur les écrans", status: "running" },
      { key: "collect", label: "Écrans prévenus", status: "pending" },
    ], "event");
    // Écrans repris par une diffusion plus récente : ils sortent de l'événement.
    const released = await displayGroupsForCleanup(
      c,
      allScreenIds.filter((id) => !screenIds.includes(id)),
    );
    await ensureEvent(c, layout, displayGroupIds, {
      groupIds: released.filter((id) => !displayGroupIds.includes(id)),
      campaignIds: legacy.flatMap((l) => (l.campaignId === undefined || l.campaignId === layout.campaignId ? [] : [l.campaignId])),
    });
    await removeLegacyLayouts(c, legacy, layout);
    await run.setSteps([
      { key: "content", label: "Visuel préparé", status: "succeeded" },
      { key: "event", label: "Diffusion programmée sur les écrans", status: "succeeded" },
      { key: "collect", label: "Écrans prévenus", status: "running" },
    ], "collect");
    // Écrans repris : prévenus aussi, pour qu'ils arrêtent tout de suite l'ancienne diffusion.
    await collectNow(c, [...new Set([...displayGroupIds, ...released])]);
    await run.setSteps([
      { key: "content", label: "Visuel préparé", status: "succeeded" },
      { key: "event", label: "Diffusion programmée sur les écrans", status: "succeeded" },
      { key: "collect", label: "Écrans prévenus", status: "succeeded" },
    ]);
    // T19b1 : diffusion lancée avec l'original ; la version longue est fabriquée dans la file vidéo.
    if (content.build) return toLoopQueue(EXPRESS_VIDEO_KEY, EXPRESS_PREPARING_LOOP, { step: "build", mediaId: m.id, requests: requests ?? null });
    return succeeded;
  }

  // Annulée, terminée ou en échec : tout ce qui reste dans Xibo est retiré.
  await run.setSteps([{ key: "remove", label: "Diffusion retirée des écrans", status: "running" }], "remove");
  let removed = false;
  if (broadcast.xiboEventId !== null) {
    await ignoreNotFound(() => c.xibo.deleteScheduleEvent(broadcast.xiboEventId!));
    removed = true;
  }
  const folder = await findClientFolder(c.xibo, c.clientId);
  const objects = await xiboObjects(c, folder?.id ?? null, await mediaForCleanup(c));
  const layouts = [...objects.layouts, ...objects.legacy];
  for (const layout of layouts) {
    if (await removeEventsOfLayout(c, layout)) removed = true;
  }
  if (removed) await collectNow(c, [...new Set(await displayGroupsForCleanup(c, allScreenIds))]);
  // Layouts d'abord, puis la playlist dédiée (plus rien ne la diffuse).
  for (const layout of layouts) await ignoreNotFound(() => c.xibo.deleteLayout(layout.layoutId));
  for (const playlist of objects.playlists) await ignoreNotFound(() => c.xibo.deletePlaylist(playlist.playlistId));
  await recordRemoved(c, now);
  // T19b1 : versions longues du client dont plus rien ne se sert (celle de cette diffusion comprise).
  await cleanLoopsQuietly(run, c.xibo, c.clientId, warnOf(c));
  await run.setSteps([{ key: "remove", label: "Diffusion retirée des écrans", status: "succeeded" }]);
  return succeeded;
}

/** Même classement que le runner : l'erreur met-elle fin à la tâche ? */
function isFinal(run: JobRun, error: unknown): boolean {
  // T167 : bail perdu (`clearLoopMark`, et depuis T174 toute marque de la tâche) : la tâche est à un autre
  // worker, qui décide ; rien n'est marqué ici.
  if (error instanceof JobLeaseLostError) return false;
  if (
    error instanceof JobRefusedError ||
    error instanceof NotFoundError ||
    error instanceof AccessDeniedError ||
    error instanceof ValidationError
  ) {
    return true;
  }
  const retryable =
    !(error instanceof XiboError) ||
    error instanceof JobRetryableError ||
    error instanceof XiboUnavailableError ||
    error instanceof XiboUnexpectedResponseError;
  return !retryable || run.job.attempts + 1 >= run.deps.config.jobMaxAttempts;
}

/**
 * Échec définitif d'un lancement : la diffusion encore « en attente » passe
 * « en échec ». Ce qui a pu rester dans Xibo (layout, événement dont la
 * réponse s'est perdue) est retiré par une tâche créée ensuite par
 * `scheduleExpressCleanups` (la tâche en cours occupe encore la place unique).
 */
async function markFailed(run: JobRun): Promise<void> {
  const broadcastId = run.job.payload.broadcastId;
  if (typeof broadcastId !== "string" || !run.job.clientId) return;
  await run.deps.db
    .update(expressBroadcasts)
    .set({ status: "failed" })
    .where(
      and(
        eq(expressBroadcasts.id, broadcastId),
        eq(expressBroadcasts.clientId, run.job.clientId),
        eq(expressBroadcasts.status, "pending"),
      ),
    );
}

/** Tâche `sync_express` ; `options` : outils et limites de la version longue (T19b1, réduits dans les tests). */
export function createSyncExpressHandler(options: VideoLoopOptions = {}): JobHandler {
  return {
    // Tout est cherché avant d'être créé : refaire la tâche ne crée pas de doublon.
    verifyUncertain: async () => "retry",
    run: (run: JobRun) => runSync(run, options),
  };
}

export const syncExpressHandler: JobHandler = createSyncExpressHandler();

/**
 * T135 : toute attente de la tâche (nouvelle diffusion, visuel en préparation,
 * changement de file) est revue tout de suite si une demande (arrêt, client
 * désactivé, reprise) est arrivée pendant le passage : compteur lu au début.
 */
function recheckIfRequested(outcome: JobOutcome, requests: unknown): JobOutcome {
  if (outcome.status !== "waiting") return outcome;
  return { ...outcome, recheckNowIfPayloadChanged: { key: EXPRESS_SYNC_REQUESTS_KEY, value: requests } };
}

async function runSync(run: JobRun, options: VideoLoopOptions): Promise<JobOutcome> {
  const requests = run.job.payload[EXPRESS_SYNC_REQUESTS_KEY];
  try {
    try {
      const outcome = await sync(run, options);
      // T133 : une ancienne diffusion qui attend celle-ci peut continuer (elle revérifie).
      if (!(outcome.status === "waiting" && outcome.message === EXPRESS_MESSAGES.waitingReplacement)) {
        await wakeReplacedJobs(run);
      }
      return recheckIfRequested(outcome, requests);
    } catch (error) {
      if (!(error instanceof MediaConvertingError)) throw error;
      // T20 : visuel en cours de préparation dans Xibo : la diffusion reste « en préparation ».
      const outcome = await waitForMedia(run, error, MEDIA_READY_MESSAGES);
      await run.setSteps([
        { key: "content", label: "Visuel préparé", status: "waiting" },
        { key: "event", label: "Diffusion programmée sur les écrans", status: "pending" },
        { key: "collect", label: "Écrans prévenus", status: "pending" },
      ], "content");
      return recheckIfRequested(outcome, requests);
    }
  } catch (error) {
    if (isFinal(run, error)) {
      await markFailed(run);
      // T133 : en échec, elle ne démarrera pas : l'ancienne qui l'attend est retirée tout de suite.
      await wakeReplacedJobs(run);
    }
    if (!(error instanceof XiboError)) throw error;
    // Détail technique dans le journal du worker ; message clair pour le commerçant
    // (même type d'erreur : le runner décide toujours de réessayer ou non).
    run.deps.logger.warn(`Tâche ${run.job.id} (sync_express)\u00a0: ${logError(error)}`);
    const [row] = await run.deps.db
      .select({ status: expressBroadcasts.status })
      .from(expressBroadcasts)
      .where(
        and(
          eq(expressBroadcasts.id, String(run.job.payload.broadcastId)),
          eq(expressBroadcasts.clientId, run.job.clientId ?? ""),
        ),
      );
    const message = row?.status === "cancelled" ? EXPRESS_MESSAGES.cancelFailed : EXPRESS_MESSAGES.failed;
    const Kind = error.constructor as new (message: string, details: ConstructorParameters<typeof XiboError>[1]) => XiboError;
    throw new Kind(message, {
      operation: error.operation,
      status: error.status,
      resultatIncertain: error.resultatIncertain,
      teamDetail: error.teamDetail,
    });
  }
}

/** Marqueur du payload (défini avec la garde, qui l'ignore pour le message d'échec affiché). */
export { EXPRESS_AFTER_FAILURE_KEY };

/**
 * Appelée par la boucle du worker. D'abord, une diffusion « en attente » dont
 * la dernière tâche a échoué sans passer par le handler (interrompue trop
 * souvent, erreur interne) passe « en échec », comme l'aurait fait
 * `markFailed`. Puis crée une tâche `sync_express` (rôle « system », client
 * de la diffusion) pour
 *   - chaque diffusion en attente ou en cours dont la fin est passée (fin
 *     naturelle : retrait du layout et de l'événement, statut « terminée ») ;
 *   - chaque diffusion annulée encore enregistrée dans Xibo sans tâche depuis
 *     sa dernière modification (annulation faite sans passer par le service) ;
 *   - chaque diffusion « en échec » (une réponse perdue ou un refus a pu
 *     laisser un layout ou un événement dans Xibo) : UNE seule tâche de retrait
 *     par diffusion, repérée par le marqueur `afterFailure` du payload (pas par
 *     une date : le retrait réécrit `updated_at`, un critère de date bouclerait).
 *     Le statut reste « en échec » ;
 *   - chaque diffusion « annulée » dont la DERNIÈRE tâche `sync_express` a
 *     échoué (annulation pendant un lancement dont la réponse s'est perdue,
 *     puis retrait impossible) : même règle, une seule tâche `afterFailure`,
 *     le statut reste « annulée ». Une annulée dont le retrait a réussi n'est
 *     jamais reprise (sa dernière tâche a réussi).
 * Une seule tâche de ce genre par diffusion et par fin ; si elle échoue, le
 * retrait est refait tout seul, au plus toutes les 10 minutes
 * (`scheduleExpressRetries`, T53). Renvoie le nombre de tâches créées.
 */
export async function scheduleExpressCleanups(deps: Pick<WorkerDeps, "db" | "now" | "config">): Promise<number> {
  const now = deps.now();
  const jobFor = (since: ReturnType<typeof sql>) => sql`NOT EXISTS (
    SELECT 1 FROM ${jobs} j
    WHERE ${expressJobOfBroadcast} AND (j.status IN ('pending', 'running', 'waiting') OR j.created_at >= ${since}))`;
  // Pas de tâche active ni de tâche de retrait après échec déjà créée (une seule fois).
  const noAfterFailureJob = sql`NOT EXISTS (
    SELECT 1 FROM ${jobs} j
    WHERE ${expressJobOfBroadcast}
      AND (j.status IN ('pending', 'running', 'waiting') OR j.payload ->> ${EXPRESS_AFTER_FAILURE_KEY} = 'true'))`;
  // Lancement en échec définitif SANS passer par le handler (tâche interrompue
  // trop souvent, erreur interne) : `markFailed` n'a pas tourné, la diffusion
  // est restée « en attente ». On la passe « en échec » ici (même effet que
  // `markFailed`), AVANT la sélection : elle reçoit alors la tâche de retrait
  // après échec (une seule fois) au lieu d'une tâche de fin naturelle qui
  // l'aurait passée « terminée ».
  await deps.db
    .update(expressBroadcasts)
    .set({ status: "failed" })
    .where(sql`${expressBroadcasts.status} = 'pending' AND ${lastExpressJobFailed} AND NOT ${hasActiveExpressJob}`);
  // Annulée dont la DERNIÈRE tâche a échoué (lancement dont la réponse s'est perdue,
  // ou retrait impossible) : un événement a pu rester dans Xibo sans être enregistré.
  const retryAfterFailure = sql`(${expressBroadcasts.status} = 'failed' OR (${expressBroadcasts.status} = 'cancelled' AND ${lastExpressJobFailed}))`;
  const afterFailure = sql<boolean>`(${retryAfterFailure} AND ${noAfterFailureJob})`;
  const due = await deps.db
    .select({ id: expressBroadcasts.id, clientId: expressBroadcasts.clientId, afterFailure })
    .from(expressBroadcasts)
    .where(
      sql`(
        (${inArray(expressBroadcasts.status, ["pending", "active"])} AND ${expressBroadcasts.endsAt} <= ${now.toISOString()}::timestamptz AND ${jobFor(sql`${expressBroadcasts.endsAt}`)})
        OR (${expressBroadcasts.status} = 'cancelled' AND ${expressBroadcasts.xiboEventId} IS NOT NULL AND ${jobFor(sql`${expressBroadcasts.updatedAt}`)})
        OR ${afterFailure}
      )`,
    )
    // T88 : au-delà de 100, les plus anciennes d'abord ; le reste suit au passage suivant.
    .orderBy(expressBroadcasts.endsAt, expressBroadcasts.id)
    .limit(100);
  let created = 0;
  for (const b of due) {
    // T95 : seul le refus de `jobs_express_active_idx` (tâche active déjà là) est toléré ; tout autre fait échouer.
    const id = await insertExpressJobUnlessActive(
      deps.db,
      deps.db.insert(jobs).values({
        type: "sync_express",
        clientId: b.clientId,
        createdByRole: "system",
        payload: {
          broadcastId: b.id,
          [EXPRESS_SYNC_REQUESTS_KEY]: 0,
          ...(b.afterFailure ? { [EXPRESS_AFTER_FAILURE_KEY]: true } : {}),
        },
      }),
    );
    if (id !== undefined) created++;
  }
  return created + (await scheduleExpressRetries(deps));
}

/** T53 : délai entre deux essais du retrait d'une diffusion, compté depuis la fin du précédent. */
export const EXPRESS_RETRY_DELAY_MS = 10 * 60_000;
/** T53 : nouveaux essais automatiques actifs en même temps, tous clients confondus (pas de rafale). */
export const EXPRESS_RETRY_MAX_ACTIVE = 5;

/**
 * T53 : diffusion à retirer (annulée, en échec, terminée, ou fin passée) dont la
 * DERNIÈRE tâche a échoué depuis plus de `EXPRESS_RETRY_DELAY_MS` : nouvel essai
 * du retrait, jusqu'à ce qu'il réussisse. Sans lui, une longue panne de Xibo
 * laisserait la diffusion sur les écrans et bloquerait leur changement de
 * client (`hasLiveExpress`).
 *   - marqué `afterFailure` : ne change rien à ce que voit le commerçant (une
 *     diffusion « en échec » le reste, avec le message du lancement) ;
 *   - marqué `autoRetry` : pas d'alerte à chaque échec (T88 : elle revient si
 *     l'équipe l'a marquée « traitée » il y a plus de 24 h) ; l'essai suivant
 *     remplace la ligne de celui-ci (la table ne grossit pas) ;
 *   - un seul passage, sans essais rapprochés : la file reste libre si Xibo ne
 *     répond pas ;
 *   - quelques-uns à la fois, le plus ancien essai d'abord : chacun a son tour,
 *     et les retraits normaux ci-dessus ne sont jamais limités par ceux-ci.
 */
async function scheduleExpressRetries(deps: Pick<WorkerDeps, "db" | "now" | "config">): Promise<number> {
  const { db } = deps;
  const now = deps.now();
  const isAutoRetry = sql`${jobs.payload} ->> ${EXPRESS_AUTO_RETRY_KEY}::text = 'true'`;
  const [busy] = await db
    .select({ n: count() })
    .from(jobs)
    .where(and(eq(jobs.type, "sync_express"), inArray(jobs.status, ["pending", "running", "waiting"]), isAutoRetry));
  const room = EXPRESS_RETRY_MAX_ACTIVE - busy!.n;
  if (room <= 0) return 0;
  const lastEnd = sql`coalesce(${jobs.finishedAt}, ${jobs.createdAt})`;
  // Depuis les tâches en échec (peu nombreuses), pas depuis tout l'historique des diffusions.
  const due = await db
    .select({ id: expressBroadcasts.id, clientId: expressBroadcasts.clientId })
    .from(jobs)
    .innerJoin(
      expressBroadcasts,
      and(eq(expressBroadcasts.clientId, jobs.clientId), sql`${jobs.payload} ->> 'broadcastId' = ${expressBroadcasts.id}`),
    )
    .where(
      and(
        eq(jobs.type, "sync_express"),
        eq(jobs.status, "failed"),
        sql`${lastEnd} <= ${new Date(now.getTime() - EXPRESS_RETRY_DELAY_MS).toISOString()}::timestamptz`,
        sql`(${expressBroadcasts.status} IN ('cancelled', 'failed', 'ended')
          OR (${expressBroadcasts.status} = 'active' AND ${expressBroadcasts.endsAt} <= ${now.toISOString()}::timestamptz))`,
        sql`NOT ${hasActiveExpressJob}`,
        // C'est bien la dernière tâche de la diffusion.
        sql`NOT EXISTS (SELECT 1 FROM ${jobs} j WHERE ${expressJobOfBroadcast}
          AND (j.created_at, j.id) > (${jobs.createdAt}, ${jobs.id}))`,
      ),
    )
    .orderBy(lastEnd, jobs.id)
    .limit(room);
  let created = 0;
  for (const b of due) {
    // T95 : même règle que `scheduleExpressCleanups` (seule la tâche active déjà là est tolérée).
    const retry = await insertExpressJobUnlessActive(
      db,
      db.insert(jobs).values({
        type: "sync_express",
        clientId: b.clientId,
        createdByRole: "system",
        attempts: Math.max(0, deps.config.jobMaxAttempts - 1),
        payload: {
          broadcastId: b.id,
          [EXPRESS_SYNC_REQUESTS_KEY]: 0,
          [EXPRESS_AFTER_FAILURE_KEY]: true,
          [EXPRESS_AUTO_RETRY_KEY]: true,
        },
      }),
    );
    if (retry === undefined) continue;
    created++;
    await db
      .delete(jobs)
      .where(
        and(
          eq(jobs.type, "sync_express"),
          eq(jobs.clientId, b.clientId),
          eq(jobs.status, "failed"),
          sql`${jobs.payload} ->> 'broadcastId' = ${b.id}`,
          isAutoRetry,
        ),
      );
  }
  return created;
}
