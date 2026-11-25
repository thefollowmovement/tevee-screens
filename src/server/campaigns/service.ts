// Service des campagnes (T09b), appelé par l'interface (T09c).
//
// Tout passe par la garde (`src/server/auth/`) : un client ne voit et ne
// modifie que ses campagnes, et n'y met que ses médias et ses écrans (sinon
// « introuvable », sans révéler l'existence). Chaque action qui touche Xibo
// crée sa tâche `sync_campaign` dans la même transaction que la modification ;
// le worker (src/worker/jobs/campaign.ts) fait ensuite converger Xibo vers la
// base. Une copie est créée en pause : aucun effet dans Xibo.
import "server-only";
import {
  getDataAccess,
  ValidationError,
  type AccessContext,
  type Campaign,
  type DataAccess,
  type Job,
} from "@/server/auth";
import { validateCampaignRule, type CampaignRuleErrors, type CampaignRuleInput } from "./validate";

export interface CampaignFormInput extends CampaignRuleInput {
  mediaIds: readonly string[];
  screenIds: readonly string[];
  /** Admin global seulement : client de la nouvelle campagne. */
  clientId?: string;
}

/** Saisie refusée : un message par champ, à afficher sous chaque champ du formulaire. */
export class CampaignFormError extends ValidationError {
  override name = "CampaignFormError";
  constructor(readonly errors: CampaignRuleErrors) {
    super(Object.values(errors)[0] ?? "La campagne n'est pas valide.");
  }
}

export interface ServiceOptions {
  data?: DataAccess;
  now?: Date;
}

function validated(input: CampaignFormInput, now: Date, creating: boolean) {
  if (!Array.isArray(input.mediaIds) || !Array.isArray(input.screenIds)) {
    throw new ValidationError("La campagne n'est pas valide.");
  }
  const result = validateCampaignRule(input, now, { creating });
  if (!result.ok) throw new CampaignFormError(result.errors);
  return { rule: { ...result.rule, weekdays: [...result.rule.weekdays] }, mediaIds: input.mediaIds, screenIds: input.screenIds };
}

export function listCampaigns(ctx: AccessContext, options: ServiceOptions = {}): Promise<Campaign[]> {
  return (options.data ?? getDataAccess()).campaigns.list(ctx);
}

export function getCampaign(ctx: AccessContext, id: string, options: ServiceOptions = {}): Promise<Campaign> {
  return (options.data ?? getDataAccess()).campaigns.get(ctx, id);
}

/** Nouvelle campagne (active) + tâche qui la met en place dans Xibo. */
export async function createCampaign(
  ctx: AccessContext,
  input: CampaignFormInput,
  options: ServiceOptions = {},
): Promise<{ campaign: Campaign; job: Job }> {
  const data = options.data ?? getDataAccess();
  const save = validated(input, options.now ?? new Date(), true);
  return data.campaigns.createWithSyncJob(ctx, { ...save, clientId: input.clientId });
}

/** Modification (règle, médias, écrans) + tâche qui met à jour les événements existants. */
export async function updateCampaign(
  ctx: AccessContext,
  id: string,
  input: CampaignFormInput,
  options: ServiceOptions = {},
): Promise<{ campaign: Campaign; job: Job }> {
  const data = options.data ?? getDataAccess();
  const save = validated(input, options.now ?? new Date(), false);
  return data.campaigns.updateWithSyncJob(ctx, id, save);
}

/** Pause : la campagne reste en base, ses passages sont retirés des écrans. */
export function pauseCampaign(
  ctx: AccessContext,
  id: string,
  options: ServiceOptions = {},
): Promise<{ campaign: Campaign; job: Job | null }> {
  return (options.data ?? getDataAccess()).campaigns.setStatusWithSyncJob(ctx, id, "paused");
}

/** Reprise : les passages sont remis sur les écrans. */
export function resumeCampaign(
  ctx: AccessContext,
  id: string,
  options: ServiceOptions = {},
): Promise<{ campaign: Campaign; job: Job | null }> {
  return (options.data ?? getDataAccess()).campaigns.setStatusWithSyncJob(ctx, id, "active");
}

/** Copie « Copie de … », en pause. */
export function duplicateCampaign(ctx: AccessContext, id: string, options: ServiceOptions = {}): Promise<Campaign> {
  return (options.data ?? getDataAccess()).campaigns.duplicate(ctx, id);
}

/** Suppression : marquée « en cours de suppression », la tâche retire tout de Xibo puis efface la ligne. */
export function deleteCampaign(
  ctx: AccessContext,
  id: string,
  options: ServiceOptions = {},
): Promise<{ campaign: Campaign; job: Job }> {
  return (options.data ?? getDataAccess()).campaigns.requestDeletion(ctx, id);
}
