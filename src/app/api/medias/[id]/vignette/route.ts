// Vignette d'un média (JPEG), relue via la garde : 404 pour un autre client.
import { getCurrentSession } from "@/server/auth/next";
import { handleFileRequest } from "@/server/media/http";

export async function GET(_request: Request, context: RouteContext<"/api/medias/[id]/vignette">): Promise<Response> {
  const { id } = await context.params;
  return handleFileRequest(await getCurrentSession(), id, "thumbnail");
}
