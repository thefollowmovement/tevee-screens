"use server";
// Actions de la médiathèque (espace client) : supprimer (ou réessayer la
// suppression) et réessayer un envoi. Le client vient TOUJOURS de la session ;
// le formulaire envoie seulement l'identifiant du média et l'espace affiché
// (`espaceClientId`, refus si l'espace a changé dans un autre onglet).
// Protection CSRF : vérification de l'origine par Next (actions serveur).
import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { DEFAULT_LOCALE, translate, type Locale } from "@/i18n";
import { AccessDeniedError, localizedErrorMessage, NotFoundError, ValidationError } from "@/server/auth";
import { getCurrentSession, isSameSpace } from "@/server/auth/next";
import { deleteMedia, MediaInUseError } from "@/server/media";
import { knownMediaMessageKey, localizeMediaMessage, retryUpload } from "@/server/media/library";
import { actionFailure } from "../../action-failure";

export type MediaActionState =
  | { status: "idle" }
  | { status: "ok"; message: string }
  | { status: "error"; message: string; places?: string[] };


async function spaceSession(formData: FormData) {
  const session = await getCurrentSession();
  if (!session) redirect("/connexion");
  if (!session.client) redirect("/admin");
  // Réponses dans la langue de la personne connectée (T16b1).
  const locale: Locale = session.user.locale ?? DEFAULT_LOCALE;
  return { session, locale, sameSpace: isSameSpace(session, formData) };
}

function mediaIdOf(formData: FormData): string {
  const id = formData.get("mediaId");
  return typeof id === "string" ? id : "";
}

/** Erreurs prévues → message lisible ; les autres : page d'erreur, sans donnée au journal (T83b). */
function failure(action: string, error: unknown, locale: Locale): MediaActionState {
  if (error instanceof MediaInUseError) {
    return {
      status: "error",
      message: translate(locale, "mediaActions.inUse"),
      // Endroits structurés traduits ici, dans la langue de la personne (T16b2).
      places: error.placesIn(locale).map((p) => p.charAt(0).toUpperCase() + p.slice(1)),
    };
  }
  if (error instanceof NotFoundError) return { status: "error", message: translate(locale, "mediaActions.notFound") };
  if (error instanceof ValidationError || error instanceof AccessDeniedError) {
    // Erreur avec code, ou message média connu → traduit ; sinon le message
    // de la garde dans la langue de la personne (jamais un faux « serveur des écrans »).
    if (!error.messageRef && knownMediaMessageKey(error.message)) {
      return { status: "error", message: localizeMediaMessage(locale, error.message) };
    }
    return { status: "error", message: localizedErrorMessage(locale, error) };
  }
  throw actionFailure(action, error);
}

/** Supprimer un média, ou réessayer après un échec de la suppression. */
export async function supprimerMedia(_prev: MediaActionState, formData: FormData): Promise<MediaActionState> {
  const { session, locale, sameSpace } = await spaceSession(formData);
  if (!sameSpace) return { status: "error", message: translate(locale, "error.otherTab") };
  try {
    await deleteMedia(session.ctx, mediaIdOf(formData));
  } catch (error) {
    return failure("Suppression d'un média", error, locale);
  }
  revalidatePath("/mediatheque");
  return { status: "ok", message: translate(locale, "mediaActions.deleteRequested") };
}

/** Réessayer l'envoi d'un média vers les écrans. */
export async function reessayerEnvoi(_prev: MediaActionState, formData: FormData): Promise<MediaActionState> {
  const { session, locale, sameSpace } = await spaceSession(formData);
  if (!sameSpace) return { status: "error", message: translate(locale, "error.otherTab") };
  try {
    await retryUpload(session.ctx, mediaIdOf(formData));
  } catch (error) {
    return failure("Nouvel envoi d'un média", error, locale);
  }
  revalidatePath("/mediatheque");
  return { status: "ok", message: translate(locale, "mediaActions.retryRequested") };
}
