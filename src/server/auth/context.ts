import "server-only";
import { eq, type SQL } from "drizzle-orm";
import type { AnyPgColumn } from "drizzle-orm/pg-core";
import type { Database } from "@/server/db";
import { AccessDeniedError, NotFoundError, ValidationError } from "./errors";

/**
 * Qui fait la requête. Construit côté serveur à partir de la session (T04),
 * jamais à partir de données envoyées par le navigateur.
 * - client : `clientId` obligatoire, pas d'`actingAsClientId` ;
 * - admin : `clientId` nul ; `actingAsClientId` renseigné quand l'admin a
 *   « ouvert l'espace » d'un client (il est alors limité à ce client).
 */
export interface AccessContext {
  userId: string;
  role: "admin" | "client";
  clientId: string | null;
  actingAsClientId?: string;
}

/** Périmètre de données visible : tout (admin) ou un seul client. */
export type Scope = { kind: "all" } | { kind: "client"; clientId: string };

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
    return { kind: "client", clientId: ctx.clientId };
  }
  if (ctx.role === "admin") {
    if (ctx.clientId !== null) throw new AccessDeniedError();
    if (ctx.actingAsClientId !== undefined) {
      if (!ctx.actingAsClientId) throw new AccessDeniedError();
      return { kind: "client", clientId: ctx.actingAsClientId };
    }
    return { kind: "all" };
  }
  throw new AccessDeniedError();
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
 * Caractères de contrôle (dont le caractère NUL, refusé par PostgreSQL) : jamais
 * acceptés dans un texte saisi (nom, e-mail, ville…) ni dans un identifiant.
 */
export function hasControlCharacters(text: string): boolean {
  return /[\u0000-\u001f\u007f]/.test(text);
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
  if (
    typeof id !== "string" ||
    id.length === 0 ||
    id.length > MAX_IDENTIFIER_LENGTH ||
    hasControlCharacters(id)
  ) {
    throw new NotFoundError(what);
  }
}

/** Première ligne d'un résultat, sinon NotFoundError (ex. ligne modifiée entre-temps). */
export function firstOrNotFound<T>(rows: T[], what: string): T {
  const [row] = rows;
  if (!row) throw new NotFoundError(what);
  return row;
}
