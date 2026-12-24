// Fonctions métier du client Xibo. Chaque route et chaque nom de paramètre
// vient de docs/xibo/swagger.json (vérifié par swagger-conformity.test.ts).
// Chaque réponse est contrôlée : jamais de « succès » avec une réponse vide
// quand Xibo doit renvoyer un identifiant (créations). Les modifications dont on
// connaît déjà l'identifiant acceptent `[]` ou un corps vide (T21, `modification`).
import "server-only";

import type { XiboConfig } from "./config";
import { formatXiboDate, type XiboDateInput } from "./dates";
import { XiboNotFoundError, XiboUnexpectedResponseError, XiboValidationError } from "./errors";
import { XiboHttp, type XiboBinary, type XiboMethod, type XiboRequestOptions } from "./http";
import { readXiboId } from "./ids";
import type {
  XiboAbout,
  XiboCampaign,
  XiboCampaignFilter,
  XiboClock,
  XiboDayPart,
  XiboDisplay,
  XiboDisplayFilter,
  XiboDisplayGroup,
  XiboDisplayGroupFilter,
  XiboDisplayStatus,
  XiboFolder,
  XiboLayout,
  XiboLayoutFilter,
  XiboLayoutUsage,
  XiboMedia,
  XiboMediaFilter,
  XiboPlaylist,
  XiboPlaylistFilter,
  XiboRecurrenceType,
  XiboScheduleCalendarEntry,
  XiboScheduleEvent,
  XiboScheduleFilter,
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

function reponseInattendue(operation: string, attendu: string): XiboUnexpectedResponseError {
  return new XiboUnexpectedResponseError(`Réponse inattendue de Xibo pour ${operation}\u00a0: ${attendu}.`, { operation });
}

/** Vérifie que la réponse est un objet JSON. */
function objet(data: unknown, operation: string): Record<string, unknown> {
  if (data !== null && typeof data === "object" && !Array.isArray(data)) return data as Record<string, unknown>;
  throw reponseInattendue(operation, "un objet était attendu");
}

/** Vérifie que la réponse est un objet portant un identifiant entier positif. */
function avecId<T>(data: unknown, champ: string, operation: string): T {
  const o = objet(data, operation);
  const id = o[champ];
  if (typeof id !== "number" || !Number.isInteger(id) || id <= 0) {
    throw reponseInattendue(operation, `identifiant « ${champ} » absent ou invalide`);
  }
  return o as T;
}

/**
 * Réponse d'une modification dont on connaît déjà l'identifiant (T21).
 * Le vrai Xibo 4.5.6 répond à certaines modifications `200` avec le corps `[]`
 * au lieu de l'objet modifié (vu sur `PUT /display/requestscreenshot`, T18, et
 * très probablement `PUT /schedule/{eventId}`). Succès = statut 2xx (les
 * autres statuts sont des erreurs levées par XiboHttp) avec :
 * - un corps vide (204) ou `[]` → `{ [champ]: id }` ;
 * - un objet sans `champ` → l'objet complété par `champ: id` ;
 * - un objet dont `champ` vaut l'identifiant envoyé (nombre, ou texte de ce
 *   nombre) → l'objet, `champ` remis en nombre.
 * Un objet qui porte un AUTRE identifiant (ou un identifiant illisible : 0,
 * négatif, décimal, `null`…) et tout autre corps (liste non vide, `null`,
 * texte, nombre…) restent des erreurs : jamais de faux succès.
 */
function modification<T>(data: unknown, champ: string, id: number, operation: string): T {
  if (data === undefined || (Array.isArray(data) && data.length === 0)) return { [champ]: id } as T;
  if (data === null || typeof data !== "object" || Array.isArray(data)) {
    throw reponseInattendue(operation, "corps vide, [] ou objet attendu");
  }
  const o = data as Record<string, unknown>;
  if (champ in o) {
    const recu = o[champ];
    const meme = recu === id || (typeof recu === "string" && recu === String(id));
    if (!meme) throw reponseInattendue(operation, `identifiant « ${champ} » différent de celui envoyé (${id})`);
  }
  return { ...o, [champ]: id } as T;
}

function texte(data: unknown, champ: string, operation: string): string {
  const valeur = objet(data, operation)[champ];
  if (typeof valeur !== "string" || valeur === "") throw reponseInattendue(operation, `champ « ${champ} » absent`);
  return valeur;
}

export class XiboClient {
  readonly #http: XiboHttp;
  /**
   * Fuseau dans lequel les dates sont envoyées à Xibo (Europe/Paris par défaut).
   * Propriété d'instance (pas un accesseur) : ce n'est pas un appel à Xibo,
   * elle n'a donc pas sa place sur le prototype (voir swagger-conformity.test.ts).
   */
  readonly timeZone: string;
  readonly #uploadTimeoutMs: number;

  constructor(config: XiboConfig) {
    this.#http = new XiboHttp(config);
    this.timeZone = config.timeZone ?? "Europe/Paris";
    this.#uploadTimeoutMs = config.uploadTimeoutMs ?? 10 * 60 * 1000;
  }

  #date(value: XiboDateInput): string {
    return formatXiboDate(value, this.timeZone);
  }

  #dateOuVide(value: XiboDateInput | null | undefined): string | null | undefined {
    if (value === undefined || value === null) return value;
    return this.#date(value);
  }

  /** Appel dont on garde seulement le corps de la réponse (à contrôler par l'appelant). */
  async #data(method: XiboMethod, route: string, options: XiboRequestOptions = {}): Promise<unknown> {
    return (await this.#http.request<unknown>(method, route, options)).data;
  }

  /** Appel sans réponse utile (204 ou corps ignoré). */
  async #action(method: XiboMethod, route: string, options: XiboRequestOptions = {}): Promise<void> {
    await this.#http.request<unknown>(method, route, options);
  }

  async #binaire(route: string, path: Record<string, number>, maxBytes?: number): Promise<XiboBinary> {
    const binaire = (await this.#http.request<XiboBinary>("GET", route, { path, responseType: "binary", maxBytes })).data;
    if (binaire.data.length === 0) throw reponseInattendue(`GET ${route}`, "image vide");
    return binaire;
  }

  // --- Divers ----------------------------------------------------------------

  /** Version du CMS (on attend 4.0.x). */
  async getAbout(): Promise<XiboAbout> {
    const data = await this.#data("GET", "/about");
    texte(data, "version", "GET /about");
    return data as XiboAbout;
  }

  /** Heure du CMS (contrôle de dérive / fuseau). */
  async getClock(): Promise<XiboClock> {
    const data = await this.#data("GET", "/clock");
    texte(data, "time", "GET /clock");
    return data as XiboClock;
  }

  async listDayParts(filter: { dayPartId?: number; name?: string } = {}): Promise<XiboDayPart[]> {
    return this.#http.paginate<XiboDayPart>("/daypart", { ...filter });
  }

  // --- Écrans ----------------------------------------------------------------

  async listDisplays(filter: XiboDisplayFilter = {}): Promise<XiboDisplay[]> {
    return this.#http.paginate<XiboDisplay>("/display", { ...filter });
  }

  async getDisplayStatus(displayId: number): Promise<XiboDisplayStatus> {
    const data = await this.#data("GET", "/display/status/{id}", { path: { id: displayId } });
    if (data === undefined || data === null) throw reponseInattendue("GET /display/status/{id}", "statut absent");
    return data;
  }

  /**
   * Demande une capture d'écran (l'image arrive plus tard, quand l'écran l'envoie).
   * Succès = statut 2xx (les autres statuts sont des erreurs levées par XiboHttp).
   * Le vrai Xibo 4.5.6 répond `200` avec le corps `[]` (T18) : on accepte `[]`,
   * un objet ou un corps vide, et on ne renvoie rien (relire l'écran par
   * `listDisplays` pour suivre `screenShotRequested`). Tout autre corps
   * (liste non vide, `null`, texte, nombre…) reste une erreur.
   */
  async requestScreenshot(displayId: number): Promise<void> {
    const operation = "PUT /display/requestscreenshot/{displayId}";
    const data = await this.#data("PUT", "/display/requestscreenshot/{displayId}", { path: { displayId } });
    const vide = data === undefined;
    const listeVide = Array.isArray(data) && data.length === 0;
    const unObjet = data !== null && typeof data === "object" && !Array.isArray(data);
    if (!vide && !listeVide && !unObjet) throw reponseInattendue(operation, "corps vide, [] ou objet attendu");
  }

  /**
   * Récupère la dernière capture d'un écran.
   * Route absente du swagger, confirmée sur le vrai Xibo 4.5.6 (T18 : 200,
   * image/jpeg ; le Xibo simulé renvoie un PNG). Voir docs/xibo-api.md.
   */
  async getScreenshot(displayId: number, options: { maxBytes?: number } = {}): Promise<XiboBinary> {
    return this.#binaire("/display/screenshot/{displayId}", { displayId }, options.maxBytes);
  }

  // --- Groupes d'écrans --------------------------------------------------------

  /** Groupes d'écrans (le filtre de nom peut être partiel côté Xibo : comparer le nom exact). */
  async listDisplayGroups(filter: XiboDisplayGroupFilter = {}): Promise<XiboDisplayGroup[]> {
    return this.#http.paginate<XiboDisplayGroup>("/displaygroup", { ...filter });
  }

  async createDisplayGroup(input: {
    displayGroup: string;
    description?: string;
    folderId?: number;
    tags?: string;
  }): Promise<XiboDisplayGroup> {
    return avecId<XiboDisplayGroup>(
      await this.#data("POST", "/displaygroup", { form: { ...input, isDynamic: 0 } }),
      "displayGroupId",
      "POST /displaygroup",
    );
  }

  async assignDisplaysToGroup(displayGroupId: number, displayIds: number[]): Promise<void> {
    await this.#action("POST", "/displaygroup/{displayGroupId}/display/assign", {
      path: { displayGroupId },
      form: { displayId: displayIds },
    });
  }

  /** Retire des écrans d'un groupe (le groupe est conservé). */
  async unassignDisplaysFromGroup(displayGroupId: number, displayIds: number[]): Promise<void> {
    await this.#action("POST", "/displaygroup/{displayGroupId}/display/unassign", {
      path: { displayGroupId },
      form: { displayId: displayIds },
    });
  }

  /**
   * Modifie un groupe statique (nom, description, dossier). Xibo remplace les
   * champs : renvoyer la description et le dossier actuels pour les garder.
   */
  async editDisplayGroup(
    displayGroupId: number,
    input: { displayGroup: string; description?: string; folderId?: number },
  ): Promise<void> {
    await this.#action("PUT", "/displaygroup/{displayGroupId}", {
      path: { displayGroupId },
      form: { ...input, isDynamic: 0 },
    });
  }

  /**
   * Supprime un groupe d'écrans (T108b : groupe dédié d'un écran supprimé de
   * l'application). Jamais le groupe propre à un écran (c'est l'appareil) :
   * l'appelant vérifie `isDisplaySpecific` avant.
   */
  async deleteDisplayGroup(displayGroupId: number): Promise<void> {
    await this.#action("DELETE", "/displaygroup/{displayGroupId}", { path: { displayGroupId } });
  }

  /** Demande aux écrans du groupe de se synchroniser tout de suite (l'écran doit être en ligne). */
  async collectNow(displayGroupId: number): Promise<void> {
    await this.#action("POST", "/displaygroup/{displayGroupId}/action/collectNow", { path: { displayGroupId } });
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
      throw new XiboValidationError("Changement de contenu impossible\u00a0: il faut un layoutId ou un campaignId.");
    }
    await this.#action("POST", "/displaygroup/{displayGroupId}/action/changeLayout", {
      path: { displayGroupId },
      form: { ...input },
    });
  }

  async revertToSchedule(displayGroupId: number): Promise<void> {
    await this.#action("POST", "/displaygroup/{displayGroupId}/action/revertToSchedule", {
      path: { displayGroupId },
    });
  }

  // --- Dossiers --------------------------------------------------------------

  async createFolder(input: { text: string; parentId?: number }): Promise<XiboFolder> {
    return avecId<XiboFolder>(await this.#data("POST", "/folders", { form: { ...input } }), "id", "POST /folders");
  }

  /** Liste « à plat » des dossiers (gridView=1), filtrable par nom ou id. */
  async listFolders(filter: { folderId?: number; folderName?: string } = {}): Promise<XiboFolder[]> {
    return this.#http.paginate<XiboFolder>("/folders", { ...filter, gridView: 1 });
  }

  // --- Playlists -------------------------------------------------------------

  /** Playlists (nom filtré partiellement par Xibo : comparer le nom exact). Widgets inclus avec `withWidgets`. */
  async listPlaylists(filter: XiboPlaylistFilter = {}): Promise<XiboPlaylist[]> {
    const { withWidgets, ...reste } = filter;
    return this.#http.paginate<XiboPlaylist>("/playlist", { ...reste, embed: withWidgets ? "widgets" : undefined });
  }

  async createPlaylist(input: { name: string; folderId?: number; tags?: string }): Promise<XiboPlaylist> {
    return avecId<XiboPlaylist>(
      await this.#data("POST", "/playlist", { form: { ...input, isDynamic: 0 } }),
      "playlistId",
      "POST /playlist",
    );
  }

  /** Renomme une playlist statique (le dossier actuel est renvoyé pour le garder). */
  async editPlaylist(playlistId: number, input: { name: string; folderId?: number }): Promise<void> {
    await this.#action("PUT", "/playlist/{playlistId}", { path: { playlistId }, form: { ...input, isDynamic: 0 } });
  }

  /**
   * Layouts qui diffusent cette playlist (rapport d'utilisation de Xibo).
   * - Playlist non utilisée (observé sur le vrai Xibo 4.5.6, T17) : 200,
   *   `X-Total-Count: 0` et `{"data":"Specified Playlist item is not in use."}`
   *   → liste vide. Exige les deux : `data` chaîne ET en-tête exactement « 0 ».
   * - Playlist utilisée (relevé sur le vrai Xibo 4.5.6, T22) : liste brute
   *   d'objets layout complets, avec `X-Total-Count: 0` malgré les lignes
   *   (l'en-tête n'est donc jamais lu pour une liste). On accepte aussi
   *   `{ data: [...] }` ; un `layoutId` entier est exigé sur chaque ligne
   *   (T29 : nombre, ou texte fait uniquement de chiffres, converti).
   * Toute autre forme : erreur (jamais « aucun layout » par défaut).
   */
  async listLayoutsUsingPlaylist(playlistId: number): Promise<XiboLayoutUsage[]> {
    return this.#rapportLayouts("/playlist/usage/layouts/{playlistId}", { playlistId });
  }

  /** Supprime une playlist et ses widgets (supprimer d'abord les layouts qui la diffusent). */
  async deletePlaylist(playlistId: number): Promise<void> {
    await this.#action("DELETE", "/playlist/{playlistId}", { path: { playlistId } });
  }

  /**
   * Rapport d'utilisation « layouts » (playlist ou média, même forme supposée).
   * T22 : chaque ligne garde aussi `campaignId`, `publishedStatusId` et
   * `folderId` quand Xibo les renvoie en entiers positifs (sinon absents :
   * l'appelant les relit ou s'arrête) ; `layout` seulement si c'est un texte.
   */
  async #rapportLayouts(route: string, path: Record<string, number>): Promise<XiboLayoutUsage[]> {
    const operation = `GET ${route}`;
    const { data, headers } = await this.#http.request<unknown>("GET", route, { path });
    const contenu = data !== null && typeof data === "object" && !Array.isArray(data) ? (data as { data?: unknown }).data : undefined;
    // Valeur sans les espaces et tabulations de début et de fin (T14zc, RFC 9110 : hors valeur).
    const total = headers.get("X-Total-Count")?.replace(/^[ \t]+|[ \t]+$/g, "");
    if (typeof contenu === "string" && total === "0") return [];
    const lignes = Array.isArray(data) ? data : Array.isArray(contenu) ? contenu : null;
    if (lignes === null) throw reponseInattendue(operation, "une liste était attendue");
    return lignes.map((ligne) => {
      const o = objet(ligne, operation);
      // T29 : `layoutId` en nombre, ou en texte fait uniquement de chiffres (« "289" ») ;
      // toute autre valeur (vide, signe, décimale, espaces, 0…) → erreur, comme avant.
      const brut = o.layoutId;
      const texte = typeof brut === "string" && /^[0-9]+$/.test(brut) && Number.isSafeInteger(Number(brut));
      const layoutId = typeof brut === "number" ? brut : texte ? Number(brut) : NaN;
      if (!Number.isInteger(layoutId) || layoutId <= 0) {
        throw reponseInattendue(operation, "identifiant « layoutId » absent ou invalide");
      }
      const entier = (champ: string): number | undefined => {
        const v = Number(o[champ]);
        return typeof o[champ] !== "boolean" && o[champ] !== null && o[champ] !== "" && Number.isInteger(v) && v > 0 ? v : undefined;
      };
      const usage: XiboLayoutUsage = { layoutId };
      if (typeof o.layout === "string") usage.layout = o.layout;
      const campaignId = entier("campaignId");
      if (campaignId !== undefined) usage.campaignId = campaignId;
      const publishedStatusId = entier("publishedStatusId");
      if (publishedStatusId !== undefined) usage.publishedStatusId = publishedStatusId;
      const folderId = entier("folderId");
      if (folderId !== undefined) usage.folderId = folderId;
      return usage;
    });
  }

  /**
   * Ajoute des médias à une playlist (Xibo crée un widget par média).
   * Réponse tolérante (T21, voir `modification`) : sans corps ou avec `[]`,
   * `widgets` est absent et l'appelant relit la playlist (publish.ts le fait).
   */
  async assignMediaToPlaylist(
    playlistId: number,
    input: { mediaIds: number[]; duration?: number; useDuration?: boolean; displayOrder?: number },
  ): Promise<XiboPlaylist> {
    return modification<XiboPlaylist>(
      await this.#data("POST", "/playlist/library/assign/{playlistId}", {
        path: { playlistId },
        form: {
          media: input.mediaIds,
          duration: input.duration,
          useDuration: input.useDuration,
          displayOrder: input.displayOrder,
        },
      }),
      "playlistId",
      playlistId,
      "POST /playlist/library/assign/{playlistId}",
    );
  }

  /**
   * Réordonne TOUS les widgets d'une playlist. Envoyé en `widgets[<widgetId>]=<position>`
   * (positions à partir de 1) — format à vérifier sur le vrai Xibo.
   * Réponse tolérante (T21, voir `modification`) ; valeur renvoyée non utilisée.
   */
  async orderPlaylist(playlistId: number, widgetIdsInOrder: number[]): Promise<XiboPlaylist> {
    const widgets: Record<number, number> = {};
    widgetIdsInOrder.forEach((widgetId, index) => {
      widgets[widgetId] = index + 1;
    });
    return modification<XiboPlaylist>(
      await this.#data("POST", "/playlist/order/{playlistId}", { path: { playlistId }, form: { widgets } }),
      "playlistId",
      playlistId,
      "POST /playlist/order/{playlistId}",
    );
  }

  async editWidget(widgetId: number, input: { duration?: number; useDuration?: boolean; name?: string }): Promise<void> {
    await this.#action("PUT", "/playlist/widget/{id}", { path: { id: widgetId }, form: { ...input } });
  }

  async deleteWidget(widgetId: number): Promise<void> {
    await this.#action("DELETE", "/playlist/widget/{widgetId}", { path: { widgetId } });
  }

  /**
   * Période d'affichage d'un élément de playlist (dates en heure de Paris).
   * Réponse tolérante (T21, voir `modification`) ; valeur renvoyée non utilisée.
   */
  async setWidgetExpiry(
    widgetId: number,
    input: { fromDt?: XiboDateInput | null; toDt?: XiboDateInput | null; deleteOnExpiry?: boolean },
  ): Promise<XiboWidget> {
    return modification<XiboWidget>(
      await this.#data("PUT", "/playlist/widget/{widgetId}/expiry", {
        path: { widgetId },
        form: {
          fromDt: this.#dateOuVide(input.fromDt),
          toDt: this.#dateOuVide(input.toDt),
          deleteOnExpiry: input.deleteOnExpiry,
        },
      }),
      "widgetId",
      widgetId,
      "PUT /playlist/widget/{widgetId}/expiry",
    );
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
    const params = {
      widgetFromDt: input.widgetFromDt === undefined ? undefined : this.#date(input.widgetFromDt),
      widgetToDt: input.widgetToDt === undefined ? undefined : this.#date(input.widgetToDt),
    };
    const { data } = await this.#http.request<{ files?: unknown } | undefined>("POST", "/library", {
      timeoutMs: this.#uploadTimeoutMs,
      multipart: {
        params: {
          name: input.name,
          folderId: input.folderId,
          tags: input.tags,
          playlistId: input.playlistId,
          widgetFromDt: params.widgetFromDt,
          widgetToDt: params.widgetToDt,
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
      const xiboMessage = this.#http.redact(fichier.error);
      throw new XiboValidationError(`Xibo a refusé le fichier « ${input.fileName} »\u00a0: « ${xiboMessage} ».`, {
        operation: "POST /library",
        status: 200,
        xiboMessage,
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
    return this.#http.paginate<XiboMedia>("/library", { ...filter });
  }

  async getMediaThumbnail(mediaId: number): Promise<XiboBinary> {
    return this.#binaire("/library/thumbnail/{mediaId}", { mediaId });
  }

  /** Supprime un média. Sans `forceDelete`, Xibo refuse si le média est utilisé. */
  async deleteMedia(mediaId: number, options: { forceDelete?: boolean; purge?: boolean } = {}): Promise<void> {
    await this.#action("DELETE", "/library/{mediaId}", {
      path: { mediaId },
      form: { forceDelete: options.forceDelete ?? false, purge: options.purge },
    });
  }

  /**
   * T22 : layouts qui utilisent ce média (rapport d'utilisation de Xibo, même
   * forme que celui des playlists : à vérifier sur le vrai Xibo). Sert à
   * retrouver les anciens layouts `type=media` (cachés de GET /layout).
   */
  async listLayoutsUsingMedia(mediaId: number): Promise<XiboLayoutUsage[]> {
    return this.#rapportLayouts("/library/usage/layouts/{mediaId}", { mediaId });
  }

  async isMediaUsed(mediaId: number): Promise<boolean> {
    const { data } = await this.#http.request<{ isUsed?: unknown; data?: { isUsed?: unknown } } | undefined>(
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

  /**
   * Layouts (nom filtré partiellement par Xibo : comparer le nom exact).
   * ATTENTION (T23, vrai Xibo 4.5.6) : les layouts créés par
   * `POST /layout/fullscreen` n'y figurent JAMAIS, même filtré par `layoutId`.
   * Pour retrouver un layout plein écran : `listLayoutsUsingPlaylist`,
   * `listLayoutsUsingMedia` ou `isLayoutPresent`.
   */
  async listLayouts(filter: XiboLayoutFilter = {}): Promise<XiboLayout[]> {
    return this.#http.paginate<XiboLayout>("/layout", { ...filter });
  }

  /**
   * T23 : le layout existe-t-il ? `GET /layout/status/{layoutId}` (route du
   * swagger). Sert quand le rapport d'utilisation ne suffit pas : le vrai Xibo
   * 4.5.6 cache les layouts plein écran de `GET /layout`, même filtré par
   * `layoutId`. Xibo relit ici le layout par son identifiant, comme pour le
   * publier (ce qui marche pour un layout plein écran) : supposé, À VÉRIFIER
   * sur le vrai Xibo (docs/xibo-api.md). Réponse 2xx → oui ; 404 AVEC le
   * corps d'erreur JSON de Xibo (`{ "error": { "message": … } }`) → non.
   * T29 : un 404 sans ce corps (page HTML, corps vide : proxy, route inconnue
   * du serveur web) ne prouve pas que le layout a disparu → erreur « réponse
   * inattendue ». Toute autre erreur est levée (jamais « absent » par défaut).
   */
  async isLayoutPresent(layoutId: number): Promise<boolean> {
    try {
      await this.#http.request<unknown>("GET", "/layout/status/{layoutId}", { path: { layoutId } });
      return true;
    } catch (error) {
      if (!(error instanceof XiboNotFoundError)) throw error;
      if (error.corpsErreurXibo) return false;
      throw new XiboUnexpectedResponseError(
        `Réponse inattendue de Xibo pour ${error.operation ?? "GET /layout/status/{layoutId}"}\u00a0: code 404 sans message d'erreur de Xibo, on ne conclut pas que le layout a disparu.`,
        { operation: error.operation, status: error.status },
      );
    }
  }

  /** Renomme un layout (le dossier actuel est renvoyé pour le garder). */
  async editLayout(layoutId: number, input: { name: string; folderId?: number }): Promise<void> {
    await this.#action("PUT", "/layout/{layoutId}", { path: { layoutId }, form: { ...input } });
  }

  /** Supprime un layout (Xibo supprime aussi sa campagne propre et les événements de celle-ci). */
  async deleteLayout(layoutId: number): Promise<void> {
    await this.#action("DELETE", "/layout/{layoutId}", { path: { layoutId } });
  }

  /** Campagnes Xibo (dont les campagnes propres aux layouts). */
  async listCampaigns(filter: XiboCampaignFilter = {}): Promise<XiboCampaign[]> {
    return this.#http.paginate<XiboCampaign>("/campaign", { ...filter });
  }

  /** Crée une campagne Xibo (liste de layouts diffusés à la suite), ex. pour une campagne Tevee (T09b). */
  async createCampaign(input: { name: string; folderId?: number; layoutIds: number[] }): Promise<XiboCampaign> {
    return avecId<XiboCampaign>(
      await this.#data("POST", "/campaign", {
        form: { type: "list", name: input.name, folderId: input.folderId, layoutIds: input.layoutIds },
      }),
      "campaignId",
      "POST /campaign",
    );
  }

  /**
   * T27 : layouts d'une campagne Xibo, dans l'ordre de diffusion
   * (`GET /campaign` filtré par `campaignId`, avec `embed=layouts`).
   * Forme supposée (Xibo 4, à vérifier sur le vrai Xibo, docs/xibo-api.md) :
   * la ligne de la campagne porte `layouts`, une liste d'objets avec
   * `layoutId` (nombre ou texte de chiffres) et, si présent, `displayOrder`
   * (tri par ce champ quand chaque ligne l'a, sinon ordre de la liste).
   * Le filtre `campaignId` n'est pas supposé respecté : la ligne est
   * retrouvée localement. Toute réponse illisible (campagne absente ou en
   * double, `layouts` absent, identifiant illisible, `numberLayouts` qui ne
   * correspond pas au nombre de lignes) → `XiboUnexpectedResponseError`,
   * jamais une liste vide par défaut.
   */
  async getCampaignLayoutIds(campaignId: number): Promise<number[]> {
    const operation = "GET /campaign (embed=layouts)";
    const lignes = await this.#http.paginate<unknown>("/campaign", { campaignId, embed: "layouts" });
    const campagnes = lignes.map((l) => objet(l, operation)).filter((o) => readXiboId(o.campaignId) === campaignId);
    if (campagnes.length !== 1) {
      throw reponseInattendue(operation, campagnes.length === 0 ? `campagne n° ${campaignId} absente` : `campagne n° ${campaignId} en double`);
    }
    const campagne = campagnes[0]!;
    const layouts = campagne.layouts;
    if (!Array.isArray(layouts)) throw reponseInattendue(operation, "liste « layouts » absente");
    const lus = layouts.map((ligne, index) => {
      const o = objet(ligne, operation);
      const layoutId = readXiboId(o.layoutId);
      if (layoutId === null) throw reponseInattendue(operation, "identifiant « layoutId » absent ou invalide");
      const ordre = readXiboId(o.displayOrder) ?? (o.displayOrder === 0 || o.displayOrder === "0" ? 0 : null);
      return { layoutId, ordre, index };
    });
    const annonce = campagne.numberLayouts;
    const nombre = annonce === 0 || annonce === "0" ? 0 : readXiboId(annonce);
    if (annonce !== undefined && nombre !== lus.length) {
      throw reponseInattendue(operation, `« numberLayouts » (${String(annonce)}) différent du nombre de layouts renvoyés (${lus.length})`);
    }
    const ordonnes = lus.every((l) => l.ordre !== null) ? [...lus].sort((a, b) => a.ordre! - b.ordre! || a.index - b.index) : lus;
    return ordonnes.map((l) => l.layoutId);
  }

  /**
   * T27 : remplace la liste des layouts d'une campagne Xibo (dans l'ordre)
   * par `PUT /campaign/{campaignId}` avec `manageLayouts=1`. Une seule
   * écriture, rejouable sans effet de bord (doublons et layouts en trop
   * disparaissent, ordre rétabli). `name` est obligatoire pour Xibo : on
   * renvoie le nom actuel ; `folderId` : le dossier actuel. Refuse une liste
   * vide (jamais de campagne vidée). Réponse tolérante (T21, `modification`).
   */
  async setCampaignLayouts(campaignId: number, input: { name: string; folderId?: number; layoutIds: number[] }): Promise<void> {
    if (input.layoutIds.length === 0) {
      throw new XiboValidationError("Modification de campagne refusée\u00a0: la liste des layouts serait vide.");
    }
    modification<XiboCampaign>(
      await this.#data("PUT", "/campaign/{campaignId}", {
        path: { campaignId },
        form: { name: input.name, folderId: input.folderId, manageLayouts: 1, layoutIds: input.layoutIds },
      }),
      "campaignId",
      campaignId,
      "PUT /campaign/{campaignId}",
    );
  }

  /** Supprime une campagne Xibo (ses layouts sont conservés). */
  async deleteCampaign(campaignId: number): Promise<void> {
    await this.#action("DELETE", "/campaign/{campaignId}", { path: { campaignId } });
  }

  /** Crée un layout plein écran à partir d'une playlist ou d'un média. */
  async createFullscreenLayout(input: {
    id: number;
    type: "playlist" | "media";
    resolutionId?: number;
    backgroundColor?: string;
    layoutDuration?: number;
  }): Promise<XiboLayout> {
    const layout = avecId<XiboLayout>(
      await this.#data("POST", "/layout/fullscreen", { form: { ...input } }),
      "layoutId",
      "POST /layout/fullscreen",
    );
    return avecId<XiboLayout>(layout, "campaignId", "POST /layout/fullscreen");
  }

  async publishLayout(layoutId: number, options: { publishDate?: XiboDateInput } = {}): Promise<XiboLayout> {
    return avecId<XiboLayout>(
      await this.#data("PUT", "/layout/publish/{layoutId}", {
        path: { layoutId },
        // Rejouer une publication réussie échoue (« pas un brouillon ») : pas de nouvelle tentative.
        idempotent: false,
        form:
          options.publishDate === undefined
            ? { publishNow: 1 }
            : { publishNow: 0, publishDate: this.#date(options.publishDate) },
      }),
      "layoutId",
      "PUT /layout/publish/{layoutId}",
    );
  }

  // --- Planning --------------------------------------------------------------

  #scheduleForm(input: XiboScheduleInput) {
    return {
      eventTypeId: input.eventTypeId,
      campaignId: input.campaignId,
      displayGroupIds: input.displayGroupIds,
      displayOrder: input.displayOrder ?? 0,
      isPriority: input.isPriority,
      dayPartId: input.dayPartId,
      syncTimezone: input.syncTimezone,
      fromDt: input.fromDt === undefined ? undefined : this.#date(input.fromDt),
      toDt: input.toDt === undefined ? undefined : this.#date(input.toDt),
      recurrenceType: input.recurrenceType,
      recurrenceDetail: input.recurrenceDetail,
      recurrenceRange: this.#dateOuVide(input.recurrenceRange),
      recurrenceRepeatsOn: input.recurrenceRepeatsOn?.join(","),
    };
  }

  async createScheduleEvent(input: XiboScheduleInput): Promise<XiboScheduleEvent> {
    return avecId<XiboScheduleEvent>(
      await this.#data("POST", "/schedule", { form: this.#scheduleForm(input) }),
      "eventId",
      "POST /schedule",
    );
  }

  /**
   * Modifie un événement planifié. Le vrai Xibo 4.5.6 ne renvoie pas
   * l'événement (T21, probablement `[]`) : on accepte un corps vide, `[]` ou un
   * objet (voir `modification`) et on renvoie au moins `{ eventId }` (celui
   * envoyé). Les autres champs ne sont présents que si Xibo les a renvoyés :
   * relire par `listScheduleEvents` pour connaître l'état de l'événement.
   */
  async updateScheduleEvent(eventId: number, input: XiboScheduleInput): Promise<XiboScheduleEvent> {
    return modification<XiboScheduleEvent>(
      await this.#data("PUT", "/schedule/{eventId}", { path: { eventId }, form: this.#scheduleForm(input) }),
      "eventId",
      eventId,
      "PUT /schedule/{eventId}",
    );
  }

  /**
   * Événements planifiés (liste brute, récurrences non déroulées), ex. tous les
   * événements qui visent un groupe d'écrans.
   * ATTENTION (T23) : le vrai Xibo 4.5.6 ignore au moins le filtre `eventId`
   * (absent du swagger, donc absent d'ici) et renvoie alors tous les
   * événements du CMS. L'appelant refiltre TOUJOURS localement (groupe,
   * campagne, type, identifiant) avant d'agir.
   */
  async listScheduleEvents(filter: XiboScheduleFilter = {}): Promise<XiboScheduleEvent[]> {
    return this.#http.paginate<XiboScheduleEvent>("/schedule", { ...filter });
  }

  async deleteScheduleEvent(eventId: number): Promise<void> {
    await this.#action("DELETE", "/schedule/{eventId}", { path: { eventId } });
  }

  async deleteScheduleRecurrence(eventId: number): Promise<void> {
    await this.#action("DELETE", "/schedulerecurrence/{eventId}", { path: { eventId } });
  }

  /** Événements planifiés sur des groupes d'écrans entre deux dates (heure de Paris). */
  async getScheduleEvents(input: {
    displayGroupIds: number[];
    from?: XiboDateInput;
    to?: XiboDateInput;
  }): Promise<XiboScheduleCalendarEntry[]> {
    const { data } = await this.#http.request<XiboScheduleCalendarEntry[] | { result?: XiboScheduleCalendarEntry[] } | undefined>(
      "GET",
      "/schedule/data/events",
      {
        query: {
          displayGroupIds: input.displayGroupIds,
          from: input.from === undefined ? undefined : this.#date(input.from),
          to: input.to === undefined ? undefined : this.#date(input.to),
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
