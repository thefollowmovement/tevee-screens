// Tâche « sync_campaign » (T09b) : fait converger Xibo vers notre base, qui
// fait foi. Une seule tâche active par campagne (index jobs_campaign_active_idx) ;
// une demande arrivée pendant l'exécution incrémente `syncRequests` et la tâche
// recommence avec l'état le plus récent (réussite conditionnelle du runner).
//
// Campagne active :
//   1. contenu PLEIN ÉCRAN (T22, fullscreen-content.ts) : pour chaque design,
//      une playlist dédiée `tevee-campagne-<id>-<signature>-<n>` (le média
//      seul, durée du média) et un layout `type=playlist` du même nom, publié ;
//      les layouts sont regroupés dans une campagne Xibo
//      `tevee-campagne-<id>-<signature>` rangée dans le dossier du client. La
//      signature dépend de la liste des médias (et de la forme du contenu,
//      `CONTENT_FORMAT`) : si elle change, un NOUVEAU contenu est construit
//      (l'ancien reste en place tant que les événements le visent ; un ancien
//      contenu `type=media` d'avant T22 est ainsi remplacé sans coupure) ;
//   2. événements : un par écran (display group dédié), type campagne, partie
//      horaire de `toXiboSchedule`. Événement déjà enregistré → mis à jour
//      (PUT, même eventId) ; écran ajouté → création ; écran retiré → suppression ;
//   3. nettoyage : tout contenu `tevee-campagne-<id>-…` qui n'est plus le
//      contenu actuel est supprimé (campagne Xibo, puis layouts, puis
//      playlists dédiées).
// En pause : événements supprimés, contenu actuel conservé (T91, T93 : tout
// autre contenu, gardé faute de visuel vérifié ou laissé par une mise à jour
// ratée, est retiré, au mieux ; `cleanupAfterStop`).
// Client désactivé (T32) : comme une pause, quel que soit le statut en base.
// Suppression demandée : événements, puis contenu, puis la ligne en base.
// Dans les trois cas, les événements NON enregistrés en base qui visent l'un
// des contenus de la campagne (actuel ou ancien) sont aussi supprimés.
//
// T24 : une fois les événements écrits (créés, mis à jour ou supprimés),
// collectNow sur chaque groupe d'écrans touché — anciens ET nouveaux écrans —,
// une seule fois par groupe et par passage, seulement sur les groupes des
// écrans du client de la tâche. Sans ce signal, l'écran n'apprend le
// changement qu'à sa prochaine vérification (intervalle de son profil). Un
// échec du signal est écrit au journal du worker et ne fait jamais échouer
// la campagne.
//
// T27 : une campagne Xibo RÉUTILISÉE est relue (liste de ses layouts) et sa
// liste rétablie si elle diffère du contenu (layout supprimé à la main puis
// reconstruit, layout ajouté à la main, ordre) ; aucune écriture sinon.
// T30a : seulement une campagne Xibo dont la ligne porte le dossier du client
// (sinon une neuve est créée) ; supprimée entre la lecture et la réécriture
// (404 de Xibo) → recréée dans le même passage (au plus une fois).
// T31 : la même règle (`isOurXiboCampaign`) vaut pour le ménage, pause et
// suppression comprises : un numéro enregistré en base qui désigne la campagne
// Xibo d'un autre (autre dossier, autre nom) n'est jamais touché. Les campagnes
// Xibo précédentes de cette campagne restent en base (`xibo_previous_campaigns`)
// jusqu'à ce que le ménage les ait retirées.
// T31b : de même, un ÉVÉNEMENT enregistré en base n'est supprimé ou réécrit
// qu'après relecture du planning, s'il est à nous (`ownRecordedEvents`) ;
// sinon sa ligne est oubliée et il n'est jamais touché.
// T31c : un événement au type absent ou illisible n'est jugé que sur sa
// campagne Xibo et ses groupes d'écrans, la même règle pour les événements
// enregistrés et pour le ménage (`eventTypeOf`) : plus de double passage.
// T86 : Xibo peut répondre à une modification d'événement sans dire s'il l'a
// prise (`[]`). Les événements sont donc relus après ; s'il est prouvé que l'un
// d'eux a gardé son ancienne valeur (`verifyUpdates`), la tâche échoue AVANT le
// ménage : l'écran garde ce qu'il montrait. T91 : après un changement de visuel,
// l'ancien contenu n'est retiré que si le visuel demandé a été clairement relu.
//
// IDEMPOTENT : chaque objet est cherché (playlist par son nom exact dans le
// dossier du client, layout par le rapport d'utilisation de sa playlist —
// Xibo cache les layouts plein écran de GET /layout —, campagne Xibo par son
// nom) avant d'être créé, et chaque identifiant est enregistré dès qu'il est
// connu. Un événement créé dont la réponse s'est perdue est retrouvé par
// (groupe d'écrans, campagne Xibo) et repris.
//
// Écritures en base : accès système (comme prepare-screen), toujours limitées
// au client de la tâche. Lectures : via la garde, avec le contexte du job.
//
// T19b2 (video-loop-pass.ts, même mécanique que T19b1) : campagne dont la
// liste ne contient qu'UN design, une vidéo → la playlist de son layout
// contient la VERSION LONGUE de la vidéo (T19a) si elle existe et est prête
// dans Xibo ; sinon l'original, tout de suite (une campagne n'attend jamais la
// version longue). S'il faut la fabriquer, la campagne est d'abord mise en
// place avec l'original, puis la tâche passe dans la file vidéo (T54,
// `CAMPAIGN_VIDEO_KEY`) et revient dans la file générale : version longue
// prête → la playlist bascule dessus. Clé, signature et noms du contenu
// restent ceux du fichier d'origine : passer de l'un à l'autre ne change que
// le widget de la playlist (ni layout, ni campagne Xibo, ni événement neufs).
// Ménage des versions longues du client après un changement de contenu, une
// pause et une suppression.
import { createHash } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import { CAMPAIGN_SYNC_REQUESTS_KEY, NotFoundError, type Campaign, type CampaignXiboEvent, type Media } from "@/server/auth";
import { toXiboSchedule } from "@/server/campaigns";
import { AIRING_KEY, readAirings, timingOf, type Airing } from "@/server/campaigns/airing";
import { parisDayOf } from "@/server/campaigns/calendar";
import { CAMPAIGN_MESSAGES } from "@/server/campaigns/sync-messages";
import { campaignJobHistory } from "@/server/campaigns/sync-state";
import { campaignXiboEvents, campaigns, clients, jobs, type JobStep, type XiboPreviousCampaign } from "@/server/db/schema";
import {
  findClientFolder,
  findOrCreateClientFolder,
  isXiboRefusal,
  XIBO_EVENT_TYPE,
  XiboError,
  XiboNotFoundError,
  XiboUnavailableError,
  XiboUnexpectedResponseError,
  readDisplayGroupId,
  readXiboId,
  type XiboCampaign,
  type XiboClient,
  type XiboScheduleEvent,
  type XiboScheduleInput,
} from "@/server/xibo";
import {
  createdLayoutIds,
  ensureFullscreenContent,
  exactly,
  findDedicatedPlaylists,
  ignoreNotFound,
  layoutsOfPlaylist,
  prefixed,
  rememberCreatedLayout,
  type Ownership,
} from "./fullscreen-content";
import type { WorkerDeps } from "../deps";
import { logError, logJsonValue, logValue } from "../log-text";
import { isJobClientActive } from "./client-active";
import { MediaConvertingError, waitForMedia } from "./media-ready";
import { CAMPAIGN_VIDEO_KEY } from "./queues";
import { JobRefusedError, recheckIfRequested, type JobHandler, type JobOutcome, type JobRun } from "./runner";
import { contentOfRow, ignoredTeamText, keptForLog, keptForTeam, keptValues, readContent, type ScheduleTiming } from "./schedule-check";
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

/** Préfixe stable de tous les objets Xibo d'une campagne. */
export function campaignObjectPrefix(campaignId: string): string {
  return `tevee-campagne-${campaignId}-`;
}

/**
 * T22 : forme du contenu (playlist dédiée + layout `type=playlist`). Entre
 * dans la signature et la clé : un contenu d'avant T22 (layouts `type=media`,
 * affichés en petit) n'a jamais la même signature, il est donc remplacé.
 */
export const CONTENT_FORMAT = "playlist";

/** Clé du contenu enregistrée en base (`xibo_content_key`). */
export function contentKey(xiboMediaIds: readonly number[]): string {
  return `${CONTENT_FORMAT}:${xiboMediaIds.join(",")}`;
}

/** Signature courte du contenu (forme + médias Xibo dans l'ordre). */
export function contentSignature(xiboMediaIds: readonly number[]): string {
  return signatureOfKey(contentKey(xiboMediaIds));
}

/** Signature courte d'une clé de contenu (`xibo_content_key`). */
const signatureOfKey = (key: string) => createHash("sha256").update(key).digest("hex").slice(0, 10);

/** Messages visibles du commerçant : sans jargon technique (partagés avec l'interface). */
export { CAMPAIGN_MESSAGES };

/** T20 : messages d'un design en cours de préparation dans Xibo. */
const MEDIA_READY_MESSAGES = {
  tooLarge: CAMPAIGN_MESSAGES.mediaTooLarge,
  waiting: CAMPAIGN_MESSAGES.mediaPreparing,
  timeout: CAMPAIGN_MESSAGES.mediaPreparingTimeout,
} as const;

const LABELS = {
  content: "Designs de la campagne préparés",
  events: "Horaires envoyés aux écrans",
  cleanup: "Ancien contenu retiré",
} as const;
const PAUSE_LABELS = { events: "Passages retirés des écrans" } as const;
const SUSPEND_LABELS = { events: "Passages retirés des écrans (client désactivé)" } as const;
const DELETE_LABELS = { events: "Passages retirés des écrans", cleanup: "Contenu retiré", row: "Campagne supprimée" } as const;

class Steps<K extends string> {
  #steps: JobStep[];
  constructor(
    private readonly run: JobRun,
    labels: Record<K, string>,
  ) {
    this.#steps = (Object.keys(labels) as K[]).map((key) => ({ key, label: labels[key], status: "pending" }));
  }
  async #set(key: K, status: JobStep["status"]) {
    this.#steps = this.#steps.map((s) => (s.key === key ? { ...s, status } : s));
    await this.run.setSteps(this.#steps, status === "running" ? key : null);
  }
  start = (key: K) => this.#set(key, "running");
  done = (key: K) => this.#set(key, "succeeded");
  skip = (key: K) => this.#set(key, "skipped");
}

const lowest = <T>(items: T[], id: (item: T) => number): T | undefined => [...items].sort((a, b) => id(a) - id(b))[0];

interface Ctx {
  run: JobRun;
  xibo: XiboClient;
  campaign: Campaign;
  clientId: string;
  /** T24 : groupes d'écrans dont les événements ont été écrits pendant ce passage. */
  touched: Set<number>;
  /**
   * T30a : campagne Xibo enregistrée en base AVANT ce passage (numéro et nom
   * attendu, dérivé de la clé de contenu enregistrée), et T31 : les campagnes
   * Xibo précédentes pas encore retirées. Seul moyen de reconnaître nos
   * campagnes si Xibo ne renvoie pas `folderId`.
   */
  recorded: XiboPreviousCampaign[];
  /** T31 : campagnes Xibo créées ou reconnues à nous pendant ce passage (contenu actuel). */
  confirmed: Set<number>;
  /** T72 : passages écrits, ou peut-être écrits, par cette tâche (copie de `payload.airing`) ; `null` : rien noté. */
  airing: Airing[] | null;
  /** T19b2 : outils et limites de la version longue (réduits dans les tests). */
  options: VideoLoopOptions;
}

/** Nom exact de la campagne Xibo d'une clé de contenu (`null` : clé inconnue). */
const xiboCampaignName = (campaignId: string, key: string | null) =>
  key === null ? null : `${campaignObjectPrefix(campaignId)}${signatureOfKey(key)}`;

/**
 * T31 (tour 2) : lecture défensive de `campaigns.xibo_previous_campaigns`.
 * La colonne n'est écrite que par le worker, mais une base restaurée ou
 * retouchée à la main peut y mettre n'importe quoi : pas une liste → `[]` ;
 * seules les entrées objets au numéro lisible (`readXiboId`, normalisé) sont
 * gardées ; `name` seulement si c'est un texte, sinon `null` (alors, sans
 * dossier, jamais reconnue à nous). Jamais d'exception.
 */
export function readPreviousCampaigns(value: unknown): XiboPreviousCampaign[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((entry: unknown) => {
    if (typeof entry !== "object" || entry === null || Array.isArray(entry)) return [];
    const { xiboCampaignId: rawId, name } = entry as { xiboCampaignId?: unknown; name?: unknown };
    const xiboCampaignId = readXiboId(rawId);
    return xiboCampaignId === null ? [] : [{ xiboCampaignId, name: typeof name === "string" ? name : null }];
  });
}

/** La valeur brute de la colonne est-elle déjà une liste vide (rien à réparer ni à oublier) ? */
const isEmptyList = (value: unknown) => Array.isArray(value) && value.length === 0;

/** T30a / T31 : campagnes Xibo enregistrées pour cette campagne Tevee (actuelle puis précédentes). */
function recordedXiboCampaigns(campaign: Campaign): XiboPreviousCampaign[] {
  const current =
    campaign.xiboCampaignId === null
      ? []
      : [{ xiboCampaignId: campaign.xiboCampaignId, name: xiboCampaignName(campaign.id, campaign.xiboContentKey) }];
  return [...current, ...readPreviousCampaigns(campaign.xiboPreviousCampaigns)];
}

/** T31 (tour 2) : une ligne au journal du worker si des entrées illisibles de la colonne sont écartées. */
function warnDiscardedPrevious(c: Ctx): void {
  const raw: unknown = c.campaign.xiboPreviousCampaigns;
  const kept = readPreviousCampaigns(raw).length;
  if (Array.isArray(raw) && raw.length === kept) return;
  const what = Array.isArray(raw) ? `${raw.length - kept} entrée(s) illisible(s) écartée(s)` : "valeur qui n'est pas une liste, ignorée";
  warnOf(c)(`campagnes Xibo précédentes enregistrées en base\u00a0: ${what} (jamais transmises à Xibo, la liste sera réparée au ménage).`);
}

/**
 * T30a : une ligne de GET /campaign (déjà filtrée : numéro lisible, non
 * propre à un layout, nom attendu) est-elle À NOUS ?
 * - `folderId` présent (même `null` ou illisible) : seulement s'il est égal
 *   au dossier du client ;
 * - `folderId` ABSENT : seulement si c'est une campagne Xibo enregistrée en
 *   base pour cette campagne Tevee (actuelle ou précédente, T31) : même numéro
 *   ET nom exact attendu. Jamais une autre ligne sans dossier : on ne sait pas
 *   à quel client elle est.
 */
function isOurXiboCampaign(c: Ctx, x: XiboCampaign, campaignId: number, folderId: number | undefined): boolean {
  if (x.folderId !== undefined) return folderId !== undefined && readXiboId(x.folderId) === folderId;
  return c.recorded.some((r) => r.xiboCampaignId === campaignId && r.name !== null && x.campaign === r.name);
}

/** Raison (journal du worker) pour laquelle une ligne n'est pas à nous. */
const notOursReason = (x: XiboCampaign) =>
  x.folderId !== undefined ? "pas dans le dossier du client" : "sans dossier et pas une campagne Xibo enregistrée pour cette campagne\u00a0: pas à nous";

const warnOf = (c: Ctx) => (message: string) => c.run.deps.logger.warn(`Tâche ${c.run.job.id} (sync_campaign)\u00a0: ${message}`);

// --- Écritures système en base (limitées au client de la tâche) -----------------

const campaignOfJob = (c: Ctx) => and(eq(campaigns.id, c.campaign.id), eq(campaigns.clientId, c.clientId));

async function saveContent(
  c: Ctx,
  content: { xiboCampaignId: number | null; xiboLayoutIds: number[]; xiboContentKey: string | null },
): Promise<void> {
  // T31 : la campagne Xibo remplacée par une autre reste en base (numéro et nom
  // exact) jusqu'au ménage ; celle qui redevient l'actuelle en sort.
  const old = c.campaign.xiboCampaignId;
  const previous = readPreviousCampaigns(c.campaign.xiboPreviousCampaigns).filter((p) => p.xiboCampaignId !== content.xiboCampaignId);
  if (old !== null && content.xiboCampaignId !== null && old !== content.xiboCampaignId && !previous.some((p) => p.xiboCampaignId === old)) {
    previous.push({ xiboCampaignId: old, name: xiboCampaignName(c.campaign.id, c.campaign.xiboContentKey) });
  }
  await writeContent(c, { ...content, xiboPreviousCampaigns: previous });
}

/** Écrit le contenu enregistré tel quel (`saveContent` y ajoute la campagne Xibo remplacée). */
async function writeContent(
  c: Ctx,
  values: { xiboCampaignId: number | null; xiboLayoutIds: number[]; xiboContentKey: string | null; xiboPreviousCampaigns: XiboPreviousCampaign[] },
): Promise<void> {
  const rows = await c.run.deps.db.update(campaigns).set(values).where(campaignOfJob(c)).returning({ id: campaigns.id });
  if (rows.length === 0) throw new JobRefusedError("La campagne n'existe plus.");
  c.campaign = { ...c.campaign, ...values };
}

/**
 * T31 : campagnes Xibo précédentes oubliées, une fois retirées par le ménage.
 * Tour 2 : une valeur brute mal formée (pas une liste, entrées illisibles) est
 * aussi remise à `[]` (réparation).
 */
async function forgetPreviousCampaigns(c: Ctx): Promise<void> {
  if (isEmptyList(c.campaign.xiboPreviousCampaigns)) return;
  const rows = await c.run.deps.db
    .update(campaigns)
    .set({ xiboPreviousCampaigns: [] })
    .where(campaignOfJob(c))
    .returning({ id: campaigns.id });
  if (rows.length === 0) throw new JobRefusedError("La campagne n'existe plus.");
  c.campaign = { ...c.campaign, xiboPreviousCampaigns: [] };
}

/** Enregistre un événement ; `false` si son numéro est déjà enregistré (ici ou pour une autre campagne). */
async function recordEvent(c: Ctx, xiboEventId: number, displayGroupId: number): Promise<boolean> {
  const rows = await c.run.deps.db
    .insert(campaignXiboEvents)
    .values({ campaignId: c.campaign.id, xiboEventId, displayGroupId })
    .onConflictDoNothing()
    .returning({ id: campaignXiboEvents.id });
  return rows.length > 0;
}

/**
 * T72 : garde dans la tâche la liste des passages écrits ou peut-être écrits
 * (pour l'affichage seulement). `[]` : tous les passages sont retirés ;
 * `null` : rien n'a été écrit (clé retirée), ce qui précède compte toujours.
 */
async function saveAiring(c: Ctx, airing: Airing[] | null): Promise<void> {
  if (JSON.stringify(airing) === JSON.stringify(c.airing)) return;
  // T174 : sous bail (`null` : clé retirée). Bail perdu → `JobLeaseLostError`, `c.airing` inchangé.
  await c.run.writePayloadKey(AIRING_KEY, airing ?? undefined);
  c.airing = airing;
}

/**
 * T72 : écrit un événement en notant AVANT l'horaire envoyé : si la réponse se
 * perd, l'ancien et le nouvel horaire restent possibles. Refusé par Xibo : la
 * note redevient ce qu'elle était (absente si rien n'était noté). N'influence jamais ce qui est écrit dans Xibo.
 */
async function writeNoted<T>(c: Ctx, group: number, write: () => Promise<T>): Promise<T> {
  const before = c.airing;
  const timing = timingOf(c.campaign);
  const known = before?.some((a) => a.group === group && JSON.stringify(a.timing) === JSON.stringify(timing));
  // T174 : bail perdu → `JobLeaseLostError` AVANT `write` : aucun événement écrit dans Xibo sans sa note.
  if (!known) await saveAiring(c, [...(before ?? []), { group, timing }]);
  try {
    return await write();
  } catch (error) {
    // T174 : bail perdu ici → `JobLeaseLostError` à la place du refus (aucun appel Xibo ensuite).
    if (!known && isXiboRefusal(error)) await saveAiring(c, before);
    throw error;
  }
}

async function forgetEvent(c: Ctx, event: CampaignXiboEvent): Promise<void> {
  await c.run.deps.db
    .delete(campaignXiboEvents)
    .where(and(eq(campaignXiboEvents.id, event.id), eq(campaignXiboEvents.campaignId, c.campaign.id)));
}

// --- Contenu (playlists + layouts + campagne Xibo) --------------------------------

/** Contenu Xibo actuel : la campagne Xibo, ses layouts et leurs playlists dédiées. */
interface Content {
  xiboCampaignId: number | null;
  xiboLayoutIds: number[];
  playlistIds: number[];
}

/**
 * Contenu Xibo de la liste de médias actuelle : chaque objet est retrouvé
 * (playlist par son nom, layout par le rapport d'utilisation de la playlist,
 * campagne Xibo par son nom) ou construit. Pas de raccourci par les
 * identifiants enregistrés : Xibo cache les layouts plein écran de
 * GET /layout, on ne peut pas y vérifier qu'ils existent encore (T22/T23).
 * T19b2 : `loop` (seulement pour une liste d'un seul design) : version longue
 * mise dans la playlist à la place de l'original (repli sur l'original à la
 * moindre erreur de Xibo, `withLoopFallback`). Clé, signature et noms restent
 * ceux des fichiers d'origine (`xiboMediaIds`) : aucun faux changement de contenu.
 */
async function ensureContent(c: Ctx, xiboMediaIds: number[], displayGroupIds: number[], loop: number | null = null): Promise<Content> {
  const key = contentKey(xiboMediaIds);
  const { xibo } = c;
  const base = `${campaignObjectPrefix(c.campaign.id)}${contentSignature(xiboMediaIds)}`;
  const folder = await findOrCreateClientFolder(xibo, c.clientId);
  const layoutIds: number[] = [];
  const playlistIds: number[] = [];
  for (const [index, mediaId] of xiboMediaIds.entries()) {
    const put = (xiboMediaId: number) =>
      ensureFullscreenContent(xibo, {
        folderId: folder.id,
        name: `${base}-${index + 1}`,
        xiboMediaId,
        messages: MEDIA_READY_MESSAGES,
        createdIds: createdLayoutIds(c.run),
        onLayoutCreated: (layoutId) => rememberCreatedLayout(c.run, layoutId),
        warn: warnOf(c),
      });
    const { playlist, layout } = xiboMediaIds.length === 1 ? await withLoopFallback(mediaId, loop, put, warnOf(c)) : await put(mediaId);
    layoutIds.push(layout.layoutId);
    playlistIds.push(playlist.playlistId);
  }
  const xiboCampaignId = await ensureXiboCampaign(c, { name: base, folderId: folder.id, layoutIds }, displayGroupIds);
  // T93 : les layouts notés avant (ancien contenu, peut-être d'avant T22 et connus seulement par leur
  // numéro) restent notés après ceux du contenu actuel, jusqu'à ce que le ménage les ait effacés.
  const extras = c.campaign.xiboLayoutIds.filter((id) => !layoutIds.includes(id));
  await saveContent(c, { xiboCampaignId, xiboLayoutIds: [...layoutIds, ...extras], xiboContentKey: key });
  return { xiboCampaignId, xiboLayoutIds: layoutIds, playlistIds };
}

/**
 * Campagne Xibo À NOUS au nom exact `name` : non propre à un layout, et dont
 * la ligne porte le dossier du client — ou, sans `folderId`, qui est celle
 * enregistrée en base (`isOurXiboCampaign`). Toute autre ligne (autre
 * dossier, racine, `null`, illisible, ou sans dossier avec un autre numéro)
 * n'est ni relue ni modifiée : une campagne neuve est créée.
 */
async function findOurXiboCampaign(c: Ctx, name: string, folderId: number): Promise<XiboCampaign | undefined> {
  return lowest(
    (await c.xibo.listCampaigns({ name, isLayoutSpecific: 0 })).flatMap((x) => {
      const campaignId = readXiboId(x.campaignId);
      if (campaignId === null || x.campaign !== name || !isZero(x.isLayoutSpecific)) return [];
      if (!isOurXiboCampaign(c, x, campaignId, folderId)) {
        warnOf(c)(`campagne Xibo n° ${campaignId} (« ${name} », dossier ${logValue(x.folderId ?? "?")})\u00a0: ${notOursReason(x)}, ignorée.`);
        return [];
      }
      if (x.folderId === undefined) {
        warnOf(c)(`campagne Xibo n° ${campaignId} renvoyée sans dossier\u00a0: reconnue par son numéro enregistré.`);
      }
      return [{ ...x, campaignId }];
    }),
    (x) => x.campaignId,
  );
}

/**
 * Nombre maximal de recherches de la campagne Xibo par passage (T30a) : la
 * première, puis une seule autre après un 404 de Xibo sur sa réécriture.
 */
const XIBO_CAMPAIGN_LOOKUPS = 2;

/**
 * Campagne Xibo du contenu : la nôtre retrouvée par son nom (liste de layouts
 * vérifiée, T27) ou une neuve. T30a : si Xibo répond « introuvable » (404 avec
 * son corps d'erreur) à la réécriture de la liste — campagne supprimée entre
 * la recherche et l'écriture —, elle est cherchée une seconde fois :
 * - aucune campagne à nous ne porte plus le nom → une neuve est créée (jamais
 *   de doublon) ;
 * - la même campagne est toujours là (le 404 visait autre chose, ex. un
 *   layout) → ce 404 est levé, sans nouvel essai ;
 * - une AUTRE campagne à nous porte le nom → sa liste est vérifiée et
 *   réécrite si besoin ; si cette réécriture répond aussi 404 (deux 404 de
 *   suite), ce second 404 est levé : jamais de 3e recherche.
 * Au plus deux recherches et une création par passage. T31 : la campagne
 * retenue est notée « à nous » pour la suite du passage (`confirmed`).
 */
async function ensureXiboCampaign(
  c: Ctx,
  wanted: { name: string; folderId: number; layoutIds: number[] },
  displayGroupIds: number[],
): Promise<number> {
  const confirm = (id: number) => {
    c.confirmed.add(id);
    return id;
  };
  let failed: { campaignId: number; error: XiboNotFoundError } | null = null;
  for (let lookup = 1; lookup <= XIBO_CAMPAIGN_LOOKUPS; lookup++) {
    const existing = await findOurXiboCampaign(c, wanted.name, wanted.folderId);
    if (!existing) return confirm((await c.xibo.createCampaign(wanted)).campaignId);
    if (failed && existing.campaignId === failed.campaignId) throw failed.error;
    try {
      await ensureCampaignLayouts(c, existing, wanted, displayGroupIds);
      return confirm(existing.campaignId);
    } catch (error) {
      if (!(error instanceof XiboNotFoundError) || !error.corpsErreurXibo) throw error;
      warnOf(c)(`campagne Xibo n° ${existing.campaignId} introuvable à sa réécriture (${logError(error)})\u00a0; nouvelle recherche.`);
      failed = { campaignId: existing.campaignId, error };
    }
  }
  throw failed!.error;
}

/** 0 en nombre ou en texte (`isLayoutSpecific`) ; toute autre valeur (vide, `null`, booléen…) → non. */
const isZero = (value: unknown) => value === 0 || value === "0";

const sameList = (a: readonly number[], b: readonly number[]) => a.length === b.length && a.every((id, i) => id === b[i]);

/**
 * T27 : la campagne Xibo RÉUTILISÉE (nom exact `base`, dossier du client)
 * diffuse-t-elle exactement nos layouts, dans l'ordre ? Xibo retire de la
 * campagne un layout supprimé à la main ; le layout reconstruit n'y est pas
 * rattaché tout seul (campagne vide ou incomplète, rien à l'écran). Liste
 * relue (`embed=layouts`) : identique → aucune écriture ; différente (manquant,
 * en trop, doublon, ordre) → la liste entière est réécrite en un appel
 * (`PUT /campaign/{id}`, `manageLayouts=1`), puis les groupes d'écrans de la
 * campagne sont notés pour collectNow (T24). Réponse de lecture illisible :
 * la liste complète est réécrite quand même (idempotent, jamais vide : il y a
 * au moins un design) plutôt qu'une erreur qui bloquerait toutes les campagnes
 * si la forme réelle de Xibo diffère ; le détail va au journal du worker.
 */
async function ensureCampaignLayouts(
  c: Ctx,
  xiboCampaign: XiboCampaign,
  wanted: { name: string; folderId: number; layoutIds: number[] },
  displayGroupIds: number[],
): Promise<void> {
  let current: number[] | null;
  try {
    current = await c.xibo.getCampaignLayoutIds(xiboCampaign.campaignId);
  } catch (error) {
    if (!(error instanceof XiboUnexpectedResponseError)) throw error;
    warnOf(c)(
      `layouts de la campagne Xibo n° ${xiboCampaign.campaignId} illisibles (${logError(error)})\u00a0; la liste complète est réécrite.`,
    );
    current = null;
  }
  if (current !== null && sameList(current, wanted.layoutIds)) return;
  if (current !== null) {
    warnOf(c)(
      `campagne Xibo n° ${xiboCampaign.campaignId}\u00a0: layouts [${logValue(current.join(", "))}] au lieu de [${wanted.layoutIds.join(", ")}]\u00a0; liste rétablie.`,
    );
  }
  await c.xibo.setCampaignLayouts(xiboCampaign.campaignId, wanted);
  // Les écrans de la campagne doivent recharger la liste rétablie (filtrés au client dans notifyScreens).
  for (const id of displayGroupIds) c.touched.add(id);
}

/**
 * Toutes les campagnes Xibo (contenus) À NOUS de CETTE campagne : celle
 * retenue pendant ce passage (`confirmed`) et toute campagne Xibo (non propre
 * à un layout) dont le nom commence par `tevee-campagne-<id>-` et qui est à
 * nous (`isOurXiboCampaign` : dossier du client, ou à défaut numéro enregistré
 * + nom exact ; anciens contenus pas encore nettoyés compris).
 * T31 : un numéro enregistré en base (actuel ou précédent) n'est JAMAIS pris
 * tel quel : s'il n'est pas dans la liste par nom, sa ligne est relue
 * (`campaignId`) et soumise à la même règle. Pas à nous (campagne Xibo d'un
 * autre client ou d'une autre campagne : base restaurée, Xibo réinstallé…) ou
 * introuvable → jamais touché, une ligne au journal du worker.
 * Renvoie `ours` (campagnes Xibo à nous, seules à pouvoir être touchées) et
 * `named` (T31b) : les numéros de TOUTES les campagnes Xibo (non propres à un
 * layout) au nom de cette campagne, quel que soit leur dossier. Celles-ci ne
 * sont jamais touchées pour autant, elles servent seulement à reconnaître les
 * événements enregistrés de cette campagne (`ownRecordedEvents`).
 */
async function allXiboCampaignIds(c: Ctx): Promise<{ ours: Set<number>; named: Set<number> }> {
  const prefix = campaignObjectPrefix(c.campaign.id);
  const ids = new Set<number>(c.confirmed);
  const named = new Set<number>();
  const folder = await findClientFolder(c.xibo, c.clientId);
  /** Ligne de GET /campaign : préfixe de CETTE campagne, non propre à un layout, et à nous. */
  const isOurs = (x: XiboCampaign, id: number | null): id is number => {
    if (typeof x.campaign !== "string" || !x.campaign.startsWith(prefix) || !isZero(x.isLayoutSpecific)) return false;
    // Seulement dans le dossier du client (jamais chez un autre) ; sans dossier,
    // seulement une campagne Xibo enregistrée avant ce passage, au nom exact (T30a, T31).
    return id !== null && (ids.has(id) || isOurXiboCampaign(c, x, id, folder?.id));
  };
  const seen = new Set<number>();
  /** Numéros déjà notés « pas à nous » au journal (une seule ligne par numéro). */
  const warned = new Set<number>();
  for (const x of await c.xibo.listCampaigns({ name: prefix, isLayoutSpecific: 0 })) {
    const id = readXiboId(x.campaignId);
    if (id !== null) seen.add(id);
    if (typeof x.campaign !== "string" || !x.campaign.startsWith(prefix) || !isZero(x.isLayoutSpecific)) continue;
    // T31b : au nom de CETTE campagne, quel que soit le dossier (seulement pour reconnaître ses événements).
    if (id !== null) named.add(id);
    if (isOurs(x, id)) ids.add(id);
    else {
      if (id !== null) warned.add(id);
      warnOf(c)(`campagne Xibo n° ${logValue(x.campaignId)} (« ${logValue(x.campaign)} », dossier ${logValue(x.folderId ?? "?")})\u00a0: pas à nous, ignorée.`);
    }
  }
  // T31 : numéros enregistrés (actuel, précédents) absents de cette liste : relus un par un, même règle.
  const recorded = new Set([c.campaign.xiboCampaignId, ...c.recorded.map((r) => r.xiboCampaignId)]);
  for (const id of recorded) {
    if (id === null || ids.has(id)) continue;
    let found = seen.has(id);
    if (!found) {
      const rows = (await c.xibo.listCampaigns({ campaignId: id })).filter((x) => readXiboId(x.campaignId) === id);
      found = rows.length > 0;
      if (found && rows.every((x) => isOurs(x, id))) {
        ids.add(id);
        continue;
      }
    }
    if (!warned.has(id)) {
      warnOf(c)(`campagne Xibo n° ${id} enregistrée en base\u00a0: ${found ? "pas à nous" : "introuvable dans Xibo"}, jamais touchée.`);
    }
  }
  return { ours: ids, named };
}

/**
 * Supprime tout objet Xibo de la campagne qui n'est pas le contenu actuel (ou
 * tout, si `keep` est vide) : campagnes Xibo, puis layouts, puis playlists
 * dédiées. Layouts retrouvés : identifiants enregistrés en base (`recorded`,
 * y compris ceux d'avant la mise à jour : un ancien contenu `type=media` d'avant
 * T22 n'est connu que par là sur le vrai Xibo), rapport d'utilisation des
 * playlists `tevee-campagne-<id>-…` du dossier du client, et GET /layout.
 */
async function cleanupContent(c: Ctx, keep: Content, recorded: number[], saveAs?: { xiboContentKey: string }): Promise<void> {
  const prefix = campaignObjectPrefix(c.campaign.id);
  const stale = [...(await allXiboCampaignIds(c)).ours].filter((id) => id !== keep.xiboCampaignId);
  for (const id of stale) await ignoreNotFound(() => c.xibo.deleteCampaign(id));

  const kept = (id: number) => keep.xiboLayoutIds.includes(id);
  const staleLayouts = new Set<number>([...recorded, ...c.campaign.xiboLayoutIds].filter((id) => !kept(id)));
  const folder = await findClientFolder(c.xibo, c.clientId);
  const stalePlaylists = folder
    ? (await findDedicatedPlaylists(c.xibo, folder.id, prefix, (n) => n.startsWith(prefix))).filter(
        (p) => !keep.playlistIds.includes(p.playlistId),
      )
    : [];
  // Seulement les layouts À NOUS : dans le dossier du client avec le préfixe de la campagne ;
  // sans dossier, le nom EXACT de la playlist périmée (ou son repli `<nom>-<layoutId>`) ; ou créés par cette tâche.
  for (const p of stalePlaylists) {
    const ownership: Ownership = {
      folderId: folder!.id,
      matches: prefixed(prefix),
      exact: exactly(p.name),
      createdIds: createdLayoutIds(c.run),
      warn: warnOf(c),
    };
    for (const l of await layoutsOfPlaylist(c.xibo, p.playlistId, ownership)) if (!kept(l.layoutId)) staleLayouts.add(l.layoutId);
  }
  for (const l of await c.xibo.listLayouts({ layout: prefix })) {
    const id = readXiboId(l.layoutId);
    if (typeof l.layout !== "string" || !l.layout.startsWith(prefix)) continue;
    if (id !== null && (kept(id) || staleLayouts.has(id))) continue;
    // Retrouvé par préfixe : seulement dans le dossier du client (une ligne sans dossier est ignorée).
    if (id !== null && folder !== undefined && l.folderId !== undefined && readXiboId(l.folderId) === folder.id) {
      staleLayouts.add(id);
    } else {
      warnOf(c)(`layout n° ${logValue(l.layoutId)} (« ${logValue(l.layout)} », dossier ${logValue(l.folderId ?? "?")})\u00a0: pas à nous, ignoré.`);
    }
  }
  for (const id of staleLayouts) await ignoreNotFound(() => c.xibo.deleteLayout(id));
  for (const p of stalePlaylists) await ignoreNotFound(() => c.xibo.deletePlaylist(p.playlistId));
  // T31 : toutes les campagnes Xibo précédentes à nous sont retirées ; les autres ne sont pas à
  // nous (jamais touchées) : plus rien à garder en base. T91 : seulement une fois tout le ménage
  // fini, sinon une panne au milieu ferait oublier qu'il reste des layouts et des playlists.
  if (saveAs) {
    // T95 : le contenu gardé devient l'enregistré (`cleanupAfterStop`, autres médias). Une seule
    // écriture : campagnes Xibo précédentes et layouts effacés oubliés en même temps que le contenu
    // gardé est enregistré (jamais l'un sans l'autre).
    const { xiboCampaignId, xiboLayoutIds } = keep;
    await writeContent(c, { xiboCampaignId, xiboLayoutIds, xiboContentKey: saveAs.xiboContentKey, xiboPreviousCampaigns: [] });
    return;
  }
  await forgetPreviousCampaigns(c);
  // T93 : de même, les layouts effacés ne sont oubliés en base qu'ici (gardés par `ensureContent`).
  await forgetLayouts(c, c.campaign.xiboLayoutIds.filter(kept));
}

/** T93 : ne garde en base que ces layouts (ceux du contenu actuel), une fois les autres effacés. */
async function forgetLayouts(c: Ctx, xiboLayoutIds: number[]): Promise<void> {
  if (sameList(xiboLayoutIds, c.campaign.xiboLayoutIds)) return;
  const rows = await c.run.deps.db.update(campaigns).set({ xiboLayoutIds }).where(campaignOfJob(c)).returning({ id: campaigns.id });
  if (rows.length === 0) throw new JobRefusedError("La campagne n'existe plus.");
  c.campaign = { ...c.campaign, xiboLayoutIds };
}

/** Médias d'une clé de contenu, quelle que soit sa forme (clé d'avant T22 : les numéros seuls). */
const mediaOfKey = (key: string) => (key.startsWith(`${CONTENT_FORMAT}:`) ? key.slice(CONTENT_FORMAT.length + 1) : key);

/**
 * T91 / T93 : pause ou client désactivé, une fois les passages retirés (rien
 * de cette campagne n'est donc plus à l'écran) : tout contenu qui n'est pas
 * le contenu ACTUEL est retiré. Le contenu actuel est celui que la reprise
 * remettra à l'écran : celui des médias de la campagne en base (`wanted`, lu
 * ici par `readWanted` ; la reprise le retrouve par son nom ou le construit,
 * `ensureContent`).
 * - Mêmes médias que le contenu enregistré (ou médias pas prêts, ou aucun
 *   média : `wanted` nul) : le contenu enregistré est l'actuel, gardé. Restes : layouts notés
 *   en plus des siens (visuel non vérifié T91, mise à jour ratée après
 *   l'enregistrement du nouveau contenu) et campagnes Xibo précédentes. Aucun
 *   reste noté → aucun appel à Xibo. Contenu d'avant T22 aux mêmes médias :
 *   gardé, il passe au plein écran à la reprise (comme avant).
 * - Autres médias, et une partie du nouveau contenu déjà dans Xibo (mise à
 *   jour ratée AVANT l'enregistrement du nouveau contenu) : le contenu
 *   enregistré n'est plus l'actuel. Le contenu des médias en base, retrouvé
 *   par son nom (playlists, leurs layouts, campagne Xibo à nous), est gardé ;
 *   tout le reste part ; le contenu gardé est enregistré comme l'actuel dans
 *   la même écriture que l'oubli des restes (T95).
 * - Autres médias, mais rien du nouveau contenu dans Xibo (visuel changé
 *   pendant la pause, ou essai raté avant toute construction) : rien n'est
 *   effacé, comme avant T93. Deux lectures de plus (T95, avant « une seule ») :
 *   le dossier du client (GET /folders), puis ses playlists au nom du nouveau
 *   contenu (GET /playlist) ; sans dossier, seulement la première.
 * Au mieux : les écrans sont déjà arrêtés, donc un échec n'est qu'une ligne au
 * journal du worker ; les restes demeurent notés pour le ménage suivant (rien
 * n'est oublié en base avant la fin du ménage). T95 : la lecture de `wanted`
 * en base suit la même règle ; et tant qu'aucun reste n'est connu (lecture de
 * `wanted`, du dossier ou des playlists), la ligne dit que les restes n'ont
 * pas pu être vérifiés, pas qu'un ancien contenu reste à retirer.
 */
async function cleanupAfterStop(c: Ctx, readWanted: () => Promise<string | null>): Promise<void> {
  /**
   * T95 : un reste à effacer est sûr (T96b, formulation exacte) : mêmes médias (ou pas prêts, ou aucun
   * média) et restes notés en base ; ou autres médias et playlists du nouveau contenu trouvées dans Xibo.
   */
  let left = false;
  try {
    const wanted = await readWanted();
    const { xiboCampaignId, xiboContentKey: key, xiboLayoutIds: layoutIds } = c.campaign;
    const previous = readPreviousCampaigns(c.campaign.xiboPreviousCampaigns);
    if (wanted === null || (key !== null && mediaOfKey(key) === mediaOfKey(wanted))) {
      // Layouts du contenu actuel : les premiers de la liste, un par média de la clé (`ensureContent`).
      // Contenu d'avant T22 : tous les layouts notés sont les siens.
      // T94 : cet ordre (contenu actuel EN TÊTE, anciens layouts après) est posé par `ensureContent`
      // (T93) ; le changer là-bas ferait effacer ici le contenu actuel.
      const count = key?.startsWith(`${CONTENT_FORMAT}:`) ? key.split(",").length : layoutIds.length;
      const current = layoutIds.slice(0, count);
      if (current.length === layoutIds.length && previous.length === 0) return;
      left = true;
      const name = xiboCampaignName(c.campaign.id, key);
      const folder = await findClientFolder(c.xibo, c.clientId);
      const playlists = name && folder ? await findDedicatedPlaylists(c.xibo, folder.id, name, prefixed(`${name}-`)) : [];
      await cleanupContent(c, { xiboCampaignId, xiboLayoutIds: current, playlistIds: playlists.map((p) => p.playlistId) }, layoutIds);
      return;
    }
    // Rien de noté : aucun ancien contenu connu (campagne jamais mise à l'écran).
    if (key === null && xiboCampaignId === null && layoutIds.length === 0 && previous.length === 0) return;
    const prefix = campaignObjectPrefix(c.campaign.id);
    const name = xiboCampaignName(c.campaign.id, wanted)!;
    const folder = await findClientFolder(c.xibo, c.clientId);
    const playlists = folder ? await findDedicatedPlaylists(c.xibo, folder.id, name, prefixed(`${name}-`)) : [];
    // Rien du nouveau contenu dans Xibo (simple modification pendant la pause, ou essai raté avant toute
    // construction) : rien n'est effacé, comme avant ; l'ancien contenu part à la reprise.
    if (playlists.length === 0) return;
    left = true;
    const layouts: number[] = [];
    for (const p of playlists) {
      const ownership: Ownership = { folderId: folder!.id, matches: prefixed(prefix), exact: exactly(p.name), warn: warnOf(c) };
      for (const l of await layoutsOfPlaylist(c.xibo, p.playlistId, ownership)) if (!layouts.includes(l.layoutId)) layouts.push(l.layoutId);
    }
    const kept = folder ? ((await findOurXiboCampaign(c, name, folder.id))?.campaignId ?? null) : null;
    // Tout l'ancien effacé, puis le contenu gardé enregistré comme l'actuel (une seule écriture, T95).
    await cleanupContent(c, { xiboCampaignId: kept, xiboLayoutIds: layouts, playlistIds: playlists.map((p) => p.playlistId) }, layoutIds, {
      xiboContentKey: wanted,
    });
  } catch (error) {
    // Ménage d'arrêt au mieux : un échec n'est qu'une ligne au journal du worker.
    warnOf(c)(
      left
        ? `passages retirés, mais ancien contenu pas encore retiré (${logError(error)})\u00a0; il le sera au prochain ménage.`
        : `passages retirés, mais restes d'un ancien contenu non vérifiés (${logError(error)})\u00a0; ils le seront au prochain ménage.`,
    );
  }
}

/**
 * T93 : clé du contenu que la reprise mettra à l'écran (médias de la campagne
 * en base, dans l'ordre) ; `null` si un média n'est pas prêt (la reprise
 * attendrait ou serait refusée) ou s'il n'y en a aucun.
 */
async function wantedContentKey(run: JobRun, campaign: Campaign): Promise<string | null> {
  const ids = await campaignXiboMedia(run, campaign);
  return ids.length > 0 && ids.every((id) => id !== null) ? contentKey(ids as number[]) : null;
}

// --- Événements -------------------------------------------------------------------

/**
 * Groupes d'écrans d'une ligne de GET /schedule : `displayGroups` absent ou
 * pas une liste → `[]` ; entrée `null`, non-objet ou numéro illisible → `null`
 * (`readDisplayGroupId`). Une seule lecture pour tout le fichier (T31c).
 */
function eventGroupIds(e: XiboScheduleEvent): (number | null)[] {
  return Array.isArray(e.displayGroups) ? (e.displayGroups as unknown[]).map(readDisplayGroupId) : [];
}

/** Liste de groupes non vide, chacun lisible et groupe d'un écran du client de la tâche. */
function onlyClientGroups(e: XiboScheduleEvent, clientGroups: Set<number>): boolean {
  const groups = eventGroupIds(e);
  return groups.length > 0 && groups.every((g) => g !== null && clientGroups.has(g));
}

/**
 * T31c : type d'une ligne de GET /schedule (lu avec `readXiboId`) :
 * - `campaign` : type « campagne » (le seul que crée cette tâche) ;
 * - `other` : type lisible et différent (commande, layout…) → jamais à nous ;
 * - `unreadable` : absent ou illisible (`null`, objet, texte non numérique…) →
 *   on ne conclut pas sur le type : seules la campagne Xibo et les groupes
 *   d'écrans décident (règle commune à `foreignEventReason` et au ménage
 *   `removeUnrecordedEvents`), avec une ligne au journal du worker.
 */
function eventTypeOf(e: XiboScheduleEvent): "campaign" | "other" | "unreadable" {
  const type = readXiboId(e.eventTypeId);
  if (type === null) return "unreadable";
  return type === XIBO_EVENT_TYPE.campaign ? "campaign" : "other";
}

/**
 * Valeur brute du type, pour le journal du worker (`undefined`, `null`, objet…),
 * tronquée à 100 caractères. T14y : forme JSON (texte entre guillemets, tableau
 * entre crochets) pour la distinguer d'un nombre.
 */
function rawType(e: XiboScheduleEvent): string {
  const value: unknown = e.eventTypeId;
  if (value === undefined) return "absent";
  return logJsonValue(value);
}

async function removeEvents(c: Ctx, events: CampaignXiboEvent[]): Promise<void> {
  for (const event of events) {
    c.touched.add(event.displayGroupId);
    await ignoreNotFound(() => c.xibo.deleteScheduleEvent(event.xiboEventId));
    await forgetEvent(c, event);
  }
}

/**
 * Supprime les événements Xibo non enregistrés en base (ex. création dont la
 * réponse s'est perdue, puis écran retiré, pause ou suppression), sur TOUTES
 * les campagnes Xibo de cette campagne, y compris un ancien contenu pas encore
 * nettoyé. On ne compte pas sur Xibo pour effacer les événements avec la
 * campagne. Seuls les événements de type campagne qui visent l'un de NOS
 * contenus sont touchés : jamais ceux d'une autre campagne ni les événements
 * « toujours » des écrans (qui visent la campagne propre au layout de l'écran).
 * Xibo peut ignorer les filtres de GET /schedule (T23) : chaque événement
 * renvoyé est refiltré par campagne ET par type (T30a : seulement le type
 * « campagne », le seul que crée cette tâche ; jamais une commande planifiée,
 * un layout ou tout autre type lisible, même s'il vise l'une de nos campagnes
 * Xibo). T31c : les lignes sont regroupées par numéro d'événement ; type absent
 * ou illisible (`eventTypeOf`) → retiré seulement si TOUTES les lignes de ce
 * numéro sont à nous (`foreignEventReason` : campagne Xibo à nous, groupes
 * d'écrans du client), comme `ownRecordedEvents`, avec une ligne au journal.
 * T86 : renvoie toutes les lignes lues (non filtrées), pour `verifyUpdates`.
 */
async function removeUnrecordedEvents(c: Ctx, ours: Set<number>): Promise<XiboScheduleEvent[]> {
  const read: XiboScheduleEvent[] = [];
  if (ours.size === 0) return read;
  const known = new Set(
    (await c.run.data.campaigns.listXiboEvents(c.run.access, c.campaign.id)).map((e) => e.xiboEventId),
  );
  // T31c : un même événement peut revenir en plusieurs lignes (une par groupe
  // d'écrans, doublon, filtre ignoré) : on juge toutes ses lignes ensemble.
  const rowsById = new Map<number, XiboScheduleEvent[]>();
  for (const xiboCampaignId of ours) {
    for (const e of await c.xibo.listScheduleEvents({ campaignId: xiboCampaignId, eventTypeId: XIBO_EVENT_TYPE.campaign })) {
      read.push(e);
      const eventId = readXiboId(e.eventId);
      if (eventId === null || known.has(eventId)) continue;
      rowsById.set(eventId, [...(rowsById.get(eventId) ?? []), e]);
    }
  }
  /** Groupes du client, lus seulement si un événement au type illisible le demande. */
  let clientGroups: Set<number> | undefined;
  for (const [eventId, rows] of rowsById) {
    const candidates = rows.filter((e) => {
      const xiboCampaignId = readXiboId(e.campaignId);
      return xiboCampaignId !== null && ours.has(xiboCampaignId) && eventTypeOf(e) !== "other";
    });
    if (candidates.length === 0) continue;
    // Type « campagne » lisible sur l'une de nos campagnes Xibo : retiré, comme avant T31c.
    if (!candidates.some((e) => eventTypeOf(e) === "campaign")) {
      // T31c : type absent ou illisible → à nous seulement si toutes les lignes de ce numéro le sont.
      const groups = (clientGroups ??= await clientGroupIds(c));
      // T31d : la vraie raison (première ligne pas à nous) part au journal.
      const reason = rows.map((e) => foreignEventReason(e, ours, groups)).find((r) => r !== null);
      warnOf(c)(
        `événement Xibo n° ${eventId} (campagne Xibo n° ${logValue(candidates[0]!.campaignId)})\u00a0: type d'événement (eventTypeId) ${rawType(candidates[0]!)}, ${reason === undefined ? "groupes d'écrans du client\u00a0: retiré" : `${reason}\u00a0: jamais touché`}.`,
      );
      if (reason !== undefined) continue;
    }
    // Groupes notés pour collectNow (filtrés ensuite : seulement ceux du client).
    for (const e of rows) for (const groupId of eventGroupIds(e)) if (groupId !== null) c.touched.add(groupId);
    await ignoreNotFound(() => c.xibo.deleteScheduleEvent(eventId));
  }
  return read;
}

/** Groupes d'écrans des écrans du client de la tâche (relus via la garde). */
async function clientGroupIds(c: Ctx): Promise<Set<number>> {
  return new Set(
    (await c.run.data.screens.list(c.run.access)).flatMap((s) =>
      s.clientId === c.clientId && s.xiboDisplayGroupId !== null ? [s.xiboDisplayGroupId] : [],
    ),
  );
}

/**
 * T31b : raison pour laquelle une ligne de GET /schedule n'est PAS un
 * événement de cette campagne (`null` : il est à nous).
 * - type : lisible et différent de « campagne » → pas à nous ; T31c : absent
 *   ou illisible → on ne conclut pas sur le type (`eventTypeOf`), les deux
 *   règles suivantes décident seules ;
 * - campagne Xibo de cette campagne (`campaignsOfThis`) ;
 * - groupes d'écrans : liste non vide, chaque entrée lisible et groupe d'un
 *   écran du client de la tâche (absents, illisibles ou d'un autre → pas à nous).
 */
function foreignEventReason(e: XiboScheduleEvent, campaignsOfThis: Set<number>, clientGroups: Set<number>): string | null {
  if (eventTypeOf(e) === "other") return `type ${logValue(e.eventTypeId)}, pas « campagne »`;
  const xiboCampaignId = readXiboId(e.campaignId);
  if (xiboCampaignId === null || !campaignsOfThis.has(xiboCampaignId)) {
    return `campagne Xibo n° ${logValue(e.campaignId)}, pas une campagne Xibo de cette campagne`;
  }
  if (!onlyClientGroups(e, clientGroups)) return "groupes d'écrans absents, illisibles ou pas à ce client";
  return null;
}

/**
 * T31b : planning de ces groupes d'écrans (une seule lecture `GET /schedule` ;
 * aucune si aucun groupe). Tous types : un événement enregistré d'un autre
 * type est ainsi vu (et signalé) plutôt que pris pour « supprimé ». Xibo peut
 * ignorer ce filtre (T23) : chaque appelant refiltre la réponse.
 */
async function readPlanning(c: Ctx, groupIds: number[]): Promise<XiboScheduleEvent[]> {
  if (groupIds.length === 0) return [];
  return c.xibo.listScheduleEvents({ displayGroupIds: [...new Set(groupIds)] });
}

/**
 * T31b : les événements enregistrés en base (`campaign_xibo_events`) sont
 * vérifiés dans le planning relu (`planning`, lecture qui couvre leurs groupes
 * d'écrans enregistrés) AVANT d'être supprimés (pause, suppression, client
 * désactivé, écran retiré) ou réécrits (synchro) : un numéro enregistré peut
 * désigner l'événement d'un autre client (base restaurée, Xibo réinstallé).
 * Le planning est refiltré par numéro d'événement (`readXiboId`) ; toutes les
 * lignes à ce numéro doivent être à nous (`foreignEventReason`).
 * Renvoie les événements à nous. Les autres sont OUBLIÉS en base (ligne de
 * cette campagne seulement), jamais supprimés ni réécrits dans Xibo :
 * - pas à nous → une ligne au journal du worker (avec la raison) ;
 * - introuvable sur son groupe d'écrans (supprimé dans Xibo, ou événement
 *   d'un autre écran) → une ligne au journal ; comme avant, la synchro en
 *   crée un neuf (avant T31b : DELETE/PUT, réponse 404, ligne oubliée).
 * Une panne de lecture (planning ou écrans) lève l'erreur avant toute
 * écriture : rien n'est supprimé ni oublié, la tâche réessaie.
 */
async function ownRecordedEvents(
  c: Ctx,
  events: CampaignXiboEvent[],
  campaignsOfThis: Set<number>,
  planning: XiboScheduleEvent[],
): Promise<CampaignXiboEvent[]> {
  if (events.length === 0) return [];
  const clientGroups = await clientGroupIds(c);
  const kept: CampaignXiboEvent[] = [];
  for (const event of events) {
    const found = planning.filter((e) => readXiboId(e.eventId) === event.xiboEventId);
    const reason = found.map((e) => foreignEventReason(e, campaignsOfThis, clientGroups)).find((r) => r !== null);
    if (found.length > 0 && reason === undefined) {
      // T31c : à nous par sa campagne Xibo et ses groupes, mais type inattendu : signalé.
      const odd = found.find((e) => eventTypeOf(e) === "unreadable");
      if (odd) {
        warnOf(c)(
          `événement Xibo n° ${event.xiboEventId} enregistré en base\u00a0: type d'événement (eventTypeId) ${rawType(odd)}, reconnu à nous par sa campagne Xibo et ses groupes d'écrans.`,
        );
      }
      kept.push(event);
      continue;
    }
    warnOf(c)(
      `événement Xibo n° ${event.xiboEventId} enregistré en base (groupe d'écrans ${event.displayGroupId})\u00a0: ${reason === undefined ? "introuvable dans Xibo sur ce groupe d'écrans" : `pas à nous (${reason})`}, oublié sans y toucher.`,
    );
    await forgetEvent(c, event);
  }
  return kept;
}

/**
 * T31b : campagnes Xibo À NOUS de cette campagne (`allXiboCampaignIds`), et
 * celles qui servent à reconnaître ses événements enregistrés (en plus : toute
 * campagne Xibo au nom de cette campagne, quel que soit son dossier).
 */
async function xiboCampaignsOfThis(c: Ctx): Promise<{ ours: Set<number>; forEvents: Set<number> }> {
  const { ours, named } = await allXiboCampaignIds(c);
  return { ours, forEvents: new Set([...ours, ...named]) };
}

/**
 * Pause, client désactivé, suppression : événements enregistrés à nous
 * (T31b), puis événements non enregistrés de nos campagnes Xibo, supprimés.
 */
async function removeOwnEvents(c: Ctx, events: CampaignXiboEvent[]): Promise<void> {
  const { ours, forEvents } = await xiboCampaignsOfThis(c);
  const planning = await readPlanning(c, events.map((e) => e.displayGroupId));
  await removeEvents(c, await ownRecordedEvents(c, events, forEvents, planning));
  await removeUnrecordedEvents(c, ours);
  // T174 : écrite après les retraits ; bail perdu → `JobLeaseLostError`, plus rien de retiré ni d'écrit
  // (seuls les écrans déjà touchés sont prévenus, `finally` de `sync` : collectNow ne dépend pas de la note).
  await saveAiring(c, []);
}

/** T86 : événement modifié (PUT accepté) pendant ce passage, et ses lignes lues avant. */
interface UpdatedEvent {
  eventId: number;
  groupId: number;
  before: XiboScheduleEvent[];
  wanted: XiboScheduleInput;
}

/**
 * T86 : horaires envoyés jusqu'ici par les tâches de la campagne, depuis (et
 * avec) la dernière réussie : même règle que `mayAirNow` (T72).
 */
async function sentTimings(c: Ctx): Promise<{ group: number; schedule: ScheduleTiming }[]> {
  const list = await c.run.data.jobs.list(c.run.access, { type: "sync_campaign" });
  const sent: Airing[] = [];
  for (const job of campaignJobHistory(list).get(c.campaign.id) ?? []) {
    const airings = readAirings(job.payload);
    sent.push(...(airings ?? []));
    if (job.status === "succeeded" || airings?.length === 0) break;
  }
  return sent.flatMap(({ group, timing }) => {
    try {
      return [{ group, schedule: toXiboSchedule(timing) }];
    } catch {
      return []; // Horaire noté incalculable : ne prouve rien.
    }
  });
}

/**
 * T86 : Xibo a-t-il pris les modifications d'événements de ce passage ?
 * Renvoie `true` si l'ancien contenu peut être retiré (`cleanupContent`).
 * `read` : planning déjà relu après elles (`removeUnrecordedEvents`), donc
 * aucune lecture de plus quand tout va bien. Une ancienne valeur encore en
 * place (`keptValues`) peut venir d'une réponse en cache : une seule autre
 * lecture, après une courte attente et avec d'autres filtres. Toujours là →
 * erreur : la tâche réessaie, puis finit en échec avec son alerte. Horaire
 * absent, illisible ou lecture en panne : on ne conclut pas, la tâche continue.
 *
 * VISUEL changé (l'ancien, lu avant, n'est pas celui demandé) : le retirer à
 * tort viderait l'écran. T91 : seul le visuel DEMANDÉ, relu clairement, prouve
 * que la modification est prise. Si la première lecture ne le montre pas
 * (`doubtful`), la seconde est faite aussi, et c'est elle qui tranche :
 * - visuel demandé → `true` ;
 * - ancien visuel → erreur prouvée, même si la première ne disait rien ;
 * - en panne (T87a), ou tout autre visuel → la tâche réessaie, comme pour toute
 *   panne de Xibo. L'essai suivant relit tout : modification prise → à jour ;
 *   événement disparu → recréé (`syncEvents`) ;
 * - ne dit rien (événement absent, visuel illisible, lignes contradictoires) :
 *   si la première montrait un autre visuel, la tâche réessaie (T90a). Si
 *   aucune des deux n'a rien dit, Xibo ne sait peut-être jamais répondre à ces
 *   filtres : pas d'échec, mais `false`, l'ancien contenu est gardé.
 */
async function verifyUpdates(c: Ctx, updated: UpdatedEvent[], read: XiboScheduleEvent[]): Promise<boolean> {
  const rowsOf = (rows: XiboScheduleEvent[], eventId: number) => rows.filter((e) => readXiboId(e.eventId) === eventId);
  const contentIn = (rows: XiboScheduleEvent[], u: UpdatedEvent) => readContent(rowsOf(rows, u.eventId));
  /** Le visuel demandé est-il clairement relu ? */
  const taken = (rows: XiboScheduleEvent[], u: UpdatedEvent) => contentIn(rows, u) === String(u.wanted.campaignId);
  /**
   * T91 : événements dont le visuel change, sans que la première lecture montre le visuel demandé.
   * T94 : une ligne lue avant qui ne montre pas clairement le visuel demandé suffit (avant : les
   * lignes d'avant devaient s'accorder sur un même ancien visuel). Lignes contradictoires ou
   * illisibles : l'ancien visuel est peut-être encore à l'écran, l'effacer sans preuve pourrait le
   * vider. Horaire seul (toutes les lignes d'avant montrent déjà le visuel demandé) : inchangé.
   */
  const doubtful = updated.filter((u) => {
    const wanted = String(u.wanted.campaignId);
    return u.before.some((row) => contentOfRow(row) !== wanted) && !taken(read, u);
  });
  const unchanged = updated.filter((u) => keptValues(u.before, rowsOf(read, u.eventId), u.wanted, null).length > 0);
  if (unchanged.length === 0 && doubtful.length === 0) return true;
  const sent = await sentTimings(c);
  const ignored = (u: UpdatedEvent, rows: XiboScheduleEvent[]) =>
    keptValues(
      u.before,
      rowsOf(rows, u.eventId),
      u.wanted,
      sent.flatMap((s) => (s.group === u.groupId ? [s.schedule] : [])),
    );
  const suspects = unchanged.filter((u) => ignored(u, read).length > 0);
  if (unchanged.length > 0 && suspects.length === 0) {
    warnOf(c)(
      `événement(s) Xibo n° ${unchanged.map((u) => u.eventId).join(", ")}\u00a0: horaire relu différent de la demande, mais vide ou pas reconnu comme l'ancien\u00a0; modification non vérifiée.`,
    );
  }
  const recheck = updated.filter((u) => suspects.includes(u) || doubtful.includes(u));
  if (recheck.length === 0) return true;
  const contentUnverified = (reason: string) =>
    new XiboUnavailableError(`Changement de visuel non vérifié, ancien contenu gardé (${reason}).`, { operation: "GET /schedule" });
  await c.run.deps.sleep(c.run.deps.config.scheduleRecheckMs);
  let again: XiboScheduleEvent[];
  try {
    again = await c.xibo.listScheduleEvents({
      displayGroupIds: recheck.map((u) => u.groupId),
      eventTypeId: XIBO_EVENT_TYPE.campaign,
    });
  } catch (error) {
    if (doubtful.length > 0) throw contentUnverified(`planning illisible\u00a0: ${logError(error)}`);
    warnOf(c)(`événements modifiés non vérifiés (planning illisible\u00a0: ${logError(error)}).`);
    return true;
  }
  const proofs = recheck.map((u) => ({ ...u, kept: ignored(u, again) })).filter((u) => u.kept.length > 0);
  if (proofs.length > 0) {
    const detail = proofs.map((u) => `n° ${u.eventId} (groupe d'écrans ${u.groupId}) toujours à\u00a0: ${keptForLog(u.kept).join(", ")}`);
    throw new XiboUnexpectedResponseError(`Xibo a ignoré la modification d'événements\u00a0: ${detail.join("\u00a0; ")}.`, {
      operation: "PUT /schedule/{eventId}",
      teamDetail: ignoredTeamText(proofs.flatMap((u) => keptForTeam(u.kept))),
    });
  }
  const unproven = doubtful.filter((u) => !taken(again, u));
  if (unproven.length === 0) return true;
  /** Un visuel lisible qui n'est pas celui demandé, à l'une des deux lectures : pas un simple silence. */
  const another = unproven.filter((u) => contentIn(read, u) !== undefined || contentIn(again, u) !== undefined);
  if (another.length > 0) {
    const list = another.map((u) => `${u.eventId} (campagne Xibo relue\u00a0: ${contentIn(again, u) ?? "aucune"})`).join(", ");
    throw contentUnverified(`événement(s) Xibo n° ${list} absent(s) ou au visuel illisible ou inattendu à la seconde lecture`);
  }
  warnOf(c)(
    `événement(s) Xibo n° ${unproven.map((u) => u.eventId).join(", ")}\u00a0: visuel absent ou illisible aux deux lectures\u00a0; modification non vérifiée, ancien contenu gardé jusqu'à la prochaine mise à jour vérifiée.`,
  );
  return false;
}

/**
 * Événements de la campagne active : un par écran (groupe d'écrans). T31b :
 * une seule lecture du planning (groupes enregistrés et groupes visés) sert à
 * vérifier les événements enregistrés (`ownRecordedEvents`) puis à reprendre
 * un événement créé dont la réponse s'est perdue. T86 : renvoie les événements
 * modifiés, avec leurs lignes de cette lecture, pour `verifyUpdates`.
 */
async function syncEvents(
  c: Ctx,
  xiboCampaignId: number,
  displayGroupIds: number[],
  recorded: CampaignXiboEvent[],
  campaignsOfThis: Set<number>,
): Promise<UpdatedEvent[]> {
  const updated: UpdatedEvent[] = [];
  const schedule = toXiboSchedule(c.campaign);
  const input = (displayGroupId: number): XiboScheduleInput => ({
    ...schedule,
    eventTypeId: XIBO_EVENT_TYPE.campaign,
    campaignId: xiboCampaignId,
    displayGroupIds: [displayGroupId],
    displayOrder: 0,
  });
  const planning = await readPlanning(c, [...recorded.map((e) => e.displayGroupId), ...displayGroupIds]);
  const own = await ownRecordedEvents(c, recorded, campaignsOfThis, planning);
  const update = async (eventId: number, groupId: number) => {
    const wanted = input(groupId);
    await writeNoted(c, groupId, () => c.xibo.updateScheduleEvent(eventId, wanted));
    updated.push({ eventId, groupId, wanted, before: planning.filter((e) => readXiboId(e.eventId) === eventId) });
  };
  // Écrans retirés (ou groupe d'écrans changé) : événements supprimés.
  await removeEvents(
    c,
    own.filter((e) => !displayGroupIds.includes(e.displayGroupId)),
  );
  // Numéros enregistrés avant ce passage (à nous ou non) : jamais repris comme « perdus ».
  const known = new Set(recorded.map((e) => e.xiboEventId));
  for (const groupId of displayGroupIds) {
    c.touched.add(groupId);
    const mine = own.filter((e) => e.displayGroupId === groupId);
    let kept = false;
    for (const event of mine) {
      if (kept) {
        await removeEvents(c, [event]);
        continue;
      }
      try {
        await update(event.xiboEventId, groupId);
        kept = true;
      } catch (error) {
        if (!(error instanceof XiboNotFoundError)) throw error;
        // Supprimé dans Xibo depuis la lecture : on l'oublie et on le recrée.
        await forgetEvent(c, event);
      }
    }
    if (kept) continue;
    // Événement créé dont la réponse s'est perdue : on le reprend. Xibo peut
    // ignorer les filtres de GET /schedule (T23) : refiltré ici par campagne,
    // type « campagne » et groupe d'écrans (CE groupe seulement, comme nos
    // événements : un événement qui vise aussi un autre groupe n'est pas à nous).
    const lost = lowest(
      planning.flatMap((e) => {
        const eventId = readXiboId(e.eventId);
        const groups = eventGroupIds(e);
        const ours =
          eventId !== null &&
          !known.has(eventId) &&
          readXiboId(e.campaignId) === xiboCampaignId &&
          readXiboId(e.eventTypeId) === XIBO_EVENT_TYPE.campaign &&
          groups.length > 0 &&
          groups.every((g) => g === groupId);
        return ours ? [{ eventId }] : [];
      }),
      (e) => e.eventId,
    );
    if (lost) known.add(lost.eventId);
    // T31b : numéro déjà enregistré pour une autre campagne (base restaurée) : jamais repris, un neuf est créé.
    if (lost && (await recordEvent(c, lost.eventId, groupId))) {
      await update(lost.eventId, groupId);
    } else {
      const created = await writeNoted(c, groupId, () => c.xibo.createScheduleEvent(input(groupId)));
      await recordEvent(c, created.eventId, groupId);
    }
  }
  return updated;
}

// --- Signal aux écrans (T24) -----------------------------------------------------

/**
 * collectNow sur chaque groupe noté dans `c.touched`, une seule fois par
 * groupe pendant ce passage. Seulement les groupes d'écrans du client de la
 * tâche (relus via la garde) : jamais le groupe d'un autre client, même si
 * un ancien événement le visait. Jamais bloquant : tout échec est journalisé.
 */
async function notifyScreens(c: Ctx, sent: Set<number>): Promise<void> {
  const pending = [...c.touched].filter((id) => Number.isInteger(id) && id > 0 && !sent.has(id));
  c.touched.clear();
  if (pending.length === 0) return;
  let ours: Set<number>;
  try {
    ours = await clientGroupIds(c);
  } catch (error) {
    warnOf(c)(
      `écrans non prévenus (liste des écrans illisible\u00a0: ${logError(error)})\u00a0; ils prendront la campagne à leur prochaine vérification.`,
    );
    return;
  }
  for (const id of pending) {
    sent.add(id);
    if (!ours.has(id)) {
      warnOf(c)(`groupe d'écrans n° ${id}\u00a0: pas à ce client, non prévenu.`);
      continue;
    }
    try {
      await c.xibo.collectNow(id);
    } catch (error) {
      warnOf(c)(
        `collectNow impossible sur le groupe ${id} (${logError(error)})\u00a0; l'écran prendra la campagne à sa prochaine vérification.`,
      );
    }
  }
}

// --- Tâche ------------------------------------------------------------------------

async function readState(run: JobRun, campaignId: string) {
  const { data, access } = run;
  const campaign = await data.campaigns.get(access, campaignId);
  const events = await data.campaigns.listXiboEvents(access, campaignId);
  return { campaign, events };
}

/**
 * Médias de la campagne, dans l'ordre (via la garde, et vérifiés du client de
 * la campagne) ; `null` : média absent, d'un autre client, pas encore envoyé
 * ou en cours de suppression.
 */
async function campaignMediaList(run: JobRun, campaign: Campaign): Promise<(Media | null)[]> {
  const { data, access } = run;
  const mediaIds = await data.campaigns.listMedia(access, campaign.id);
  const mediaRows = new Map((await data.media.list(access, { ids: mediaIds })).map((m) => [m.id, m]));
  return mediaIds.map((id) => {
    const m = mediaRows.get(id);
    return !m || m.clientId !== campaign.clientId || m.xiboMediaId === null || m.deletingAt !== null ? null : m;
  });
}

/** Médias Xibo de la campagne, dans l'ordre ; `null` : voir `campaignMediaList`. */
async function campaignXiboMedia(run: JobRun, campaign: Campaign): Promise<(number | null)[]> {
  return (await campaignMediaList(run, campaign)).map((m) => m?.xiboMediaId ?? null);
}

async function activeTargets(run: JobRun, campaign: Campaign) {
  const { data, access } = run;
  const list = (await campaignMediaList(run, campaign)).map((m) => {
    if (m === null) throw new JobRefusedError(CAMPAIGN_MESSAGES.mediaNotReady);
    return m;
  });
  const xiboMediaIds = list.map((m) => m.xiboMediaId!);
  const displayGroupIds: number[] = [];
  for (const screenId of await data.campaigns.listScreens(access, campaign.id)) {
    const screen = await data.screens.get(access, screenId);
    if (screen.clientId !== campaign.clientId || screen.xiboDisplayGroupId === null) {
      throw new JobRefusedError(CAMPAIGN_MESSAGES.screenNotReady);
    }
    displayGroupIds.push(screen.xiboDisplayGroupId);
  }
  if (xiboMediaIds.length === 0) throw new JobRefusedError(CAMPAIGN_MESSAGES.mediaNotReady);
  return { xiboMediaIds, displayGroupIds, media: list };
}

/** T19b2 : message de la tâche entre les deux files (la campagne est déjà à l'écran avec l'original). */
export const CAMPAIGN_PREPARING_LOOP = "Campagne à l'écran\u00a0; version longue de la vidéo en préparation.";

/**
 * T19b2 : passage dans la file vidéo (campagne déjà mise en place avec
 * l'original) : fabrique et envoie la version longue de sa vidéo seule
 * (`buildLoopPass`), sans rien changer à la campagne, puis rend la tâche à la
 * file générale. Campagne en pause, en cours de suppression, client
 * désactivé, liste qui n'est plus une vidéo seule : rien n'est fabriqué.
 */
async function videoPass(c: Ctx, mark: LoopPassMark | null): Promise<JobOutcome> {
  const { run } = c;
  const mediaId = mark?.mediaId ?? "";
  await buildLoopPass(
    run,
    c.xibo,
    mediaId,
    async () => {
      if (c.campaign.deletingAt !== null || c.campaign.status !== "active" || !(await isJobClientActive(run))) return null;
      const list = await campaignMediaList(run, c.campaign);
      return list.length === 1 && list[0]?.id === mediaId ? list[0] : null;
    },
    c.options,
    warnOf(c),
    "la campagne garde le fichier d'origine",
  );
  // Demandes de la marque « à fabriquer » (jamais le compteur actuel) : une
  // demande arrivée pendant la fabrication est appliquée par la file générale.
  return toLoopQueue(CAMPAIGN_VIDEO_KEY, CAMPAIGN_PREPARING_LOOP, { step: "done", mediaId, requests: mark?.requests ?? null });
}

async function sync(run: JobRun, options: VideoLoopOptions): Promise<JobOutcome> {
  const { job, deps } = run;
  const campaignId = job.payload.campaignId;
  if (typeof campaignId !== "string" || campaignId === "" || !job.clientId) {
    throw new JobRefusedError("Mise à jour invalide\u00a0: campagne non précisée.");
  }
  const requests = job.payload[CAMPAIGN_SYNC_REQUESTS_KEY];
  const succeeded: JobOutcome = {
    status: "succeeded",
    onlyIfPayload: { key: CAMPAIGN_SYNC_REQUESTS_KEY, value: requests, requeueMessage: CAMPAIGN_MESSAGES.requestedAgain },
  };

  let state;
  try {
    state = await readState(run, campaignId);
  } catch (error) {
    // Déjà supprimée (suppression terminée, tâche relancée) : rien à faire.
    if (error instanceof NotFoundError) return { status: "succeeded" };
    throw error;
  }
  const c: Ctx = {
    run,
    xibo: deps.xibo,
    campaign: state.campaign,
    clientId: job.clientId,
    touched: new Set(),
    recorded: recordedXiboCampaigns(state.campaign),
    confirmed: new Set(),
    airing: readAirings(job.payload),
    options,
  };
  // T19b2 : passage dans la file vidéo (sans files, dans les tests : marque « à fabriquer » à jour).
  const mark = readLoopMark(run, CAMPAIGN_VIDEO_KEY);
  if (isLoopVideoPass(run, mark, requests)) return videoPass(c, mark);
  // T167 : bail perdu → `JobLeaseLostError`, rien d'autre n'est fait (la marque de l'autre worker reste).
  if (mark?.step === "build") await clearLoopMark(run, CAMPAIGN_VIDEO_KEY);
  warnDiscardedPrevious(c);
  const sent = new Set<number>();
  try {
    if (c.campaign.deletingAt !== null) {
      const steps = new Steps(run, DELETE_LABELS);
      await steps.start("events");
      await removeOwnEvents(c, state.events);
      await notifyScreens(c, sent);
      await steps.done("events");
      await steps.start("cleanup");
      await cleanupContent(c, { xiboCampaignId: null, xiboLayoutIds: [], playlistIds: [] }, state.campaign.xiboLayoutIds);
      await saveContent(c, { xiboCampaignId: null, xiboLayoutIds: [], xiboContentKey: null });
      await steps.done("cleanup");
      await steps.start("row");
      await deps.db.delete(campaigns).where(campaignOfJob(c));
      // T19b2 : versions longues du client dont plus rien ne se sert (celle de cette campagne comprise).
      await cleanLoopsQuietly(run, c.xibo, c.clientId, warnOf(c));
      await steps.done("row");
      return { status: "succeeded" };
    }

    // T32 : client désactivé → comme une pause (passages retirés, collectNow),
    // jamais reprogrammée, quel que soit le statut choisi par le commerçant.
    const suspended = !(await isJobClientActive(run));
    if (suspended) warnOf(c)(`client désactivé\u00a0: campagne ${c.campaign.id} retirée des écrans, rien n'est reprogrammé.`);
    if (c.campaign.status === "paused" || suspended) {
      const steps = new Steps(run, suspended ? SUSPEND_LABELS : PAUSE_LABELS);
      await steps.start("events");
      await removeOwnEvents(c, state.events);
      await notifyScreens(c, sent);
      await steps.done("events");
      // T95 : médias lus en base DANS le ménage au mieux (une erreur ne fait pas échouer l'arrêt).
      await cleanupAfterStop(c, () => wantedContentKey(run, c.campaign));
      // T19b2 : la version longue d'une campagne en pause reste ; seules celles dont plus rien ne se sert partent.
      await cleanLoopsQuietly(run, c.xibo, c.clientId, warnOf(c));
      return succeeded;
    }

    const steps = new Steps(run, LABELS);
    const { xiboMediaIds, displayGroupIds, media: list } = await activeTargets(run, c.campaign);
    // T19b2 : vidéo seule → version longue si elle est prête (jamais attendue).
    const loop = await chooseLoop(run, c.xibo, list, mark, requests, c.options, warnOf(c));
    // Retour de la file vidéo sans nouvelle demande : rien à changer si la version longue n'est pas prête.
    if (mark?.step === "done" && sameLoopRequests(mark, requests) && loop.loop === null) return succeeded;
    /** T19b2 : campagne en place avec l'original ; la version longue est fabriquée dans la file vidéo. */
    const done = (): JobOutcome =>
      loop.build
        ? toLoopQueue(CAMPAIGN_VIDEO_KEY, CAMPAIGN_PREPARING_LOOP, { step: "build", mediaId: list[0]!.id, requests: requests ?? null })
        : succeeded;
    await steps.start("content");
    const content = await ensureContent(c, xiboMediaIds, displayGroupIds, loop.loop);
    await steps.done("content");
    await steps.start("events");
    const { ours, forEvents } = await xiboCampaignsOfThis(c);
    const updated = await syncEvents(c, content.xiboCampaignId!, displayGroupIds, state.events, forEvents);
    const verified = await verifyUpdates(c, updated, await removeUnrecordedEvents(c, ours));
    // T72 : tous les événements sont à jour, plus aucun autre horaire possible.
    // T174 : bail perdu → `JobLeaseLostError` : pas de ménage ; les écrans touchés sont prévenus par le
    // `finally` (collectNow ne dépend pas de la note, il signale ce qui est déjà écrit dans Xibo).
    await saveAiring(c, displayGroupIds.map((group) => ({ group, timing: timingOf(c.campaign) })));
    // Après la bascule des événements (création, horaire, écrans, designs, migration T22).
    await notifyScreens(c, sent);
    await steps.done("events");
    if (!verified) {
      // T91 : visuel non vérifié → pas de ménage. Les anciennes campagnes Xibo restent notées en base
      // (`xiboPreviousCampaigns`), les anciens layouts aussi, après ceux du contenu actuel
      // (`ensureContent`, T93) : le prochain ménage retire tout.
      // T94 : `cleanupAfterStop` garde les premiers (un par média de la clé) et retire le reste.
      // T19b2 : pas de ménage des versions longues non plus (l'ancien contenu en montre peut-être une).
      await steps.skip("cleanup");
      return done();
    }
    await steps.start("cleanup");
    // `state.campaign.xiboLayoutIds` : layouts enregistrés AVANT cette mise à jour (ancien contenu).
    await cleanupContent(c, content, state.campaign.xiboLayoutIds);
    // T19b2 : ancien contenu retiré, état écrit : versions longues du client dont plus rien ne se sert.
    await cleanLoopsQuietly(run, c.xibo, c.clientId, warnOf(c));
    await steps.done("cleanup");
    return done();
  } finally {
    // Passage interrompu après une écriture d'événements (panne, refus) : les
    // groupes déjà touchés sont quand même prévenus (le passage suivant ne
    // les reverra peut-être plus, ex. événement d'un écran retiré déjà oublié).
    if (c.touched.size > 0) await notifyScreens(c, sent);
  }
}

/** Tâche `sync_campaign` ; `options` : outils et limites de la version longue (T19b2, réduits dans les tests). */
export function createSyncCampaignHandler(options: VideoLoopOptions = {}): JobHandler {
  return {
    // Tout est cherché avant d'être créé : refaire la tâche ne crée pas de doublon.
    verifyUncertain: async () => "retry",
    run: (run: JobRun) => runSync(run, options),
  };
}

export const syncCampaignHandler: JobHandler = createSyncCampaignHandler();

async function runSync(run: JobRun, options: VideoLoopOptions): Promise<JobOutcome> {
  // T184 (comme T135 pour l'express) : toute attente (visuel en préparation, changement de file
  // vidéo) est revue tout de suite si une demande (arrêt, client désactivé, modification) est
  // arrivée pendant le passage : compteur lu au début.
  const requests = run.job.payload[CAMPAIGN_SYNC_REQUESTS_KEY];
  try {
    return recheckIfRequested(await sync(run, options), CAMPAIGN_SYNC_REQUESTS_KEY, requests);
  } catch (error) {
    if (error instanceof MediaConvertingError) {
      // T20 : un design est en cours de préparation dans Xibo : la mise à jour attend.
      const outcome = await waitForMedia(run, error, MEDIA_READY_MESSAGES);
      await run.setSteps(
        (Object.keys(LABELS) as (keyof typeof LABELS)[]).map((key) => ({
          key,
          label: LABELS[key],
          status: key === "content" ? "waiting" : "pending",
        })),
        "content",
      );
      return recheckIfRequested(outcome, CAMPAIGN_SYNC_REQUESTS_KEY, requests);
    }
    if (!(error instanceof XiboError)) throw error;
    // Détail technique dans le journal du worker ; message clair pour le commerçant
    // (même type d'erreur : le runner décide toujours de réessayer ou non).
    run.deps.logger.warn(`Tâche ${run.job.id} (sync_campaign)\u00a0: ${logError(error)}`);
    const Kind = error.constructor as new (message: string, details: ConstructorParameters<typeof XiboError>[1]) => XiboError;
    throw new Kind(CAMPAIGN_MESSAGES.failed, {
      operation: error.operation,
      status: error.status,
      resultatIncertain: error.resultatIncertain,
      teamDetail: error.teamDetail,
    });
  }
}

/** Marqueur du payload : tâche de passage au plein écran (T22), créée une seule fois par campagne. */
export const FORMAT_MIGRATION_KEY = "formatMigration";

/**
 * T22 : appelée par la boucle du worker. Crée une tâche `sync_campaign`
 * (rôle « system », client de la campagne) pour chaque campagne ACTIVE dont
 * le contenu enregistré dans Xibo est encore à l'ancienne forme (clé sans
 * `CONTENT_FORMAT`, layouts `type=media` affichés en petit) : la tâche
 * construit le contenu plein écran, bascule les mêmes événements dessus puis
 * retire l'ancien. Une seule fois par campagne (marqueur `formatMigration`
 * du payload) ; jamais si une tâche est déjà active ; jamais pour une
 * campagne terminée (date de fin passée, jour de Paris). Une campagne en pause
 * passe au plein écran à sa reprise (qui la remet à jour). T32 : jamais pour
 * un client désactivé (sa campagne est hors des écrans ; la réactivation la
 * reprogramme, au plein écran). Renvoie le nombre de tâches créées.
 */
export async function scheduleCampaignFormatMigrations(deps: Pick<WorkerDeps, "db" | "now">): Promise<number> {
  // Campagne terminée (date de fin passée, jour de Paris) : plus rien à diffuser, pas de reconstruction.
  const today = parisDayOf(deps.now());
  const due = await deps.db
    .select({ id: campaigns.id, clientId: campaigns.clientId })
    .from(campaigns)
    .where(
      sql`${campaigns.status} = 'active' AND ${campaigns.deletingAt} IS NULL
        AND (${campaigns.endDate} IS NULL OR ${campaigns.endDate} >= ${today}::date)
        AND ${campaigns.xiboContentKey} IS NOT NULL AND ${campaigns.xiboContentKey} NOT LIKE ${`${CONTENT_FORMAT}:%`}
        AND EXISTS (SELECT 1 FROM ${clients} cl WHERE cl.id = ${campaigns.clientId} AND cl.active)
        AND NOT EXISTS (
          SELECT 1 FROM ${jobs} j
          WHERE j.type = 'sync_campaign' AND j.client_id = ${campaigns.clientId} AND j.payload ->> 'campaignId' = ${campaigns.id}
            AND (j.status IN ('pending', 'running', 'waiting') OR j.payload ->> ${FORMAT_MIGRATION_KEY} = 'true'))`,
    )
    .limit(100);
  let created = 0;
  for (const c of due) {
    const rows = await deps.db
      .insert(jobs)
      .values({
        type: "sync_campaign",
        clientId: c.clientId,
        createdByRole: "system",
        payload: { campaignId: c.id, [CAMPAIGN_SYNC_REQUESTS_KEY]: 0, [FORMAT_MIGRATION_KEY]: true },
      })
      .onConflictDoNothing()
      .returning({ id: jobs.id });
    created += rows.length;
  }
  return created;
}
