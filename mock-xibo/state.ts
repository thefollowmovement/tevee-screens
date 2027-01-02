// État en mémoire du Xibo simulé et jeu de données de départ.
// Les identifiants de chaque type d'objet démarrent à des centaines
// différentes (dossiers 100+, groupes 200+, playlists 300+…) pour qu'un
// mélange d'ids dans le code se voie tout de suite dans les tests.

export const MOCK_TIMEZONE = "Europe/Paris";
export const XIBO_DATE_PATTERN = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/;

/** Image PNG 1×1 (capture d'écran et vignette de vidéo simulées). */
export const PLACEHOLDER_PNG = Uint8Array.from(
  Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
    "base64",
  ),
);

export interface MockDisplay {
  displayId: number;
  display: string;
  displayGroupId: number;
  authorised: number;
  loggedIn: number;
  lastAccessed: number;
  mediaInventoryStatus: number;
  clientType: string;
  clientVersion: string;
  screenShotRequested: number;
  folderId: number;
  /**
   * Pilotage (T08a) : vrai = l'état de téléchargement est figé (un `collectNow`
   * ne le fait plus passer à « à jour »). Jamais renvoyé par l'API.
   */
  inventoryHeld?: boolean;
  /** Nombre de `collectNow` reçus : seule la fin du dernier compte (T84b). Jamais renvoyé par l'API. */
  collectes?: number;
  /** Nombre de captures demandées : seule la fin de la dernière remet `screenShotRequested` à 0 (T85b). Jamais renvoyé par l'API. */
  captures?: number;
}

export interface MockDisplayGroup {
  displayGroupId: number;
  displayGroup: string;
  description: string | null;
  isDisplaySpecific: number;
  isDynamic: number;
  folderId: number;
  tags: string | null;
  displayIds: number[];
  /** Contenu imposé par changeLayout (jusqu'à revertToSchedule). */
  override: { layoutId: number | null; campaignId: number | null; duration: number | null; changeMode: string } | null;
}

export interface MockFolder {
  id: number;
  text: string;
  parentId: number | null;
  isRoot: number;
}

export interface MockPlaylist {
  playlistId: number;
  name: string;
  isDynamic: number;
  folderId: number;
  tags: string | null;
}

export interface MockWidget {
  widgetId: number;
  playlistId: number;
  type: string;
  name: string | null;
  duration: number;
  useDuration: number;
  displayOrder: number;
  fromDt: string | null;
  toDt: string | null;
  deleteOnExpiry: number;
  mediaIds: number[];
}

export interface MockMedia {
  mediaId: number;
  name: string;
  mediaType: string;
  storedAs: string;
  fileName: string;
  fileSize: number;
  duration: number;
  retired: number;
  folderId: number;
  tags: string | null;
  contentType: string;
  bytes: Uint8Array;
  /**
   * T20 : 0 = en cours de conversion, 1 = prêt, 2 = image trop grande (valeurs
   * supposées du vrai Xibo, à vérifier). Absent = prêt.
   */
  released?: number;
  /** T20 : instant (ms) où un média « en cours de conversion » devient prêt (absent = jamais tout seul). */
  releaseAt?: number;
  /**
   * T22 : taille propre du média en pixels (interne au mock, non renvoyée par
   * GET /library). Absente = `MOCK_MEDIA_SIZE`. Sert à dimensionner la zone
   * d'un layout plein écran créé avec `type=media`.
   */
  width?: number;
  height?: number;
}

/** T22 : taille propre d'un média dont on ne connaît pas les dimensions (plus petite que la page 1080p). */
export const MOCK_MEDIA_SIZE = { width: 1280, height: 720 } as const;

/** T22 : zone (region) d'un layout, en pixels de la page du layout (noms du modèle Region du swagger). */
export interface MockRegion {
  regionId: number;
  width: number;
  height: number;
  top: number;
  left: number;
  zIndex: number;
}

export interface MockLayout {
  layoutId: number;
  campaignId: number;
  layout: string;
  publishedStatusId: number;
  publishedDate: string | null;
  resolutionId: number;
  width: number;
  height: number;
  backgroundColor: string;
  duration: number;
  sourceType: "media" | "playlist";
  sourceId: number;
  /** Simplification du mock : dossier de la playlist ou du média source (à vérifier sur le vrai Xibo). */
  folderId: number;
  /**
   * T22 : zones du layout (renvoyées par GET /layout avec embed=regions).
   * `type=playlist` → une zone pleine page ; `type=media` → une zone à la
   * taille propre du média, centrée (constat sur le vrai Xibo 4.5.6 : vidéo
   * « en petit, au centre »).
   */
  regions: MockRegion[];
  /**
   * T23 : layout créé par POST /layout/fullscreen. Comme sur le vrai Xibo
   * 4.5.6, il est caché de GET /layout (quel que soit le filtre) ; seuls les
   * rapports d'utilisation (playlist, média) le listent.
   */
  fullscreen?: boolean;
}

export interface MockCampaign {
  campaignId: number;
  isLayoutSpecific: number;
  layoutIds: number[];
  /** Campagne créée par POST /campaign (les campagnes propres à un layout prennent le nom du layout). */
  name?: string;
  folderId?: number;
}

export interface MockEvent {
  eventId: number;
  eventTypeId: number;
  campaignId: number | null;
  displayGroupIds: number[];
  fromDt: string | null;
  toDt: string | null;
  isPriority: number;
  displayOrder: number;
  dayPartId: number;
  syncTimezone: number;
  recurrenceType: string | null;
  recurrenceDetail: number | null;
  recurrenceRange: string | null;
  recurrenceRepeatsOn: string | null;
}

export interface MockDayPart {
  dayPartId: number;
  name: string;
  description: string;
  isAlways: number;
  isCustom: number;
  startTime: string;
  endTime: string;
}

export interface MockResolution {
  resolutionId: number;
  resolution: string;
  width: number;
  height: number;
  enabled: number;
}

export interface MockState {
  displays: Map<number, MockDisplay>;
  displayGroups: Map<number, MockDisplayGroup>;
  folders: Map<number, MockFolder>;
  playlists: Map<number, MockPlaylist>;
  widgets: Map<number, MockWidget>;
  media: Map<number, MockMedia>;
  layouts: Map<number, MockLayout>;
  campaigns: Map<number, MockCampaign>;
  events: Map<number, MockEvent>;
  dayParts: Map<number, MockDayPart>;
  resolutions: Map<number, MockResolution>;
  screenshots: Map<number, { png: Uint8Array; takenAt: number }>;
  /** Image renvoyée à la place de l'image par défaut lors de la prochaine capture (pilotage QA T05a). */
  screenshotOverrides?: Map<number, Uint8Array>;
  /** T20 : durée (ms) pendant laquelle un média neuf reste « en cours de conversion » (absent = option du serveur). */
  mediaConversionMs?: number;
  /**
   * T22/T23 : comme le vrai Xibo 4.5.6, GET /layout ne renvoie pas les layouts
   * créés par POST /layout/fullscreen (`fullscreen`, tous ceux du mock).
   * Défaut (absent ou `true`) : cachés. `false` : seulement pour un test qui
   * simule un layout visible par GET /layout (ex. layout d'un autre client
   * créé à la main dans Xibo).
   */
  hideFullscreenLayouts?: boolean;
  /**
   * T23 (pilotage des tests) : GET /schedule ignore TOUS ses filtres et renvoie
   * tous les événements du CMS (pire cas : le vrai Xibo 4.5.6 ignore déjà
   * `eventId`). Sert à prouver que chaque usage refiltre localement.
   */
  scheduleFiltersIgnored?: boolean;
  nextId: Record<"folder" | "displayGroup" | "playlist" | "widget" | "media" | "layout" | "campaign" | "event" | "region", number>;
}

export const ALWAYS_DAYPART_ID = 2;
export const CUSTOM_DAYPART_ID = 1;
export const ROOT_FOLDER_ID = 1;

/** Jeu de départ : 3 écrans (en ligne, hors ligne, en téléchargement), dayparts Custom/Always, résolution 1080p. */
export function createInitialState(nowSeconds = Math.floor(Date.now() / 1000)): MockState {
  const displays: MockDisplay[] = [
    {
      displayId: 1,
      display: "Écran démo 1 (en ligne)",
      displayGroupId: 1,
      authorised: 1,
      loggedIn: 1,
      lastAccessed: nowSeconds - 30,
      mediaInventoryStatus: 1,
      clientType: "lg",
      clientVersion: "4 R406",
      screenShotRequested: 0,
      folderId: ROOT_FOLDER_ID,
    },
    {
      displayId: 2,
      display: "Écran démo 2 (hors ligne)",
      displayGroupId: 2,
      authorised: 1,
      loggedIn: 0,
      lastAccessed: nowSeconds - 3 * 3600,
      mediaInventoryStatus: 3,
      clientType: "sssp",
      clientVersion: "4 R404",
      screenShotRequested: 0,
      folderId: ROOT_FOLDER_ID,
    },
    {
      displayId: 3,
      display: "Écran démo 3 (téléchargement)",
      displayGroupId: 3,
      authorised: 1,
      loggedIn: 1,
      lastAccessed: nowSeconds - 45,
      mediaInventoryStatus: 2,
      clientType: "android",
      clientVersion: "4 R406",
      screenShotRequested: 0,
      folderId: ROOT_FOLDER_ID,
    },
  ];

  return {
    displays: new Map(displays.map((d) => [d.displayId, d])),
    // Chaque écran a, comme dans Xibo, un groupe « propre à l'écran ».
    displayGroups: new Map(
      displays.map((d) => [
        d.displayGroupId,
        {
          displayGroupId: d.displayGroupId,
          displayGroup: d.display,
          description: null,
          isDisplaySpecific: 1,
          isDynamic: 0,
          folderId: ROOT_FOLDER_ID,
          tags: null,
          displayIds: [d.displayId],
          override: null,
        },
      ]),
    ),
    folders: new Map([[ROOT_FOLDER_ID, { id: ROOT_FOLDER_ID, text: "Root", parentId: null, isRoot: 1 }]]),
    playlists: new Map(),
    widgets: new Map(),
    media: new Map(),
    layouts: new Map(),
    campaigns: new Map(),
    events: new Map(),
    dayParts: new Map([
      [
        CUSTOM_DAYPART_ID,
        {
          dayPartId: CUSTOM_DAYPART_ID,
          name: "Custom",
          description: "User specifies the from/to date",
          isAlways: 0,
          isCustom: 1,
          startTime: "",
          endTime: "",
        },
      ],
      [
        ALWAYS_DAYPART_ID,
        {
          dayPartId: ALWAYS_DAYPART_ID,
          name: "Always",
          description: "Event runs always",
          isAlways: 1,
          isCustom: 0,
          startTime: "00:00:00",
          endTime: "00:00:00",
        },
      ],
    ]),
    resolutions: new Map([
      [1, { resolutionId: 1, resolution: "1080p HD Landscape", width: 1920, height: 1080, enabled: 1 }],
    ]),
    screenshots: new Map(),
    nextId: {
      folder: 100,
      displayGroup: 200,
      playlist: 300,
      widget: 400,
      media: 500,
      layout: 600,
      campaign: 700,
      event: 800,
      region: 900,
    },
  };
}

export function nextId(state: MockState, kind: keyof MockState["nextId"]): number {
  return state.nextId[kind]++;
}

// --- Dates « Y-m-d H:i:s » en heure de Paris ---------------------------------

const formatParis = new Intl.DateTimeFormat("en-GB", {
  timeZone: MOCK_TIMEZONE,
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
  hourCycle: "h23",
});

function parties(epochMs: number): Record<string, string> {
  return Object.fromEntries(formatParis.formatToParts(new Date(epochMs)).map((p) => [p.type, p.value]));
}

/** Formate un instant au format Xibo en heure de Paris. */
export function formatParisDate(epochMs: number): string {
  const p = parties(epochMs);
  return `${p.year}-${p.month}-${p.day} ${p.hour}:${p.minute}:${p.second}`;
}

function decalageMs(epochMs: number): number {
  const p = parties(epochMs);
  const commeUtc = Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute, +p.second);
  return commeUtc - Math.floor(epochMs / 1000) * 1000;
}

/** « Y-m-d H:i:s » (heure de Paris) → horodatage Unix en secondes ; null si format invalide. */
export function parisDateToEpoch(value: string | null): number | null {
  if (!value || !XIBO_DATE_PATTERN.test(value)) return null;
  const [date, heure] = value.split(" ");
  const [a, m, j] = date.split("-").map(Number);
  const [h, mi, s] = heure.split(":").map(Number);
  const naif = Date.UTC(a, m - 1, j, h, mi, s);
  let estimation = naif - decalageMs(naif);
  estimation = naif - decalageMs(estimation);
  return Math.floor(estimation / 1000);
}
