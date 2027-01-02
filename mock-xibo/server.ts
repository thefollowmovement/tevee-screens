// Xibo simulé (CMS 4.0.x) — serveur HTTP Node natif avec état en mémoire.
//
// - Routes sous /api, mêmes chemins et mêmes noms de paramètres que
//   docs/xibo/swagger.json (vérifié par mock-xibo/server.test.ts).
// - Encodages acceptés comme Xibo : x-www-form-urlencoded (tableaux `nom[]`,
//   objets `nom[clé]`) et multipart/form-data en POST ; les PUT ne lisent que
//   le x-www-form-urlencoded (comme PHP).
// - Authentification OAuth2 client_credentials sur POST /api/authorize/access_token.
// - Mode strict : un paramètre inconnu de la route renvoie 400 (le vrai Xibo
//   l'ignorerait ; ici cela sert à attraper les fautes de frappe du client).
//
// Routes ABSENTES DU SWAGGER :
// - GET  /api/display/screenshot/{displayId} : dernière capture (PNG) générée
//   après PUT /api/display/requestscreenshot/{displayId}. Existe sur le vrai
//   Xibo 4.5.6 (confirmé par Mehdi, T18 : 200, image/jpeg).
// - API de contrôle (sans authentification) :
//   POST /__control/reset                    remet le jeu de données de départ
//   POST /__control/fault   {type:"http", path, method?, status?, delayMs?, times?, network?,
//                             body?, contentType?, headers?, truncateBody?, afterHandler?}
//                            {type:"expireTokens"}
//                            {type:"displayOffline" | "displayOnline", displayId}
//                            {type:"screenshotImage", displayId, base64}   (image des prochaines captures)
//                            {type:"mediaConversion", ms}   (T20 : durée de conversion des médias envoyés ensuite)
//                            {type:"mediaReleased", mediaId, released, releaseAfterMs?}   (T20 : 0/1/2)
//                            option skip: N requêtes laissées passer avant la panne
//   DELETE /__control/fault                  retire toutes les pannes
//   GET  /__control/requests                 journal des requêtes reçues
//   GET  /__control/state                    état courant (lecture)
//
// Les filtres de nom des listes (GET /displaygroup, /playlist, /layout,
// /campaign) sont partiels, comme le LIKE de Xibo : l'appelant compare le nom exact.

import { randomBytes } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { MOCK_XIBO_CLIENT_ID, MOCK_XIBO_CLIENT_SECRET } from "./defaults";
import {
  ALWAYS_DAYPART_ID,
  CUSTOM_DAYPART_ID,
  PLACEHOLDER_PNG,
  ROOT_FOLDER_ID,
  XIBO_DATE_PATTERN,
  createInitialState,
  formatParisDate,
  MOCK_MEDIA_SIZE,
  nextId,
  parisDateToEpoch,
  type MockDisplay,
  type MockDisplayGroup,
  type MockEvent,
  type MockCampaign,
  type MockLayout,
  type MockMedia,
  type MockPlaylist,
  type MockRegion,
  type MockState,
  type MockWidget,
} from "./state";

// Réexportés pour les tests de src/app, qui n'ont le droit d'importer que
// mock-xibo/server.ts (exceptions exactes de src/architecture/import-boundaries.ts).
export { MOCK_XIBO_CLIENT_ID, MOCK_XIBO_CLIENT_SECRET };

export interface MockXiboOptions {
  /** Port d'écoute ; 0 = port libre choisi par le système (défaut). */
  port?: number;
  host?: string;
  /** Identifiants acceptés (défaut : ceux de .env.example, voir `./defaults`). */
  clientId?: string;
  clientSecret?: string;
  /** Durée de vie des tokens en secondes (défaut 3600). */
  tokenTtlSeconds?: number;
  /** Délai simulé avant qu'un écran ait fini de se synchroniser / envoie sa capture (défaut 1500 ms). */
  collectDelayMs?: number;
  /** Rejette les paramètres inconnus (défaut true). */
  strictParams?: boolean;
  /**
   * T20 : durée (ms) pendant laquelle un média neuf reste « en cours de
   * conversion » (`released: 0`), comme Xibo 4.5 qui le traite après l'envoi.
   * Défaut 0 : prêt tout de suite.
   */
  mediaConversionMs?: number;
}

export interface MockFault {
  type: "http";
  /** Chemin exact (ex. /api/display) ou préfixe terminé par * (ex. /api/playlist/*). */
  path: string;
  method?: string;
  /** Code HTTP à renvoyer (ex. 500). */
  status?: number;
  /** Délai avant la réponse (ou avant la coupure). */
  delayMs?: number;
  /** Coupe la connexion sans répondre (erreur réseau). */
  network?: boolean;
  /** Nombre de requêtes touchées (défaut : illimité). */
  times?: number;
  /**
   * Laisse passer normalement les N premières requêtes correspondantes avant
   * d'appliquer la panne (ex. `skip: 1` sur `/api/display` = la page 2 d'une
   * liste paginée tombe en panne). Ajouté par la QA T05a.
   */
  skip?: number;
  /** Corps brut à renvoyer à la place de la réponse normale (ex. page HTML, JSON malformé, ""). Code : `status` ou 200. */
  body?: string;
  /** Type du corps brut (défaut text/html). */
  contentType?: string;
  /** En-têtes ajoutés à la réponse de panne (ex. `Location` pour une redirection 301/302/307/308). */
  headers?: Record<string, string>;
  /** Envoie les en-têtes et le début du corps, puis coupe la connexion (coupure en pleine réponse). */
  truncateBody?: boolean;
  /**
   * Exécute d'abord la requête pour de vrai (l'état du mock change), PUIS applique la panne
   * (délai, coupure, code ou corps). Simule « Xibo a fait l'action mais la réponse s'est perdue ».
   */
  afterHandler?: boolean;
}

export type MockControlCommand =
  | MockFault
  | { type: "expireTokens" }
  | { type: "displayOffline" | "displayOnline"; displayId: number }
  /** Image (base64) que l'écran enverra à ses prochaines captures (pilotage QA T05a). */
  | { type: "screenshotImage"; displayId: number; base64: string }
  /**
   * Pilotage T08a : force `mediaInventoryStatus` (1 = à jour, 2 = téléchargement,
   * 3 = pas à jour). `hold: true` fige cet état (un collectNow ne le change plus) ;
   * `hold: false` (défaut) rend la main au comportement normal.
   */
  | { type: "mediaInventoryStatus"; displayId: number; status: number; hold?: boolean }
  /** T20 : durée (ms) de conversion des prochains médias envoyés (0 = prêts tout de suite). */
  | { type: "mediaConversion"; ms: number }
  /**
   * T20 : force l'état d'un média (0 = en cours de conversion, 1 = prêt,
   * 2 = image trop grande). `releaseAfterMs` (avec 0) : prêt tout seul après ce délai.
   */
  | { type: "mediaReleased"; mediaId: number; released: number; releaseAfterMs?: number };

export interface RecordedRequest {
  method: string;
  path: string;
  queryParams: string[];
  formParams: string[];
  contentType: string | null;
  at: number;
}

export interface MockXibo {
  url: string;
  port: number;
  state: MockState;
  stop(): Promise<void>;
  reset(): void;
  control(command: MockControlCommand): void;
  clearFaults(): void;
  requests(): RecordedRequest[];
}

// --- Paramètres --------------------------------------------------------------

type ParamValue = string | string[] | Record<string, string> | File;

class XiboHttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly property?: string,
  ) {
    super(message);
  }
}

const notFound = (quoi: string) => new XiboHttpError(404, `${quoi} not found`);
const invalid = (message: string, property?: string) => new XiboHttpError(422, message, property);

class Params {
  constructor(
    private readonly values: Map<string, ParamValue>,
    private readonly declared: ReadonlySet<string>,
    private readonly route: string,
  ) {}

  private raw(name: string): ParamValue | undefined {
    if (!this.declared.has(name)) {
      throw new Error(`[mock-xibo] Paramètre « ${name} » lu mais non déclaré pour ${this.route}.`);
    }
    return this.values.get(name);
  }

  has(name: string): boolean {
    const v = this.raw(name);
    return v !== undefined && v !== "";
  }

  str(name: string): string | undefined {
    const v = this.raw(name);
    if (v === undefined) return undefined;
    if (typeof v !== "string") throw invalid(`${name} must be a string`, name);
    return v;
  }

  requiredStr(name: string): string {
    const v = this.str(name);
    if (v === undefined || v.trim() === "") throw invalid(`${name} is required`, name);
    return v;
  }

  int(name: string): number | undefined {
    const v = this.str(name);
    if (v === undefined || v === "") return undefined;
    const n = Number(v);
    if (!Number.isInteger(n)) throw invalid(`${name} must be an integer`, name);
    return n;
  }

  requiredInt(name: string): number {
    const n = this.int(name);
    if (n === undefined) throw invalid(`${name} is required`, name);
    return n;
  }

  date(name: string): string | null | undefined {
    const v = this.str(name);
    if (v === undefined) return undefined;
    if (v === "") return null;
    if (!XIBO_DATE_PATTERN.test(v)) throw invalid(`${name} must be in Y-m-d H:i:s format`, name);
    return v;
  }

  intArray(name: string): number[] | undefined {
    const v = this.raw(name);
    if (v === undefined) return undefined;
    const liste = Array.isArray(v) ? v : typeof v === "string" ? v.split(",").filter((x) => x !== "") : null;
    if (!liste) throw invalid(`${name} must be an array`, name);
    return liste.map((x) => {
      const n = Number(x);
      if (!Number.isInteger(n)) throw invalid(`${name} must contain integers`, name);
      return n;
    });
  }

  record(name: string): Record<string, string> | undefined {
    const v = this.raw(name);
    if (v === undefined) return undefined;
    if (typeof v !== "object" || Array.isArray(v) || v instanceof File) throw invalid(`${name} must be a keyed array`, name);
    return v;
  }

  file(name: string): File | undefined {
    const v = this.raw(name);
    return v instanceof File ? v : undefined;
  }
}

function regrouper(entries: Iterable<[string, string | File]>, into: Map<string, ParamValue>): void {
  for (const [cle, valeur] of entries) {
    const m = /^([^[\]]+)\[([^\]]*)\]$/.exec(cle);
    if (m && typeof valeur === "string") {
      const [, base, sous] = m;
      if (sous === "") {
        const actuel = into.get(base);
        into.set(base, Array.isArray(actuel) ? [...actuel, valeur] : [valeur]);
      } else {
        const actuel = into.get(base);
        const obj = actuel && typeof actuel === "object" && !Array.isArray(actuel) && !(actuel instanceof File) ? actuel : {};
        into.set(base, { ...obj, [sous]: valeur });
      }
    } else {
      into.set(cle, valeur);
    }
  }
}

// --- Réponses ----------------------------------------------------------------

interface Reply {
  status: number;
  json?: unknown;
  body?: Uint8Array;
  contentType?: string;
  headers?: Record<string, string>;
}

const ok = (json: unknown, status = 200): Reply => ({ status, json });

/** Texte exact du vrai Xibo 4.5.6 quand aucun layout n'utilise une playlist (T17). */
export const PLAYLIST_NOT_IN_USE = "Specified Playlist item is not in use.";
/** T22 : même cas pour un média (texte supposé, non relevé sur le vrai Xibo ; le client ne lit pas le texte). */
export const MEDIA_NOT_IN_USE = "Specified Media item is not in use.";
const noContent = (): Reply => ({ status: 204 });

function paginer<T>(liste: T[], q: Params): Reply {
  const start = q.int("start");
  const length = q.int("length");
  const page = start !== undefined && length !== undefined ? liste.slice(start, start + length) : liste;
  return { status: 200, json: page, headers: { "X-Total-Count": String(liste.length) } };
}

// --- Contexte et sérialisation ---------------------------------------------

interface Ctx {
  state: MockState;
  options: Required<Omit<MockXiboOptions, "port" | "host">>;
  timers: Set<NodeJS.Timeout>;
  later(ms: number, fn: () => void): void;
}

const enEpoch = (d: string | null) => (d === null ? null : parisDateToEpoch(d));

/** Copie d'un objet sans certains champs internes au mock. */
function sans<T extends object, K extends keyof T>(objet: T, ...cles: K[]): Omit<T, K> {
  const copie = { ...objet };
  for (const cle of cles) delete copie[cle];
  return copie;
}

/** Comme le vrai Xibo : le drapeau « autorisé » s'appelle `licensed` dans la réponse (filtre `authorised`). */
function displayJson(d: MockDisplay) {
  return { ...sans(d, "authorised", "inventoryHeld", "collectes", "captures"), licensed: d.authorised };
}

function groupJson(g: MockDisplayGroup) {
  return sans(g, "displayIds", "override");
}

function widgetJson(w: MockWidget) {
  return { ...w, fromDt: enEpoch(w.fromDt), toDt: enEpoch(w.toDt) };
}

function widgetsDe(state: MockState, playlistId: number): MockWidget[] {
  return [...state.widgets.values()].filter((w) => w.playlistId === playlistId).sort((a, b) => a.displayOrder - b.displayOrder);
}

function renumeroter(state: MockState, playlistId: number): void {
  widgetsDe(state, playlistId).forEach((w, i) => {
    w.displayOrder = i + 1;
  });
}

function playlistJson(state: MockState, p: MockPlaylist) {
  const widgets = widgetsDe(state, p.playlistId);
  return {
    ...p,
    duration: widgets.reduce((t, w) => t + w.duration, 0),
    widgets: widgets.map(widgetJson),
  };
}

/** T20 : état `released` du média (un média en conversion devient prêt à `releaseAt`). */
export function mediaReleased(m: MockMedia): number {
  if (m.released === 0 && m.releaseAt !== undefined && Date.now() >= m.releaseAt) {
    m.released = 1;
    delete m.releaseAt;
  }
  return m.released ?? 1;
}

/**
 * T20 : comme Xibo à la validation d'une mise en page (mêmes textes anglais
 * que le CMS ; le vrai Xibo 4.5.6 en français préfixe « Il y a un problème
 * avec cette mise en page : »).
 */
function assertMediaUsable(m: MockMedia): void {
  const released = mediaReleased(m);
  if (released === 0) throw invalid(`There is an error with this Layout: ${m.name} is pending conversion`);
  if (released === 2) {
    throw invalid(
      `There is an error with this Layout: ${m.name} is too large. Please ensure that none of the images in your layout are larger than your Resize Limit on their longest edge.`,
    );
  }
}

function mediaJson(m: MockMedia) {
  return { ...sans(m, "bytes", "contentType", "releaseAt"), released: mediaReleased(m), width: null, height: null };
}

function layoutJson(l: MockLayout) {
  return {
    ...sans(l, "sourceType", "sourceId", "resolutionId", "regions"),
    publishedStatus: l.publishedStatusId === 1 ? "Published" : "Draft",
    retired: 0,
  };
}

/**
 * Ligne d'un rapport d'utilisation « layouts » : objet layout COMPLET, comme
 * le vrai Xibo 4.5.6 (relevé par Mehdi le 2026-12-02 sur GET
 * /playlist/usage/layouts/604 : `campaignType`, `folderId`, `folderName`,
 * `regions: []`…). Le `previewUrl` réel (adresse du Xibo + jeton) n'est pas
 * reproduit.
 */
function layoutUsageJson(state: MockState, l: MockLayout) {
  return {
    ...layoutJson(l),
    ownerId: 1,
    parentId: null,
    backgroundImageId: null,
    schemaVersion: 4,
    description: null,
    status: 1,
    orientation: l.width >= l.height ? "landscape" : "portrait",
    regions: [],
    tags: [],
    drawers: [],
    actions: [],
    permissions: [],
    campaigns: [],
    owner: "xibo_admin",
    folderName: state.folders.get(l.folderId)?.text ?? null,
    permissionsFolderId: 1,
    campaignType: l.sourceType,
    backgroundzIndex: 0,
    displayOrder: null,
    statusMessage: null,
    enableStat: 0,
    autoApplyTransitions: 0,
    code: null,
    isLocked: null,
    groupsWithPermissions: null,
    groupsWithPermissionsList: [],
  };
}

/** T22 : layout avec ses zones (GET /layout avec embed=regions), champs du modèle Region du swagger. */
function layoutJsonAvecZones(l: MockLayout) {
  return { ...layoutJson(l), regions: l.regions.map((r) => ({ ...r, layoutId: l.layoutId, type: "playlist" })) };
}

/**
 * T22 : zone d'un layout plein écran (`POST /layout/fullscreen`).
 * - `type=playlist` : toute la page (constat sur le vrai Xibo 4.5.6 : la
 *   liste de l'écran s'affiche en plein écran) ;
 * - `type=media` : zone à la taille propre du média (bornée à la page),
 *   centrée (constat : vidéo en diffusion express « en petit, au centre »).
 */
function zonePleinEcran(state: MockState, page: { width: number; height: number }, media?: MockMedia): MockRegion {
  const width = Math.min(page.width, media ? (media.width ?? MOCK_MEDIA_SIZE.width) : page.width);
  const height = Math.min(page.height, media ? (media.height ?? MOCK_MEDIA_SIZE.height) : page.height);
  return {
    regionId: nextId(state, "region"),
    width,
    height,
    top: Math.floor((page.height - height) / 2),
    left: Math.floor((page.width - width) / 2),
    zIndex: 0,
  };
}

/** T20/T22 : médias utilisés par un layout (le média source, ou ceux de la playlist source). */
function mediasDuLayout(state: MockState, sourceType: MockLayout["sourceType"], sourceId: number): MockMedia[] {
  if (sourceType === "media") return state.media.has(sourceId) ? [state.media.get(sourceId)!] : [];
  return widgetsDe(state, sourceId)
    .flatMap((w) => w.mediaIds)
    .map((id) => state.media.get(id))
    .filter((m): m is MockMedia => m !== undefined);
}

/** Campagne au format Xibo ; une campagne propre à un layout porte le nom de ce layout. */
function campaignJson(state: MockState, c: MockCampaign) {
  const premier = state.layouts.get(c.layoutIds[0] ?? -1);
  return {
    campaignId: c.campaignId,
    campaign: c.name ?? premier?.layout ?? `Campaign ${c.campaignId}`,
    isLayoutSpecific: c.isLayoutSpecific,
    numberLayouts: c.layoutIds.length,
    folderId: c.folderId ?? premier?.folderId ?? ROOT_FOLDER_ID,
  };
}

/** T27 : layouts d'une campagne (embed=layouts), dans l'ordre de diffusion. */
function layoutsDeCampagne(state: MockState, c: MockCampaign) {
  return c.layoutIds.map((layoutId, index) => ({
    layoutId,
    campaignId: c.campaignId,
    displayOrder: index + 1,
    layout: state.layouts.get(layoutId)?.layout ?? null,
  }));
}

/** Comme Xibo (LIKE) : filtre de nom partiel et insensible à la casse. */
const nomContient = (valeur: string, filtre: string | undefined) => !filtre || valeur.toLowerCase().includes(filtre.toLowerCase());

function eventJson(state: MockState, e: MockEvent) {
  return {
    eventId: e.eventId,
    eventTypeId: e.eventTypeId,
    campaignId: e.campaignId,
    displayGroups: e.displayGroupIds.map((id) => ({
      displayGroupId: id,
      displayGroup: state.displayGroups.get(id)?.displayGroup ?? null,
    })),
    fromDt: enEpoch(e.fromDt),
    toDt: enEpoch(e.toDt),
    isPriority: e.isPriority,
    displayOrder: e.displayOrder,
    dayPartId: e.dayPartId,
    isAlways: e.dayPartId === ALWAYS_DAYPART_ID ? 1 : 0,
    isCustom: e.dayPartId === CUSTOM_DAYPART_ID ? 1 : 0,
    syncTimezone: e.syncTimezone,
    recurrenceType: e.recurrenceType,
    recurrenceDetail: e.recurrenceDetail,
    recurrenceRange: enEpoch(e.recurrenceRange),
    recurrenceRepeatsOn: e.recurrenceRepeatsOn,
  };
}

function mediaUtilise(state: MockState, mediaId: number): boolean {
  return (
    [...state.widgets.values()].some((w) => w.mediaIds.includes(mediaId)) ||
    [...state.layouts.values()].some((l) => l.sourceType === "media" && l.sourceId === mediaId)
  );
}

function getOr404<T>(map: Map<number, T>, id: number, quoi: string): T {
  const v = map.get(id);
  if (!v) throw notFound(quoi);
  return v;
}

function displaysDuGroupe(state: MockState, groupId: number): MockDisplay[] {
  const g = getOr404(state.displayGroups, groupId, "Display Group");
  return g.displayIds.map((id) => state.displays.get(id)).filter((d): d is MockDisplay => d !== undefined);
}

// --- Routes ------------------------------------------------------------------

interface RouteDef {
  method: "GET" | "POST" | "PUT" | "DELETE";
  /** Chemin tel qu'écrit dans le swagger (sans /api). */
  path: string;
  /** Paramètres (query / formulaire) lus par la route. */
  params: string[];
  /** Route absente du swagger (propre au mock, ou relevée sur le vrai Xibo sans figurer au swagger). */
  mockOnly?: boolean;
  /** Route d'authentification (non décrite en client_credentials dans le swagger). */
  auth?: boolean;
  /**
   * T23 : paramètres ABSENTS du swagger, acceptés en mode strict mais jamais
   * lus, parce que le vrai Xibo les ignore (constaté) : ex. `eventId` sur
   * GET /schedule. Le gestionnaire ne peut pas les lire (Params ne les connaît pas).
   */
  ignoredParams?: string[];
  handler: (ctx: Ctx, path: Record<string, string>, q: Params) => Reply | Promise<Reply>;
}

const PAGINATION = ["start", "length"];
const pathInt = (path: Record<string, string>, nom: string): number => {
  const n = Number(path[nom]);
  if (!Number.isInteger(n)) throw notFound(nom);
  return n;
};

function validerEvenement(ctx: Ctx, q: Params, existant?: MockEvent): Omit<MockEvent, "eventId"> {
  const { state } = ctx;
  const eventTypeId = q.requiredInt("eventTypeId");
  if (![1, 5].includes(eventTypeId)) throw invalid("Unsupported eventTypeId in mock (1 = Layout, 5 = Campaign)", "eventTypeId");
  const campaignId = q.int("campaignId");
  if (campaignId === undefined) throw invalid("Please select a Campaign/Layout for this event.", "campaignId");
  getOr404(state.campaigns, campaignId, "Campaign");
  const displayGroupIds = q.intArray("displayGroupIds") ?? [];
  if (displayGroupIds.length === 0) throw invalid("Please select one or more displays / groups for this event", "displayGroupIds");
  for (const id of displayGroupIds) getOr404(state.displayGroups, id, "Display Group");
  const displayOrder = q.requiredInt("displayOrder");
  const isPriority = q.requiredInt("isPriority");
  let dayPartId = q.int("dayPartId") ?? existant?.dayPartId ?? CUSTOM_DAYPART_ID;
  if (dayPartId === 0) dayPartId = CUSTOM_DAYPART_ID;
  getOr404(state.dayParts, dayPartId, "DayPart");

  let fromDt = q.date("fromDt") ?? null;
  let toDt = q.date("toDt") ?? null;
  if (dayPartId === ALWAYS_DAYPART_ID) {
    fromDt = null;
    toDt = null;
  } else {
    if (!fromDt) throw invalid("Please enter a from date", "fromDt");
    if (!toDt) throw invalid("Please enter a to date", "toDt");
    if (toDt <= fromDt) throw invalid("Can not have an end time earlier than your start time", "toDt");
  }

  const recurrenceType = q.str("recurrenceType") || null;
  if (recurrenceType && !["Minute", "Hour", "Day", "Week", "Month", "Year"].includes(recurrenceType)) {
    throw invalid("Invalid recurrenceType", "recurrenceType");
  }
  const recurrenceDetail = q.int("recurrenceDetail") ?? null;
  if (recurrenceType && (recurrenceDetail === null || recurrenceDetail <= 0)) {
    throw invalid("Repeat every must be a positive number", "recurrenceDetail");
  }
  const recurrenceRange = q.date("recurrenceRange") ?? null;
  const repeatsOn = q.str("recurrenceRepeatsOn") || null;
  if (repeatsOn && !/^[1-7](,[1-7])*$/.test(repeatsOn)) throw invalid("Invalid recurrenceRepeatsOn", "recurrenceRepeatsOn");

  return {
    eventTypeId,
    campaignId,
    displayGroupIds,
    fromDt,
    toDt,
    isPriority,
    displayOrder,
    dayPartId,
    syncTimezone: q.int("syncTimezone") ?? 0,
    recurrenceType,
    recurrenceDetail: recurrenceType ? recurrenceDetail : null,
    recurrenceRange: recurrenceType ? recurrenceRange : null,
    recurrenceRepeatsOn: recurrenceType === "Week" ? repeatsOn : null,
  };
}

const PARAMS_EVENEMENT = [
  "eventTypeId",
  "campaignId",
  "displayGroupIds",
  "displayOrder",
  "isPriority",
  "dayPartId",
  "syncTimezone",
  "fromDt",
  "toDt",
  "recurrenceType",
  "recurrenceDetail",
  "recurrenceRange",
  "recurrenceRepeatsOn",
];

export const ROUTES: RouteDef[] = [
  {
    method: "POST",
    path: "/authorize/access_token",
    params: ["grant_type", "client_id", "client_secret"],
    auth: true,
    handler: () => ok(null), // traité à part dans le serveur
  },
  { method: "GET", path: "/about", params: [], handler: () => ok({ version: "4.0.13", sourceUrl: null }) },
  { method: "GET", path: "/clock", params: [], handler: () => ok({ time: formatParisDate(Date.now()) }) },

  // Écrans
  {
    method: "GET",
    path: "/display",
    params: ["displayId", "displayGroupId", "display", "authorised", "loggedIn", "mediaInventoryStatus", "folderId", ...PAGINATION],
    handler: ({ state }, _p, q) => {
      const maintenant = Math.floor(Date.now() / 1000);
      const groupe = q.int("displayGroupId");
      const membres = groupe === undefined ? null : (state.displayGroups.get(groupe)?.displayIds ?? []);
      const filtres: [string, keyof MockDisplay][] = [
        ["displayId", "displayId"],
        ["authorised", "authorised"],
        ["loggedIn", "loggedIn"],
        ["mediaInventoryStatus", "mediaInventoryStatus"],
        ["folderId", "folderId"],
      ];
      const nom = q.str("display")?.toLowerCase();
      const liste = [...state.displays.values()]
        .map((d) => {
          // Un écran en ligne contacte le CMS régulièrement.
          if (d.loggedIn === 1) d.lastAccessed = maintenant;
          return d;
        })
        .filter((d) => filtres.every(([param, champ]) => q.int(param) === undefined || d[champ] === q.int(param)))
        .filter((d) => membres === null || membres.includes(d.displayId))
        .filter((d) => !nom || d.display.toLowerCase().includes(nom))
        .map(displayJson);
      return paginer(liste, q);
    },
  },
  {
    method: "GET",
    path: "/display/status/{id}",
    params: [],
    handler: ({ state }, p) => {
      const d = getOr404(state.displays, pathInt(p, "id"), "Display");
      return ok([
        `Logged in: ${d.loggedIn ? "yes" : "no"}`,
        `Media inventory status: ${d.mediaInventoryStatus}`,
        `Last accessed: ${formatParisDate(d.lastAccessed * 1000)}`,
      ]);
    },
  },
  {
    method: "PUT",
    path: "/display/requestscreenshot/{displayId}",
    params: [],
    handler: (ctx, p) => {
      const d = getOr404(ctx.state.displays, pathInt(p, "displayId"), "Display");
      d.screenShotRequested = 1;
      // Comme `collectNow` : la fin d'une demande dépassée envoie son image, mais ne termine pas la dernière (T85b).
      const demande = (d.captures = (d.captures ?? 0) + 1);
      if (d.loggedIn === 1) {
        ctx.later(ctx.options.collectDelayMs, () => {
          if (d.loggedIn !== 1) return;
          ctx.state.screenshots.set(d.displayId, { png: ctx.state.screenshotOverrides?.get(d.displayId) ?? PLACEHOLDER_PNG, takenAt: Date.now() });
          if (d.captures === demande) d.screenShotRequested = 0;
        });
      }
      // Réponse exacte du vrai Xibo 4.5.6 (relevée par Mehdi, T18) : 200, corps `[]`.
      return ok([]);
    },
  },
  {
    method: "GET",
    path: "/display/screenshot/{displayId}",
    params: [],
    mockOnly: true,
    handler: ({ state }, p) => {
      const id = pathInt(p, "displayId");
      getOr404(state.displays, id, "Display");
      const capture = state.screenshots.get(id);
      if (!capture) throw notFound("Screenshot");
      // Pilotage QA T18 : une image JPEG (pilotée par `screenshotImage`) est
      // servie en `image/jpeg`, comme le vrai Xibo 4.5.6 ; sinon PNG.
      const jpeg = capture.png[0] === 0xff && capture.png[1] === 0xd8 && capture.png[2] === 0xff;
      return { status: 200, body: capture.png, contentType: jpeg ? "image/jpeg" : "image/png" };
    },
  },

  // Groupes d'écrans
  {
    method: "GET",
    path: "/displaygroup",
    params: ["displayGroupId", "displayGroup", "displayId", "isDisplaySpecific", "folderId", ...PAGINATION],
    handler: ({ state }, _p, q) => {
      const displayId = q.int("displayId");
      const liste = [...state.displayGroups.values()].filter(
        (g) =>
          (q.int("displayGroupId") === undefined || g.displayGroupId === q.int("displayGroupId")) &&
          nomContient(g.displayGroup, q.str("displayGroup")) &&
          (displayId === undefined || g.displayIds.includes(displayId)) &&
          (q.int("isDisplaySpecific") === undefined || g.isDisplaySpecific === q.int("isDisplaySpecific")) &&
          (q.int("folderId") === undefined || g.folderId === q.int("folderId")),
      );
      return paginer(liste.map(groupJson), q);
    },
  },
  {
    method: "POST",
    path: "/displaygroup",
    params: ["displayGroup", "description", "tags", "isDynamic", "folderId"],
    handler: ({ state }, _p, q) => {
      const nom = q.requiredStr("displayGroup");
      const isDynamic = q.requiredInt("isDynamic");
      const folderId = q.int("folderId") ?? ROOT_FOLDER_ID;
      getOr404(state.folders, folderId, "Folder");
      if ([...state.displayGroups.values()].some((g) => g.displayGroup === nom)) {
        throw new XiboHttpError(409, `You already own a display group called '${nom}'. Please choose another name.`, "displayGroup");
      }
      const g: MockDisplayGroup = {
        displayGroupId: nextId(state, "displayGroup"),
        displayGroup: nom,
        description: q.str("description") ?? null,
        isDisplaySpecific: 0,
        isDynamic,
        folderId,
        tags: q.str("tags") ?? null,
        displayIds: [],
        override: null,
      };
      state.displayGroups.set(g.displayGroupId, g);
      return ok(groupJson(g), 201);
    },
  },
  {
    method: "POST",
    path: "/displaygroup/{displayGroupId}/display/assign",
    params: ["displayId"],
    handler: ({ state }, p, q) => {
      const g = getOr404(state.displayGroups, pathInt(p, "displayGroupId"), "Display Group");
      if (g.isDisplaySpecific) throw invalid("This is a Display specific Display Group and its assignments cannot be modified.");
      const ids = q.intArray("displayId") ?? [];
      if (ids.length === 0) throw invalid("displayId is required", "displayId");
      for (const id of ids) getOr404(state.displays, id, "Display");
      for (const id of ids) if (!g.displayIds.includes(id)) g.displayIds.push(id);
      return noContent();
    },
  },
  {
    method: "POST",
    path: "/displaygroup/{displayGroupId}/display/unassign",
    params: ["displayId"],
    handler: ({ state }, p, q) => {
      const g = getOr404(state.displayGroups, pathInt(p, "displayGroupId"), "Display Group");
      if (g.isDisplaySpecific) throw invalid("This is a Display specific Display Group and its assignments cannot be modified.");
      const ids = q.intArray("displayId") ?? [];
      if (ids.length === 0) throw invalid("displayId is required", "displayId");
      for (const id of ids) getOr404(state.displays, id, "Display");
      g.displayIds = g.displayIds.filter((id) => !ids.includes(id));
      return noContent();
    },
  },
  {
    method: "PUT",
    path: "/displaygroup/{displayGroupId}",
    params: ["displayGroup", "description", "tags", "isDynamic", "folderId"],
    handler: ({ state }, p, q) => {
      const g = getOr404(state.displayGroups, pathInt(p, "displayGroupId"), "Display Group");
      const nom = q.requiredStr("displayGroup");
      const isDynamic = q.requiredInt("isDynamic");
      if ([...state.displayGroups.values()].some((o) => o.displayGroupId !== g.displayGroupId && o.displayGroup === nom)) {
        throw new XiboHttpError(409, `You already own a display group called '${nom}'. Please choose another name.`, "displayGroup");
      }
      const folderId = q.int("folderId") ?? g.folderId;
      getOr404(state.folders, folderId, "Folder");
      g.displayGroup = nom;
      g.isDynamic = isDynamic;
      g.folderId = folderId;
      // Comme Xibo (à notre connaissance) : un champ non envoyé est remis à vide.
      g.description = q.str("description") ?? null;
      g.tags = q.str("tags") ?? null;
      return ok(groupJson(g));
    },
  },
  {
    // T108b : suppression d'un groupe d'écrans (jamais l'écran lui-même). Le
    // groupe propre à un écran est refusé (on supprime alors l'écran, ce que
    // Tevee ne fait jamais). Comme Xibo (à vérifier sur le vrai Xibo) : le
    // groupe est retiré des événements qui le visaient, et un événement qui ne
    // vise plus aucun groupe disparaît.
    method: "DELETE",
    path: "/displaygroup/{displayGroupId}",
    params: [],
    handler: ({ state }, p) => {
      const g = getOr404(state.displayGroups, pathInt(p, "displayGroupId"), "Display Group");
      if (g.isDisplaySpecific) throw invalid("This is a Display specific Display Group, please delete the Display instead.");
      state.displayGroups.delete(g.displayGroupId);
      for (const e of [...state.events.values()]) {
        if (!e.displayGroupIds.includes(g.displayGroupId)) continue;
        e.displayGroupIds = e.displayGroupIds.filter((id) => id !== g.displayGroupId);
        if (e.displayGroupIds.length === 0) state.events.delete(e.eventId);
      }
      return noContent();
    },
  },
  {
    method: "POST",
    path: "/displaygroup/{displayGroupId}/action/collectNow",
    params: [],
    handler: (ctx, p) => {
      for (const d of displaysDuGroupe(ctx.state, pathInt(p, "displayGroupId"))) {
        // Seul un écran en ligne reçoit l'ordre (XMR) ; il télécharge puis passe « à jour ».
        if (d.loggedIn !== 1 || d.inventoryHeld) continue;
        d.mediaInventoryStatus = 2;
        // Chaque demande a sa propre durée : la fin d'une demande dépassée ne change plus rien (T84b).
        const demande = (d.collectes = (d.collectes ?? 0) + 1);
        ctx.later(ctx.options.collectDelayMs, () => {
          if (d.collectes === demande && d.loggedIn === 1 && !d.inventoryHeld) d.mediaInventoryStatus = 1;
        });
      }
      return noContent();
    },
  },
  {
    method: "POST",
    path: "/displaygroup/{displayGroupId}/action/changeLayout",
    params: ["layoutId", "campaignId", "duration", "downloadRequired", "changeMode"],
    handler: ({ state }, p, q) => {
      const g = getOr404(state.displayGroups, pathInt(p, "displayGroupId"), "Display Group");
      const layoutId = q.int("layoutId") ?? null;
      const campaignId = q.int("campaignId") ?? null;
      if (layoutId === null && campaignId === null) throw invalid("Please provide a Layout ID or Campaign ID", "layoutId");
      if (layoutId !== null) getOr404(state.layouts, layoutId, "Layout");
      if (campaignId !== null) getOr404(state.campaigns, campaignId, "Campaign");
      const changeMode = q.requiredStr("changeMode");
      if (!["queue", "replace"].includes(changeMode)) throw invalid("changeMode must be queue or replace", "changeMode");
      g.override = { layoutId, campaignId, duration: q.int("duration") ?? null, changeMode };
      return noContent();
    },
  },
  {
    method: "POST",
    path: "/displaygroup/{displayGroupId}/action/revertToSchedule",
    params: [],
    handler: ({ state }, p) => {
      getOr404(state.displayGroups, pathInt(p, "displayGroupId"), "Display Group").override = null;
      return noContent();
    },
  },

  // Dossiers
  {
    method: "GET",
    path: "/folders",
    params: ["gridView", "folderId", "folderName", ...PAGINATION],
    handler: ({ state }, _p, q) => {
      const tous = [...state.folders.values()];
      if (q.int("gridView") === 1) {
        const id = q.int("folderId");
        const nom = q.str("folderName")?.toLowerCase();
        return paginer(
          tous.filter((f) => (id === undefined || f.id === id) && (!nom || f.text.toLowerCase().includes(nom))),
          q,
        );
      }
      // Sans gridView : arbre à partir de la racine, comme le CMS.
      const arbre = (parentId: number): unknown[] =>
        tous.filter((f) => f.parentId === parentId).map((f) => ({ ...f, children: arbre(f.id) }));
      const racine = getOr404(state.folders, ROOT_FOLDER_ID, "Folder");
      return ok([{ ...racine, children: arbre(ROOT_FOLDER_ID) }]);
    },
  },
  {
    method: "POST",
    path: "/folders",
    params: ["text", "parentId"],
    handler: ({ state }, _p, q) => {
      const text = q.requiredStr("text");
      const parentId = q.int("parentId") ?? ROOT_FOLDER_ID;
      getOr404(state.folders, parentId, "Folder");
      const f = { id: nextId(state, "folder"), text, parentId, isRoot: 0 };
      state.folders.set(f.id, f);
      return ok(f);
    },
  },

  // Playlists
  {
    method: "GET",
    path: "/playlist",
    params: ["playlistId", "name", "folderId", "embed", ...PAGINATION],
    handler: ({ state }, _p, q) => {
      // Comme Xibo : les widgets ne sont renvoyés qu'avec embed=widgets.
      const avecWidgets = (q.str("embed") ?? "").split(",").includes("widgets");
      const liste = [...state.playlists.values()]
        .filter(
          (pl) =>
            (q.int("playlistId") === undefined || pl.playlistId === q.int("playlistId")) &&
            nomContient(pl.name, q.str("name")) &&
            (q.int("folderId") === undefined || pl.folderId === q.int("folderId")),
        )
        .map((pl) => {
          const json = playlistJson(state, pl);
          return avecWidgets ? json : sans(json, "widgets");
        });
      return paginer(liste, q);
    },
  },
  {
    method: "POST",
    path: "/playlist",
    params: ["name", "tags", "isDynamic", "folderId"],
    handler: ({ state }, _p, q) => {
      const name = q.requiredStr("name");
      const isDynamic = q.requiredInt("isDynamic");
      const folderId = q.int("folderId") ?? ROOT_FOLDER_ID;
      getOr404(state.folders, folderId, "Folder");
      const pl: MockPlaylist = { playlistId: nextId(state, "playlist"), name, isDynamic, folderId, tags: q.str("tags") ?? null };
      state.playlists.set(pl.playlistId, pl);
      return ok(playlistJson(state, pl), 201);
    },
  },
  {
    method: "PUT",
    path: "/playlist/{playlistId}",
    params: ["name", "tags", "isDynamic", "folderId"],
    handler: ({ state }, p, q) => {
      const pl = getOr404(state.playlists, pathInt(p, "playlistId"), "Playlist");
      const name = q.requiredStr("name");
      const isDynamic = q.requiredInt("isDynamic");
      const folderId = q.int("folderId") ?? pl.folderId;
      getOr404(state.folders, folderId, "Folder");
      Object.assign(pl, { name, isDynamic, folderId, tags: q.str("tags") ?? null });
      return ok(playlistJson(state, pl));
    },
  },
  {
    // T22 : suppression d'une playlist et de ses widgets. Un layout qui la
    // diffusait reste en place, vide (comportement du vrai Xibo à vérifier) :
    // le worker supprime toujours le layout AVANT sa playlist.
    method: "DELETE",
    path: "/playlist/{playlistId}",
    params: [],
    handler: ({ state }, p) => {
      const pl = getOr404(state.playlists, pathInt(p, "playlistId"), "Playlist");
      for (const w of widgetsDe(state, pl.playlistId)) state.widgets.delete(w.widgetId);
      state.playlists.delete(pl.playlistId);
      return noContent();
    },
  },
  {
    // Rapport « layouts qui utilisent cette playlist ».
    // - Aucun layout : réponse EXACTE du vrai Xibo 4.5.6 (relevée par Mehdi, T17).
    // - Layouts trouvés : forme du vrai Xibo 4.5.6 (relevée par Mehdi le
    //   2026-12-02, T22) : liste BRUTE d'objets layout complets, et en-tête
    //   `X-Total-Count: 0` alors que la liste n'est pas vide (bizarrerie
    //   reproduite : le client ne doit jamais se fier à l'en-tête pour une liste).
    method: "GET",
    path: "/playlist/usage/layouts/{playlistId}",
    params: [],
    handler: ({ state }, p) => {
      const pl = getOr404(state.playlists, pathInt(p, "playlistId"), "Playlist");
      const liste = [...state.layouts.values()].filter((l) => l.sourceType === "playlist" && l.sourceId === pl.playlistId);
      if (liste.length === 0) {
        return { status: 200, json: { data: PLAYLIST_NOT_IN_USE }, headers: { "X-Total-Count": "0" } };
      }
      return { status: 200, json: liste.map((l) => layoutUsageJson(state, l)), headers: { "X-Total-Count": "0" } };
    },
  },
  {
    method: "POST",
    path: "/playlist/library/assign/{playlistId}",
    params: ["media", "duration", "useDuration", "displayOrder"],
    handler: ({ state }, p, q) => {
      const pl = getOr404(state.playlists, pathInt(p, "playlistId"), "Playlist");
      const mediaIds = q.intArray("media") ?? [];
      if (mediaIds.length === 0) throw invalid("Please provide Media to Assign", "media");
      const medias = mediaIds.map((id) => getOr404(state.media, id, "Media"));
      const duration = q.int("duration");
      const useDuration = q.int("useDuration") ?? (duration !== undefined ? 1 : 0);
      const position = q.int("displayOrder");
      const existants = widgetsDe(state, pl.playlistId);
      // Insertion à la position demandée (ou à la fin) : on décale les suivants.
      const debut = position !== undefined ? Math.max(1, Math.min(position, existants.length + 1)) : existants.length + 1;
      for (const w of existants) if (w.displayOrder >= debut) w.displayOrder += medias.length;
      medias.forEach((m, i) => {
        const w: MockWidget = {
          widgetId: nextId(state, "widget"),
          playlistId: pl.playlistId,
          type: m.mediaType,
          name: null,
          duration: duration ?? m.duration,
          useDuration,
          displayOrder: debut + i,
          fromDt: null,
          toDt: null,
          deleteOnExpiry: 0,
          mediaIds: [m.mediaId],
        };
        state.widgets.set(w.widgetId, w);
      });
      renumeroter(state, pl.playlistId);
      return ok(playlistJson(state, pl));
    },
  },
  {
    method: "POST",
    path: "/playlist/order/{playlistId}",
    params: ["widgets"],
    handler: ({ state }, p, q) => {
      const pl = getOr404(state.playlists, pathInt(p, "playlistId"), "Playlist");
      const ordre = q.record("widgets");
      if (!ordre) throw invalid("Cannot Save empty region playlist. Please add widgets", "widgets");
      const widgets = widgetsDe(state, pl.playlistId);
      const ids = Object.keys(ordre).map(Number);
      if (ids.length !== widgets.length || widgets.some((w) => !ids.includes(w.widgetId))) {
        throw invalid("All widgets of the Playlist must be provided with their position", "widgets");
      }
      for (const w of widgets) {
        const pos = Number(ordre[String(w.widgetId)]);
        if (!Number.isInteger(pos)) throw invalid("Widget positions must be integers", "widgets");
        w.displayOrder = pos;
      }
      renumeroter(state, pl.playlistId);
      return ok(playlistJson(state, pl));
    },
  },
  {
    method: "PUT",
    path: "/playlist/widget/{id}",
    params: ["useDuration", "duration", "name"],
    handler: ({ state }, p, q) => {
      const w = getOr404(state.widgets, pathInt(p, "id"), "Widget");
      const useDuration = q.int("useDuration") ?? w.useDuration;
      const duration = q.int("duration") ?? w.duration;
      if (useDuration === 1 && duration <= 0) throw invalid("You must enter a duration.", "duration");
      w.useDuration = useDuration;
      w.duration = duration;
      if (q.str("name") !== undefined) w.name = q.str("name") || null;
      return noContent();
    },
  },
  {
    method: "DELETE",
    path: "/playlist/widget/{widgetId}",
    params: [],
    handler: ({ state }, p) => {
      const w = getOr404(state.widgets, pathInt(p, "widgetId"), "Widget");
      state.widgets.delete(w.widgetId);
      renumeroter(state, w.playlistId);
      return { status: 200 };
    },
  },
  {
    method: "PUT",
    path: "/playlist/widget/{widgetId}/expiry",
    params: ["fromDt", "toDt", "deleteOnExpiry"],
    handler: ({ state }, p, q) => {
      const w = getOr404(state.widgets, pathInt(p, "widgetId"), "Widget");
      const fromDt = q.date("fromDt");
      const toDt = q.date("toDt");
      if (fromDt && toDt && toDt <= fromDt) throw invalid("Widget From Date is after or equal to the To Date", "toDt");
      if (fromDt !== undefined) w.fromDt = fromDt;
      if (toDt !== undefined) w.toDt = toDt;
      w.deleteOnExpiry = q.int("deleteOnExpiry") ?? w.deleteOnExpiry;
      return ok(widgetJson(w));
    },
  },

  // Médiathèque
  {
    method: "GET",
    path: "/library",
    params: ["mediaId", "media", "type", "folderId", "retired", ...PAGINATION],
    handler: ({ state }, _p, q) => {
      const nom = q.str("media")?.toLowerCase();
      const liste = [...state.media.values()].filter(
        (m) =>
          (q.int("mediaId") === undefined || m.mediaId === q.int("mediaId")) &&
          (!nom || m.name.toLowerCase().includes(nom)) &&
          (!q.str("type") || m.mediaType === q.str("type")) &&
          (q.int("folderId") === undefined || m.folderId === q.int("folderId")) &&
          (q.int("retired") === undefined || m.retired === q.int("retired")),
      );
      return paginer(liste.map(mediaJson), q);
    },
  },
  {
    method: "POST",
    path: "/library",
    params: ["files", "name", "tags", "playlistId", "widgetFromDt", "widgetToDt", "deleteOnExpiry", "folderId"],
    handler: async ({ state, options }, _p, q) => {
      const fichier = q.file("files");
      if (!fichier) throw invalid("No file uploaded", "files");
      const folderId = q.int("folderId") ?? ROOT_FOLDER_ID;
      getOr404(state.folders, folderId, "Folder");
      const playlistId = q.int("playlistId");
      if (playlistId !== undefined) getOr404(state.playlists, playlistId, "Playlist");
      const widgetFromDt = q.date("widgetFromDt") ?? null;
      const widgetToDt = q.date("widgetToDt") ?? null;

      // Comme Xibo : réponse 200 au format « jQuery File Upload », l'erreur éventuelle est dans le fichier.
      const extension = fichier.name.split(".").pop()?.toLowerCase() ?? "";
      const mediaType = ["jpg", "jpeg", "png", "webp", "gif"].includes(extension)
        ? "image"
        : ["mp4", "webm", "mov"].includes(extension)
          ? "video"
          : null;
      const base = { name: q.str("name") || fichier.name, size: fichier.size, type: fichier.type };
      if (!mediaType) return ok({ files: [{ ...base, error: "Sorry this is a corrupted upload or the file type is not supported" }] });
      if (fichier.size === 0) return ok({ files: [{ ...base, error: "Empty file" }] });

      const mediaId = nextId(state, "media");
      const m: MockMedia = {
        mediaId,
        name: base.name,
        mediaType,
        storedAs: `${mediaId}.${extension}`,
        fileName: fichier.name,
        fileSize: fichier.size,
        duration: mediaType === "image" ? 10 : 30,
        retired: 0,
        folderId,
        tags: q.str("tags") ?? null,
        contentType: fichier.type || "application/octet-stream",
        bytes: new Uint8Array(await fichier.arrayBuffer()),
      };
      // T20 : traitement après l'envoi (comme Xibo 4.5) : « en cours de conversion » un moment.
      const conversionMs = state.mediaConversionMs ?? options.mediaConversionMs;
      if (conversionMs > 0) {
        m.released = 0;
        m.releaseAt = Date.now() + conversionMs;
      } else {
        m.released = 1;
      }
      state.media.set(mediaId, m);
      if (playlistId !== undefined) {
        const w: MockWidget = {
          widgetId: nextId(state, "widget"),
          playlistId,
          type: mediaType,
          name: null,
          duration: m.duration,
          useDuration: 0,
          displayOrder: widgetsDe(state, playlistId).length + 1,
          fromDt: widgetFromDt,
          toDt: widgetToDt,
          deleteOnExpiry: q.int("deleteOnExpiry") ?? 0,
          mediaIds: [mediaId],
        };
        state.widgets.set(w.widgetId, w);
      }
      return ok({ files: [{ ...base, mediaId, storedas: m.storedAs, mediaType }] });
    },
  },
  {
    method: "GET",
    path: "/library/thumbnail/{mediaId}",
    params: [],
    handler: ({ state }, p) => {
      const m = getOr404(state.media, pathInt(p, "mediaId"), "Media");
      return m.mediaType === "image"
        ? { status: 200, body: m.bytes, contentType: m.contentType }
        : { status: 200, body: PLACEHOLDER_PNG, contentType: "image/png" };
    },
  },
  {
    method: "DELETE",
    path: "/library/{mediaId}",
    params: ["forceDelete", "purge"],
    handler: ({ state }, p, q) => {
      const m = getOr404(state.media, pathInt(p, "mediaId"), "Media");
      const force = q.requiredInt("forceDelete") === 1;
      if (mediaUtilise(state, m.mediaId) && !force) throw invalid("This library item is in use.", "forceDelete");
      for (const w of [...state.widgets.values()]) {
        if (w.mediaIds.includes(m.mediaId)) {
          state.widgets.delete(w.widgetId);
          renumeroter(state, w.playlistId);
        }
      }
      state.media.delete(m.mediaId);
      return noContent();
    },
  },
  {
    method: "GET",
    path: "/library/{mediaId}/isused/",
    params: [],
    handler: ({ state }, p) => {
      const m = getOr404(state.media, pathInt(p, "mediaId"), "Media");
      return ok({ isUsed: mediaUtilise(state, m.mediaId) });
    },
  },
  {
    // T22 : layouts qui utilisent ce média (directement, ou par une playlist
    // diffusée). Même forme que le rapport des playlists (T17) ; le texte du
    // cas « non utilisé » et la forme exacte sont à vérifier sur le vrai Xibo.
    method: "GET",
    path: "/library/usage/layouts/{mediaId}",
    params: [],
    handler: ({ state }, p) => {
      const m = getOr404(state.media, pathInt(p, "mediaId"), "Media");
      const liste = [...state.layouts.values()].filter((l) =>
        mediasDuLayout(state, l.sourceType, l.sourceId).some((x) => x.mediaId === m.mediaId),
      );
      if (liste.length === 0) {
        return { status: 200, json: { data: MEDIA_NOT_IN_USE }, headers: { "X-Total-Count": "0" } };
      }
      // Forme supposée identique au rapport des playlists (relevé réel, T22).
      return { status: 200, json: liste.map((l) => layoutUsageJson(state, l)), headers: { "X-Total-Count": "0" } };
    },
  },

  // Layouts
  {
    method: "GET",
    path: "/layout",
    params: ["layoutId", "layout", "campaignId", "publishedStatusId", "retired", "folderId", "embed", ...PAGINATION],
    handler: ({ state }, _p, q) => {
      const campagne = q.int("campaignId");
      // T22 : zones renvoyées seulement avec embed=regions (comme Xibo).
      const avecZones = (q.str("embed") ?? "").split(",").includes("regions");
      // T23 : comme le vrai Xibo 4.5.6, les layouts créés par POST /layout/fullscreen
      // (tous ceux du mock) n'apparaissent JAMAIS, quel que soit le filtre
      // (`layoutId`, nom…). Seule exception : un test qui met explicitement
      // `hideFullscreenLayouts = false` pour simuler un layout visible.
      const caches = state.hideFullscreenLayouts !== false;
      const liste = [...state.layouts.values()].filter(
        (l) =>
          !(caches && l.fullscreen) &&
          (q.int("layoutId") === undefined || l.layoutId === q.int("layoutId")) &&
          nomContient(l.layout, q.str("layout")) &&
          (campagne === undefined || (state.campaigns.get(campagne)?.layoutIds ?? []).includes(l.layoutId)) &&
          (q.int("publishedStatusId") === undefined || l.publishedStatusId === q.int("publishedStatusId")) &&
          (q.int("retired") === undefined || q.int("retired") === 0) &&
          (q.int("folderId") === undefined || l.folderId === q.int("folderId")),
      );
      return paginer(liste.map(avecZones ? layoutJsonAvecZones : layoutJson), q);
    },
  },
  {
    // T23 : relit le layout par son identifiant, y compris un layout plein
    // écran (caché de GET /layout). Forme du corps sur le vrai Xibo non relevée
    // (le client ne lit que le code HTTP) : ici le layout et son état. 404 si absent.
    method: "GET",
    path: "/layout/status/{layoutId}",
    params: [],
    handler: ({ state }, p) => {
      const l = getOr404(state.layouts, pathInt(p, "layoutId"), "Layout");
      return ok({ ...layoutJson(l), status: 1, statusMessage: null });
    },
  },
  {
    method: "GET",
    path: "/campaign",
    params: ["campaignId", "name", "isLayoutSpecific", "folderId", "embed", ...PAGINATION],
    handler: ({ state }, _p, q) => {
      // T27 : avec embed=layouts, chaque campagne porte `layouts` (ses layouts dans
      // l'ordre de diffusion, `displayOrder` à partir de 1). Forme supposée (Xibo 4 :
      // objets « LayoutOnCampaign »), à vérifier sur le vrai Xibo (docs/xibo-api.md).
      const avecLayouts = (q.str("embed") ?? "").split(",").includes("layouts");
      const liste = [...state.campaigns.values()]
        .map((c) => (avecLayouts ? { ...campaignJson(state, c), layouts: layoutsDeCampagne(state, c) } : campaignJson(state, c)))
        .filter(
          (c) =>
            (q.int("campaignId") === undefined || c.campaignId === q.int("campaignId")) &&
            nomContient(c.campaign, q.str("name")) &&
            (q.int("isLayoutSpecific") === undefined || c.isLayoutSpecific === q.int("isLayoutSpecific")) &&
            (q.int("folderId") === undefined || c.folderId === q.int("folderId")),
        );
      return paginer(liste, q);
    },
  },
  {
    method: "POST",
    path: "/campaign",
    params: ["type", "name", "folderId", "layoutIds", "cyclePlaybackEnabled", "playCount", "listPlayOrder", "targetType", "target"],
    handler: ({ state }, _p, q) => {
      const type = q.requiredStr("type");
      if (type !== "list" && type !== "ad") throw invalid("Invalid type", "type");
      const name = q.requiredStr("name");
      const folderId = q.int("folderId") ?? ROOT_FOLDER_ID;
      getOr404(state.folders, folderId, "Folder");
      const layoutIds = q.intArray("layoutIds") ?? [];
      for (const id of layoutIds) getOr404(state.layouts, id, "Layout");
      const campaignId = nextId(state, "campaign");
      const c: MockCampaign = { campaignId, isLayoutSpecific: 0, layoutIds, name, folderId };
      state.campaigns.set(campaignId, c);
      return ok(campaignJson(state, c), 201);
    },
  },
  {
    // T27 : modification d'une campagne-liste. Avec manageLayouts=1, la liste des
    // layouts est REMPLACÉE par `layoutIds` (dans l'ordre, doublons gardés) ;
    // sans, elle est conservée. Comme Xibo (supposé, à vérifier) : une campagne
    // propre à un layout ne se modifie pas ici.
    method: "PUT",
    path: "/campaign/{campaignId}",
    params: ["name", "folderId", "manageLayouts", "layoutIds", "cyclePlaybackEnabled", "playCount", "listPlayOrder"],
    handler: ({ state }, p, q) => {
      const c = getOr404(state.campaigns, pathInt(p, "campaignId"), "Campaign");
      if (c.isLayoutSpecific) throw invalid("Cannot edit a Layout specific Campaign, edit the Layout instead.", "campaignId");
      const name = q.requiredStr("name");
      const folderId = q.int("folderId") ?? c.folderId ?? ROOT_FOLDER_ID;
      getOr404(state.folders, folderId, "Folder");
      let layoutIds = c.layoutIds;
      if (q.int("manageLayouts") === 1) {
        layoutIds = q.intArray("layoutIds") ?? [];
        for (const id of layoutIds) getOr404(state.layouts, id, "Layout");
      }
      c.name = name;
      c.folderId = folderId;
      c.layoutIds = [...layoutIds];
      return ok(campaignJson(state, c));
    },
  },
  {
    method: "DELETE",
    path: "/campaign/{campaignId}",
    params: [],
    handler: ({ state }, p) => {
      const c = getOr404(state.campaigns, pathInt(p, "campaignId"), "Campaign");
      if (c.isLayoutSpecific) throw invalid("Cannot delete a Layout specific Campaign, delete the Layout instead.", "campaignId");
      // Comme Xibo (à vérifier) : les événements planifiés de la campagne disparaissent avec elle ; ses layouts restent.
      for (const e of [...state.events.values()]) if (e.campaignId === c.campaignId) state.events.delete(e.eventId);
      state.campaigns.delete(c.campaignId);
      return noContent();
    },
  },
  {
    method: "POST",
    path: "/layout/fullscreen",
    params: ["id", "type", "resolutionId", "backgroundColor", "layoutDuration"],
    handler: ({ state }, _p, q) => {
      const id = q.requiredInt("id");
      const type = q.requiredStr("type");
      if (type !== "media" && type !== "playlist") throw invalid("type must be media or playlist", "type");
      const source = type === "media" ? getOr404(state.media, id, "Media") : getOr404(state.playlists, id, "Playlist");
      // T20 : rien n'est créé si un média n'est pas utilisable (Xibo annule tout) ;
      // T22 : y compris un média de la playlist source.
      for (const m of mediasDuLayout(state, type, id)) assertMediaUsable(m);
      const nomSource = source.name;
      const resolution = getOr404(state.resolutions, q.int("resolutionId") ?? 1, "Resolution");
      const zone = zonePleinEcran(state, resolution, type === "media" ? state.media.get(id) : undefined);
      const backgroundColor = q.str("backgroundColor") || "#000";
      if (!/^#([0-9a-f]{3}|[0-9a-f]{6})$/i.test(backgroundColor)) throw invalid("Invalid backgroundColor", "backgroundColor");
      const layoutId = nextId(state, "layout");
      const campaignId = nextId(state, "campaign");
      const l: MockLayout = {
        layoutId,
        campaignId,
        layout: nomSource,
        publishedStatusId: 2,
        publishedDate: null,
        resolutionId: resolution.resolutionId,
        width: resolution.width,
        height: resolution.height,
        backgroundColor,
        duration: q.int("layoutDuration") ?? (type === "media" ? getOr404(state.media, id, "Media").duration : 0),
        sourceType: type,
        sourceId: id,
        folderId: source.folderId,
        regions: [zone],
        fullscreen: true,
      };
      state.layouts.set(layoutId, l);
      state.campaigns.set(campaignId, { campaignId, isLayoutSpecific: 1, layoutIds: [layoutId] });
      return ok(layoutJson(l), 201);
    },
  },
  {
    method: "PUT",
    path: "/layout/{layoutId}",
    params: ["name", "description", "tags", "retired", "enableStat", "code", "folderId"],
    handler: ({ state }, p, q) => {
      const l = getOr404(state.layouts, pathInt(p, "layoutId"), "Layout");
      const name = q.requiredStr("name");
      const folderId = q.int("folderId") ?? l.folderId;
      getOr404(state.folders, folderId, "Folder");
      // T22 : comme Xibo (supposé, à vérifier) : un même propriétaire ne peut pas avoir deux layouts du même nom.
      if ([...state.layouts.values()].some((x) => x.layoutId !== l.layoutId && x.layout === name)) {
        throw invalid(`You already own a Layout called '${name}'. Please choose another name.`, "name");
      }
      // La campagne propre au layout prend son nom (campaignJson le dérive du layout).
      l.layout = name;
      l.folderId = folderId;
      return ok(layoutJson(l));
    },
  },
  {
    method: "DELETE",
    path: "/layout/{layoutId}",
    params: [],
    handler: ({ state }, p) => {
      const l = getOr404(state.layouts, pathInt(p, "layoutId"), "Layout");
      state.layouts.delete(l.layoutId);
      // Comme Xibo (à vérifier) : la campagne propre au layout et ses événements disparaissent avec lui.
      const campagne = state.campaigns.get(l.campaignId);
      if (campagne?.isLayoutSpecific) {
        state.campaigns.delete(campagne.campaignId);
        for (const e of [...state.events.values()]) if (e.campaignId === campagne.campaignId) state.events.delete(e.eventId);
      }
      for (const c of state.campaigns.values()) c.layoutIds = c.layoutIds.filter((id) => id !== l.layoutId);
      return noContent();
    },
  },
  {
    method: "PUT",
    path: "/layout/publish/{layoutId}",
    params: ["publishNow", "publishDate"],
    handler: ({ state }, p, q) => {
      const l = getOr404(state.layouts, pathInt(p, "layoutId"), "Layout");
      if (l.publishedStatusId === 1) throw invalid("This Layout is not a Draft, please checkout.", "layoutId");
      // T20 : la publication valide aussi les médias de la mise en page (T22 : ceux de la playlist source aussi).
      for (const m of mediasDuLayout(state, l.sourceType, l.sourceId)) assertMediaUsable(m);
      const publishDate = q.date("publishDate");
      if (q.int("publishNow") === 1) {
        l.publishedStatusId = 1;
        l.publishedDate = formatParisDate(Date.now());
      } else if (publishDate) {
        l.publishedDate = publishDate;
      } else {
        throw invalid("Please provide a publish date or publish now", "publishDate");
      }
      return ok(layoutJson(l));
    },
  },

  // Planning
  {
    method: "GET",
    path: "/schedule",
    params: ["displayGroupIds", "campaignId", "eventTypeId", ...PAGINATION],
    // T23 : le vrai Xibo 4.5.6 ignore `eventId` (absent du swagger) et renvoie
    // tous les événements du CMS, y compris ceux des autres clients.
    ignoredParams: ["eventId"],
    handler: (ctx, _p, q) => {
      const groupes = q.intArray("displayGroupIds");
      // T23 (pilotage des tests) : pire cas, tous les filtres ignorés.
      if (ctx.state.scheduleFiltersIgnored) return paginer([...ctx.state.events.values()].map((e) => eventJson(ctx.state, e)), q);
      const liste = [...ctx.state.events.values()].filter(
        (e) =>
          (!groupes || groupes.length === 0 || e.displayGroupIds.some((g) => groupes.includes(g))) &&
          (q.int("campaignId") === undefined || e.campaignId === q.int("campaignId")) &&
          (q.int("eventTypeId") === undefined || e.eventTypeId === q.int("eventTypeId")),
      );
      return paginer(liste.map((e) => eventJson(ctx.state, e)), q);
    },
  },
  {
    method: "POST",
    path: "/schedule",
    params: PARAMS_EVENEMENT,
    handler: (ctx, _p, q) => {
      const e: MockEvent = { eventId: nextId(ctx.state, "event"), ...validerEvenement(ctx, q) };
      ctx.state.events.set(e.eventId, e);
      return ok(eventJson(ctx.state, e), 201);
    },
  },
  {
    method: "PUT",
    path: "/schedule/{eventId}",
    params: PARAMS_EVENEMENT,
    handler: (ctx, p, q) => {
      const existant = getOr404(ctx.state.events, pathInt(p, "eventId"), "Event");
      Object.assign(existant, validerEvenement(ctx, q, existant));
      // Comme le vrai Xibo 4.5.6 (T21) : la modification ne renvoie pas
      // l'événement. Corps exact supposé `[]` (vu sur PUT /display/requestscreenshot,
      // T18) ; à confirmer par Mehdi (docs/xibo-api.md).
      return ok([]);
    },
  },
  {
    method: "DELETE",
    path: "/schedule/{eventId}",
    params: [],
    handler: ({ state }, p) => {
      const e = getOr404(state.events, pathInt(p, "eventId"), "Event");
      state.events.delete(e.eventId);
      return noContent();
    },
  },
  {
    method: "DELETE",
    path: "/schedulerecurrence/{eventId}",
    params: [],
    handler: ({ state }, p) => {
      // Simplification du mock : supprime l'événement récurrent entier.
      const e = getOr404(state.events, pathInt(p, "eventId"), "Event");
      if (!e.recurrenceType) throw invalid("This is not a recurring event", "eventId");
      state.events.delete(e.eventId);
      return noContent();
    },
  },
  {
    method: "GET",
    path: "/schedule/data/events",
    params: ["displayGroupIds", "from", "to"],
    handler: ({ state }, _p, q) => {
      const groupes = q.intArray("displayGroupIds");
      if (!groupes || groupes.length === 0) throw invalid("Please provide displayGroupIds", "displayGroupIds");
      const maintenant = new Date();
      const debutMois = new Date(maintenant.getFullYear(), maintenant.getMonth(), 1);
      const from = q.date("from") ?? formatParisDate(debutMois.getTime());
      const to = q.date("to") ?? formatParisDate(new Date(maintenant.getFullYear(), maintenant.getMonth() + 1, 1).getTime());
      // Simplification du mock : les récurrences ne sont pas déroulées (une entrée par événement).
      const liste = [...state.events.values()]
        .filter((e) => groupes.includes(-1) || e.displayGroupIds.some((g) => groupes.includes(g)))
        .filter((e) => {
          if (e.dayPartId === ALWAYS_DAYPART_ID) return true;
          if (!e.fromDt || !e.toDt) return false;
          if (e.recurrenceType) return e.fromDt < (to as string) && (!e.recurrenceRange || e.recurrenceRange >= (from as string));
          return e.fromDt < (to as string) && e.toDt > (from as string);
        })
        .map((e) => ({
          id: e.eventId,
          title: state.layouts.get(state.campaigns.get(e.campaignId ?? -1)?.layoutIds[0] ?? -1)?.layout ?? `Event ${e.eventId}`,
          sameDay: e.fromDt && e.toDt && e.fromDt.slice(0, 10) === e.toDt.slice(0, 10) ? 1 : 0,
          event: eventJson(state, e),
        }));
      return ok(liste);
    },
  },
  {
    method: "GET",
    path: "/daypart",
    params: ["dayPartId", "name", ...PAGINATION],
    handler: ({ state }, _p, q) => {
      const nom = q.str("name")?.toLowerCase();
      return paginer(
        [...state.dayParts.values()].filter(
          (d) => (q.int("dayPartId") === undefined || d.dayPartId === q.int("dayPartId")) && (!nom || d.name.toLowerCase().includes(nom)),
        ),
        q,
      );
    },
  },
];

/** Description des routes (sans les fonctions), pour les tests de conformité. */
export const MOCK_ROUTES = ROUTES.map(({ method, path, params, mockOnly, auth, ignoredParams }) => ({
  method,
  path,
  params,
  mockOnly: mockOnly ?? false,
  auth: auth ?? false,
  ignoredParams: ignoredParams ?? [],
}));

const ROUTES_COMPILEES = ROUTES.map((r) => {
  const noms: string[] = [];
  const motif = r.path
    .replace(/[.*+?^$()|[\]\\]/g, "\\$&")
    .replace(/\{(\w+)\}/g, (_m, nom: string) => {
      noms.push(nom);
      return "([^/]+)";
    });
  return { ...r, regex: new RegExp(`^/api${motif}$`), noms };
});

// --- Serveur -----------------------------------------------------------------

async function lireCorps(req: IncomingMessage): Promise<Buffer> {
  const morceaux: Buffer[] = [];
  for await (const m of req) morceaux.push(m as Buffer);
  return Buffer.concat(morceaux);
}

function envoyer(res: ServerResponse, reply: Reply): void {
  if (res.destroyed) return;
  const headers: Record<string, string> = { ...reply.headers };
  if (reply.body) {
    headers["Content-Type"] = reply.contentType ?? "application/octet-stream";
    res.writeHead(reply.status, headers).end(Buffer.from(reply.body));
  } else if (reply.json !== undefined && reply.json !== null) {
    headers["Content-Type"] = "application/json";
    res.writeHead(reply.status, headers).end(JSON.stringify(reply.json));
  } else {
    res.writeHead(reply.status, headers).end();
  }
}

function erreurXibo(status: number, message: string, property?: string): Reply {
  return { status, json: { error: { message, code: status, data: property ? { property } : [] } } };
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export async function startMockXibo(options: MockXiboOptions = {}): Promise<MockXibo> {
  const opts = {
    clientId: options.clientId ?? MOCK_XIBO_CLIENT_ID,
    clientSecret: options.clientSecret ?? MOCK_XIBO_CLIENT_SECRET,
    tokenTtlSeconds: options.tokenTtlSeconds ?? 3600,
    collectDelayMs: options.collectDelayMs ?? 1500,
    strictParams: options.strictParams ?? true,
    mediaConversionMs: options.mediaConversionMs ?? 0,
  };
  const timers = new Set<NodeJS.Timeout>();
  const ctx: Ctx = {
    state: createInitialState(),
    options: opts,
    timers,
    later(ms, fn) {
      const t = setTimeout(() => {
        timers.delete(t);
        fn();
      }, ms);
      t.unref();
      timers.add(t);
    },
  };
  const tokens = new Map<string, number>();
  let faults: (MockFault & { restant: number })[] = [];
  let journal: RecordedRequest[] = [];

  const control = (cmd: MockControlCommand): void => {
    switch (cmd.type) {
      case "http":
        if (!cmd.path) throw new Error("path requis");
        faults.push({ ...cmd, restant: cmd.times ?? Number.POSITIVE_INFINITY });
        return;
      case "expireTokens":
        tokens.clear();
        return;
      case "displayOffline":
      case "displayOnline": {
        const d = ctx.state.displays.get(Number(cmd.displayId));
        if (!d) throw new Error(`écran ${cmd.displayId} inconnu`);
        d.loggedIn = cmd.type === "displayOnline" ? 1 : 0;
        if (cmd.type === "displayOffline") d.lastAccessed = Math.floor(Date.now() / 1000) - 3600;
        return;
      }
      case "mediaInventoryStatus": {
        const d = ctx.state.displays.get(Number(cmd.displayId));
        if (!d) throw new Error(`écran ${cmd.displayId} inconnu`);
        if (![1, 2, 3].includes(Number(cmd.status))) throw new Error("status : 1, 2 ou 3");
        d.mediaInventoryStatus = Number(cmd.status);
        d.inventoryHeld = cmd.hold === true;
        return;
      }
      case "mediaConversion": {
        const ms = Number(cmd.ms);
        if (!Number.isFinite(ms) || ms < 0) throw new Error("ms : nombre positif ou nul");
        ctx.state.mediaConversionMs = ms;
        return;
      }
      case "mediaReleased": {
        const m = ctx.state.media.get(Number(cmd.mediaId));
        if (!m) throw new Error(`média ${cmd.mediaId} inconnu`);
        if (![0, 1, 2].includes(Number(cmd.released))) throw new Error("released : 0, 1 ou 2");
        m.released = Number(cmd.released);
        delete m.releaseAt;
        if (m.released === 0 && cmd.releaseAfterMs !== undefined) m.releaseAt = Date.now() + Number(cmd.releaseAfterMs);
        return;
      }
      case "screenshotImage": {
        if (!ctx.state.displays.has(Number(cmd.displayId))) throw new Error(`écran ${cmd.displayId} inconnu`);
        ctx.state.screenshotOverrides ??= new Map();
        ctx.state.screenshotOverrides.set(Number(cmd.displayId), new Uint8Array(Buffer.from(String(cmd.base64 ?? ""), "base64")));
        return;
      }
      default:
        throw new Error("type de commande inconnu");
    }
  };

  const reset = (): void => {
    for (const t of timers) clearTimeout(t);
    timers.clear();
    ctx.state = createInitialState();
    tokens.clear();
    faults = [];
    journal = [];
  };

  async function gererControle(req: IncomingMessage, res: ServerResponse, chemin: string, corps: Buffer): Promise<void> {
    try {
      if (req.method === "POST" && chemin === "/__control/reset") {
        reset();
        return envoyer(res, noContent());
      }
      if (req.method === "POST" && chemin === "/__control/fault") {
        control(JSON.parse(corps.toString() || "{}") as MockControlCommand);
        return envoyer(res, noContent());
      }
      if (req.method === "DELETE" && chemin === "/__control/fault") {
        faults = [];
        return envoyer(res, noContent());
      }
      if (req.method === "GET" && chemin === "/__control/requests") return envoyer(res, ok(journal));
      if (req.method === "GET" && chemin === "/__control/state") {
        const s = ctx.state;
        return envoyer(
          res,
          ok({
            displays: [...s.displays.values()],
            displayGroups: [...s.displayGroups.values()],
            folders: [...s.folders.values()],
            playlists: [...s.playlists.values()].map((p) => playlistJson(s, p)),
            media: [...s.media.values()].map(mediaJson),
            layouts: [...s.layouts.values()].map(layoutJson),
            campaigns: [...s.campaigns.values()].map((c) => campaignJson(s, c)),
            events: [...s.events.values()].map((e) => eventJson(s, e)),
          }),
        );
      }
      envoyer(res, { status: 404, json: { error: "Commande de contrôle inconnue" } });
    } catch (e) {
      envoyer(res, { status: 400, json: { error: e instanceof Error ? e.message : String(e) } });
    }
  }

  async function gerer(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? "/", "http://localhost");
    const chemin = url.pathname;
    const methode = (req.method ?? "GET").toUpperCase();
    const corps = await lireCorps(req);
    if (chemin.startsWith("/__control/")) return gererControle(req, res, chemin, corps);

    // Paramètres : query puis corps (le corps l'emporte), comme Slim.
    const valeurs = new Map<string, ParamValue>();
    regrouper(url.searchParams.entries(), valeurs);
    const queryNames = [...valeurs.keys()];
    const contentType = req.headers["content-type"] ?? null;
    const corpsValeurs = new Map<string, ParamValue>();
    if (methode !== "GET" && corps.length > 0) {
      // Comme Xibo : seul un formulaire (urlencoded ou multipart) est compris ; le reste (JSON…) est refusé.
      if (!contentType || !/^(application\/x-www-form-urlencoded|multipart\/form-data)/.test(contentType)) {
        return envoyer(res, erreurXibo(415, `Unsupported Media Type: ${contentType ?? "aucun"} (formulaire attendu)`));
      }
      if (contentType.startsWith("application/x-www-form-urlencoded")) {
        regrouper(new URLSearchParams(corps.toString()).entries(), corpsValeurs);
      } else if (contentType.startsWith("multipart/form-data") && methode === "POST") {
        // PHP ne lit le multipart qu'en POST : un PUT multipart arrive « vide ».
        const fd = await new Request("http://localhost/", { method: "POST", headers: { "content-type": contentType }, body: new Uint8Array(corps) }).formData();
        regrouper(fd.entries() as Iterable<[string, string | File]>, corpsValeurs);
      }
    }
    for (const [k, v] of corpsValeurs) valeurs.set(k, v);
    journal.push({ method: methode, path: chemin, queryParams: queryNames, formParams: [...corpsValeurs.keys()], contentType, at: Date.now() });

    // Pannes injectées.
    const panneTrouvee = faults.find(
      (f) =>
        f.restant > 0 &&
        (!f.method || f.method.toUpperCase() === methode) &&
        (f.path.endsWith("*") ? chemin.startsWith(f.path.slice(0, -1)) : chemin === f.path),
    );
    let panne = panneTrouvee;
    if (panne && (panne.skip ?? 0) > 0) {
      panne.skip = (panne.skip ?? 0) - 1;
      panne = undefined;
    }
    if (panne) panne.restant -= 1;
    // Applique une panne ; renvoie true si la réponse a été prise en charge.
    const appliquerPanne = async (p: MockFault, normale?: Reply): Promise<boolean> => {
      if (p.delayMs) await sleep(p.delayMs);
      if (p.network) {
        req.socket.destroy();
        return true;
      }
      if (p.truncateBody) {
        const contenu = normale?.json !== undefined ? JSON.stringify(normale.json) : (p.body ?? JSON.stringify({ error: "x".repeat(200) }));
        res.writeHead(p.status ?? normale?.status ?? 200, { "Content-Type": p.contentType ?? "application/json", "Content-Length": String(Buffer.byteLength(contenu) + 1000) });
        res.write(contenu.slice(0, Math.max(1, Math.floor(contenu.length / 2))));
        await sleep(20);
        req.socket.destroy();
        return true;
      }
      if (p.body !== undefined) {
        if (!res.destroyed) res.writeHead(p.status ?? 200, { "Content-Type": p.contentType ?? "text/html", ...p.headers }).end(p.body);
        return true;
      }
      if (p.status) {
        envoyer(res, erreurXibo(p.status, p.status >= 500 ? "Internal Server Error (panne simulée)" : "Panne simulée"));
        return true;
      }
      if (normale) {
        envoyer(res, normale);
        return true;
      }
      return false;
    };
    if (panne && !panne.afterHandler && (await appliquerPanne(panne))) return;
    const panneApres = panne?.afterHandler ? panne : undefined;
    const repondre = async (reply: Reply): Promise<void> => {
      if (panneApres) await appliquerPanne(panneApres, reply);
      else envoyer(res, reply);
    };

    const candidates = ROUTES_COMPILEES.map((r) => ({ r, m: r.regex.exec(chemin) })).filter((x) => x.m);
    if (candidates.length === 0) return envoyer(res, erreurXibo(404, "Not Found"));
    const trouve = candidates.find((x) => x.r.method === methode);
    if (!trouve) return envoyer(res, erreurXibo(405, "Method not allowed"));
    const { r, m } = trouve as { r: (typeof ROUTES_COMPILEES)[number]; m: RegExpExecArray };

    // Authentification.
    if (r.auth) {
      const grant = valeurs.get("grant_type");
      if (grant !== "client_credentials") {
        return envoyer(res, { status: 400, json: { error: "unsupported_grant_type", message: "The authorization grant type is not supported by the authorization server." } });
      }
      if (valeurs.get("client_id") !== opts.clientId || valeurs.get("client_secret") !== opts.clientSecret) {
        return envoyer(res, { status: 401, json: { error: "invalid_client", error_description: "Client authentication failed", message: "Client authentication failed" } });
      }
      const token = randomBytes(20).toString("hex");
      tokens.set(token, Date.now() + opts.tokenTtlSeconds * 1000);
      return repondre(ok({ token_type: "Bearer", expires_in: opts.tokenTtlSeconds, access_token: token }));
    }
    const entete = req.headers.authorization ?? "";
    const token = entete.startsWith("Bearer ") ? entete.slice(7) : "";
    const expiration = tokens.get(token);
    if (!expiration || expiration <= Date.now()) {
      tokens.delete(token);
      return envoyer(res, {
        status: 401,
        json: {
          error: "access_denied",
          error_description: "The resource owner or authorization server denied the request.",
          hint: "Access token could not be verified",
          message: "The resource owner or authorization server denied the request.",
        },
      });
    }

    const declares = new Set([...r.params]);
    if (opts.strictParams) {
      const ignores = new Set(r.ignoredParams ?? []);
      const inconnus = [...valeurs.keys()].filter((k) => !declares.has(k) && !ignores.has(k));
      if (inconnus.length > 0) return envoyer(res, erreurXibo(400, `Unknown parameter(s) for ${methode} ${r.path} (mock strict mode): ${inconnus.join(", ")}`));
    }
    const path = Object.fromEntries(r.noms.map((nom, i) => [nom, decodeURIComponent(m[i + 1])]));
    try {
      const reponse = await r.handler(ctx, path, new Params(valeurs, declares, `${methode} ${r.path}`));
      return repondre(reponse);
    } catch (e) {
      if (e instanceof XiboHttpError) return repondre(erreurXibo(e.status, e.message, e.property));
      console.error("[mock-xibo] erreur interne", e);
      envoyer(res, erreurXibo(500, "Internal Server Error"));
    }
  }

  const server = createServer((req, res) => {
    gerer(req, res).catch((e) => {
      console.error("[mock-xibo] erreur", e);
      if (!res.headersSent && !res.destroyed) envoyer(res, erreurXibo(500, "Internal Server Error"));
    });
  });
  const host = options.host ?? "127.0.0.1";
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(options.port ?? 0, host, () => resolve());
  });
  const { port } = server.address() as AddressInfo;

  const adresse = new URL("http://localhost");
  adresse.hostname = host;
  adresse.port = String(port);

  return {
    url: adresse.origin,
    port,
    get state() {
      return ctx.state;
    },
    reset,
    control,
    clearFaults: () => {
      faults = [];
    },
    requests: () => [...journal],
    stop: () =>
      new Promise<void>((resolve, reject) => {
        for (const t of timers) clearTimeout(t);
        timers.clear();
        server.closeAllConnections();
        server.close((err) => (err ? reject(err) : resolve()));
      }),
  };
}
