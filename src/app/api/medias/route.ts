// Envoi d'un fichier dans la médiathèque : corps = le fichier brut, lu en flux
// (voir src/server/media/http.ts). Hors du `matcher` du proxy : Next ne
// recopie pas le corps en mémoire.
import { getCurrentSession } from "@/server/auth/next";
import { handleUploadRequest } from "@/server/media/http";

export async function POST(request: Request): Promise<Response> {
  return handleUploadRequest(request, await getCurrentSession());
}
