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
import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { AccessDeniedError, NotFoundError, ValidationError, type AccessContext } from "@/server/auth";
import { getCurrentSession, isSameSpace, OTHER_TAB_ERROR } from "@/server/auth/next";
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
import {
  CAMPAIGN_NOT_FOUND,
  CHOICE_NOT_FOUND,
  DELETION_REQUESTED,
  DUPLICATED,
  FORM_INVALID,
  PAUSED,
  RESUMED,
  type CampaignActionState,
  type CampaignFormState,
} from "./campaign-state";

/** Au-delà, la liste de designs ou d'écrans envoyée est refusée sans lecture. */
const MAX_CHOICES = 200;

async function spaceSession(formData: FormData) {
  const session = await getCurrentSession();
  if (!session) redirect("/connexion");
  if (!session.client) redirect("/admin");
  return { session, sameSpace: isSameSpace(session, formData) };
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

/** Erreurs prévues → message lisible ; les autres remontent (page d'erreur). */
function failure(cause: unknown): CampaignActionState {
  if (cause instanceof NotFoundError) return error(CAMPAIGN_NOT_FOUND);
  if (cause instanceof ValidationError || cause instanceof AccessDeniedError) return error(cause.message);
  throw cause;
}

function revalidateCampaigns(): void {
  revalidatePath("/campagnes");
}

type ListAction = (ctx: AccessContext, id: string) => Promise<unknown>;

async function runListAction(formData: FormData, action: ListAction, message: (result: unknown) => string) {
  const { session, sameSpace } = await spaceSession(formData);
  if (!sameSpace) return error(OTHER_TAB_ERROR);
  try {
    const result = await action(session.ctx, text(formData, "campaignId"));
    revalidateCampaigns();
    return ok(message(result));
  } catch (cause) {
    return failure(cause);
  }
}

/** Pause : la campagne reste, ses passages sont retirés des écrans. Recliquer relance la mise à jour. */
export async function mettreEnPause(_prev: CampaignActionState, formData: FormData): Promise<CampaignActionState> {
  return runListAction(formData, (ctx, id) => pauseCampaign(ctx, id), () => PAUSED);
}

/** Reprise : les passages sont remis sur les écrans. Recliquer relance la mise à jour. */
export async function reprendre(_prev: CampaignActionState, formData: FormData): Promise<CampaignActionState> {
  return runListAction(formData, (ctx, id) => resumeCampaign(ctx, id), () => RESUMED);
}

/** Copie « Copie de … », en pause (rien sur les écrans tant qu'elle n'est pas reprise). */
export async function dupliquer(_prev: CampaignActionState, formData: FormData): Promise<CampaignActionState> {
  return runListAction(
    formData,
    (ctx, id) => duplicateCampaign(ctx, id),
    (copy) => DUPLICATED((copy as { name: string }).name),
  );
}

/** Suppression (après confirmation) : retirée des écrans puis effacée. Recliquer relance. */
export async function supprimer(_prev: CampaignActionState, formData: FormData): Promise<CampaignActionState> {
  return runListAction(formData, (ctx, id) => deleteCampaign(ctx, id), () => DELETION_REQUESTED);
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
 */
export async function enregistrerCampagne(_prev: CampaignFormState, formData: FormData): Promise<CampaignFormState> {
  const { session, sameSpace } = await spaceSession(formData);
  if (!sameSpace) return formError(OTHER_TAB_ERROR);
  const input = formInput(formData);
  if (!input) return formError("Le formulaire n'est pas valide : rechargez la page puis recommencez.");
  const campaignId = text(formData, "campaignId");
  const editing = campaignId !== "";
  try {
    if (editing) {
      // Campagne d'un autre client ou supprimée : « introuvable » avant tout le reste.
      await getCampaign(session.ctx, campaignId);
      await updateCampaign(session.ctx, campaignId, input);
    } else {
      await createCampaign(session.ctx, input);
    }
  } catch (cause) {
    if (cause instanceof CampaignFormError) return formError(FORM_INVALID, cause.errors);
    if (cause instanceof NotFoundError) {
      const campaignGone = editing && !(await getCampaign(session.ctx, campaignId).then(() => true, () => false));
      return formError(campaignGone ? CAMPAIGN_NOT_FOUND : CHOICE_NOT_FOUND);
    }
    if (cause instanceof ValidationError || cause instanceof AccessDeniedError) return formError(cause.message);
    throw cause;
  }
  revalidateCampaigns();
  redirect(`/campagnes?enregistree=${editing ? "modifiee" : "creee"}`);
}
