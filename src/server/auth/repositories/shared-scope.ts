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
import { isRestricted, type Executor, type Scope } from "../context";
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
// non limité (franchisé, commerce seul, admin) : aucun changement pour eux.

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

export function campaignEditableCondition(tx: Executor, scope: Scope): SQL | undefined {
  if (!isRestricted(scope)) return undefined;
  return notInArray(
    campaigns.id,
    tx
      .select({ id: campaignScreens.campaignId })
      .from(campaignScreens)
      .where(notInArray(campaignScreens.screenId, ownScreenIds(tx, scope))),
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

/** Lien diffusion-écran « affiché » : encore visé, ou diffusion reprise partout (elle garde tous ses écrans). */
function displayedLink(tx: Executor): SQL {
  return or(
    isNull(expressBroadcastScreens.releasedAt),
    and(
      notExists(
        tx
          .select({ one: sql`1` })
          .from(keptLink)
          .where(and(eq(keptLink.broadcastId, expressBroadcastScreens.broadcastId), isNull(keptLink.releasedAt))),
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
      .where(and(displayedLink(tx), inArray(expressBroadcastScreens.screenId, ownScreenIds(tx, scope)))),
  );
}

export function broadcastEditableCondition(tx: Executor, scope: Scope): SQL | undefined {
  if (!isRestricted(scope)) return undefined;
  return notInArray(
    expressBroadcasts.id,
    tx
      .select({ id: expressBroadcastScreens.broadcastId })
      .from(expressBroadcastScreens)
      .where(and(displayedLink(tx), notInArray(expressBroadcastScreens.screenId, ownScreenIds(tx, scope)))),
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

/** Écrans (sans doublon) dans le périmètre d'un gérant, parmi `screenIds`. */
async function ownAmong(tx: Executor, scope: Scope, screenIds: readonly string[]): Promise<Set<string>> {
  if (screenIds.length === 0) return new Set();
  const rows = await tx
    .select({ id: screens.id })
    .from(screens)
    .where(and(inArray(screens.id, [...new Set(screenIds)]), screenScopeCondition(scope)));
  return new Set(rows.map((r) => r.id));
}

/** Écrans d'un gérant parmi `screenIds` (ordre conservé). Tous pour un autre compte. */
export async function keepOwnScreens(tx: Executor, scope: Scope, screenIds: readonly string[]): Promise<string[]> {
  if (!isRestricted(scope)) return [...screenIds];
  const own = await ownAmong(tx, scope, screenIds);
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

/** `SharedAccess` de campagnes déjà reconnues visibles (`ids`). */
export async function campaignAccess(tx: Executor, scope: Scope, ids: readonly string[]): Promise<Map<string, SharedAccess>> {
  if (!isRestricted(scope) || ids.length === 0) return accessFromLinks([], new Set(), ids);
  const links = await tx
    .select({ ownerId: campaignScreens.campaignId, screenId: campaignScreens.screenId })
    .from(campaignScreens)
    .where(inArray(campaignScreens.campaignId, [...ids]));
  return accessFromLinks(links, await ownAmong(tx, scope, links.map((l) => l.screenId)), ids);
}

/** Écrans « affichés » (voir `displayedLink`) de diffusions. */
async function displayedLinks(tx: Executor, ids: readonly string[]) {
  return tx
    .select({ ownerId: expressBroadcastScreens.broadcastId, screenId: expressBroadcastScreens.screenId })
    .from(expressBroadcastScreens)
    .where(and(inArray(expressBroadcastScreens.broadcastId, [...ids]), displayedLink(tx)));
}

/** `SharedAccess` de diffusions déjà reconnues visibles (`ids`). */
export async function broadcastAccess(tx: Executor, scope: Scope, ids: readonly string[]): Promise<Map<string, SharedAccess>> {
  if (!isRestricted(scope) || ids.length === 0) return accessFromLinks([], new Set(), ids);
  const links = await displayedLinks(tx, ids);
  return accessFromLinks(links, await ownAmong(tx, scope, links.map((l) => l.screenId)), ids);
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
  const unique = [...new Set(screenIds)];
  if (unique.length === 0) return;
  const rows = await tx
    .select({ id: screens.id, clientId: screens.clientId, restaurantId: screens.restaurantId })
    .from(screens)
    .where(inArray(screens.id, unique))
    .orderBy(asc(screens.id))
    .for("share");
  const allowed = new Set(scope.restaurantIds);
  const ok =
    rows.length === unique.length &&
    rows.every((r) => r.clientId === scope.clientId && r.restaurantId !== null && allowed.has(r.restaurantId));
  if (!ok) throw fail();
}

/** Nouveaux écrans choisis par un gérant hors de ses restaurants : « introuvable », comme un autre client. */
export const screenNotFound = () => new NotFoundError("écran");

/** Gérant : campagne (déjà verrouillée) entièrement dans ses restaurants, sinon refus lisible. */
export async function assertCampaignEditable(tx: Executor, scope: Scope, campaignId: string): Promise<void> {
  if (!isRestricted(scope)) return;
  const rows = await tx
    .select({ id: campaignScreens.screenId })
    .from(campaignScreens)
    .where(eq(campaignScreens.campaignId, campaignId));
  await lockScreensInScope(
    tx,
    scope,
    rows.map((r) => r.id),
    () => new AccessDeniedError({ key: "campaignError.sharedDenied" }),
  );
}

/** Gérant : diffusion (déjà verrouillée) entièrement dans ses restaurants, sinon refus lisible. */
export async function assertBroadcastEditable(tx: Executor, scope: Scope, broadcastId: string): Promise<void> {
  if (!isRestricted(scope)) return;
  const rows = await displayedLinks(tx, [broadcastId]);
  await lockScreensInScope(
    tx,
    scope,
    rows.map((r) => r.screenId),
    () => new AccessDeniedError({ key: "expressError.sharedDenied" }),
  );
}
