"use server";
// Actions de la médiathèque (espace client) : supprimer (ou réessayer la
// suppression) et réessayer un envoi. Le client vient TOUJOURS de la session ;
// le formulaire envoie seulement l'identifiant du média et l'espace affiché
// (`espaceClientId`, refus si l'espace a changé dans un autre onglet).
// Protection CSRF : vérification de l'origine par Next (actions serveur).
import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { AccessDeniedError, NotFoundError, ValidationError } from "@/server/auth";
import { getCurrentSession, isSameSpace, OTHER_TAB_ERROR } from "@/server/auth/next";
import { deleteMedia, MediaInUseError } from "@/server/media";
import { retryUpload } from "@/server/media/library";

export type MediaActionState =
  | { status: "idle" }
  | { status: "ok"; message: string }
  | { status: "error"; message: string; places?: string[] };

const MEDIA_NOT_FOUND = "Ce média est introuvable : il a peut-être déjà été supprimé. Rechargez la page.";

async function spaceSession(formData: FormData) {
  const session = await getCurrentSession();
  if (!session) redirect("/connexion");
  if (!session.client) redirect("/admin");
  return { session, sameSpace: isSameSpace(session, formData) };
}

function mediaIdOf(formData: FormData): string {
  const id = formData.get("mediaId");
  return typeof id === "string" ? id : "";
}

/** Erreurs prévues → message lisible ; les autres remontent (page d'erreur). */
function failure(error: unknown): MediaActionState {
  if (error instanceof MediaInUseError) {
    return {
      status: "error",
      message: "Suppression impossible : ce média est encore utilisé. Retirez-le d'abord de ces endroits :",
      places: error.places.map((p) => p.charAt(0).toUpperCase() + p.slice(1)),
    };
  }
  if (error instanceof NotFoundError) return { status: "error", message: MEDIA_NOT_FOUND };
  if (error instanceof ValidationError || error instanceof AccessDeniedError) {
    return { status: "error", message: error.message };
  }
  throw error;
}

/** Supprimer un média, ou réessayer après un échec de la suppression. */
export async function supprimerMedia(_prev: MediaActionState, formData: FormData): Promise<MediaActionState> {
  const { session, sameSpace } = await spaceSession(formData);
  if (!sameSpace) return { status: "error", message: OTHER_TAB_ERROR };
  try {
    await deleteMedia(session.ctx, mediaIdOf(formData));
  } catch (error) {
    return failure(error);
  }
  revalidatePath("/mediatheque");
  return { status: "ok", message: "Suppression demandée : le média disparaîtra dans quelques instants." };
}

/** Réessayer l'envoi d'un média vers les écrans. */
export async function reessayerEnvoi(_prev: MediaActionState, formData: FormData): Promise<MediaActionState> {
  const { session, sameSpace } = await spaceSession(formData);
  if (!sameSpace) return { status: "error", message: OTHER_TAB_ERROR };
  try {
    await retryUpload(session.ctx, mediaIdOf(formData));
  } catch (error) {
    return failure(error);
  }
  revalidatePath("/mediatheque");
  return { status: "ok", message: "Nouvel envoi demandé." };
}
