import "server-only";
import { and, asc, eq, inArray } from "drizzle-orm";
import { campaignState } from "@/server/campaigns/occurrences";
import { campaignScreens, campaignXiboEvents, campaigns, clients } from "@/server/db/schema";
import type { Executor } from "../context";
import { ValidationError } from "../errors";

// T108a : un écran qui quitte son client, et ses campagnes. À appeler sous le
// verrou de la ligne de l'écran (`FOR UPDATE`). Depuis T150, une campagne qui
// est créée, copiée ou dont on change les écrans les verrouille en partage et
// relit leur client sous ce verrou, pour tous les comptes
// (`lockScreensOwnedBy`, `lockOwnScreens`) : aucun lien vers l'écran ne peut
// apparaître entre le contrôle et le changement de client.
//
// T150 : un lien vers une campagne d'un AUTRE client que celui de l'écran
// (données incohérentes, laissées par la course d'avant T150 ou posées à la
// main) est sans effet : la garde ne rend jamais cet écran pour cette
// campagne, le worker ne l'a donc jamais visé. Son lien est retiré quand
// l'écran quitte son client ou est supprimé, sans nommer la campagne. Seule
// exception : un passage de cette campagne encore enregistré sur le groupe de
// l'écran (quelque chose existe peut-être dans Xibo) : refus, rien n'est
// modifié. Depuis T197, ce refus nomme ces campagnes, avec le nom de leur
// client et un lien vers sa fiche : il n'est montré qu'à l'équipe Tevee
// (seul l'admin global retire ou supprime un écran, `requireGlobalAdmin`).

/** Campagne de l'ancien client qui empêche encore l'écran de partir. */
export interface BlockingCampaign {
  id: string;
  name: string;
  clientId: string;
}

/** T197 : campagne d'un AUTRE client que celui de l'écran, avec un passage encore enregistré sur son groupe. */
export interface OtherClientCampaign extends BlockingCampaign {
  /** Nom du client de la campagne (refus montré seulement à l'équipe Tevee). */
  clientName: string;
}

/**
 * Textes du refus (dictionnaire de l'équipe Tevee). Écrits ici plutôt que
 * typés par `AdminKey` : ce fichier n'est pas dans la liste des fichiers qui
 * ont le droit d'importer `@/i18n/admin`, même pour un type
 * (`src/i18n/admin/dictionaries.t16c1.test.ts`). Une clé mal écrite ne
 * compile pas pour autant (le message attend une `AdminKey`).
 */
type RefusalKey =
  | "admin.error.screenInCampaigns"
  | "admin.error.screenInOtherClientCampaigns"
  | "admin.error.screenInCampaignsAndOtherClients"
  | "admin.error.screenDeleteOtherClientCampaigns";

/** Texte du refus selon les campagnes qui retiennent l'écran (T108a, T197). */
function refusalKey(blocking: number, otherClients: number, screenHasClient: boolean): RefusalKey {
  if (otherClients === 0) return "admin.error.screenInCampaigns";
  // Écran sans client (suppression, ou attribution d'un écran libre) : texte neutre, « d'un client ».
  if (!screenHasClient) return "admin.error.screenDeleteOtherClientCampaigns";
  return blocking === 0 ? "admin.error.screenInOtherClientCampaigns" : "admin.error.screenInCampaignsAndOtherClients";
}

/**
 * Refus « l'écran fait encore partie de ces campagnes », qui les nomme :
 * campagnes du client actuel de l'écran (`campaigns`, T108a) et, depuis T197,
 * campagnes d'un autre client avec un passage encore enregistré sur le groupe
 * de l'écran (`otherClientCampaigns`, avec le nom de leur client). Ce refus
 * n'est montré qu'à l'équipe Tevee : seul l'admin global retire ou supprime
 * un écran.
 */
export class ScreenInCampaignsError extends ValidationError {
  /** Non énumérable, comme le code du message : l'erreur reste égale à un `ValidationError` de même texte. */
  declare readonly campaigns: readonly BlockingCampaign[];
  /** T197 : campagnes d'un autre client qui retiennent l'écran (non énumérable aussi). */
  declare readonly otherClientCampaigns: readonly OtherClientCampaign[];
  constructor(
    blocking: readonly BlockingCampaign[],
    otherClients: readonly OtherClientCampaign[] = [],
    /** Faux pour un écran sans client : le refus ne parle pas d'« un autre client que le sien ». */
    screenHasClient = true,
  ) {
    super({
      key: refusalKey(blocking.length, otherClients.length, screenHasClient),
      params: {
        names: blocking.map((c) => c.name).join(", "),
        others: otherClients.map((c) => `${c.name} (${c.clientName})`).join(", "),
      },
    });
    Object.defineProperty(this, "campaigns", { value: blocking, enumerable: false, writable: false });
    Object.defineProperty(this, "otherClientCampaigns", { value: otherClients, enumerable: false, writable: false });
  }
}

export interface CampaignLinksCheck {
  /** Campagnes d'un AUTRE client avec un passage encore enregistré sur le groupe de l'écran : bloquent, sans rien modifier ; nommées avec leur client (T197), triées par nom. */
  foreign: OtherClientCampaign[];
  /** T150 : campagnes d'un autre client liées par erreur, sans passage enregistré ici : leur lien sera retiré (jamais nommées). */
  foreignRemovable: string[];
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
    .select({ campaign: campaigns, clientName: clients.name })
    .from(campaignScreens)
    .innerJoin(campaigns, eq(campaigns.id, campaignScreens.campaignId))
    .innerJoin(clients, eq(clients.id, campaigns.clientId))
    .where(eq(campaignScreens.screenId, screen.id))
    .orderBy(asc(campaigns.name), asc(campaigns.id));
  const result: CampaignLinksCheck = { foreign: [], foreignRemovable: [], blocking: [], removable: [] };
  for (const { campaign, clientName } of rows) {
    if (campaign.clientId !== screen.clientId) {
      // Écran sans groupe : aucun passage ne peut y être enregistré.
      const recorded = screen.xiboDisplayGroupId !== null && (await hasRecordedEventOnScreen(tx, campaign.id, screen.xiboDisplayGroupId));
      if (recorded) result.foreign.push({ id: campaign.id, name: campaign.name, clientId: campaign.clientId, clientName });
      else result.foreignRemovable.push(campaign.id);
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
