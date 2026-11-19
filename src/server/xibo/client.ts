// Fonctions métier du client Xibo. Chaque route et chaque nom de paramètre
// vient de docs/xibo/swagger.json (vérifié par swagger-conformity.test.ts).

import type { XiboConfig } from "./config";
import { formatXiboDate, type XiboDateInput } from "./dates";
import { XiboUnexpectedResponseError, XiboValidationError } from "./errors";
import { XiboHttp, type XiboBinary } from "./http";
import type {
  XiboAbout,
  XiboClock,
  XiboDayPart,
  XiboDisplay,
  XiboDisplayFilter,
  XiboDisplayGroup,
  XiboDisplayStatus,
  XiboFolder,
  XiboLayout,
  XiboMedia,
  XiboMediaFilter,
  XiboPlaylist,
  XiboRecurrenceType,
  XiboScheduleCalendarEntry,
  XiboScheduleEvent,
  XiboUploadedMedia,
  XiboWidget,
} from "./types";

/** Types d'événements Xibo utilisés (voir POST /schedule). */
export const XIBO_EVENT_TYPE = { layout: 1, campaign: 5 } as const;

export interface XiboScheduleInput {
  /** 1 = layout, 5 = campagne (voir XIBO_EVENT_TYPE). */
  eventTypeId: number;
  /** Campagne à diffuser ; pour un layout, l'id de campagne propre au layout. */
  campaignId: number;
  displayGroupIds: number[];
  /** 0 = contenu habituel, 1 = campagne « Remplace », 10 = diffusion express. */
  isPriority: number;
  displayOrder?: number;
  /** Id du daypart (ex. « Always », à retrouver via listDayParts) ; absent = horaires personnalisés. */
  dayPartId?: number;
  fromDt?: XiboDateInput;
  toDt?: XiboDateInput;
  syncTimezone?: boolean;
  recurrenceType?: XiboRecurrenceType;
  recurrenceDetail?: number;
  recurrenceRange?: XiboDateInput | null;
  /** Jours de la semaine (récurrence « Week ») ; numérotation à vérifier sur le vrai Xibo. */
  recurrenceRepeatsOn?: number[];
}

export class XiboClient {
  readonly http: XiboHttp;
  private readonly timeZone: string;

  constructor(config: XiboConfig) {
    this.http = new XiboHttp(config);
    this.timeZone = config.timeZone ?? "Europe/Paris";
  }

  private date(value: XiboDateInput): string {
    return formatXiboDate(value, this.timeZone);
  }

  private dateOuVide(value: XiboDateInput | null | undefined): string | null | undefined {
    if (value === undefined || value === null) return value;
    return this.date(value);
  }

  // --- Divers ----------------------------------------------------------------

  /** Version du CMS (on attend 4.0.x). */
  async getAbout(): Promise<XiboAbout> {
    return (await this.http.request<XiboAbout>("GET", "/about")).data;
  }

  /** Heure du CMS (contrôle de dérive / fuseau). */
  async getClock(): Promise<XiboClock> {
    return (await this.http.request<XiboClock>("GET", "/clock")).data;
  }

  async listDayParts(filter: { dayPartId?: number; name?: string } = {}): Promise<XiboDayPart[]> {
    return this.http.paginate<XiboDayPart>("/daypart", { ...filter });
  }

  // --- Écrans ----------------------------------------------------------------

  async listDisplays(filter: XiboDisplayFilter = {}): Promise<XiboDisplay[]> {
    return this.http.paginate<XiboDisplay>("/display", { ...filter });
  }

  async getDisplayStatus(displayId: number): Promise<XiboDisplayStatus> {
    return (await this.http.request<XiboDisplayStatus>("GET", "/display/status/{id}", { path: { id: displayId } })).data;
  }

  /** Demande une capture d'écran (l'image arrive plus tard, quand l'écran l'envoie). */
  async requestScreenshot(displayId: number): Promise<XiboDisplay> {
    return (
      await this.http.request<XiboDisplay>("PUT", "/display/requestscreenshot/{displayId}", { path: { displayId } })
    ).data;
  }

  /**
   * Récupère la dernière capture d'un écran.
   * ATTENTION : route propre au Xibo simulé (absente du swagger). Sur le vrai Xibo,
   * la récupération de l'image est à vérifier par Mehdi (voir docs/xibo-api.md).
   */
  async getScreenshot(displayId: number): Promise<XiboBinary> {
    return (
      await this.http.request<XiboBinary>("GET", "/display/screenshot/{displayId}", {
        path: { displayId },
        responseType: "binary",
      })
    ).data;
  }

  // --- Groupes d'écrans --------------------------------------------------------

  async createDisplayGroup(input: {
    displayGroup: string;
    description?: string;
    folderId?: number;
    tags?: string;
  }): Promise<XiboDisplayGroup> {
    return (
      await this.http.request<XiboDisplayGroup>("POST", "/displaygroup", {
        form: { ...input, isDynamic: 0 },
      })
    ).data;
  }

  async assignDisplaysToGroup(displayGroupId: number, displayIds: number[]): Promise<void> {
    await this.http.request("POST", "/displaygroup/{displayGroupId}/display/assign", {
      path: { displayGroupId },
      form: { displayId: displayIds },
    });
  }

  /** Demande aux écrans du groupe de se synchroniser tout de suite (l'écran doit être en ligne). */
  async collectNow(displayGroupId: number): Promise<void> {
    await this.http.request("POST", "/displaygroup/{displayGroupId}/action/collectNow", { path: { displayGroupId } });
  }

  async changeLayout(
    displayGroupId: number,
    input: {
      layoutId?: number;
      campaignId?: number;
      duration?: number;
      downloadRequired?: boolean;
      changeMode: "queue" | "replace";
    },
  ): Promise<void> {
    if (input.layoutId === undefined && input.campaignId === undefined) {
      throw new XiboValidationError("Changement de contenu impossible : il faut un layoutId ou un campaignId.");
    }
    await this.http.request("POST", "/displaygroup/{displayGroupId}/action/changeLayout", {
      path: { displayGroupId },
      form: { ...input },
    });
  }

  async revertToSchedule(displayGroupId: number): Promise<void> {
    await this.http.request("POST", "/displaygroup/{displayGroupId}/action/revertToSchedule", {
      path: { displayGroupId },
    });
  }

  // --- Dossiers --------------------------------------------------------------

  async createFolder(input: { text: string; parentId?: number }): Promise<XiboFolder> {
    return (await this.http.request<XiboFolder>("POST", "/folders", { form: { ...input } })).data;
  }

  /** Liste « à plat » des dossiers (gridView=1), filtrable par nom ou id. */
  async listFolders(filter: { folderId?: number; folderName?: string } = {}): Promise<XiboFolder[]> {
    return this.http.paginate<XiboFolder>("/folders", { ...filter, gridView: 1 });
  }

  // --- Playlists -------------------------------------------------------------

  async createPlaylist(input: { name: string; folderId?: number; tags?: string }): Promise<XiboPlaylist> {
    return (await this.http.request<XiboPlaylist>("POST", "/playlist", { form: { ...input, isDynamic: 0 } })).data;
  }

  /** Ajoute des médias à une playlist (Xibo crée un widget par média). */
  async assignMediaToPlaylist(
    playlistId: number,
    input: { mediaIds: number[]; duration?: number; useDuration?: boolean; displayOrder?: number },
  ): Promise<XiboPlaylist> {
    return (
      await this.http.request<XiboPlaylist>("POST", "/playlist/library/assign/{playlistId}", {
        path: { playlistId },
        form: {
          media: input.mediaIds,
          duration: input.duration,
          useDuration: input.useDuration,
          displayOrder: input.displayOrder,
        },
      })
    ).data;
  }

  /**
   * Réordonne TOUS les widgets d'une playlist. Envoyé en `widgets[<widgetId>]=<position>`
   * (positions à partir de 1) — format à vérifier sur le vrai Xibo.
   */
  async orderPlaylist(playlistId: number, widgetIdsInOrder: number[]): Promise<XiboPlaylist> {
    const widgets: Record<number, number> = {};
    widgetIdsInOrder.forEach((widgetId, index) => {
      widgets[widgetId] = index + 1;
    });
    return (
      await this.http.request<XiboPlaylist>("POST", "/playlist/order/{playlistId}", {
        path: { playlistId },
        form: { widgets },
      })
    ).data;
  }

  async editWidget(widgetId: number, input: { duration?: number; useDuration?: boolean; name?: string }): Promise<void> {
    await this.http.request("PUT", "/playlist/widget/{id}", { path: { id: widgetId }, form: { ...input } });
  }

  async deleteWidget(widgetId: number): Promise<void> {
    await this.http.request("DELETE", "/playlist/widget/{widgetId}", { path: { widgetId } });
  }

  /** Période d'affichage d'un élément de playlist (dates en heure de Paris). */
  async setWidgetExpiry(
    widgetId: number,
    input: { fromDt?: XiboDateInput | null; toDt?: XiboDateInput | null; deleteOnExpiry?: boolean },
  ): Promise<XiboWidget> {
    return (
      await this.http.request<XiboWidget>("PUT", "/playlist/widget/{widgetId}/expiry", {
        path: { widgetId },
        form: {
          fromDt: this.dateOuVide(input.fromDt),
          toDt: this.dateOuVide(input.toDt),
          deleteOnExpiry: input.deleteOnExpiry,
        },
      })
    ).data;
  }

  // --- Médiathèque -----------------------------------------------------------

  /** Envoie un fichier dans la médiathèque Xibo (multipart). */
  async uploadMedia(input: {
    file: Blob;
    fileName: string;
    name?: string;
    folderId?: number;
    tags?: string;
    playlistId?: number;
    widgetFromDt?: XiboDateInput;
    widgetToDt?: XiboDateInput;
    deleteOnExpiry?: boolean;
  }): Promise<XiboUploadedMedia> {
    const { data } = await this.http.request<{ files?: unknown }>("POST", "/library", {
      multipart: {
        params: {
          name: input.name,
          folderId: input.folderId,
          tags: input.tags,
          playlistId: input.playlistId,
          widgetFromDt: input.widgetFromDt === undefined ? undefined : this.date(input.widgetFromDt),
          widgetToDt: input.widgetToDt === undefined ? undefined : this.date(input.widgetToDt),
          deleteOnExpiry: input.deleteOnExpiry,
        },
        files: { files: { data: input.file, fileName: input.fileName } },
      },
    });
    // Xibo répond 200 même en cas de refus : l'erreur est dans files[0].error.
    const fichier = Array.isArray(data?.files) ? (data.files[0] as Record<string, unknown> | undefined) : undefined;
    if (!fichier) {
      throw new XiboUnexpectedResponseError("Xibo n'a pas confirmé l'envoi du fichier.", { operation: "POST /library" });
    }
    if (typeof fichier.error === "string" && fichier.error !== "") {
      throw new XiboValidationError(`Xibo a refusé le fichier « ${input.fileName} » : « ${fichier.error} ».`, {
        operation: "POST /library",
        status: 200,
        xiboMessage: fichier.error,
      });
    }
    const mediaId = Number(fichier.mediaId);
    if (!Number.isInteger(mediaId) || mediaId <= 0) {
      throw new XiboUnexpectedResponseError("Xibo n'a pas renvoyé d'identifiant pour le fichier envoyé.", {
        operation: "POST /library",
      });
    }
    return {
      mediaId,
      name: typeof fichier.name === "string" ? fichier.name : (input.name ?? input.fileName),
      storedAs: typeof fichier.storedas === "string" ? fichier.storedas : undefined,
      fileSize: typeof fichier.size === "number" ? fichier.size : undefined,
      mediaType: typeof fichier.mediaType === "string" ? fichier.mediaType : undefined,
    };
  }

  async listMedia(filter: XiboMediaFilter = {}): Promise<XiboMedia[]> {
    return this.http.paginate<XiboMedia>("/library", { ...filter });
  }

  async getMediaThumbnail(mediaId: number): Promise<XiboBinary> {
    return (
      await this.http.request<XiboBinary>("GET", "/library/thumbnail/{mediaId}", {
        path: { mediaId },
        responseType: "binary",
      })
    ).data;
  }

  /** Supprime un média. Sans `forceDelete`, Xibo refuse si le média est utilisé. */
  async deleteMedia(mediaId: number, options: { forceDelete?: boolean; purge?: boolean } = {}): Promise<void> {
    await this.http.request("DELETE", "/library/{mediaId}", {
      path: { mediaId },
      form: { forceDelete: options.forceDelete ?? false, purge: options.purge },
    });
  }

  async isMediaUsed(mediaId: number): Promise<boolean> {
    const { data } = await this.http.request<{ isUsed?: unknown; data?: { isUsed?: unknown } }>(
      "GET",
      "/library/{mediaId}/isused/",
      { path: { mediaId } },
    );
    const valeur = data?.isUsed ?? data?.data?.isUsed;
    if (typeof valeur === "boolean") return valeur;
    if (valeur === 0 || valeur === 1) return valeur === 1;
    throw new XiboUnexpectedResponseError("Réponse inattendue de Xibo pour savoir si le média est utilisé.", {
      operation: "GET /library/{mediaId}/isused/",
    });
  }

  // --- Layouts ---------------------------------------------------------------

  /** Crée un layout plein écran à partir d'une playlist ou d'un média. */
  async createFullscreenLayout(input: {
    id: number;
    type: "playlist" | "media";
    resolutionId?: number;
    backgroundColor?: string;
    layoutDuration?: number;
  }): Promise<XiboLayout> {
    return (await this.http.request<XiboLayout>("POST", "/layout/fullscreen", { form: { ...input } })).data;
  }

  async publishLayout(layoutId: number, options: { publishDate?: XiboDateInput } = {}): Promise<XiboLayout> {
    return (
      await this.http.request<XiboLayout>("PUT", "/layout/publish/{layoutId}", {
        path: { layoutId },
        form:
          options.publishDate === undefined
            ? { publishNow: 1 }
            : { publishNow: 0, publishDate: this.date(options.publishDate) },
      })
    ).data;
  }

  // --- Planning --------------------------------------------------------------

  private scheduleForm(input: XiboScheduleInput) {
    return {
      eventTypeId: input.eventTypeId,
      campaignId: input.campaignId,
      displayGroupIds: input.displayGroupIds,
      displayOrder: input.displayOrder ?? 0,
      isPriority: input.isPriority,
      dayPartId: input.dayPartId,
      syncTimezone: input.syncTimezone,
      fromDt: input.fromDt === undefined ? undefined : this.date(input.fromDt),
      toDt: input.toDt === undefined ? undefined : this.date(input.toDt),
      recurrenceType: input.recurrenceType,
      recurrenceDetail: input.recurrenceDetail,
      recurrenceRange: this.dateOuVide(input.recurrenceRange),
      recurrenceRepeatsOn: input.recurrenceRepeatsOn?.join(","),
    };
  }

  async createScheduleEvent(input: XiboScheduleInput): Promise<XiboScheduleEvent> {
    return (await this.http.request<XiboScheduleEvent>("POST", "/schedule", { form: this.scheduleForm(input) })).data;
  }

  async updateScheduleEvent(eventId: number, input: XiboScheduleInput): Promise<XiboScheduleEvent> {
    return (
      await this.http.request<XiboScheduleEvent>("PUT", "/schedule/{eventId}", {
        path: { eventId },
        form: this.scheduleForm(input),
      })
    ).data;
  }

  async deleteScheduleEvent(eventId: number): Promise<void> {
    await this.http.request("DELETE", "/schedule/{eventId}", { path: { eventId } });
  }

  async deleteScheduleRecurrence(eventId: number): Promise<void> {
    await this.http.request("DELETE", "/schedulerecurrence/{eventId}", { path: { eventId } });
  }

  /** Événements planifiés sur des groupes d'écrans entre deux dates (heure de Paris). */
  async getScheduleEvents(input: {
    displayGroupIds: number[];
    from?: XiboDateInput;
    to?: XiboDateInput;
  }): Promise<XiboScheduleCalendarEntry[]> {
    const { data } = await this.http.request<XiboScheduleCalendarEntry[] | { result?: XiboScheduleCalendarEntry[] }>(
      "GET",
      "/schedule/data/events",
      {
        query: {
          displayGroupIds: input.displayGroupIds,
          from: input.from === undefined ? undefined : this.date(input.from),
          to: input.to === undefined ? undefined : this.date(input.to),
        },
      },
    );
    // Le swagger annonce une liste ; certaines versions renvoient { result: [...] }.
    if (Array.isArray(data)) return data;
    if (data && Array.isArray(data.result)) return data.result;
    throw new XiboUnexpectedResponseError("Réponse inattendue de Xibo pour la lecture du planning.", {
      operation: "GET /schedule/data/events",
    });
  }
}
