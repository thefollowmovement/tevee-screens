// Types des objets Xibo utilisés par l'application (sous-ensemble des
// définitions de docs/xibo/swagger.json ; Xibo renvoie d'autres champs).

export interface XiboAbout {
  version: string;
  sourceUrl?: string | null;
}

export interface XiboClock {
  time: string;
}

/** 1 = à jour, 2 = en téléchargement, 3 = pas à jour. */
export type XiboMediaInventoryStatus = 1 | 2 | 3;

export interface XiboDisplay {
  displayId: number;
  display: string;
  displayGroupId: number;
  /** 1 = écran autorisé dans Xibo (le filtre de GET /display s'appelle `authorised`). */
  licensed?: number;
  loggedIn: number;
  /** Horodatage Unix (secondes) du dernier contact. */
  lastAccessed: number | null;
  mediaInventoryStatus: XiboMediaInventoryStatus | number;
  clientType?: string | null;
  clientVersion?: string | null;
  screenShotRequested?: number;
  folderId?: number;
}

export interface XiboDisplayFilter {
  displayId?: number;
  displayGroupId?: number;
  display?: string;
  authorised?: 0 | 1;
  loggedIn?: 0 | 1;
  mediaInventoryStatus?: XiboMediaInventoryStatus;
  folderId?: number;
}

/** Statut détaillé d'un écran : forme exacte à vérifier sur le vrai Xibo (le swagger annonce une liste de textes). */
export type XiboDisplayStatus = unknown;

export interface XiboDisplayGroup {
  displayGroupId: number;
  displayGroup: string;
  description?: string | null;
  isDisplaySpecific: number;
  isDynamic: number;
  folderId?: number;
}

export interface XiboDisplayGroupFilter {
  displayGroupId?: number;
  /** Filtre sur le nom (Xibo peut faire une recherche partielle : comparer le nom exact ensuite). */
  displayGroup?: string;
  /** Groupes qui contiennent cet écran. */
  displayId?: number;
  /** 1 = groupe propre à un écran (créé par Xibo), 0 = groupe créé par un utilisateur. */
  isDisplaySpecific?: 0 | 1;
  folderId?: number;
}

export interface XiboFolder {
  id: number;
  text: string;
  parentId: number | null;
  isRoot?: number;
  type?: string | null;
}

export interface XiboWidget {
  widgetId: number;
  playlistId: number;
  type: string;
  duration: number;
  useDuration: number;
  displayOrder: number;
  fromDt?: number | null;
  toDt?: number | null;
  mediaIds?: number[];
}

export interface XiboPlaylist {
  playlistId: number;
  name: string;
  isDynamic: number;
  folderId?: number;
  widgets?: XiboWidget[];
}

export interface XiboPlaylistFilter {
  playlistId?: number;
  /** Filtre partiel sur le nom : comparer le nom exact ensuite. */
  name?: string;
  folderId?: number;
  /** Inclure les widgets (embed=widgets) dans la réponse. */
  withWidgets?: boolean;
}

export interface XiboMedia {
  mediaId: number;
  name: string;
  mediaType: string;
  storedAs?: string;
  fileName?: string;
  fileSize?: number;
  duration: number;
  retired?: number;
  folderId?: number;
  width?: number | null;
  height?: number | null;
  /**
   * T20 : média « relâché » par Xibo (swagger : « A flag indicating whether this
   * media has been released »). Supposé (à vérifier par Mehdi sur Xibo 4.5.6) :
   * 0 = en cours de conversion, 1 = prêt, 2 = image trop grande. Nombre ou
   * chaîne selon les versions ; absent (ancien Xibo) = prêt. Lire avec
   * `mediaReleaseState`.
   */
  released?: number | string | null;
}

export interface XiboMediaFilter {
  mediaId?: number;
  media?: string;
  type?: string;
  folderId?: number;
  retired?: 0 | 1;
}

/** Résultat de l'envoi d'un fichier dans la médiathèque. */
export interface XiboUploadedMedia {
  mediaId: number;
  name: string;
  storedAs?: string;
  fileSize?: number;
  mediaType?: string;
}

export interface XiboLayout {
  layoutId: number;
  campaignId: number;
  layout: string;
  folderId?: number;
  publishedStatusId?: number;
  publishedStatus?: string;
  width?: number;
  height?: number;
  duration?: number;
  backgroundColor?: string;
}

/**
 * Ligne d'un rapport d'utilisation « layouts » (playlist ou média). Seul
 * `layoutId` est garanti ; les autres champs sont présents si Xibo les renvoie.
 */
export interface XiboLayoutUsage {
  layoutId: number;
  layout?: string;
  campaignId?: number;
  publishedStatusId?: number;
  folderId?: number;
}

export interface XiboLayoutFilter {
  layoutId?: number;
  /** Filtre partiel sur le nom : comparer le nom exact ensuite. */
  layout?: string;
  /** Layouts d'une campagne (pour un layout, sa campagne propre). */
  campaignId?: number;
  /** 1 = publié, 2 = brouillon. */
  publishedStatusId?: 1 | 2;
  retired?: 0 | 1;
  folderId?: number;
}

export interface XiboCampaign {
  campaignId: number;
  campaign: string;
  /** 1 = campagne propre à un layout (créée avec lui), 0 = campagne créée par un utilisateur. */
  isLayoutSpecific: number;
  numberLayouts?: number;
  folderId?: number;
}

export interface XiboCampaignFilter {
  campaignId?: number;
  name?: string;
  isLayoutSpecific?: 0 | 1;
  folderId?: number;
}

export type XiboRecurrenceType = "" | "Minute" | "Hour" | "Day" | "Week" | "Month" | "Year";

export interface XiboScheduleEvent {
  eventId: number;
  eventTypeId: number;
  campaignId: number | null;
  displayGroups?: { displayGroupId: number; displayGroup?: string }[];
  fromDt: number | null;
  toDt: number | null;
  isPriority: number;
  displayOrder: number;
  dayPartId: number;
  isAlways?: number;
  isCustom?: number;
  recurrenceType: XiboRecurrenceType | null;
  recurrenceDetail: number | null;
  recurrenceRange: number | null;
  recurrenceRepeatsOn: string | null;
  syncTimezone?: number;
}

export interface XiboScheduleFilter {
  /** Événements qui visent au moins un de ces groupes d'écrans. */
  displayGroupIds?: number[];
  campaignId?: number;
  eventTypeId?: number;
}

export interface XiboScheduleCalendarEntry {
  id: number;
  title?: string;
  sameDay?: number;
  event: XiboScheduleEvent;
}

export interface XiboDayPart {
  dayPartId: number;
  name: string;
  isAlways: number;
  isCustom: number;
}
