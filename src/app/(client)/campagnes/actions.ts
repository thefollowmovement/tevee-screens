"use server";
// Actions de la page « Campagnes » (T09c). Elles ne parlent jamais à Xibo :
// elles passent par le service des campagnes (`src/server/campaigns/service.ts`),
// qui écrit en base par la garde d'accès et crée la tâche de mise à jour des
// écrans (exécutée par le worker).
// - Session obligatoire ; admin hors espace → /admin.
// - Règle des actions faites dans un espace : refus si l'espace affiché
//   (`espaceClientId`) n'est plus celui de la session (autre onglet).
// - Les identifiants viennent du formulaire et sont vérifiés par la garde
//   (format, périmètre du client) : une campagne, un média ou un écran d'un
//   autre client est « introuvable ».
// - Un admin « dans l'espace » d'un client agit pour ce client ; le journal
//   d'audit (écrit par la garde) garde l'admin réel.
// - Réponses dans la langue de la personne connectée (T16b2) : refus par code
//   traduits ici, forme des résultats inchangée (texte).
import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { DEFAULT_LOCALE, translate, type Locale } from "@/i18n";
import { AccessDeniedError, localizedErrorMessage, NotFoundError, ValidationError, type AccessContext } from "@/server/auth";
import { getCurrentSession, isSameSpace } from "@/server/auth/next";
import { safeErrorLabel } from "@/server/auth/safe-log";
import {
  CampaignFormError,
  createCampaign,
  deleteCampaign,
  duplicateCampaign,
  getCampaign,
  pauseCampaign,
  resumeCampaign,
  updateCampaign,
  type CampaignFormInput,
} from "@/server/campaigns/service";
import { actionFailure } from "../../action-failure";
import type { CampaignActionState, CampaignFormState } from "./campaign-state";

/** Au-delà, la liste de designs ou d'écrans envoyée est refusée sans lecture. */
const MAX_CHOICES = 200;

async function spaceSession(formData: FormData) {
  const session = await getCurrentSession();
  if (!session) redirect("/connexion");
  if (!session.client) redirect("/admin");
  const locale: Locale = session.user.locale ?? DEFAULT_LOCALE;
  return { session, locale, sameSpace: isSameSpace(session, formData) };
}

function text(formData: FormData, name: string): string {
  const value = formData.get(name);
  return typeof value === "string" ? value : "";
}

function list(formData: FormData, name: string): string[] | null {
  const values = formData.getAll(name);
  if (values.length > MAX_CHOICES || values.some((v) => typeof v !== "string")) return null;
  return values as string[];
}

const error = (message: string): CampaignActionState => ({ status: "error", message });
const ok = (message: string): CampaignActionState => ({ status: "ok", message });

/** Erreurs prévues → message lisible dans la langue de la personne ; les autres : page d'erreur, sans donnée au journal (T83b). */
function failure(action: string, cause: unknown, locale: Locale): CampaignActionState {
  if (cause instanceof NotFoundError) return error(translate(locale, "campaignActions.notFound"));
  if (cause instanceof ValidationError || cause instanceof AccessDeniedError) return error(localizedErrorMessage(locale, cause));
  throw actionFailure(action, cause);
}

function revalidateCampaigns(): void {
  revalidatePath("/campagnes");
}

type ListAction = (ctx: AccessContext, id: string, locale: Locale) => Promise<unknown>;

async function runListAction(
  label: string,
  formData: FormData,
  action: ListAction,
  message: (result: unknown, locale: Locale) => string,
) {
  const { session, locale, sameSpace } = await spaceSession(formData);
  if (!sameSpace) return error(translate(locale, "error.otherTab"));
  try {
    const result = await action(session.ctx, text(formData, "campaignId"), locale);
    revalidateCampaigns();
    return ok(message(result, locale));
  } catch (cause) {
    return failure(label, cause, locale);
  }
}

/** Pause : la campagne reste, ses passages sont retirés des écrans. Recliquer relance la mise à jour. */
export async function mettreEnPause(_prev: CampaignActionState, formData: FormData): Promise<CampaignActionState> {
  return runListAction("Mise en pause d'une campagne", formData, (ctx, id) => pauseCampaign(ctx, id), (_, locale) => translate(locale, "campaignActions.paused"));
}

/** Reprise : les passages sont remis sur les écrans. Recliquer relance la mise à jour. */
export async function reprendre(_prev: CampaignActionState, formData: FormData): Promise<CampaignActionState> {
  return runListAction("Reprise d'une campagne", formData, (ctx, id) => resumeCampaign(ctx, id), (_, locale) => translate(locale, "campaignActions.resumed"));
}

/** Copie « Copie de … », en pause (rien sur les écrans tant qu'elle n'est pas reprise). */
export async function dupliquer(_prev: CampaignActionState, formData: FormData): Promise<CampaignActionState> {
  return runListAction(
    "Copie d'une campagne",
    formData,
    (ctx, id, locale) => duplicateCampaign(ctx, id, { locale }),
    (copy, locale) => translate(locale, "campaignActions.duplicated", { name: (copy as { name: string }).name }),
  );
}

/** Suppression (après confirmation) : retirée des écrans puis effacée. Recliquer relance. */
export async function supprimer(_prev: CampaignActionState, formData: FormData): Promise<CampaignActionState> {
  return runListAction(
    "Suppression d'une campagne",
    formData,
    (ctx, id) => deleteCampaign(ctx, id),
    (_, locale) => translate(locale, "campaignActions.deletionRequested"),
  );
}

function formInput(formData: FormData): CampaignFormInput | null {
  const mediaIds = list(formData, "mediaIds");
  const screenIds = list(formData, "screenIds");
  const weekdays = list(formData, "weekdays");
  if (!mediaIds || !screenIds || !weekdays) return null;
  const allDay = text(formData, "allDay") === "1";
  return {
    name: text(formData, "name"),
    mediaIds,
    screenIds,
    frequency: text(formData, "frequency"),
    weekdays: text(formData, "frequency") === "weekdays" ? weekdays : [],
    allDay,
    startTime: allDay ? null : text(formData, "startTime"),
    endTime: allDay ? null : text(formData, "endTime"),
    startDate: text(formData, "startDate"),
    endDate: text(formData, "endDate").trim() === "" ? null : text(formData, "endDate"),
    mode: text(formData, "mode"),
  };
}

const formError = (message: string, errors: CampaignFormState["errors"] = {}): CampaignFormState => ({
  status: "error",
  message,
  errors,
});

/**
 * Nouvelle campagne (sans `campaignId`) ou modification. Refus : un message
 * par champ (la saisie reste dans le formulaire). Réussite : retour à la liste,
 * qui montre la mise à jour des écrans.
 *
 * T26 : l'état « en pause » est lu en base (campagne renvoyée par
 * l'enregistrement), jamais cru depuis le formulaire. Campagne en pause →
 * bandeau « toujours en pause ». Bouton « Enregistrer et diffuser »
 * (`diffuser=1`) : après l'enregistrement réussi, reprise par le service
 * existant (même garde, mêmes règles, même tâche). Reprise refusée : on le dit
 * (modifications enregistrées, campagne toujours en pause) sans quitter le formulaire.
 */
export async function enregistrerCampagne(_prev: CampaignFormState, formData: FormData): Promise<CampaignFormState> {
  const { session, locale, sameSpace } = await spaceSession(formData);
  if (!sameSpace) return formError(translate(locale, "error.otherTab"));
  const input = formInput(formData);
  if (!input) return formError(translate(locale, "campaignActions.formBroken"));
  const campaignId = text(formData, "campaignId");
  const editing = campaignId !== "";
  let pausedAfterSave = false;
  try {
    if (editing) {
      // Campagne d'un autre client ou supprimée : « introuvable » avant tout le reste.
      await getCampaign(session.ctx, campaignId);
      const { campaign } = await updateCampaign(session.ctx, campaignId, input);
      pausedAfterSave = campaign.status === "paused";
    } else {
      await createCampaign(session.ctx, input);
    }
  } catch (cause) {
    if (cause instanceof CampaignFormError) {
      return formError(translate(locale, "campaignActions.formInvalid"), cause.localizedErrors(locale));
    }
    if (cause instanceof NotFoundError) {
      const campaignGone = editing && !(await getCampaign(session.ctx, campaignId).then(() => true, () => false));
      return formError(translate(locale, campaignGone ? "campaignActions.notFound" : "campaignActions.choiceNotFound"));
    }
    if (cause instanceof ValidationError || cause instanceof AccessDeniedError) {
      return formError(localizedErrorMessage(locale, cause));
    }
    throw actionFailure("Enregistrement d'une campagne", cause);
  }
  revalidateCampaigns();
  if (!editing) redirect("/campagnes?enregistree=creee");
  if (!pausedAfterSave) redirect("/campagnes?enregistree=modifiee");
  if (text(formData, "diffuser") !== "1") redirect("/campagnes?enregistree=modifiee-en-pause");
  try {
    await resumeCampaign(session.ctx, campaignId);
  } catch (cause) {
    const stillPaused = translate(locale, "campaignForm.savedButStillPaused");
    if (cause instanceof NotFoundError) {
      return formError(`${stillPaused} ${translate(locale, "campaignActions.notFound")}`);
    }
    if (cause instanceof ValidationError || cause instanceof AccessDeniedError) {
      return formError(`${stillPaused} ${localizedErrorMessage(locale, cause)}`);
    }
    // Panne imprévue : les modifications sont bien en base, on ne montre pas une page d'erreur.
    console.error(`Reprise d'une campagne après enregistrement impossible\u00a0: ${safeErrorLabel(cause)}.`);
    return formError(stillPaused);
  }
  redirect("/campagnes?enregistree=modifiee-diffusee");
}
