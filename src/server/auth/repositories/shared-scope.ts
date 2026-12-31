import "server-only";
import { and, asc, eq, exists, inArray, isNull, notExists, notInArray, or, sql, type SQL } from "drizzle-orm";
import { alias, type AnyPgColumn } from "drizzle-orm/pg-core";
import {
  campaignScreens,
  campaigns,
  expressBroadcastScreens,
  expressBroadcasts,
  jobs,
  screens,
} from "@/server/db/schema";
import { isIdentifier, isRestricted, type Executor, type Scope } from "../context";
import { translate } from "@/i18n";
import { AccessDeniedError, NotFoundError } from "../errors";
import { screenScopeCondition } from "./screen-scope";

// Campagnes et diffusions express d'un compte gérant (T15c2), à part pour être
// utilisables par les dépôts des campagnes, des diffusions, des tâches, des
// alertes et des médias sans dépendance circulaire.
//
// « Ses écrans » = écrans de son client rattachés à un de ses restaurants
// (`screenScopeCondition`). Une campagne (une diffusion) est :
// - visible si elle vise au moins un de ses écrans ;
// - modifiable si TOUS ses écrans sont à lui.
// Pour une diffusion express, les écrans comptés sont ceux qu'elle vise
// encore ; une diffusion reprise partout garde les écrans où elle passait
// (même règle que l'affichage, `screensByBroadcast`). Une diffusion finie dont
// les derniers écrans ont quitté le client (liens supprimés, T53) n'est pas
// « reprise partout » : les écrans qu'on lui avait repris avant ne la rendent
// pas de nouveau visible ou arrêtable par un gérant.
// Toutes les fonctions renvoient `undefined` / ne font rien pour un compte
// non limité (franchisé, commerce seul, admin) : aucun changement pour eux,
// sauf `keepOwnScreens` et `lockScreensOwnedBy` (T150, tous les comptes).
//
// T150 : un lien vers l'écran d'un AUTRE client (données incohérentes) est
// ignoré partout ici : jamais compté comme « écran d'un autre restaurant »,
// jamais rendu, et il n'empêche pas de modifier ou d'arrêter. T196 : il ne
// compte pas non plus comme « encore visé » (`displayedLink`).

/** Refus (gérant) : campagne qui passe aussi sur les écrans d'autres restaurants. */
export const CAMPAIGN_SHARED_DENIED = translate("fr", "campaignError.sharedDenied");

/** Refus (gérant) : diffusion express qui passe aussi sur les écrans d'autres restaurants. */
export const EXPRESS_SHARED_DENIED = translate("fr", "expressError.sharedDenied");

/** Pour chaque campagne / diffusion visible : modifiable par ce compte, et nombre d'écrans d'autres restaurants (jamais leurs noms). */
export interface SharedAccess {
  editable: boolean;
  otherScreenCount: number;
}

/** Sous-requête : écrans du périmètre (gérant : de ses restaurants seulement). */
export function ownScreenIds(tx: Executor, scope: Scope) {
  return tx.select({ id: screens.id }).from(screens).where(screenScopeCondition(scope));
}

export function campaignVisibleCondition(tx: Executor, scope: Scope): SQL | undefined {
  if (!isRestricted(scope)) return undefined;
  return inArray(
    campaigns.id,
    tx
      .select({ id: campaignScreens.campaignId })
      .from(campaignScreens)
      .where(inArray(campaignScreens.screenId, ownScreenIds(tx, scope))),
  );
}

/** Sous-requête : écrans du client (T150 : un lien vers l'écran d'un autre client est ignoré). */
function clientScreenIds(tx: Executor, clientId: string) {
  return tx.select({ id: screens.id }).from(screens).where(eq(screens.clientId, clientId));
}

export function campaignEditableCondition(tx: Executor, scope: Scope): SQL | undefined {
  if (!isRestricted(scope)) return undefined;
  return notInArray(
    campaigns.id,
    tx
      .select({ id: campaignScreens.campaignId })
      .from(campaignScreens)
      .where(
        and(
          notInArray(campaignScreens.screenId, ownScreenIds(tx, scope)),
          inArray(campaignScreens.screenId, clientScreenIds(tx, scope.clientId)),
        ),
      ),
  );
}

const keptLink = alias(expressBroadcastScreens, "kept_link");
const linkOwner = alias(expressBroadcasts, "link_owner");

/**
 * La diffusion peut-elle encore afficher les écrans qu'on lui a repris (si plus
 * aucun autre ne lui reste) ? Non si elle est finie sans avoir été remplacée
 * partout : il lui restait alors au moins un écran, parti depuis (T53).
 */
export function showsReleasedScreens(b: { status: AnyPgColumn; cancelReason: AnyPgColumn }): SQL<boolean> {
  return sql<boolean>`(${b.status} IN ('pending', 'active') OR ${b.cancelReason} IS NOT DISTINCT FROM 'replaced')`;
}

/**
 * Lien diffusion-écran « affiché » : encore visé, ou diffusion reprise partout
 * (elle garde tous ses écrans). `clientId` : client de la diffusion (celui du
 * compte qui regarde). T196 : un lien vers l'écran d'un AUTRE client (données
 * incohérentes) ne compte pas comme « encore visé » : il ne cache plus une
 * diffusion reprise partout (même règle que les campagnes, T150).
 */
function displayedLink(tx: Executor, clientId: string): SQL {
  return or(
    isNull(expressBroadcastScreens.releasedAt),
    and(
      notExists(
        tx
          .select({ one: sql`1` })
          .from(keptLink)
          .where(
            and(
              eq(keptLink.broadcastId, expressBroadcastScreens.broadcastId),
              isNull(keptLink.releasedAt),
              inArray(keptLink.screenId, clientScreenIds(tx, clientId)),
            ),
          ),
      ),
      exists(
        tx
          .select({ one: sql`1` })
          .from(linkOwner)
          .where(and(eq(linkOwner.id, expressBroadcastScreens.broadcastId), showsReleasedScreens(linkOwner))),
      ),
    ),
  )!;
}

export function broadcastVisibleCondition(tx: Executor, scope: Scope): SQL | undefined {
  if (!isRestricted(scope)) return undefined;
  return inArray(
    expressBroadcasts.id,
    tx
      .select({ id: expressBroadcastScreens.broadcastId })
      .from(expressBroadcastScreens)
      .where(and(displayedLink(tx, scope.clientId), inArray(expressBroadcastScreens.screenId, ownScreenIds(tx, scope)))),
  );
}

export function broadcastEditableCondition(tx: Executor, scope: Scope): SQL | undefined {
  if (!isRestricted(scope)) return undefined;
  return notInArray(
    expressBroadcasts.id,
    tx
      .select({ id: expressBroadcastScreens.broadcastId })
      .from(expressBroadcastScreens)
      .where(
        and(
          displayedLink(tx, scope.clientId),
          notInArray(expressBroadcastScreens.screenId, ownScreenIds(tx, scope)),
          inArray(expressBroadcastScreens.screenId, clientScreenIds(tx, scope.clientId)),
        ),
      ),
  );
}

/**
 * Tâches `sync_campaign` / `sync_express` visibles par un gérant : celles
 * d'une campagne / diffusion qu'il voit. Undefined pour tout autre compte.
 */
export function restrictedSyncJobCondition(tx: Executor, scope: Scope): SQL | undefined {
  if (!isRestricted(scope)) return undefined;
  const visibleCampaigns = tx
    .select({ id: campaigns.id })
    .from(campaigns)
    .where(and(eq(campaigns.clientId, scope.clientId), campaignVisibleCondition(tx, scope)));
  const visibleBroadcasts = tx
    .select({ id: expressBroadcasts.id })
    .from(expressBroadcasts)
    .where(and(eq(expressBroadcasts.clientId, scope.clientId), broadcastVisibleCondition(tx, scope)));
  return or(
    and(eq(jobs.type, "sync_campaign"), inArray(sql`(${jobs.payload} ->> 'campaignId')`, visibleCampaigns)),
    and(eq(jobs.type, "sync_express"), inArray(sql`(${jobs.payload} ->> 'broadcastId')`, visibleBroadcasts)),
  )!;
}

/** Écrans (sans doublon) du client `ownerId` et du périmètre (gérant : de ses restaurants), parmi `screenIds`. */
async function ownAmong(tx: Executor, scope: Scope, ownerId: string, screenIds: readonly string[]): Promise<Set<string>> {
  if (screenIds.length === 0) return new Set();
  const rows = await tx
    .select({ id: screens.id })
    .from(screens)
    .where(and(inArray(screens.id, [...new Set(screenIds)]), eq(screens.clientId, ownerId), screenScopeCondition(scope)));
  return new Set(rows.map((r) => r.id));
}

/**
 * Écrans parmi `screenIds` (ordre conservé) qui sont au client `ownerId` (le
 * client de la campagne ou de la diffusion) et, pour un gérant, dans ses
 * restaurants. Tous les comptes (T150) : l'écran d'un autre client lié par
 * erreur n'est jamais rendu, même à l'équipe Tevee.
 */
export async function keepOwnScreens(
  tx: Executor,
  scope: Scope,
  ownerId: string,
  screenIds: readonly string[],
): Promise<string[]> {
  const own = await ownAmong(tx, scope, ownerId, screenIds);
  return screenIds.filter((id) => own.has(id));
}

function accessFromLinks(links: readonly { ownerId: string; screenId: string }[], own: Set<string>, ids: readonly string[]) {
  const result = new Map<string, SharedAccess>();
  for (const id of ids) result.set(id, { editable: true, otherScreenCount: 0 });
  for (const link of links) {
    const entry = result.get(link.ownerId);
    if (!entry || own.has(link.screenId)) continue;
    entry.editable = false;
    entry.otherScreenCount++;
  }
  return result;
}

/** `SharedAccess` de campagnes déjà reconnues visibles (`ids`). Liens vers l'écran d'un autre client ignorés (T150). */
export async function campaignAccess(tx: Executor, scope: Scope, ids: readonly string[]): Promise<Map<string, SharedAccess>> {
  if (!isRestricted(scope) || ids.length === 0) return accessFromLinks([], new Set(), ids);
  const links = await tx
    .select({ ownerId: campaignScreens.campaignId, screenId: campaignScreens.screenId })
    .from(campaignScreens)
    .where(
      and(inArray(campaignScreens.campaignId, [...ids]), inArray(campaignScreens.screenId, clientScreenIds(tx, scope.clientId))),
    );
  return accessFromLinks(links, await ownAmong(tx, scope, scope.clientId, links.map((l) => l.screenId)), ids);
}

/**
 * Écrans « affichés » (voir `displayedLink`) de diffusions du client
 * `clientId` ; `onlyClientScreens` : seulement les écrans de ce client (T150).
 */
async function displayedLinks(tx: Executor, ids: readonly string[], clientId: string, onlyClientScreens: boolean) {
  return tx
    .select({ ownerId: expressBroadcastScreens.broadcastId, screenId: expressBroadcastScreens.screenId })
    .from(expressBroadcastScreens)
    .where(
      and(
        inArray(expressBroadcastScreens.broadcastId, [...ids]),
        displayedLink(tx, clientId),
        onlyClientScreens ? inArray(expressBroadcastScreens.screenId, clientScreenIds(tx, clientId)) : undefined,
      ),
    );
}

/** `SharedAccess` de diffusions déjà reconnues visibles (`ids`). Liens vers l'écran d'un autre client ignorés (T150). */
export async function broadcastAccess(tx: Executor, scope: Scope, ids: readonly string[]): Promise<Map<string, SharedAccess>> {
  if (!isRestricted(scope) || ids.length === 0) return accessFromLinks([], new Set(), ids);
  const links = await displayedLinks(tx, ids, scope.clientId, true);
  return accessFromLinks(links, await ownAmong(tx, scope, scope.clientId, links.map((l) => l.screenId)), ids);
}

/**
 * Verrouille en partage (`FOR SHARE`, ordre fixe des identifiants) les écrans
 * donnés et relit leur client SOUS ce verrou. L'admin qui retire ou donne un
 * écran verrouille sa ligne (`FOR UPDATE`, `assignInTx`) : il attend la fin de
 * la transaction qui écrit, ou elle attend la sienne et voit alors le nouveau
 * client. Renvoie les lignes trouvées (identifiant → client et restaurant).
 * `ofClient` (T196) : écrans verrouillés en plus dans la même requête, mais
 * seulement s'ils sont au client `clientId` (jamais un verrou sur l'écran d'un
 * autre client : on n'attend jamais sa transaction, ni lui la nôtre).
 */
async function lockScreens(
  tx: Executor,
  screenIds: readonly string[],
  ofClient: { clientId: string; screenIds: readonly string[] } = { clientId: "", screenIds: [] },
) {
  const unique = [...new Set(screenIds)];
  const extra = [...new Set(ofClient.screenIds)].filter((id) => !unique.includes(id));
  if (unique.length === 0 && extra.length === 0) return new Map<string, { clientId: string | null; restaurantId: string | null }>();
  const rows = await tx
    .select({ id: screens.id, clientId: screens.clientId, restaurantId: screens.restaurantId })
    .from(screens)
    .where(
      or(
        unique.length > 0 ? inArray(screens.id, unique) : undefined,
        extra.length > 0 ? and(inArray(screens.id, extra), eq(screens.clientId, ofClient.clientId)) : undefined,
      ),
    )
    .orderBy(asc(screens.id))
    .for("share");
  return new Map(rows.map((r) => [r.id, { clientId: r.clientId, restaurantId: r.restaurantId }]));
}

/** L'écran verrouillé est-il au client `ownerId` et, pour un gérant, dans ses restaurants ? */
function ownedInScope(row: { clientId: string | null; restaurantId: string | null } | undefined, scope: Scope, ownerId: string): boolean {
  if (!row || row.clientId !== ownerId) return false;
  if (!isRestricted(scope)) return true;
  return row.restaurantId !== null && scope.restaurantIds.includes(row.restaurantId);
}

/**
 * Tous les comptes (T150) : verrouille les écrans donnés (voir `lockScreens`)
 * et vérifie, sous ce verrou, qu'ils sont tous au client `ownerId` et, pour un
 * gérant, dans ses restaurants ; sinon `fail()`. Aucun lien ne peut donc viser
 * un écran parti chez un autre client avant la fin de la transaction.
 */
export async function lockScreensOwnedBy(
  tx: Executor,
  scope: Scope,
  ownerId: string,
  screenIds: readonly string[],
  fail: () => Error,
): Promise<void> {
  const rows = await lockScreens(tx, screenIds);
  if (!screenIds.every((id) => ownedInScope(rows.get(id), scope, ownerId))) throw fail();
}

/** Même verrou ; renvoie seulement les écrans encore au client (et au gérant) sous ce verrou, ordre conservé. */
export async function lockOwnScreens(tx: Executor, scope: Scope, ownerId: string, screenIds: readonly string[]): Promise<string[]> {
  const rows = await lockScreens(tx, screenIds);
  return screenIds.filter((id) => ownedInScope(rows.get(id), scope, ownerId));
}

/**
 * Gérant : verrouille (en partage, ordre fixe) les écrans donnés et vérifie
 * qu'ils sont tous dans ses restaurants, sinon `fail()`. Le verrou empêche
 * qu'un écran soit déplacé vers un autre restaurant avant la fin de la
 * transaction qui écrit ; un déplacement déjà fait est vu ici.
 */
export async function lockScreensInScope(
  tx: Executor,
  scope: Scope,
  screenIds: readonly string[],
  fail: () => Error,
): Promise<void> {
  if (!isRestricted(scope)) return;
  await lockScreensOwnedBy(tx, scope, scope.clientId, screenIds, fail);
}

/** Nouveaux écrans choisis par un gérant hors de ses restaurants : « introuvable », comme un autre client. */
export const screenNotFound = () => new NotFoundError("écran");

/**
 * Gérant : écrans déjà liés (verrouillés en partage) tous dans ses
 * restaurants, sinon `fail()`. Un écran d'un autre client lié par erreur, ou
 * parti chez un autre client avant le verrou, est ignoré (T150) : il n'est pas
 * « d'un autre restaurant », et la modification retire son lien.
 *
 * T196 : `alsoLock` (les nouveaux écrans d'une modification) est verrouillé
 * dans la MÊME requête, triée : tous les écrans de la transaction sont pris
 * dans l'ordre croissant des identifiants, comme le lancement d'une diffusion
 * express (`FOR UPDATE` trié) : jamais d'interblocage entre les deux. Parmi
 * eux, seulement ceux du client du gérant : l'écran d'un autre client n'est
 * jamais verrouillé (aucune attente qui trahirait qu'il existe) ; un écran qui
 * part chez un autre client au même moment est attendu, relu et écarté. Ils
 * sont seulement verrouillés ici ; leur contrôle reste fait ensuite, sous ce
 * même verrou (`lockScreensOwnedBy`, qui le reprend sans attendre).
 */
async function assertLinkedScreensInScope(
  tx: Executor,
  scope: Scope,
  screenIds: readonly string[],
  fail: () => Error,
  alsoLock: readonly string[] = [],
): Promise<void> {
  if (!isRestricted(scope)) return;
  // Identifiant mal formé : jamais envoyé à la base ici, il est refusé plus loin (« introuvable »).
  const rows = await lockScreens(tx, screenIds, {
    clientId: scope.clientId,
    screenIds: alsoLock.filter((id) => isIdentifier(id)),
  });
  for (const id of new Set(screenIds)) {
    const row = rows.get(id);
    if (!row) throw fail();
    if (row.clientId === scope.clientId && !ownedInScope(row, scope, scope.clientId)) throw fail();
  }
}

/**
 * Gérant : campagne (déjà verrouillée) entièrement dans ses restaurants, sinon
 * refus lisible. `newScreenIds` : écrans que la modification va lier,
 * verrouillés avec les écrans déjà liés en une seule fois (T196).
 */
export async function assertCampaignEditable(
  tx: Executor,
  scope: Scope,
  campaignId: string,
  newScreenIds: readonly string[] = [],
): Promise<void> {
  if (!isRestricted(scope)) return;
  const rows = await tx
    .select({ id: campaignScreens.screenId })
    .from(campaignScreens)
    .where(eq(campaignScreens.campaignId, campaignId));
  await assertLinkedScreensInScope(
    tx,
    scope,
    rows.map((r) => r.id),
    () => new AccessDeniedError({ key: "campaignError.sharedDenied" }),
    newScreenIds,
  );
}

/** Gérant : diffusion (déjà verrouillée) entièrement dans ses restaurants, sinon refus lisible. */
export async function assertBroadcastEditable(tx: Executor, scope: Scope, broadcastId: string): Promise<void> {
  if (!isRestricted(scope)) return;
  const rows = await displayedLinks(tx, [broadcastId], scope.clientId, false);
  await assertLinkedScreensInScope(
    tx,
    scope,
    rows.map((r) => r.screenId),
    () => new AccessDeniedError({ key: "expressError.sharedDenied" }),
  );
}
