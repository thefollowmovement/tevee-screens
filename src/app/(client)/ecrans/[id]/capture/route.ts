// Image de la dernière capture d'un écran : `/ecrans/[id]/capture?v=<heure>`.
// - Garde d'accès : un client ne lit que les captures de SES écrans ; un admin
//   dans l'espace d'un client, que celles de ce client. Sinon 404 (on ne révèle
//   pas l'existence de l'écran). Non connecté : 404 aussi (le proxy a déjà
//   redirigé vers /connexion un navigateur sans cookie).
// - Le chemin du fichier vient de notre base (écrit par le worker) ; il est
//   revérifié (`isScreenshotPath`) et résolu dans le dossier de stockage
//   (`resolveInStorage`) : pas de traversée de chemin possible.
// - Avant toute lecture : pas de lien symbolique (`lstat`), chemin réel
//   (`realpath`) toujours dans le dossier de stockage, fichier ordinaire de
//   10 Mo au plus. Le fichier est ouvert sans suivre de lien (O_NOFOLLOW) et
//   revérifié sur le descripteur ouvert (`fstat`).
// - Le type renvoyé est celui des octets réels du fichier (PNG ou JPEG).
// - Cette route passe par le proxy (`src/proxy.ts`) mais garde ses propres
//   en-têtes grâce à `isFileRoute`. Rappel : toute nouvelle route de fichier
//   placée sous une page qui passe par le proxy doit être ajoutée à
//   `isFileRoute` de `src/proxy.ts` (sinon les en-têtes de page écrasent les siens).
import { constants } from "node:fs";
import { lstat, open, realpath } from "node:fs/promises";
import path from "node:path";
import { getDataAccess, NotFoundError, type Screen } from "@/server/auth";
import { getCurrentSession } from "@/server/auth/next";
import {
  detectImageType,
  getStorageDir,
  isScreenshotPath,
  MAX_SCREENSHOT_BYTES,
  resolveInStorage,
} from "@/server/storage";

function notFoundResponse(): Response {
  return new Response("Introuvable", {
    status: 404,
    headers: {
      "Content-Type": "text/plain; charset=utf-8",
      "X-Content-Type-Options": "nosniff",
      "Cache-Control": "private, no-store",
    },
  });
}

/**
 * Lit une capture stockée, ou null si le fichier est absent, n'est pas un
 * fichier ordinaire, est un lien symbolique, sort du dossier de stockage ou
 * dépasse la taille maximale.
 */
async function readScreenshot(relativePath: string): Promise<Uint8Array | null> {
  try {
    const storageDir = getStorageDir();
    const full = resolveInStorage(storageDir, relativePath);
    const info = await lstat(full);
    if (info.isSymbolicLink() || !info.isFile() || info.size > MAX_SCREENSHOT_BYTES) return null;
    const realRoot = await realpath(storageDir);
    const realFile = await realpath(full);
    if (!realFile.startsWith(realRoot + path.sep)) return null;
    const handle = await open(realFile, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      const opened = await handle.stat();
      if (!opened.isFile() || opened.size > MAX_SCREENSHOT_BYTES) return null;
      const buffer = Buffer.alloc(opened.size);
      const { bytesRead } = await handle.read(buffer, 0, opened.size, 0);
      return buffer.subarray(0, bytesRead);
    } finally {
      await handle.close();
    }
  } catch {
    // Fichier supprimé entre-temps (nouvelle capture), chemin refusé…
    return null;
  }
}

export async function GET(_request: Request, context: RouteContext<"/ecrans/[id]/capture">): Promise<Response> {
  const session = await getCurrentSession();
  if (!session) return notFoundResponse();
  const { id } = await context.params;

  let screen: Screen;
  try {
    screen = await getDataAccess().screens.get(session.ctx, id);
  } catch (error) {
    if (error instanceof NotFoundError) return notFoundResponse();
    throw error;
  }
  if (!isScreenshotPath(screen.lastScreenshotPath)) return notFoundResponse();

  const data = await readScreenshot(screen.lastScreenshotPath);
  if (!data) return notFoundResponse();
  const type = detectImageType(data);
  if (!type) return notFoundResponse();

  return new Response(Buffer.from(data), {
    status: 200,
    headers: {
      "Content-Type": type.contentType,
      "Content-Length": String(data.byteLength),
      "X-Content-Type-Options": "nosniff",
      // Image propre au commerce : jamais dans un cache partagé. Le lien porte
      // l'heure de la capture (?v=…), donc une nouvelle capture = nouveau lien.
      "Cache-Control": "private, max-age=300",
      "Content-Disposition": "inline",
    },
  });
}
