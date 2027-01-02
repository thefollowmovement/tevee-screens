// Fichier d'un média (image ou vidéo), relu via la garde : 404 pour un autre client.
import { getCurrentSession } from "@/server/auth/next";
import { handleFileRequest } from "@/server/media/http";

export async function GET(_request: Request, context: RouteContext<"/api/medias/[id]/fichier">): Promise<Response> {
  const { id } = await context.params;
  return handleFileRequest(await getCurrentSession(), id, "original");
}
