import "server-only";
import { and, asc, count, eq, ne, sql } from "drizzle-orm";
import { translate } from "@/i18n";
import { translateAdmin } from "@/i18n/admin";
import { isWallTime } from "@/server/campaigns/calendar";
import type { Database } from "@/server/db";
import { clients, restaurants, screens } from "@/server/db/schema";
import { writeAudit } from "../audit";
import {
  assertIdentifier,
  firstOrNotFound,
  requireGlobalAdmin,
  resolveScope,
  restaurantCondition,
  scopeCondition,
  type AccessContext,
  type Executor,
} from "../context";
import { hasForbiddenCharacters } from "@/server/text";
import { NotFoundError, ValidationError } from "../errors";

export type Restaurant = typeof restaurants.$inferSelect;
/** Un restaurant tel que listé : avec le nombre de ses écrans. */
export type RestaurantWithScreenCount = Restaurant & { screenCount: number };

/** Longueur maximale du nom d'un restaurant. */
export const RESTAURANT_NAME_MAX_LENGTH = 100;
/** Message quand le client a déjà un restaurant de ce nom (casse et espaces ignorés). */
export const RESTAURANT_NAME_TAKEN = translate("fr", "error.restaurant.nameTaken");
/** Message quand l'heure de fermeture n'est pas au format attendu. */
export const CLOSING_TIME_INVALID = translate("fr", "error.restaurant.closingTimeInvalid");
/** Message quand la case « Ouvert 24 h/24 » reçoit autre chose qu'oui/non (T15d). */
export const OPEN_ALL_DAY_INVALID = translate("fr", "error.restaurant.openAllDayInvalid");
/** Message quand le client a plusieurs restaurants et qu'aucun n'est choisi. */
export const RESTAURANT_REQUIRED = translateAdmin("fr", "admin.error.chooseRestaurant");

/** Nom saisi : espaces retirés, 1 à 100 caractères, sans caractère de contrôle. */
export function cleanRestaurantName(name: unknown): string {
  const cleaned = typeof name === "string" ? name.trim() : "";
  if (cleaned === "" || cleaned.length > RESTAURANT_NAME_MAX_LENGTH) {
    throw new ValidationError({ key: "error.restaurant.nameLength", params: { max: RESTAURANT_NAME_MAX_LENGTH } });
  }
  if (hasForbiddenCharacters(cleaned)) {
    throw new ValidationError({ key: "error.restaurant.nameInvalidCharacters" });
  }
  return cleaned;
}

/** Heure de fermeture : « HH:MM » de 00:00 à 23:59, ou `null` pour l'effacer. */
export function cleanClosingTime(value: unknown): string | null {
  if (value === null) return null;
  const text = typeof value === "string" ? value.trim() : "";
  if (!isWallTime(text)) throw new ValidationError({ key: "error.restaurant.closingTimeInvalid" });
  return text;
}

/** Violation d'unicité PostgreSQL (code 23505), éventuellement enveloppée par Drizzle. */
function isUniqueViolation(error: unknown): boolean {
  for (let e: unknown = error, depth = 0; e && depth < 4; e = (e as { cause?: unknown }).cause, depth++) {
    if ((e as { code?: unknown }).code === "23505") return true;
  }
  return false;
}

/** Refuse un nom déjà pris chez ce client (casse et espaces ignorés), sauf par `exceptId`. */
async function assertNameFree(tx: Executor, clientId: string, name: string, exceptId?: string): Promise<void> {
  const [taken] = await tx
    .select({ id: restaurants.id })
    .from(restaurants)
    .where(
      and(
        eq(restaurants.clientId, clientId),
        sql`lower(btrim(${restaurants.name})) = lower(btrim(${name}))`,
        exceptId ? ne(restaurants.id, exceptId) : undefined,
      ),
    )
    .limit(1);
  if (taken) throw new ValidationError({ key: "error.restaurant.nameTaken" });
}

/**
 * Condition « ce restaurant, dans le périmètre du contexte » (client + restaurants
 * confiés au gérant). Utilisée par la relecture verrouillée ET par le WHERE des
 * UPDATE (règle T03 ; T36) : un UPDATE hors périmètre ne touche aucune ligne.
 */
function visibleRestaurantWhere(ctx: AccessContext, id: string) {
  const scope = resolveScope(ctx);
  assertIdentifier(id, "restaurant");
  return and(eq(restaurants.id, id), scopeCondition(scope, restaurants.clientId), restaurantCondition(scope, restaurants.id));
}

/** Restaurant visible dans le périmètre du contexte (ligne verrouillée), sinon NotFoundError. */
async function lockVisibleRestaurant(tx: Executor, ctx: AccessContext, id: string): Promise<Restaurant> {
  const [row] = await tx
    .select()
    .from(restaurants)
    .where(visibleRestaurantWhere(ctx, id))
    .for("update");
  if (!row) throw new NotFoundError("restaurant");
  return row;
}

/**
 * Crée un restaurant pour `clientId` dans une transaction en cours (nom déjà
 * nettoyé). Utilisé par `restaurants.create` et par la création d'un client
 * (restaurant par défaut : `audit: false`, il est noté dans la ligne
 * « client.create » — une écriture = une ligne de journal). Les droits sont
 * vérifiés par l'appelant.
 */
export async function insertRestaurant(
  tx: Executor,
  ctx: AccessContext,
  clientId: string,
  name: string,
  options: { audit: boolean } = { audit: true },
): Promise<Restaurant> {
  await assertNameFree(tx, clientId, name);
  const [row] = await tx.insert(restaurants).values({ clientId, name }).returning();
  if (!options.audit) return row!;
  await writeAudit(tx, ctx, {
    action: "restaurant.create",
    targetType: "restaurant",
    targetId: row!.id,
    clientId,
    details: { name },
  });
  return row!;
}

/**
 * Restaurant d'un écran attribué à `clientId` (dans une transaction en cours) :
 * - `requested` donné : ce restaurant, s'il est bien à ce client (sinon
 *   « introuvable », sans révéler qu'il existe ailleurs) ;
 * - sinon, écran déjà à ce client : son restaurant actuel ;
 * - sinon : le seul restaurant du client ; plusieurs → « Choisissez un restaurant. ».
 */
export async function resolveScreenRestaurant(
  tx: Executor,
  clientId: string,
  requested: string | undefined,
  current: { clientId: string | null; restaurantId: string | null },
): Promise<string> {
  if (requested !== undefined) {
    assertIdentifier(requested, "restaurant");
    const [row] = await tx
      .select({ id: restaurants.id })
      .from(restaurants)
      .where(and(eq(restaurants.id, requested), eq(restaurants.clientId, clientId)))
      .for("share");
    if (!row) throw new NotFoundError("restaurant");
    return row.id;
  }
  if (current.clientId === clientId && current.restaurantId) return current.restaurantId;
  const rows = await tx
    .select({ id: restaurants.id })
    .from(restaurants)
    .where(eq(restaurants.clientId, clientId))
    .limit(2)
    .for("share");
  if (rows.length === 1) return rows[0]!.id;
  if (rows.length === 0) throw new ValidationError({ key: "admin.error.noRestaurantYet" });
  throw new ValidationError({ key: "admin.error.chooseRestaurant" });
}

export function restaurantsRepository(db: Database) {
  return {
    /**
     * Restaurants du périmètre, triés par nom, avec le nombre d'écrans de
     * chacun. Commerçant (ou admin dans son espace) : les siens seulement.
     * Admin global : tous, ou ceux de `clientId`.
     */
    async list(ctx: AccessContext, options: { clientId?: string } = {}): Promise<RestaurantWithScreenCount[]> {
      const scope = resolveScope(ctx);
      if (options.clientId !== undefined) assertIdentifier(options.clientId, "client");
      const rows = await db
        .select({ restaurant: restaurants, screenCount: count(screens.id) })
        .from(restaurants)
        .leftJoin(
          screens,
          and(eq(screens.restaurantId, restaurants.id), eq(screens.clientId, restaurants.clientId)),
        )
        .where(
          and(
            scopeCondition(scope, restaurants.clientId),
            restaurantCondition(scope, restaurants.id),
            options.clientId !== undefined ? eq(restaurants.clientId, options.clientId) : undefined,
          ),
        )
        .groupBy(restaurants.id)
        .orderBy(asc(sql`lower(${restaurants.name})`), asc(restaurants.name), asc(restaurants.id));
      return rows.map((r) => ({ ...r.restaurant, screenCount: Number(r.screenCount) }));
    },

    async get(ctx: AccessContext, id: string): Promise<Restaurant> {
      const scope = resolveScope(ctx);
      assertIdentifier(id, "restaurant");
      const [row] = await db
        .select()
        .from(restaurants)
        .where(
          and(
            eq(restaurants.id, id),
            scopeCondition(scope, restaurants.clientId),
            restaurantCondition(scope, restaurants.id),
          ),
        );
      if (!row) throw new NotFoundError("restaurant");
      return row;
    },

    /** Équipe Tevee hors de l'espace d'un client : ajoute un restaurant à un client. */
    async create(ctx: AccessContext, clientId: string, name: unknown): Promise<Restaurant> {
      requireGlobalAdmin(ctx);
      assertIdentifier(clientId, "client");
      const cleaned = cleanRestaurantName(name);
      try {
        return await db.transaction(async (tx) => {
          const [client] = await tx
            .select({ id: clients.id })
            .from(clients)
            .where(eq(clients.id, clientId))
            .for("share");
          if (!client) throw new NotFoundError("client");
          return insertRestaurant(tx, ctx, clientId, cleaned);
        });
      } catch (error) {
        // Deux créations simultanées du même nom : l'index unique tranche.
        if (isUniqueViolation(error)) throw new ValidationError({ key: "error.restaurant.nameTaken" });
        throw error;
      }
    },

    /** Renomme un restaurant du périmètre (commerçant, admin dans l'espace ou admin global). */
    async rename(ctx: AccessContext, id: string, name: unknown): Promise<Restaurant> {
      const cleaned = cleanRestaurantName(name);
      try {
        return await db.transaction(async (tx) => {
          const existing = await lockVisibleRestaurant(tx, ctx, id);
          if (existing.name === cleaned) return existing;
          await assertNameFree(tx, existing.clientId, cleaned, id);
          const row = firstOrNotFound(
            await tx.update(restaurants).set({ name: cleaned }).where(visibleRestaurantWhere(ctx, id)).returning(),
            "restaurant",
          );
          await writeAudit(tx, ctx, {
            action: "restaurant.rename",
            targetType: "restaurant",
            targetId: id,
            clientId: existing.clientId,
            details: { from: existing.name, to: cleaned },
          });
          return row;
        });
      } catch (error) {
        if (isUniqueViolation(error)) throw new ValidationError({ key: "error.restaurant.nameTaken" });
        throw error;
      }
    },

    /** Règle (« HH:MM », heure de Paris) ou efface (`null`) l'heure de fermeture. */
    async setClosingTime(ctx: AccessContext, id: string, closingTime: unknown): Promise<Restaurant> {
      const cleaned = cleanClosingTime(closingTime);
      return db.transaction(async (tx) => {
        const existing = await lockVisibleRestaurant(tx, ctx, id);
        if (existing.closingTime === cleaned) return existing;
        const row = firstOrNotFound(
          await tx.update(restaurants).set({ closingTime: cleaned }).where(visibleRestaurantWhere(ctx, id)).returning(),
          "restaurant",
        );
        await writeAudit(tx, ctx, {
          action: "restaurant.closing_time",
          targetType: "restaurant",
          targetId: id,
          clientId: existing.clientId,
          details: { name: existing.name, from: existing.closingTime, to: cleaned },
        });
        return row;
      });
    },

    /**
     * « Ouvert 24 h/24 » (T15d) : coché, l'heure de fermeture enregistrée est
     * gardée mais ignorée (« Jusqu'à la fermeture » n'est pas proposé).
     */
    async setOpenAllDay(ctx: AccessContext, id: string, openAllDay: unknown): Promise<Restaurant> {
      if (typeof openAllDay !== "boolean") throw new ValidationError({ key: "error.restaurant.openAllDayInvalid" });
      return db.transaction(async (tx) => {
        const existing = await lockVisibleRestaurant(tx, ctx, id);
        if (existing.openAllDay === openAllDay) return existing;
        const row = firstOrNotFound(
          await tx.update(restaurants).set({ openAllDay }).where(visibleRestaurantWhere(ctx, id)).returning(),
          "restaurant",
        );
        await writeAudit(tx, ctx, {
          action: "restaurant.open_all_day",
          targetType: "restaurant",
          targetId: id,
          clientId: existing.clientId,
          details: { name: existing.name, from: existing.openAllDay, to: openAllDay },
        });
        return row;
      });
    },
  };
}
