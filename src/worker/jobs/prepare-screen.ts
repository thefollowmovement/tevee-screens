// Job « prepare_screen » : prépare dans Xibo un écran attribué à un client, ou
// le nettoie quand il est libéré (job sans client).
//
// Préparation (job.clientId = client de l'écran), une étape visible par
// sous-tâche :
//   1. dossier Xibo du client          `tevee-client-<clientId>` (fonction
//      commune avec la médiathèque T07a : findOrCreateClientFolder)
//   2. display group dédié à l'écran   `tevee-ecran-<screenId>`, qui contient
//      CET écran et lui seul ; l'écran est retiré des anciens groupes dédiés
//   3. playlist dédiée                 `tevee-ecran-<screenId>`, vidée de tout
//      contenu qui n'est pas celui du client actuel (réattribution) ; sa liste
//      publiée y reste, même modifiée depuis sans « Publier » (T58c)
//   4. layout plein écran qui diffuse CETTE playlist, publié
//   5. événement « toujours » (daypart Always) sur le display group ; les
//      événements d'un autre client sur ce groupe sont supprimés ; l'ancien
//      layout dédié (s'il ne diffusait pas la bonne playlist) est supprimé.
//      T92 : un passage d'une diffusion express de ce client pas encore
//      retirée (lancement « en échec », réponse perdue) est laissé au retrait
//      automatique (`withPendingExpress`)
//   6. identifiants Xibo enregistrés dans `screens` (accès système)
//   7. collectNow (sauté si l'écran est hors ligne : la préparation dans le
//      CMS est faite quand même, l'écran la récupère à sa reconnexion)
//
// Libération (job.clientId = null) : playlist vidée, événements de l'ancien
// client retirés, collectNow. Les objets dédiés à l'écran sont conservés pour
// sa prochaine attribution.
//
// Client désactivé (T32, « il faut tout couper ») : la tâche ne prépare rien
// et ne recrée JAMAIS l'événement « toujours » ; elle le retire (display group,
// playlist et layout sont gardés), puis collectNow. L'écran n'affiche plus que
// la mise en page par défaut de Xibo. Sa liste est ensuite nettoyée comme à
// l'étape 3 (T60) : le contenu d'un ancien client n'attend pas la réactivation ;
// la liste publiée du client désactivé, elle, reste (T58c).
// Écran retiré du client, ou attribué à un autre client, AVANT le début de la
// tâche : pas concerné, rien n'est touché. Changement de client PENDANT la
// tâche : elle s'arrête en échec avant l'écriture suivante (voir « SÉCURITÉ ») ;
// ce qui était déjà fait (événement « toujours » retiré, éléments retirés)
// reste fait. À la réactivation, une préparation normale recrée l'événement
// « toujours ». Écran attribué puis client désactivé aussitôt : deux tâches
// d'arrêt à la suite ; seule la plus récente alerte (T68, `hasNewerPrepareJob`).
// Mise en page recréée par une préparation interrompue, donc pas encore
// enregistrée : l'arrêt la retrouve par la liste de l'écran (T76, `unsavedAlwaysEvents`).
//
// IDENTIFIANT D'ABORD : un objet retrouvé par l'identifiant enregistré en base
// est gardé même si quelqu'un l'a renommé dans Xibo (on lui remet son nom
// stable si possible). On ne crée un nouvel objet que si l'identifiant
// n'existe plus dans Xibo. Le nom stable ne sert qu'à retrouver un objet
// créé dont l'identifiant n'a pas pu être enregistré (réponse perdue).
//
// IDEMPOTENT ET REPRENABLE : à chaque étape on CHERCHE d'abord l'objet et on
// ne le crée que s'il est absent. Chaque identifiant est enregistré dès qu'il
// est connu. Après une erreur au « résultat incertain », la tentative suivante
// commence donc par chercher : jamais de doublon.
//
// SÉCURITÉ :
// - l'écran doit appartenir au client de la tâche au démarrage et avant
//   CHAQUE écriture dans Xibo (screen-guard.ts) ;
// - tous les événements du groupe sont vérifiés AVANT la moindre suppression
//   ou le vidage de la playlist : un événement à retirer qui vise aussi
//   d'autres écrans bloque la tâche avant toute action (alerte admin) ;
// - réponse Xibo sans la liste des groupes d'un événement : on ne supprime
//   rien (alerte admin).
import { and, desc, eq, inArray, isNotNull, isNull, sql } from "drizzle-orm";
import { SUSPEND_STEP_KEY, SUSPEND_WORKER_LABELS } from "@/server/admin/prepare-status";
import {
  EXPRESS_EVENT_MAYBE_KEY,
  expressJobOfBroadcast,
  hasActiveExpressJob,
  lastExpressJobFailed,
  NotFoundError,
  type Screen,
} from "@/server/auth";
import { campaigns, campaignXiboEvents, expressBroadcasts, expressBroadcastScreens, jobs, screens, type JobStep } from "@/server/db/schema";
import { isScreenOnline, parseXiboLastAccessed } from "@/server/screens/status";
import {
  findOrCreateClientFolder,
  XIBO_EVENT_TYPE,
  XiboConflictError,
  XiboError,
  XiboNotFoundError,
  XiboUnavailableError,
  XiboUnexpectedResponseError,
  XiboValidationError,
  isXiboOne,
  isXiboZero,
  readDisplayGroupId,
  readXiboId,
  type XiboClient,
  type XiboDayPart,
  type XiboDisplay,
  type XiboDisplayGroup,
  type XiboLayout,
  type XiboPlaylist,
  type XiboScheduleEvent,
  type XiboWidget,
} from "@/server/xibo";
import { hasNewerPrepareJob } from "../alerts";
import { logNamedError } from "../log-text";
import { isJobClientActive } from "./client-active";
import { expressCampaignIds } from "./express";
import { layoutFromUsage } from "./fullscreen-content";
import { PUBLISH_WAIT_KEY } from "./publish";
import { publishedXiboMedia, takePublished } from "./published-list";
import { PUBLISH_SENT_KEY } from "./queues";
import { JobRefusedError, type JobHandler, type JobRun } from "./runner";
import {
  assertScreenStillOwned,
  guardXiboWrites,
  ManualInterventionError,
  raiseAdminAlert,
} from "./screen-guard";

/** Nom stable du display group et de la playlist dédiés à un écran. */
export function screenObjectName(screenId: string): string {
  return `tevee-ecran-${screenId}`;
}

/**
 * Nom du layout plein écran créé à partir de la playlist. Le Xibo simulé lui
 * donne le nom de la playlist ; À VÉRIFIER sur le vrai Xibo (docs/xibo-api.md).
 * Sert seulement à retrouver un layout dont la création a eu une réponse
 * perdue : en temps normal, l'identifiant enregistré en base suffit.
 */
export function fullscreenLayoutName(playlistName: string): string {
  return playlistName;
}

/**
 * Parmi les mises en page qui diffusent la playlist dédiée d'un écran : celle
 * de l'écran (numéro enregistré, ou nom stable : recréée sans que son numéro
 * ait pu être enregistré), ou une autre, faite à la main ? (T76, et T77a pour
 * la réconciliation). `name` : nom stable de l'écran (`screenObjectName`).
 */
export function isScreenLayout(
  row: { layoutId: number; layout?: string },
  storedLayoutId: number | null,
  name: string,
  playlistName: string,
): boolean {
  return row.layoutId === storedLayoutId || row.layout === fullscreenLayoutName(name) || row.layout === fullscreenLayoutName(playlistName);
}

/** Message de la tâche (visible du client) quand l'équipe Tevee doit intervenir. */
export const PREPARATION_BLOCKED = "Préparation de l'écran bloquée\u00a0: l'équipe Tevee doit intervenir.";
/**
 * Début du détail technique (alerte admin seulement) quand Xibo ne dit pas
 * quels groupes vise un événement. Le client, lui, voit `PREPARATION_BLOCKED`.
 */
export const EVENTS_WITHOUT_GROUPS = "Réponse Xibo sans groupes d'écrans\u00a0: nettoyage impossible, vérifier à la main.";
/** Message de la tâche quand l'écran a été supprimé de Xibo. */
export const DISPLAY_GONE = "L'écran n'existe plus dans Xibo\u00a0: préparation impossible.";
/** Type des alertes admin créées par cette tâche. */
export const PREPARE_SCREEN_ALERT = "prepare_screen_blocked";

const GROUP_DESCRIPTION = "Géré par Tevee Screens";

const PREPARE_LABELS = {
  folder: "Dossier du client dans Xibo",
  displayGroup: "Groupe d'écrans dédié",
  playlist: "Playlist dédiée",
  layout: "Mise en page plein écran publiée",
  schedule: "Diffusion permanente planifiée",
  save: "Identifiants enregistrés",
  collect: "Synchronisation de l'écran",
} as const;

const RELEASE_LABELS = {
  playlist: "Playlist de l'écran vidée",
  schedule: "Événements de l'ancien client retirés",
  collect: "Synchronisation de l'écran",
} as const;

// T32 : étapes de l'arrêt (client désactivé). Clé `unschedule` propre à
// l'arrêt (`SUSPEND_STEP_KEY`) : la page admin reconnaît ainsi la tâche,
// même sans marqueur. Libellés tirés du dictionnaire admin (français) : ce
// sont ceux que la page traduit.
const SUSPEND_LABELS = {
  [SUSPEND_STEP_KEY]: SUSPEND_WORKER_LABELS.unschedule,
  collect: SUSPEND_WORKER_LABELS.collect,
} as const;

/** Étape « sautée » quand l'écran n'est plus à ce client (T32). */
export const SUSPEND_NOT_CONCERNED = SUSPEND_WORKER_LABELS.notConcerned;
const SUSPEND_NOT_PREPARED = SUSPEND_WORKER_LABELS.notPrepared;

const COLLECT_SKIPPED_OFFLINE =
  "Synchronisation de l'écran\u00a0: sautée, écran hors ligne (il récupérera son contenu à sa reconnexion)";

/** Étapes affichées dans l'interface, écrites au fil de l'eau. */
class StepTracker<K extends string> {
  #steps: JobStep[];

  constructor(
    private readonly run: JobRun,
    labels: Record<K, string>,
  ) {
    this.#steps = (Object.keys(labels) as K[]).map((key) => ({ key, label: labels[key], status: "pending" }));
  }

  async #set(key: K, status: JobStep["status"], label?: string): Promise<void> {
    this.#steps = this.#steps.map((s) => (s.key === key ? { ...s, status, label: label ?? s.label } : s));
    await this.run.setSteps(this.#steps, status === "running" ? key : null);
  }

  start(key: K) {
    return this.#set(key, "running");
  }

  done(key: K) {
    return this.#set(key, "succeeded");
  }

  skip(key: K, label: string) {
    return this.#set(key, "skipped", label);
  }
}

/** Ce dont chaque étape a besoin. `xibo` vérifie l'appartenance de l'écran avant chaque écriture. */
interface Ctx {
  run: JobRun;
  screen: Screen;
  xibo: XiboClient;
  /** Nom stable du groupe et de la playlist de l'écran. */
  name: string;
}

/** Plus petit identifiant (choix déterministe si Xibo contient déjà des doublons). */
function lowest<T>(items: T[], id: (item: T) => number): T | undefined {
  return [...items].sort((a, b) => id(a) - id(b))[0];
}

/** Ignore « introuvable » : l'objet a déjà disparu (ex. suppression faite, réponse perdue). */
export async function ignoreNotFound(action: () => Promise<void>): Promise<void> {
  try {
    await action();
  } catch (error) {
    if (!(error instanceof XiboNotFoundError)) throw error;
  }
}

/**
 * Remet son nom stable à un objet renommé à la main. Sans gravité si Xibo
 * refuse (nom déjà pris…) : l'objet est retrouvé par son identifiant. Xibo
 * indisponible et arrêt de sécurité (écran réattribué) restent des erreurs.
 */
async function renameIfPossible(c: Ctx, what: string, action: () => Promise<void>): Promise<void> {
  try {
    await action();
  } catch (error) {
    if (!(error instanceof XiboError) || error instanceof XiboUnavailableError) throw error;
    c.run.deps.logger.warn(`Tâche ${c.run.job.id}\u00a0: ${what} non renommé (${logNamedError(error)}), on continue.`);
  }
}

// --- Recherches (jamais de création ici) ---------------------------------------

const isStaticGroup = (g: XiboDisplayGroup) => Number(g.isDisplaySpecific) !== 1;

async function readDisplay(xibo: XiboClient, displayId: number): Promise<XiboDisplay | undefined> {
  return (await xibo.listDisplays({ displayId })).find((d) => d.displayId === displayId);
}

/** Par identifiant enregistré (quel que soit son nom), sinon par nom stable exact. */
export async function findDisplayGroup(
  xibo: XiboClient,
  storedId: number | null,
  name: string,
): Promise<XiboDisplayGroup | undefined> {
  if (storedId !== null) {
    const byId = (await xibo.listDisplayGroups({ displayGroupId: storedId })).find(
      (g) => g.displayGroupId === storedId && isStaticGroup(g),
    );
    if (byId) return byId;
  }
  const byName = (await xibo.listDisplayGroups({ displayGroup: name })).filter(
    (g) => g.displayGroup === name && isStaticGroup(g),
  );
  return lowest(byName, (g) => g.displayGroupId);
}

/** Par identifiant enregistré (quel que soit son nom), sinon par nom stable exact. Widgets inclus. */
export async function findPlaylist(xibo: XiboClient, storedId: number | null, name: string): Promise<XiboPlaylist | undefined> {
  if (storedId !== null) {
    const byId = (await xibo.listPlaylists({ playlistId: storedId, withWidgets: true })).find(
      (p) => p.playlistId === storedId,
    );
    if (byId) return byId;
  }
  const found = (await xibo.listPlaylists({ name, withWidgets: true })).filter((p) => p.name === name);
  return lowest(found, (p) => p.playlistId);
}

/** Ancien layout enregistré pour l'écran, à retirer après la bascule (identifiants enregistrés en base). */
interface StaleLayout {
  layoutId: number;
  /** Sa campagne propre enregistrée ; `null` = inconnue (le layout n'est alors jamais supprimé). */
  campaignId: number | null;
}

/**
 * Layout plein écran qui diffuse la playlist de l'écran, d'après le rapport
 * d'utilisation de la playlist (T23 : jamais par `GET /layout`, qui cache les
 * layouts plein écran sur le vrai Xibo 4.5.6, même filtré par `layoutId`) :
 * - le layout enregistré, s'il figure dans le rapport ;
 * - sinon un layout du rapport au nom stable (créé, réponse perdue) ;
 * - `stale` : le layout enregistré absent du rapport (disparu, ou ne diffuse
 *   plus cette playlist : playlist recréée) ; remplacé, puis retiré à
 *   l'étape 5 s'il n'est plus planifié nulle part (introuvable → rien à faire).
 * Campagne et état de publication sont lus sur la ligne du rapport (erreur
 * réessayable s'ils manquent, jamais de création à l'aveugle).
 */
async function findLayoutForPlaylist(
  xibo: XiboClient,
  stored: { layoutId: number | null; campaignId: number | null },
  playlist: XiboPlaylist,
  name: string,
): Promise<{ layout?: XiboLayout; stale?: StaleLayout }> {
  const rows = await xibo.listLayoutsUsingPlaylist(playlist.playlistId);
  let stale: StaleLayout | undefined;
  if (stored.layoutId !== null) {
    const row = rows.find((l) => Number(l.layoutId) === stored.layoutId);
    if (row) return { layout: layoutFromUsage(row) };
    stale = { layoutId: stored.layoutId, campaignId: stored.campaignId };
  }
  const names = new Set([fullscreenLayoutName(name), fullscreenLayoutName(playlist.name)]);
  const candidates = rows.filter((l) => typeof l.layout === "string" && names.has(l.layout));
  const best = lowest(candidates, (l) => l.layoutId);
  return { layout: best ? layoutFromUsage(best) : undefined, stale };
}

async function readAlwaysDayPart(xibo: XiboClient): Promise<XiboDayPart> {
  const always = (await xibo.listDayParts()).find((d) => isXiboOne(d.isAlways));
  if (!always) throw new JobRefusedError("Le créneau « Always » est introuvable dans Xibo\u00a0: préparation impossible.");
  return always;
}

function isOnline(c: Ctx, display: XiboDisplay | undefined): boolean {
  const { deps } = c.run;
  return (
    display !== undefined &&
    isScreenOnline(
      { loggedIn: Number(display.loggedIn) === 1, lastSeenAt: parseXiboLastAccessed(display.lastAccessed) },
      deps.now(),
      deps.config.offlineAfterMinutes,
    )
  );
}

/**
 * Événements Xibo enregistrés en base pour ce client (campagnes et diffusions
 * express) : ce sont les seuls, avec l'événement « toujours » de l'écran, qui
 * ont le droit de rester sur son display group.
 */
async function clientEventIds(c: Ctx): Promise<Set<number>> {
  const { deps, job } = c.run;
  const clientId = job.clientId;
  if (clientId === null) return new Set();
  const fromCampaigns = await deps.db
    .select({ id: campaignXiboEvents.xiboEventId })
    .from(campaignXiboEvents)
    .innerJoin(campaigns, eq(campaigns.id, campaignXiboEvents.campaignId))
    .where(eq(campaigns.clientId, clientId));
  const fromExpress = await deps.db
    .select({ id: expressBroadcasts.xiboEventId })
    .from(expressBroadcasts)
    .where(and(eq(expressBroadcasts.clientId, clientId), isNotNull(expressBroadcasts.xiboEventId)));
  return new Set([...fromCampaigns, ...fromExpress].map((r) => r.id).filter((id): id is number => id !== null));
}

/**
 * T92 : diffusions express de cet écran dont les objets Xibo sont lus au plus
 * (les plus récentes) : nombre de requêtes borné. Au-delà, un passage inconnu
 * est traité comme avant T92 (`planEvents`) : s'il vise aussi d'autres écrans,
 * il bloque la préparation sans rien supprimer ; s'il ne vise que cet écran, il
 * est supprimé (T95 : précision).
 */
const PENDING_EXPRESS_MAX = 20;

/**
 * T94 : une tâche de la diffusion a demandé la création de son passage sans en
 * recevoir la confirmation (marque T72), et aucune tâche n'a réussi depuis
 * (même règle que l'affichage « passe peut-être » : une tâche réussie a
 * enregistré le passage, ou tout retiré). Sans elle, la diffusion n'a laissé
 * aucun passage inconnu dans Xibo : elle ne compte pas dans la limite.
 */
const expressEventMaybeLeft = sql`EXISTS (
  SELECT 1 FROM ${jobs} j WHERE ${expressJobOfBroadcast} AND j.payload ->> ${EXPRESS_EVENT_MAYBE_KEY}::text = 'true'
    AND NOT EXISTS (
      SELECT 1 FROM ${jobs} k WHERE k.type = 'sync_express' AND k.client_id = j.client_id
        AND k.payload ->> 'broadcastId' = j.payload ->> 'broadcastId' AND k.status = 'succeeded'
        AND (k.created_at, k.id) >= (j.created_at, j.id)))`;

/**
 * T92 : campagnes Xibo des diffusions express de CE client sur CET écran dont
 * le retrait n'a pas encore réussi (dernière tâche en échec, à faire ou en
 * cours). Exemple : lancement « en échec » dont Xibo a créé le passage sans
 * que la réponse arrive, puis retrait refusé. Lectures seules ; dossier et
 * diffusions du client de la tâche, jamais d'un autre.
 * T94 : seulement celles qui ont pu laisser un passage inconnu
 * (`expressEventMaybeLeft`) ; les autres (jamais créées, ou retirées) ne
 * prennent plus de place dans la limite.
 */
async function pendingExpressCampaigns(c: Ctx, folderId: number): Promise<Set<number>> {
  const { deps, job } = c.run;
  if (job.clientId === null) return new Set();
  const rows = await deps.db
    .select({ id: expressBroadcasts.id })
    .from(expressBroadcasts)
    .innerJoin(expressBroadcastScreens, eq(expressBroadcastScreens.broadcastId, expressBroadcasts.id))
    .where(
      and(
        eq(expressBroadcasts.clientId, job.clientId),
        eq(expressBroadcastScreens.screenId, c.screen.id),
        sql`(${lastExpressJobFailed} OR ${hasActiveExpressJob})`,
        expressEventMaybeLeft,
      ),
    )
    .orderBy(desc(expressBroadcasts.createdAt), desc(expressBroadcasts.id))
    .limit(PENDING_EXPRESS_MAX);
  const warn = (message: string) => deps.logger.warn(`Tâche ${job.id}\u00a0: ${message}`);
  const ids = new Set<number>();
  for (const { id } of rows) for (const campaignId of await expressCampaignIds(c.xibo, folderId, id, warn)) ids.add(campaignId);
  return ids;
}

/**
 * T92 : `allowed`, plus les passages prioritaires du groupe qui sont à une
 * diffusion express de ce client pas encore retirée (`pendingExpressCampaigns`,
 * lue seulement s'il en reste un inconnu). Ils sont à ce client : la
 * préparation ne les supprime pas et ne bloque pas, même s'ils visent aussi
 * ses autres écrans ; le retrait automatique de la diffusion s'en charge.
 */
async function withPendingExpress(
  c: Ctx,
  events: GroupEvent[],
  allowed: Set<number>,
  pending: () => Promise<Set<number>>,
): Promise<Set<number>> {
  const unknown = events.filter(({ event: e }) => {
    const id = readXiboId(e.eventId);
    return (
      id !== null &&
      !allowed.has(id) &&
      readXiboId(e.eventTypeId) === XIBO_EVENT_TYPE.layout &&
      !isXiboZero(e.isPriority) &&
      readXiboId(e.campaignId) !== null
    );
  });
  if (unknown.length === 0) return allowed;
  const campaignIds = await pending();
  const kept = unknown.filter((e) => campaignIds.has(readXiboId(e.event.campaignId)!)).map((e) => readXiboId(e.event.eventId)!);
  if (kept.length === 0) return allowed;
  c.run.deps.logger.warn(
    `Tâche ${c.run.job.id}\u00a0: ${agree(kept.length, "passage Xibo", "passages Xibo")} n° ${kept.join(", ")} d'une diffusion express du client pas encore ${agree(kept.length, "retiré", "retirés")}, laissé${kept.length > 1 ? "s" : ""} au retrait automatique.`,
  );
  return new Set([...allowed, ...kept]);
}

// --- Événements ----------------------------------------------------------------

/** T79a : singulier pour un seul élément cité, pluriel sinon. */
const agree = (count: number, one: string, many: string) => (count > 1 ? many : one);

interface GroupEvent {
  event: XiboScheduleEvent;
  /** Groupes d'écrans visés par l'événement, d'après Xibo. */
  groups: number[];
}

/**
 * Événements qui visent le groupe. Si Xibo ne dit pas quels groupes vise un
 * événement, on ne peut pas savoir s'il touche d'autres écrans : rien n'est
 * supprimé, la tâche échoue (message neutre pour le client, détail dans
 * l'alerte admin). Les événements qui ne visent pas
 * le groupe sont écartés (filtre `displayGroupIds[]` ignoré par le serveur).
 */
async function eventsOfGroup(xibo: XiboClient, displayGroupId: number): Promise<GroupEvent[]> {
  const events = await xibo.listScheduleEvents({ displayGroupIds: [displayGroupId] });
  // T30a : numéros de groupes lus avec `readXiboId` (nombre ou texte de
  // chiffres). Un groupe au numéro illisible compte comme « groupes non
  // indiqués » : on ne sait pas quels écrans vise l'événement (même règle
  // qu'un numéro d'événement illisible, T29 : rien supprimé, tâche bloquée).
  // T31 : une entrée `null` (ou non-objet) dans `displayGroups` compte aussi
  // comme « groupes non indiqués » (plus d'exception).
  const groupsOf = (e: XiboScheduleEvent) => (Array.isArray(e.displayGroups) ? (e.displayGroups as unknown[]).map(readDisplayGroupId) : []);
  const withoutGroups = events.filter((e) => {
    const groups = groupsOf(e);
    return groups.length === 0 || groups.some((g) => g === null);
  });
  if (withoutGroups.length > 0) {
    throw new ManualInterventionError(
      PREPARATION_BLOCKED,
      `${EVENTS_WITHOUT_GROUPS} Xibo a renvoyé ${withoutGroups.length} ${agree(withoutGroups.length, "événement", "événements")} sans la liste (lisible) des groupes d'écrans visés (n° ${withoutGroups
        .map((e) => e.eventId)
        .join(", ")}) en lisant le groupe n° ${displayGroupId}\u00a0: ${agree(withoutGroups.length, "il n'a pas été supprimé", "ils n'ont pas été supprimés")}. Vérifier le planning de cet écran dans Xibo.`,
    );
  }
  return events
    .map((event) => ({ event, groups: groupsOf(event) as number[] }))
    .filter((e) => e.groups.includes(displayGroupId));
}

interface EventPlan {
  /** L'événement « toujours » de l'écran, s'il existe déjà (un seul est gardé). */
  own?: XiboScheduleEvent;
  /** Identifiants des événements à supprimer : ni l'événement « toujours », ni un événement enregistré pour le client actuel. */
  toDelete: number[];
}

/**
 * Décide quoi garder et quoi supprimer, SANS rien supprimer. Un événement à
 * retirer qui vise aussi d'autres groupes d'écrans n'est jamais supprimé (on
 * couperait la diffusion ailleurs) : la tâche échoue avant toute action, avec
 * un message neutre pour le client et le détail dans une alerte admin.
 * T29 : identifiants comparés en nombres (Xibo peut les renvoyer en texte) ;
 * un événement du groupe dont l'identifiant est illisible n'est jamais
 * supprimé ni gardé à l'aveugle : la tâche échoue avant toute action.
 */
function planEvents(
  events: GroupEvent[],
  displayGroupId: number,
  allowed: Set<number>,
  always: { campaignId: number; dayPartId: number } | null,
): EventPlan {
  const unreadable = events.filter((e) => readXiboId(e.event.eventId) === null);
  if (unreadable.length > 0) {
    throw new ManualInterventionError(
      PREPARATION_BLOCKED,
      `Xibo a renvoyé ${unreadable.length} événement(s) au numéro illisible sur le groupe n° ${displayGroupId}\u00a0: ils n'ont pas été supprimés. Vérifier le planning de cet écran dans Xibo.`,
    );
  }
  const read = events.map((e) => ({ ...e, id: readXiboId(e.event.eventId)! }));
  // T31 : valeurs lues strictement (`readXiboId`, 0 / 1 en nombre ou en texte) :
  // plus de `Number("")` = 0, `Number(null)` = 0 ni `Number(true)` = 1.
  const alwaysDayPartId = always === null ? null : readXiboId(always.dayPartId);
  const isOwnAlways = ({ event: e, groups }: GroupEvent) =>
    always !== null &&
    readXiboId(e.eventTypeId) === XIBO_EVENT_TYPE.layout &&
    readXiboId(e.campaignId) === always.campaignId &&
    ((alwaysDayPartId !== null && readXiboId(e.dayPartId) === alwaysDayPartId) || isXiboOne(e.isAlways)) &&
    isXiboZero(e.isPriority) &&
    groups.every((g) => g === displayGroupId);
  const own = lowest(read.filter(isOwnAlways), (e) => e.id);
  const toDelete = read.filter((e) => e.id !== own?.id && !allowed.has(e.id));
  const shared = toDelete.filter((e) => e.groups.some((g) => g !== displayGroupId));
  if (shared.length > 0) {
    throw new ManualInterventionError(
      PREPARATION_BLOCKED,
      `Événement(s) Xibo n° ${shared.map((e) => e.id).join(", ")}\u00a0: vise(nt) cet écran (groupe n° ${displayGroupId}) et d'autres écrans. Aucun de ces événements n'a été supprimé. Dans Xibo, retirez cet écran de ces événements, puis relancez la préparation.`,
    );
  }
  return { own: own?.event, toDelete: toDelete.map((e) => e.id) };
}

// --- Opérations communes -------------------------------------------------------

/**
 * T58c : la playlist n'est pas exactement la liste publiée. Une publication en
 * attente ne peut plus compter sur son envoi : elle le refera en entier, ou
 * dira son échec (client désactivé) ; jamais « Publié » à tort.
 */
async function forgetSentContent(c: Ctx): Promise<void> {
  const { deps, job } = c.run;
  if (job.clientId === null) return;
  await deps.db
    .update(jobs)
    .set({ payload: sql`${jobs.payload} - ${PUBLISH_SENT_KEY}::text - ${PUBLISH_WAIT_KEY}::text` })
    .where(
      and(
        eq(jobs.type, "publish"),
        eq(jobs.clientId, job.clientId),
        sql`${jobs.payload} ->> 'screenId' = ${c.screen.id}`,
        inArray(jobs.status, ["pending", "running", "waiting"]),
      ),
    );
}

/**
 * Retire de la playlist tous les widgets qui ne sont ni à un élément de la
 * liste actuelle de l'écran, ni à un élément de sa liste publiée (T58c : une
 * modification sans « Publier » ne change pas ce que l'écran affiche). À la
 * réattribution (ou à la libération) les deux listes ont été vidées : tout
 * part. Le contenu d'un autre client ne doit plus jamais passer sur cet écran.
 * Dans le doute (widget sans média, avec un média inconnu, ou en trop) : retiré.
 * `keepMarks` (arrêt d'un client désactivé, T60) : les marques d'envoi restent.
 * Sans elles, une publication en attente renverrait tout au lieu de dire que le
 * client est désactivé ; la préparation de la réactivation les vérifiera.
 */
async function emptyPlaylist(c: Ctx, playlist: XiboPlaylist, { keepMarks = false } = {}): Promise<void> {
  const { run, screen, xibo } = c;
  const items = await run.data.screenItems.list(run.access, screen.id);
  const listed = new Set(items.map((i) => i.xiboWidgetId).filter((id): id is number => id !== null));
  const missing = await publishedXiboMedia(run, screen);
  const isPublished = (widget: XiboWidget) => takePublished(missing, widget);
  const widgets = playlist.widgets ?? [];
  // Les widgets gardés d'office d'abord : ils comptent comme éléments publiés s'ils le sont.
  const notPublished = widgets.filter((w) => listed.has(w.widgetId)).filter((w) => !isPublished(w));
  const toDelete = widgets.filter((w) => !listed.has(w.widgetId)).filter((w) => !isPublished(w));
  const differs = missing.length > 0 || notPublished.length > 0 || toDelete.length > 0;
  if (differs && !keepMarks) await forgetSentContent(c);
  for (const widget of toDelete) await ignoreNotFound(() => xibo.deleteWidget(widget.widgetId));
}

/** Le groupe dédié ne contient que cet écran : les autres écrans en sont retirés. */
async function keepOnlyThisDisplay(c: Ctx, displayGroupId: number): Promise<void> {
  const { xibo, screen } = c;
  const members = (await xibo.listDisplays({ displayGroupId })).map((d) => d.displayId);
  if (!members.includes(screen.xiboDisplayId)) {
    await xibo.assignDisplaysToGroup(displayGroupId, [screen.xiboDisplayId]);
  }
  const others = members.filter((id) => id !== screen.xiboDisplayId);
  if (others.length > 0) await xibo.unassignDisplaysFromGroup(displayGroupId, others);
}

/**
 * Retire l'écran des AUTRES groupes dédiés à lui (même nom stable, ou ancien
 * identifiant enregistré) : leurs événements ne doivent plus l'atteindre.
 */
async function detachFromOldGroups(c: Ctx, displayGroupId: number): Promise<void> {
  const { xibo, screen, name } = c;
  const old = (await xibo.listDisplayGroups({ displayId: screen.xiboDisplayId })).filter(
    (g) =>
      isStaticGroup(g) &&
      g.displayGroupId !== displayGroupId &&
      (g.displayGroup === name || g.displayGroupId === screen.xiboDisplayGroupId),
  );
  for (const g of old) {
    await ignoreNotFound(() => xibo.unassignDisplaysFromGroup(g.displayGroupId, [screen.xiboDisplayId]));
  }
}

/**
 * Supprime l'ancien layout dédié (il ne diffusait plus la playlist de
 * l'écran). Son événement « toujours » sur le groupe a déjà été supprimé ;
 * s'il est encore planifié ailleurs (ajout à la main), on le garde.
 * T23 : `GET /schedule` peut ignorer ses filtres et renvoyer les événements
 * de tout le CMS (autres clients) : seuls ceux qui visent la campagne propre
 * de CE layout comptent. Campagne inconnue : layout gardé (prudence).
 * T29 : même campagne que le layout actuel → gardé (message dédié) ; un
 * événement renvoyé sans campagne lisible pourrait le viser → gardé.
 */
async function removeStaleLayout(c: Ctx, stale: StaleLayout, current: XiboLayout): Promise<void> {
  const { xibo, run } = c;
  if (stale.layoutId === current.layoutId) return;
  const kept = (why: string) => run.deps.logger.warn(`Tâche ${run.job.id}\u00a0: ancien layout n° ${stale.layoutId} conservé, ${why}.`);
  if (stale.campaignId === null) return kept("sa campagne propre n'est pas connue");
  if (stale.campaignId === current.campaignId) {
    return kept(`il a la même campagne (n° ${stale.campaignId}) que le layout actuel n° ${current.layoutId}`);
  }
  const campaignId = stale.campaignId;
  const events = await xibo.listScheduleEvents({ campaignId });
  const unknown = events.filter((e) => readXiboId(e.campaignId) === null);
  if (unknown.length > 0) {
    return kept(`Xibo a renvoyé ${unknown.length} événement(s) sans campagne lisible (peut-être encore planifié)`);
  }
  const remaining = events.filter((e) => readXiboId(e.campaignId) === campaignId);
  if (remaining.length > 0) {
    run.deps.logger.warn(
      `Tâche ${run.job.id}\u00a0: ancien layout n° ${stale.layoutId} conservé, encore planifié ailleurs (${remaining.length} événement(s)).`,
    );
    return;
  }
  await ignoreNotFound(() => xibo.deleteLayout(stale.layoutId));
}

// --- Préparation ---------------------------------------------------------------

type SaveIds = (patch: Partial<typeof screens.$inferInsert>) => Promise<void>;

async function prepare(c: Ctx, saveIds: SaveIds) {
  const { run, screen, xibo, name } = c;
  const clientId = run.job.clientId!;
  const steps = new StepTracker(run, PREPARE_LABELS);
  const allowed = await clientEventIds(c);

  // 1. Dossier du client (c'est le dossier du client ACTUEL qui est enregistré).
  await steps.start("folder");
  const folderId = (await findOrCreateClientFolder(xibo, clientId)).id;
  await saveIds({ xiboFolderId: folderId });
  await steps.done("folder");

  // T92 : passages des diffusions express pas encore retirées, lus une fois au plus.
  let pending: Promise<Set<number>> | undefined;
  const pendingOnce = () => (pending ??= pendingExpressCampaigns(c, folderId));
  const check = async (displayGroupId: number) => {
    const events = await eventsOfGroup(xibo, displayGroupId);
    return { events, allowed: await withPendingExpress(c, events, allowed, pendingOnce) };
  };

  // 2. Display group dédié, avec cet écran et lui seul.
  await steps.start("displayGroup");
  if (!(await readDisplay(xibo, screen.xiboDisplayId))) throw new JobRefusedError(DISPLAY_GONE);
  let group = await findDisplayGroup(xibo, screen.xiboDisplayGroupId, name);
  // Tous les événements du groupe sont vérifiés AVANT la moindre écriture :
  // un événement partagé avec d'autres écrans bloque tout de suite.
  if (group) {
    const read = await check(group.displayGroupId);
    planEvents(read.events, group.displayGroupId, read.allowed, null);
  }
  if (!group) {
    try {
      group = await xibo.createDisplayGroup({ displayGroup: name, description: GROUP_DESCRIPTION, folderId });
    } catch (error) {
      // Nom déjà pris : le groupe existe (créé juste avant, réponse perdue) ; on le reprend.
      if (!(error instanceof XiboConflictError)) throw error;
      group = await findDisplayGroup(xibo, null, name);
      if (!group) throw error;
      const read = await check(group.displayGroupId);
      planEvents(read.events, group.displayGroupId, read.allowed, null);
    }
  } else if (group.displayGroup !== name) {
    const { displayGroupId, description, folderId: groupFolderId } = group;
    await renameIfPossible(c, `groupe d'écrans n° ${displayGroupId}`, () =>
      xibo.editDisplayGroup(displayGroupId, {
        displayGroup: name,
        description: description ?? GROUP_DESCRIPTION,
        folderId: groupFolderId,
      }),
    );
  }
  const displayGroupId = group.displayGroupId;
  await saveIds({ xiboDisplayGroupId: displayGroupId });
  await keepOnlyThisDisplay(c, displayGroupId);
  await detachFromOldGroups(c, displayGroupId);
  await steps.done("displayGroup");

  // 3. Playlist dédiée, vidée du contenu d'un autre client.
  await steps.start("playlist");
  let playlist = await findPlaylist(xibo, screen.xiboPlaylistId, name);
  if (!playlist) {
    playlist = await xibo.createPlaylist({ name, folderId });
  } else if (playlist.name !== name) {
    const { playlistId, folderId: playlistFolderId } = playlist;
    await renameIfPossible(c, `playlist n° ${playlistId}`, () =>
      xibo.editPlaylist(playlistId, { name, folderId: playlistFolderId }),
    );
  }
  const playlistId = playlist.playlistId;
  await saveIds({ xiboPlaylistId: playlistId });
  await emptyPlaylist(c, playlist);
  await steps.done("playlist");

  // 4. Layout plein écran qui diffuse CETTE playlist, publié.
  await steps.start("layout");
  const found = await findLayoutForPlaylist(
    xibo,
    { layoutId: screen.xiboLayoutId, campaignId: screen.xiboCampaignId },
    playlist,
    name,
  );
  const stale = found.stale;
  let layout = found.layout;
  if (!layout) {
    layout = await xibo.createFullscreenLayout({ id: playlistId, type: "playlist", backgroundColor: "#000000" });
  }
  // Avec un ancien layout à supprimer, on garde son identifiant en base
  // jusqu'à sa suppression (étape 5) : une reprise saura encore le retrouver.
  if (!stale) await saveIds({ xiboLayoutId: layout.layoutId, xiboCampaignId: layout.campaignId });
  if (Number(layout.publishedStatusId) !== 1) {
    try {
      layout = await xibo.publishLayout(layout.layoutId);
    } catch (error) {
      // « Pas un brouillon » : déjà publié (publication faite, réponse perdue).
      // Relu sur le rapport d'utilisation (T23 : caché de GET /layout).
      if (!(error instanceof XiboValidationError)) throw error;
      const layoutId = layout.layoutId;
      const current = (await xibo.listLayoutsUsingPlaylist(playlistId)).find((l) => Number(l.layoutId) === layoutId);
      if (Number(current?.publishedStatusId) !== 1) throw error;
      layout = { ...layout, publishedStatusId: 1 };
    }
  }
  const layoutName = fullscreenLayoutName(name);
  if (layout.layout !== layoutName) {
    const { layoutId, folderId: layoutFolderId } = layout;
    await renameIfPossible(c, `layout n° ${layoutId}`, () =>
      xibo.editLayout(layoutId, { name: layoutName, folderId: layoutFolderId }),
    );
  }
  await steps.done("layout");

  // 5. Événement « toujours » ; événements d'un autre client supprimés
  //    (vérifiés tous avant la première suppression) ; ancien layout supprimé.
  await steps.start("schedule");
  const always = await readAlwaysDayPart(xibo);
  const groupEvents = await check(displayGroupId);
  const plan = planEvents(groupEvents.events, displayGroupId, groupEvents.allowed, {
    campaignId: layout.campaignId,
    dayPartId: always.dayPartId,
  });
  for (const eventId of plan.toDelete) await ignoreNotFound(() => xibo.deleteScheduleEvent(eventId));
  if (!plan.own) {
    await xibo.createScheduleEvent({
      eventTypeId: XIBO_EVENT_TYPE.layout,
      campaignId: layout.campaignId,
      displayGroupIds: [displayGroupId],
      isPriority: 0,
      displayOrder: 0,
      dayPartId: always.dayPartId,
    });
  }
  if (stale) await removeStaleLayout(c, stale, layout);
  await steps.done("schedule");

  // 6. Identifiants enregistrés (tous ensemble, pour confirmation).
  await steps.start("save");
  await saveIds({
    xiboFolderId: folderId,
    xiboDisplayGroupId: displayGroupId,
    xiboPlaylistId: playlistId,
    xiboLayoutId: layout.layoutId,
    xiboCampaignId: layout.campaignId,
  });
  await steps.done("save");

  // 7. collectNow, seulement si l'écran est en ligne. Écran supprimé de Xibo
  //    entre-temps : échec (jamais « réussi » pour un écran qui n'existe plus).
  await steps.start("collect");
  const display = await readDisplay(xibo, screen.xiboDisplayId);
  if (!display) throw new JobRefusedError(DISPLAY_GONE);
  if (isOnline(c, display)) {
    await xibo.collectNow(displayGroupId);
    await steps.done("collect");
  } else {
    await steps.skip("collect", COLLECT_SKIPPED_OFFLINE);
  }
}

// --- Libération ----------------------------------------------------------------

async function release(c: Ctx) {
  const { run, screen, xibo, name } = c;
  const steps = new StepTracker(run, RELEASE_LABELS);

  await steps.start("playlist");
  // Analyse complète (lectures seules) AVANT la moindre suppression.
  const playlist = await findPlaylist(xibo, screen.xiboPlaylistId, name);
  const group = await findDisplayGroup(xibo, screen.xiboDisplayGroupId, name);
  let plan: EventPlan | undefined;
  if (group) {
    // Événement « toujours » de l'écran : il vise la campagne propre de son
    // layout, enregistrée en base (T23 : le layout n'est pas relu, il est
    // caché de GET /layout ; s'il a disparu, Xibo a retiré ses événements).
    const layoutCampaignId = screen.xiboLayoutId !== null ? screen.xiboCampaignId : null;
    const always =
      layoutCampaignId !== null ? { campaignId: layoutCampaignId, dayPartId: (await readAlwaysDayPart(xibo)).dayPartId } : null;
    plan = planEvents(await eventsOfGroup(xibo, group.displayGroupId), group.displayGroupId, new Set(), always);
  }
  if (playlist) {
    await emptyPlaylist(c, playlist);
    await steps.done("playlist");
  } else {
    await steps.skip("playlist", "Playlist de l'écran\u00a0: aucune dans Xibo, rien à vider");
  }

  await steps.start("schedule");
  if (group && plan) {
    for (const eventId of plan.toDelete) await ignoreNotFound(() => xibo.deleteScheduleEvent(eventId));
    await steps.done("schedule");
  } else {
    await steps.skip("schedule", "Événements\u00a0: aucun groupe d'écrans dans Xibo, rien à retirer");
  }

  await steps.start("collect");
  if (group && isOnline(c, await readDisplay(xibo, screen.xiboDisplayId))) {
    await xibo.collectNow(group.displayGroupId);
    await steps.done("collect");
  } else {
    await steps.skip("collect", group ? COLLECT_SKIPPED_OFFLINE : "Synchronisation de l'écran\u00a0: rien à synchroniser");
  }
}

// --- Client désactivé (T32) -------------------------------------------------

/**
 * T32 : forme de l'événement « toujours » d'un écran (même règle que la
 * préparation, valeurs lues strictement comme T31) : mise en page, créneau
 * Always, sans priorité, qui vise ce groupe d'écrans (et peut-être d'autres :
 * l'arrêt refuse alors de le supprimer). La campagne reste à vérifier : c'est
 * elle qui dit si l'événement est bien celui de l'écran.
 */
function isAlwaysLayoutEvent({ event: e, groups }: GroupEvent, displayGroupId: number, alwaysDayPartId: number): boolean {
  const isOne = (v: unknown) => v === 1 || v === "1";
  const isZero = (v: unknown) => v === 0 || v === "0";
  return (
    readXiboId(e.eventTypeId) === XIBO_EVENT_TYPE.layout &&
    (readXiboId(e.dayPartId) === alwaysDayPartId || isOne(e.isAlways)) &&
    isZero(e.isPriority) &&
    groups.includes(displayGroupId)
  );
}

/** T32 : message de la tâche d'arrêt quand l'équipe Tevee doit intervenir (jamais « arrêté »). */
export const SUSPEND_BLOCKED = "Arrêt de la diffusion de l'écran bloqué\u00a0: l'équipe Tevee doit intervenir.";

/** T77a : phrase de l'alerte, vide si cette tentative n'a encore rien retiré. */
const alreadyRemoved = (removed: GroupEvent[]) =>
  removed.length === 0
    ? ""
    : ` ${agree(removed.length, "Déjà retiré de cet écran\u00a0: événement", "Déjà retirés de cet écran\u00a0: événements")} « toujours » n° ${removed.map((e) => readXiboId(e.event.eventId)).join(", ")}.`;

/**
 * Retire ces événements « toujours » de l'écran. Tout est vérifié AVANT la
 * moindre suppression ; en cas de doute, aucun n'est supprimé et la tâche
 * échoue (alerte) : jamais un faux « arrêté ». `removed` : ceux que cette même
 * tentative a déjà retirés (T77a : l'alerte le dit, et ne parle sinon que des
 * événements en cause, car une tentative précédente a pu en retirer aussi).
 */
async function removeAlwaysEvents(c: Ctx, displayGroupId: number, own: GroupEvent[], removed: GroupEvent[] = []): Promise<void> {
  const unreadable = own.filter((e) => readXiboId(e.event.eventId) === null);
  if (unreadable.length > 0) {
    throw new ManualInterventionError(
      SUSPEND_BLOCKED,
      `Xibo a renvoyé ${unreadable.length} ${agree(unreadable.length, "événement", "événements")} « toujours » au numéro illisible sur le groupe n° ${displayGroupId}\u00a0: ${agree(unreadable.length, "il n'a pas été supprimé", "ils n'ont pas été supprimés")}.${alreadyRemoved(removed)} Retirer à la main la diffusion permanente de cet écran (client désactivé).`,
    );
  }
  // Diffusion permanente qui vise aussi d'autres écrans : la supprimer les
  // couperait ; la garder laisserait la liste à l'écran du client désactivé.
  const shared = own.filter((e) => e.groups.some((g) => g !== displayGroupId));
  if (shared.length > 0) {
    throw new ManualInterventionError(
      SUSPEND_BLOCKED,
      agree(
        shared.length,
        `Client désactivé\u00a0: l'événement « toujours » n° ${shared.map((e) => String(e.event.eventId)).join(", ")} de cet écran (groupe n° ${displayGroupId}) vise aussi d'autres écrans. Il n'a pas été supprimé\u00a0: la liste est encore diffusée.${alreadyRemoved(removed)} Dans Xibo, retirez cet écran de cet événement (ou l'événement s'il n'a rien à faire ailleurs), puis réactivez et désactivez le client.`,
        `Client désactivé\u00a0: les événements « toujours » n° ${shared.map((e) => String(e.event.eventId)).join(", ")} de cet écran (groupe n° ${displayGroupId}) visent aussi d'autres écrans. Ils n'ont pas été supprimés\u00a0: la liste est encore diffusée.${alreadyRemoved(removed)} Dans Xibo, retirez cet écran de ces événements (ou les événements qui n'ont rien à faire ailleurs), puis réactivez et désactivez le client.`,
      ),
    );
  }
  for (const e of own) await ignoreNotFound(() => c.xibo.deleteScheduleEvent(readXiboId(e.event.eventId)!));
}

/**
 * T76 : parmi les événements « toujours » du groupe qui ne visent PAS la
 * campagne enregistrée (`others`), ceux de l'écran quand même : leur mise en
 * page diffuse sa playlist dédiée, d'après le rapport d'utilisation de Xibo
 * (mise en page recréée par une préparation interrompue avant d'enregistrer
 * ses identifiants ; même règle que `findLayoutForPlaylist`). Les autres,
 * posés à la main, ne sont pas à nous : pas renvoyés, jamais touchés. Aucun
 * appel à Xibo s'il n'y a rien à vérifier (cas normal).
 * Sans certitude, jamais « arrêté » : réponse inattendue de Xibo → erreur
 * réessayable ; mise en page inconnue qui diffuse la liste → alerte admin
 * (`removed` : déjà retirés par cette tentative, pour le texte de l'alerte).
 */
async function unsavedAlwaysEvents(c: Ctx, others: GroupEvent[], removed: GroupEvent[]): Promise<GroupEvent[]> {
  if (others.length === 0) return [];
  const { screen, xibo, name } = c;
  const playlist = await findPlaylist(xibo, screen.xiboPlaylistId, name);
  if (!playlist) return []; // Plus de liste dans Xibo : aucune mise en page ne la diffuse.
  const rows = await xibo.listLayoutsUsingPlaylist(playlist.playlistId);
  if (rows.length === 0) return [];
  // Campagne absente d'une ligne : `layoutFromUsage` lève une erreur réessayable.
  const layouts = rows.map(layoutFromUsage);
  if (others.some((e) => readXiboId(e.event.campaignId) === null)) {
    throw new XiboUnexpectedResponseError(
      "Réponse inattendue de Xibo pour GET /schedule\u00a0: événement « toujours » sans campagne lisible.",
      { operation: "GET /schedule" },
    );
  }
  const found = others.flatMap((e) => {
    const layout = layouts.find((l) => l.campaignId === readXiboId(e.event.campaignId));
    return layout ? [{ e, layout }] : [];
  });
  const foreign = found.filter(({ layout: l }) => !isScreenLayout(l, screen.xiboLayoutId, name, playlist.name));
  if (foreign.length > 0) {
    const eventIds = foreign.map(({ e }) => String(e.event.eventId)).join(", ");
    const layoutIds = [...new Set(foreign.map(({ layout: l }) => l.layoutId))];
    const layouts = `${agree(layoutIds.length, "une mise en page", "des mises en page")} que l'application ne reconnaît pas (n° ${layoutIds.join(", ")})`;
    throw new ManualInterventionError(
      SUSPEND_BLOCKED,
      agree(
        foreign.length,
        `Client désactivé\u00a0: l'événement « toujours » n° ${eventIds} diffuse encore la liste de cet écran avec ${layouts}. Il n'a pas été supprimé.${alreadyRemoved(removed)} Dans Xibo, retirez-le s'il ne doit plus passer, puis relancez l'arrêt.`,
        `Client désactivé\u00a0: les événements « toujours » n° ${eventIds} diffusent encore la liste de cet écran avec ${layouts}. Ils n'ont pas été supprimés.${alreadyRemoved(removed)} Dans Xibo, retirez ceux qui ne doivent plus passer, puis relancez l'arrêt.`,
      ),
    );
  }
  return found.map(({ e }) => e);
}

/**
 * Retire l'événement « toujours » de l'écran (et ses doublons), puis de sa
 * liste ce qui n'est pas au client (T60 : écran reçu d'un autre client juste
 * avant l'arrêt) ; le groupe, la playlist et le layout restent. Les passages des
 * campagnes et de la diffusion express sont retirés par leurs propres tâches.
 * Un événement « toujours » au numéro illisible n'est jamais supprimé à
 * l'aveugle : la tâche échoue avec une alerte admin (comme la préparation).
 */
async function suspend(c: Ctx) {
  const { run, screen, xibo, name } = c;
  const steps = new StepTracker(run, SUSPEND_LABELS);
  await steps.start(SUSPEND_STEP_KEY);
  const group = await findDisplayGroup(xibo, screen.xiboDisplayGroupId, name);
  // Campagne propre du layout de l'écran, enregistrée en base (T23 : le layout est caché de GET /layout).
  const layoutCampaignId = screen.xiboLayoutId !== null ? screen.xiboCampaignId : null;
  let removed = 0;
  if (group) {
    const { displayGroupId } = group;
    const { dayPartId } = await readAlwaysDayPart(xibo);
    const always = (await eventsOfGroup(xibo, displayGroupId)).filter((e) => isAlwaysLayoutEvent(e, displayGroupId, dayPartId));
    const isSaved = (e: GroupEvent) => layoutCampaignId !== null && readXiboId(e.event.campaignId) === layoutCampaignId;
    const own = always.filter(isSaved);
    // La coupure certaine d'abord : une panne pendant la recherche ne la retarde pas.
    await removeAlwaysEvents(c, displayGroupId, own);
    const unsaved = await unsavedAlwaysEvents(c, always.filter((e) => !isSaved(e)), own);
    await removeAlwaysEvents(c, displayGroupId, unsaved, own);
    removed = own.length + unsaved.length;
  }
  if (!group || (layoutCampaignId === null && removed === 0)) {
    await steps.skip(SUSPEND_STEP_KEY, SUSPEND_NOT_PREPARED);
  } else {
    run.deps.logger.warn(
      `Tâche ${run.job.id}\u00a0: client désactivé, diffusion permanente de l'écran « ${screen.name} » retirée (${removed} événement(s)).`,
    );
    await steps.done(SUSPEND_STEP_KEY);
  }

  await steps.start("collect");
  const collected = group !== undefined && isOnline(c, await readDisplay(xibo, screen.xiboDisplayId));
  if (collected) await xibo.collectNow(group.displayGroupId);
  // T60 : après la coupure, qu'un refus de Xibo ici ne doit ni empêcher ni retarder.
  const playlist = await findPlaylist(xibo, screen.xiboPlaylistId, name);
  if (playlist) await emptyPlaylist(c, playlist, { keepMarks: true });
  if (collected) {
    await steps.done("collect");
  } else {
    await steps.skip("collect", group ? COLLECT_SKIPPED_OFFLINE : "Synchronisation de l'écran\u00a0: rien à synchroniser");
  }
}

export const prepareScreenHandler: JobHandler = {
  // Chaque étape commence par chercher l'objet dans Xibo avant de le créer :
  // après un résultat incertain, refaire la tâche ne crée pas de doublon.
  verifyUncertain: async () => "retry",

  async run(run: JobRun) {
    const { job, access, data, deps } = run;
    const screenId = job.payload.screenId;
    if (typeof screenId !== "string" || screenId === "") {
      throw new JobRefusedError("Préparation invalide\u00a0: écran non précisé.");
    }
    // T32 : client désactivé → retrait de la liste habituelle seulement, jamais de préparation.
    const suspended = job.clientId !== null && !(await isJobClientActive(run));
    // Relecture via la garde, limitée au client du job (payload non fiable).
    let screen: Screen;
    try {
      screen = await data.screens.get(access, screenId);
    } catch (error) {
      if (!suspended || !(error instanceof NotFoundError)) throw error;
      // Écran retiré du client (ou attribué à un autre) pendant la désactivation : pas concerné.
      deps.logger.warn(`Tâche ${job.id}\u00a0: client désactivé, écran ${screenId} plus à ce client, rien retiré.`);
      await run.setSteps([{ key: SUSPEND_STEP_KEY, label: SUSPEND_NOT_CONCERNED, status: "skipped" }]);
      return { status: "succeeded" };
    }
    // Règle commune : l'écran appartient au client de la tâche au démarrage…
    await assertScreenStillOwned(run, screen.id);
    // … et avant chaque écriture dans Xibo.
    const xibo = guardXiboWrites(deps.xibo, () => assertScreenStillOwned(run, screen.id));
    const c: Ctx = { run, screen, xibo, name: screenObjectName(screen.id) };

    // Écriture système, seulement si l'écran a toujours le même client.
    const saveIds: SaveIds = async (patch) => {
      const rows = await deps.db
        .update(screens)
        .set(patch)
        .where(
          and(
            eq(screens.id, screen.id),
            job.clientId === null ? isNull(screens.clientId) : eq(screens.clientId, job.clientId),
          ),
        )
        .returning({ id: screens.id });
      if (rows.length === 0) throw new JobRefusedError("L'écran a été réattribué pendant la préparation\u00a0: arrêt.");
    };

    try {
      if (job.clientId === null) await release(c);
      else if (suspended) await suspend(c);
      else await prepare(c, saveIds);
    } catch (error) {
      if (error instanceof ManualInterventionError && !(await hasNewerPrepareJob(deps, job))) {
        await raiseAdminAlert(
          run,
          PREPARE_SCREEN_ALERT,
          `Écran « ${screen.name} » (écran Xibo n° ${screen.xiboDisplayId})\u00a0: ${error.adminDetail}`,
        );
      }
      throw error;
    }
    return { status: "succeeded" };
  },
};
