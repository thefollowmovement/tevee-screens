import "server-only";
import { and, asc, eq, inArray } from "drizzle-orm";
import { campaignState } from "@/server/campaigns/occurrences";
import { campaignScreens, campaignXiboEvents, campaigns } from "@/server/db/schema";
import type { Executor } from "../context";
import { ValidationError } from "../errors";

// T108a : un écran qui quitte son client, et ses campagnes. À appeler sous le
// verrou de la ligne de l'écran : une campagne qui ajoute ou modifie ses
// écrans les verrouille aussi (`lockScreensInScope`), donc aucun lien ne peut
// apparaître entre le contrôle et le changement de client.

/** Campagne de l'ancien client qui empêche encore l'écran de partir. */
export interface BlockingCampaign {
  id: string;
  name: string;
  clientId: string;
}

/**
 * Refus « l'écran fait encore partie de ces campagnes », qui les nomme. Ne
 * cite que des campagnes du client actuel de l'écran (jamais d'un autre).
 */
export class ScreenInCampaignsError extends ValidationError {
  /** Non énumérable, comme le code du message : l'erreur reste égale à un `ValidationError` de même texte. */
  declare readonly campaigns: readonly BlockingCampaign[];
  constructor(blocking: readonly BlockingCampaign[]) {
    super({ key: "admin.error.screenInCampaigns", params: { names: blocking.map((c) => c.name).join(", ") } });
    Object.defineProperty(this, "campaigns", { value: blocking, enumerable: false, writable: false });
  }
}

export interface CampaignLinksCheck {
  /** Un lien vers une campagne d'un AUTRE client (données incohérentes) : bloque, sans rien nommer ni modifier. */
  foreign: boolean;
  /** Campagnes du client actuel qui bloquent, triées par nom. */
  blocking: BlockingCampaign[];
  /** Campagnes du client actuel dont le lien vers l'écran sera retiré. */
  removable: string[];
}

/**
 * Règle unique (T108a). Une campagne du client actuel liée à l'écran :
 *   - terminée (règle de T28, heure de Paris, qu'elle soit active ou en pause)
 *     et pas en suppression : ne bloque pas, son lien est retiré. Ses
 *     passages encore enregistrés sont tous finis : sans effet sur l'écran ;
 *   - en cours de suppression : ne bloque que tant qu'un de ses passages est
 *     encore enregistré sur le groupe de cet écran (n'importe quel groupe si
 *     l'écran n'en a pas) ; la tâche de suppression les retire, puis le lien
 *     est retiré à son tour ;
 *   - sinon (en cours, à venir, en pause non terminée) : bloque.
 */
export async function checkCampaignLinks(
  tx: Executor,
  screen: { id: string; clientId: string | null; xiboDisplayGroupId: number | null },
  now: Date,
): Promise<CampaignLinksCheck> {
  const rows = await tx
    .select({ campaign: campaigns })
    .from(campaignScreens)
    .innerJoin(campaigns, eq(campaigns.id, campaignScreens.campaignId))
    .where(eq(campaignScreens.screenId, screen.id))
    .orderBy(asc(campaigns.name), asc(campaigns.id));
  const result: CampaignLinksCheck = { foreign: false, blocking: [], removable: [] };
  for (const { campaign } of rows) {
    if (campaign.clientId !== screen.clientId) {
      result.foreign = true;
      continue;
    }
    const blocks =
      campaign.deletingAt !== null
        ? await hasRecordedEventOnScreen(tx, campaign.id, screen.xiboDisplayGroupId)
        : campaignState(campaign, "active", now).kind !== "ended";
    if (blocks) result.blocking.push({ id: campaign.id, name: campaign.name, clientId: campaign.clientId });
    else result.removable.push(campaign.id);
  }
  return result;
}

async function hasRecordedEventOnScreen(tx: Executor, campaignId: string, groupId: number | null): Promise<boolean> {
  const [row] = await tx
    .select({ id: campaignXiboEvents.id })
    .from(campaignXiboEvents)
    .where(
      and(
        eq(campaignXiboEvents.campaignId, campaignId),
        groupId === null ? undefined : eq(campaignXiboEvents.displayGroupId, groupId),
      ),
    )
    .limit(1);
  return row !== undefined;
}

/** Retire les liens de l'écran vers ces campagnes (ses autres écrans gardent le leur). Renvoie le nombre retiré. */
export async function removeCampaignLinks(tx: Executor, screenId: string, campaignIds: string[]): Promise<number> {
  if (campaignIds.length === 0) return 0;
  const removed = await tx
    .delete(campaignScreens)
    .where(and(eq(campaignScreens.screenId, screenId), inArray(campaignScreens.campaignId, campaignIds)))
    .returning({ campaignId: campaignScreens.campaignId });
  return removed.length;
}
