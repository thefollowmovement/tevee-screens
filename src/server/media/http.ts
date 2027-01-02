// Routes HTTP de la médiathèque (T07b), sans dépendance à Next : la session
// est fournie par la route (`getCurrentSession`), ce qui permet de tester ces
// fonctions directement.
//
// - Envoi : `POST /api/medias?nom=<nom du fichier>`, corps = le fichier brut
//   (pas de multipart). Le corps est lu EN FLUX par `importMedia`, la taille
//   est contrôlée pendant la lecture : un fichier de 300 Mo n'est jamais
//   chargé en mémoire. La route est hors du `matcher` du proxy (src/proxy.ts) :
//   sinon Next recopierait le corps en mémoire (jusqu'à 10 Mo, puis le couperait).
// - Fichiers : `GET /api/medias/<id>/vignette` et `/fichier`, relus via la
//   garde (404 pour le média d'un autre client), type de contenu tiré du
//   format enregistré en base.
import "server-only";
import {
  AccessDeniedError,
  NotFoundError,
  ValidationError,
  type AccessContext,
} from "@/server/auth";
import { resolveTrustedProxyHops } from "@/server/auth/config";
import { safeErrorLabel } from "@/server/auth/safe-log";
import type { CurrentSession } from "@/server/auth/session";
import { openMediaFile } from "./files";
import {
  ANIMATED_IMAGE,
  EMPTY_FILE,
  FORMAT_NOT_SUPPORTED,
  MAX_VIDEO_BYTES,
  MOV_NEEDS_CONVERSION,
  TOO_LARGE_IMAGE,
  TOO_LARGE_VIDEO,
} from "./formats";
import { translate } from "@/i18n";
import { localizeMediaMessage } from "./library";
import { defaultMediaDeps, importMedia, MediaProcessingError, MediaRejectedError, StorageFullError, type MediaServiceDeps } from "./import";

/**
 * Refus pendant que le navigateur envoie encore (T73). Il ne lit la réponse
 * qu'une fois son envoi fini ou la connexion fermée ; or, après un refus, plus
 * personne ne lit la suite du fichier et Node ne fermait la connexion qu'au
 * bout de 6 s (barre figée).
 * - Reste petit : reçu et jeté, la réponse est lue normalement.
 * - Sinon : réponse envoyée tout de suite, connexion fermée juste après ; le
 *   court délai laisse à un proxy (nginx) le temps de lire la réponse avant.
 */
const DISCARD_MAX_BYTES = 1024 * 1024;
const DISCARD_MAX_MS = 1000;
const CLOSE_DELAY_MS = 500;

/** En-tête qui porte le client de l'espace affiché par la page (règle « même espace »). */
export const SPACE_HEADER = "x-espace-client";

export const NOT_SIGNED_IN = translate("fr", "mediaError.notSignedIn");
export const TOO_LARGE_ANY = translate("fr", "mediaError.tooLargeAny");
export const UPLOAD_SERVER_ERROR = translate("fr", "mediaError.serverError");
export const NOT_SAME_ORIGIN = translate("fr", "mediaError.notSameOrigin");

/** En-têtes communs à toutes les réponses de la médiathèque. */
const BASE_HEADERS = {
  "X-Content-Type-Options": "nosniff",
  "Cache-Control": "private, no-store",
} as const;

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...BASE_HEADERS, "Content-Type": "application/json; charset=utf-8" },
  });
}

const refuse = (status: number, error: string) => json(status, { ok: false, error });

/**
 * La requête vient-elle d'une page de ce site ? (protection CSRF : les
 * actions serveur de Next le vérifient d'elles-mêmes, pas les routes.)
 * L'en-tête Origin est obligatoire et doit désigner le même hôte.
 * `X-Forwarded-Host` n'est lu que derrière un proxy de confiance
 * (`TRUSTED_PROXY_HOPS > 0`, même réglage que l'adresse IP des visiteurs) :
 * sans proxy, n'importe qui peut l'envoyer, seul `Host` compte (T14f).
 */
export function isSameOrigin(request: Request, trustedProxyHops: number = resolveTrustedProxyHops()): boolean {
  const origin = request.headers.get("origin");
  const forwarded = trustedProxyHops > 0 ? request.headers.get("x-forwarded-host")?.split(",")[0]?.trim() : undefined;
  const host = forwarded || request.headers.get("host");
  if (!origin || !host) return false;
  try {
    return new URL(origin).host === host;
  } catch {
    return false;
  }
}

/** Statut HTTP d'un refus de fichier. */
function statusForRejection(message: string): number {
  if (message === TOO_LARGE_IMAGE || message === TOO_LARGE_VIDEO) return 413;
  if (message === FORMAT_NOT_SUPPORTED || message === MOV_NEEDS_CONVERSION || message === ANIMATED_IMAGE) return 415;
  if (message === EMPTY_FILE) return 400;
  return 422;
}

/** Traduit une erreur en réponse (messages des refus : à afficher tels quels). */
function errorResponse(error: unknown): Response {
  if (error instanceof MediaRejectedError) return refuse(statusForRejection(error.message), error.message);
  if (error instanceof MediaProcessingError) return refuse(503, error.message);
  if (error instanceof StorageFullError) {
    console.error("Médiathèque\u00a0: envoi refusé, plus assez de place sur le disque (STORAGE_DIR).");
    return refuse(507, error.message);
  }
  if (error instanceof NotFoundError) return refuse(404, error.message);
  if (error instanceof AccessDeniedError) return refuse(403, error.message);
  if (error instanceof ValidationError) return refuse(400, error.message);
  // Le code seul (T82) : disque (EACCES, EIO…) ou base, dont le message contient les valeurs de la requête.
  console.error(`Médiathèque\u00a0: envoi en erreur\u00a0: ${safeErrorLabel(error)}.`);
  return refuse(500, UPLOAD_SERVER_ERROR);
}

/** Corps d'un envoi, lu en flux ; retient ce qui a déjà été lu. */
class UploadBody {
  received = 0;
  /** Lu jusqu'au bout. */
  done = false;
  private stopped = false;
  private readonly reader: ReadableStreamDefaultReader<Uint8Array>;

  constructor(stream: ReadableStream<Uint8Array>) {
    this.reader = stream.getReader();
  }

  async *chunks(): AsyncGenerator<Uint8Array> {
    for (;;) {
      const { done, value } = await this.reader.read();
      if (done) {
        this.done = !this.stopped;
        return;
      }
      this.received += value.length;
      yield value;
    }
  }

  /** Lit et jette la suite, pendant `DISCARD_MAX_MS` au plus. */
  async discard(): Promise<void> {
    const timer = setTimeout(() => this.stop(), DISCARD_MAX_MS);
    try {
      const rest = this.chunks();
      while (!(await rest.next()).done);
    } catch {
      // Envoi coupé par le navigateur : plus rien à lire.
    } finally {
      clearTimeout(timer);
    }
  }

  /** Plus rien ne sera lu. */
  stop(): void {
    this.stopped = true;
    void this.reader.cancel().catch(() => undefined);
  }
}

/** Réponse d'un refus, que le navigateur puisse la lire vite même s'il n'a pas fini d'envoyer (voir `DISCARD_MAX_BYTES`). */
async function refusalDuringUpload(response: Response, body: UploadBody, announced: number): Promise<Response> {
  if (!body.done && announced > 0 && announced - body.received <= DISCARD_MAX_BYTES) await body.discard();
  if (body.done) return response;
  if (body.received > 0) body.stop();
  const bytes = new Uint8Array(await response.arrayBuffer());
  let timer: ReturnType<typeof setTimeout> | undefined;
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(bytes);
      timer = setTimeout(() => controller.close(), CLOSE_DELAY_MS);
    },
    cancel() {
      clearTimeout(timer);
    },
  });
  const headers = new Headers(response.headers);
  headers.set("Connection", "close");
  return new Response(stream, { status: response.status, headers });
}

/**
 * `POST /api/medias` : importe un fichier dans la médiathèque du client de
 * l'espace. Réponse JSON `{ ok: true, media: { id, name } }` (201) ou
 * `{ ok: false, error }` avec un message clair.
 */
export async function handleUploadRequest(
  request: Request,
  session: CurrentSession | null,
  deps: MediaServiceDeps = defaultMediaDeps(),
): Promise<Response> {
  const body = request.body ? new UploadBody(request.body) : null;
  const response = await localizedUploadResponse(request, body, session, deps);
  if (response.ok || !body) return response;
  return refusalDuringUpload(response, body, Number(request.headers.get("content-length") ?? ""));
}

async function localizedUploadResponse(
  request: Request,
  upload: UploadBody | null,
  session: CurrentSession | null,
  deps: MediaServiceDeps,
): Promise<Response> {
  const response = await uploadResponse(request, upload, session, deps);
  // Refus dans la langue de la personne connectée (T16b1) : le message
  // français est retrouvé par sa clé ; inconnu → message générique.
  const locale = session?.user.locale ?? "fr";
  if (locale === "fr" || response.ok) return response;
  const body = (await response
    .clone()
    .json()
    .catch(() => null)) as { error?: unknown } | null;
  if (typeof body?.error !== "string") return response;
  return refuse(response.status, localizeMediaMessage(locale, body.error));
}

async function uploadResponse(
  request: Request,
  upload: UploadBody | null,
  session: CurrentSession | null,
  deps: MediaServiceDeps,
): Promise<Response> {
  if (!isSameOrigin(request)) return refuse(403, NOT_SAME_ORIGIN);
  if (!session) return refuse(401, NOT_SIGNED_IN);
  // Espace quitté ou changé dans un autre onglet depuis l'affichage de la page
  // (la médiathèque n'existe que dans un espace) : texte traduit (T39).
  if (!session.client) return refuse(403, translate("fr", "error.otherTab"));
  if (request.headers.get(SPACE_HEADER) !== session.client.id) {
    return refuse(409, translate("fr", "error.otherTab"));
  }
  const declared = Number(request.headers.get("content-length") ?? "");
  if (Number.isFinite(declared) && declared > MAX_VIDEO_BYTES) return refuse(413, TOO_LARGE_ANY);
  if (!upload) return refuse(400, EMPTY_FILE);
  const fileName = new URL(request.url).searchParams.get("nom") ?? "";
  try {
    const { media } = await importMedia(
      session.ctx,
      { fileName, stream: upload.chunks(), announcedBytes: declared > 0 ? declared : undefined },
      deps,
    );
    return json(201, { ok: true, media: { id: media.id, name: media.name } });
  } catch (error) {
    // Envoi abandonné par le navigateur (page fermée, connexion perdue) : le
    // fichier temporaire est déjà supprimé, personne ne lira la réponse.
    if (request.signal?.aborted && !(error instanceof MediaRejectedError)) return refuse(400, translate("fr", "mediaError.interrupted"));
    return errorResponse(error);
  }
}

/**
 * `GET /api/medias/<id>/vignette|fichier`. Non connecté : 401 ; média
 * introuvable ou d'un autre client, vignette pas encore faite : 404.
 */
export async function handleFileRequest(
  session: { ctx: AccessContext } | null,
  mediaId: string,
  kind: "thumbnail" | "original",
  deps: Pick<MediaServiceDeps, "data" | "storageDir"> = defaultMediaDeps(),
): Promise<Response> {
  if (!session) return new Response("Non connecté.", { status: 401, headers: BASE_HEADERS });
  try {
    const file = await openMediaFile(session.ctx, mediaId, kind, deps);
    return new Response(file.stream, {
      status: 200,
      headers: {
        ...BASE_HEADERS,
        // « private » : jamais gardé par un cache partagé. Une vignette ne
        // change jamais (nouveau nom à chaque fois) ; le fichier d'une vidéo
        // est remplacé après sa recompression : revalidé à chaque fois.
        "Cache-Control": kind === "thumbnail" ? "private, max-age=300" : "private, no-cache",
        "Content-Type": file.contentType,
        "Content-Length": String(file.sizeBytes),
        "Content-Disposition": "inline",
        // Ouvert directement dans le navigateur : aucun script, aucune ressource.
        "Content-Security-Policy": "default-src 'none'; img-src 'self'; media-src 'self'; sandbox",
      },
    });
  } catch (error) {
    if (error instanceof NotFoundError || error instanceof AccessDeniedError) {
      return new Response("Introuvable.", { status: 404, headers: BASE_HEADERS });
    }
    throw error;
  }
}
