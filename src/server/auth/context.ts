import "server-only";
import { eq, inArray, sql, type SQL } from "drizzle-orm";
import type { AnyPgColumn } from "drizzle-orm/pg-core";
import type { Database } from "@/server/db";
import type { MessageKey, MessageParams } from "@/i18n";
import { isAdminKey, type AdminKey, type AdminParams } from "@/i18n/admin";
import { hasForbiddenCharacters } from "@/server/text";
import { AccessDeniedError, NotFoundError, ValidationError, type ErrorMessageRef } from "./errors";

/**
 * Qui fait la requête. Construit côté serveur à partir de la session (T04),
 * jamais à partir de données envoyées par le navigateur.
 * - client : `clientId` obligatoire, pas d'`actingAsClientId` ;
 * - admin : `clientId` nul ; `actingAsClientId` renseigné quand l'admin a
 *   « ouvert l'espace » d'un client (il est alors limité à ce client).
 * - `restaurantIds` (T15c1) : présent seulement pour un compte gérant limité à
 *   ses restaurants (relu en base à chaque requête) ; vide = aucun restaurant,
 *   donc aucun écran. Absent = tout le client. Jamais sur un admin.
 */
export interface AccessContext {
  userId: string;
  role: "admin" | "client";
  clientId: string | null;
  actingAsClientId?: string;
  restaurantIds?: readonly string[];
}

/**
 * Périmètre de données visible : tout (admin) ou un seul client. Pour un
 * compte gérant, `restaurantIds` limite les écrans et restaurants visibles
 * (absent = tout le client).
 */
export type Scope =
  | { kind: "all" }
  | { kind: "client"; clientId: string; restaurantIds?: readonly string[] };

/** Exécuteur de requêtes : la base ou une transaction en cours. */
export type Tx = Parameters<Parameters<Database["transaction"]>[0]>[0];
export type Executor = Database | Tx;

/**
 * Données de création : `clientId` facultatif (imposé par le périmètre dans
 * l'espace d'un client, obligatoire pour l'admin global).
 */
export type WithOptionalClient<T extends { clientId: unknown }> = Omit<T, "clientId"> & {
  clientId?: string | null;
};

/** Valide le contexte et en déduit le périmètre. Toute incohérence est refusée. */
export function resolveScope(ctx: AccessContext): Scope {
  if (!ctx || typeof ctx.userId !== "string" || ctx.userId === "") {
    throw new AccessDeniedError("Vous devez être connecté.");
  }
  if (ctx.role === "client") {
    if (!ctx.clientId) {
      throw new AccessDeniedError("Ce compte n'est rattaché à aucun commerce.");
    }
    if (ctx.actingAsClientId !== undefined) {
      throw new AccessDeniedError();
    }
    if (ctx.restaurantIds !== undefined) {
      return { kind: "client", clientId: ctx.clientId, restaurantIds: validRestaurantIds(ctx.restaurantIds) };
    }
    return { kind: "client", clientId: ctx.clientId };
  }
  if (ctx.role === "admin") {
    if (ctx.clientId !== null) throw new AccessDeniedError();
    // L'équipe Tevee n'est jamais limitée à des restaurants, même dans l'espace d'un client.
    if (ctx.restaurantIds !== undefined) throw new AccessDeniedError();
    if (ctx.actingAsClientId !== undefined) {
      if (!ctx.actingAsClientId) throw new AccessDeniedError();
      return { kind: "client", clientId: ctx.actingAsClientId };
    }
    return { kind: "all" };
  }
  throw new AccessDeniedError();
}

/** Liste de restaurants d'un contexte : tableau d'identifiants valides, sinon refus. */
function validRestaurantIds(value: unknown): readonly string[] {
  if (!Array.isArray(value)) throw new AccessDeniedError();
  for (const id of value) {
    if (typeof id !== "string" || id.length === 0 || id.length > MAX_IDENTIFIER_LENGTH || hasForbiddenCharacters(id)) {
      throw new AccessDeniedError();
    }
  }
  return Object.freeze([...new Set(value as string[])]);
}

/** Refus d'une fonction fermée aux comptes gérant (journal d'audit du client, tâches hors de son périmètre). */
export const RESTRICTED_ACCOUNT_DENIED = "Cette fonction n'est pas encore disponible pour votre compte.";

/** Vrai pour un compte gérant limité à ses restaurants (contexte déjà validé). */
export function isRestricted(scope: Scope): scope is { kind: "client"; clientId: string; restaurantIds: readonly string[] } {
  return scope.kind === "client" && scope.restaurantIds !== undefined;
}

/**
 * Condition SQL qui limite `column` (identifiant de restaurant) aux restaurants
 * d'un compte gérant (undefined = pas de limite ; aucun restaurant = rien).
 * S'ajoute à `scopeCondition`, qu'elle ne remplace jamais.
 */
export function restaurantCondition(scope: Scope, column: AnyPgColumn): SQL | undefined {
  if (!isRestricted(scope)) return undefined;
  if (scope.restaurantIds.length === 0) return sql`false`;
  return inArray(column, [...scope.restaurantIds]);
}

/** Équipe Tevee (dans son espace ou dans celui d'un client). */
export function requireAdmin(ctx: AccessContext): Scope {
  const scope = resolveScope(ctx);
  if (ctx.role !== "admin") throw new AccessDeniedError();
  return scope;
}

/** Équipe Tevee, hors de l'espace d'un client (actions qui concernent plusieurs clients). */
export function requireGlobalAdmin(ctx: AccessContext): void {
  const scope = requireAdmin(ctx);
  if (scope.kind !== "all") {
    throw new AccessDeniedError(
      "Quittez l'espace du client pour faire cette action.",
    );
  }
}

export function inScope(scope: Scope, clientId: string | null): boolean {
  return scope.kind === "all" || clientId === scope.clientId;
}

/** Condition SQL qui limite une requête au périmètre (undefined = pas de filtre). */
export function scopeCondition(scope: Scope, column: AnyPgColumn): SQL | undefined {
  return scope.kind === "all" ? undefined : eq(column, scope.clientId);
}

/**
 * Client propriétaire d'une nouvelle ligne. Dans l'espace d'un client, c'est
 * forcément ce client (en demander un autre est refusé). L'admin global doit le
 * préciser, sauf pour les tables où « aucun client » a un sens.
 */
export function ownerForCreate(
  scope: Scope,
  requested: string | null | undefined,
  options: { nullable: boolean },
): string | null {
  if (scope.kind === "client") {
    if (requested !== undefined && requested !== scope.clientId) {
      throw new AccessDeniedError(
        "Vous ne pouvez pas créer de données pour un autre client.",
      );
    }
    return scope.clientId;
  }
  if (!requested) {
    if (options.nullable) return null;
    throw new ValidationError("Le client est obligatoire.");
  }
  return requested;
}

/**
 * Refuse tout champ qui n'est pas dans la liste autorisée (vérifié à
 * l'exécution : un `as` côté TypeScript ne suffit pas à contourner la garde).
 * Changer le client propriétaire d'une ligne est toujours refusé ici.
 */
export function assertOnlyFields(
  input: object,
  allowed: readonly string[],
): void {
  for (const key of Object.keys(input)) {
    if (!allowed.includes(key)) {
      throw new AccessDeniedError(
        key === "clientId"
          ? "Impossible de changer le client propriétaire."
          : `Le champ « ${key} » ne peut pas être modifié.`,
      );
    }
  }
}

/** Champs autorisés selon le rôle (les identifiants Xibo : équipe Tevee seulement). */
export function allowedFields(
  ctx: AccessContext,
  forEveryone: readonly string[],
  forAdmin: readonly string[],
): readonly string[] {
  return ctx.role === "admin" ? [...forEveryone, ...forAdmin] : forEveryone;
}

/**
 * Clé d'un message SANS paramètre `{…}` (dictionnaire du commerçant ou de
 * l'équipe Tevee) : un refus de caractère interdit n'a rien à compléter.
 */
export type ParamlessMessageKey =
  | { [K in MessageKey]: [MessageParams<K>] extends [never] ? K : never }[MessageKey]
  | { [K in AdminKey]: [AdminParams<K>] extends [never] ? K : never }[AdminKey];

/**
 * Code de message d'une clé sans paramètre. Les deux branches écrivent le
 * même objet `{ key }`, mais pas avec le même type : `isAdminKey` dit à
 * TypeScript de quel dictionnaire vient la clé (équipe Tevee → AdminMessageRef,
 * sinon commerçant → MessageRef), ce qui évite toute conversion forcée.
 */
function refFor(key: ParamlessMessageKey): ErrorMessageRef {
  return isAdminKey(key) ? { key } : { key };
}

/**
 * Refus propre (T14t) d'un texte saisi qui contient un caractère interdit
 * (`hasForbiddenCharacters`, `src/server/text.ts`) : erreur de validation avec
 * le code du message du champ, jamais une erreur de la base. `fields` : champ
 * → code du message. Les champs absents ou non textuels ne sont pas regardés ici.
 */
export function assertNoForbiddenCharacters(values: object, fields: Readonly<Record<string, ParamlessMessageKey>>): void {
  for (const [field, key] of Object.entries(fields)) {
    const value: unknown = Object.hasOwn(values, field) ? (values as Record<string, unknown>)[field] : undefined;
    if (typeof value === "string" && hasForbiddenCharacters(value)) {
      throw new ValidationError(refFor(key));
    }
  }
}

/** Longueur maximale d'un identifiant (UUID : 36 ; données de démonstration : ~40). */
export const MAX_IDENTIFIER_LENGTH = 128;

/**
 * Identifiant reçu de l'extérieur (URL, formulaire, payload d'un job) :
 * refusé AVANT toute requête s'il n'a pas une forme possible. Un caractère NUL
 * fait échouer PostgreSQL (erreur 500 au lieu de « introuvable ») ; les autres
 * caractères de contrôle, un texte vide ou démesuré ne désignent aucune ligne.
 * Réponse : NotFoundError, comme une ressource d'un autre client.
 */
export function assertIdentifier(id: unknown, what: string): asserts id is string {
  if (!isIdentifier(id)) throw new NotFoundError(what);
}

/** Même contrôle que `assertIdentifier`, sans lever (pour refuser par un code précis). */
export function isIdentifier(id: unknown): id is string {
  return typeof id === "string" && id.length > 0 && id.length <= MAX_IDENTIFIER_LENGTH && !hasForbiddenCharacters(id);
}

/** Première ligne d'un résultat, sinon NotFoundError (ex. ligne modifiée entre-temps). */
export function firstOrNotFound<T>(rows: T[], what: string): T {
  const [row] = rows;
  if (!row) throw new NotFoundError(what);
  return row;
}
