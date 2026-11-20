// Image de la dernière capture d'un écran : `/ecrans/[id]/capture?v=<heure>`.
// - Garde d'accès : un client ne lit que les captures de SES écrans ; un admin
//   dans l'espace d'un client, que celles de ce client. Sinon 404 (on ne révèle
//   pas l'existence de l'écran). Non connecté : 404 aussi (le proxy a déjà
//   redirigé vers /connexion un navigateur sans cookie).
// - Le chemin du fichier vient de notre base (écrit par le worker) ; il est
//   revérifié (`isScreenshotPath`) et résolu dans le dossier de stockage
//   (`resolveInStorage`) : pas de traversée de chemin possible.
// - Le type renvoyé est celui des octets réels du fichier (PNG ou JPEG).
import { readFile } from "node:fs/promises";
import { getDataAccess, NotFoundError, type Screen } from "@/server/auth";
import { getCurrentSession } from "@/server/auth/next";
import { detectImageType, getStorageDir, isScreenshotPath, resolveInStorage } from "@/server/storage";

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

  let data: Uint8Array;
  try {
    data = await readFile(resolveInStorage(getStorageDir(), screen.lastScreenshotPath));
  } catch {
    // Fichier supprimé entre-temps (nouvelle capture) ou chemin refusé.
    return notFoundResponse();
  }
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
