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
  publishedStatusId?: number;
  publishedStatus?: string;
  width?: number;
  height?: number;
  duration?: number;
  backgroundColor?: string;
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
