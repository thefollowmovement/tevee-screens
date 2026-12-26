import "server-only";
import { and, inArray, type SQL, type SQLWrapper } from "drizzle-orm";
import { screens } from "@/server/db/schema";
import { isRestricted, restaurantCondition, scopeCondition, type Executor, type Scope } from "../context";

// Périmètre des écrans (T15c1), à part pour être utilisable par tous les dépôts
// (jobs, alertes, contenus…) sans dépendance circulaire avec `screens.ts`.

/**
 * Condition « écran du périmètre » : écrans du client et, pour un compte
 * gérant, seulement ceux de ses restaurants (T15c1). À utiliser partout où la
 * garde lit ou écrit un écran.
 */
export function screenScopeCondition(scope: Scope): SQL | undefined {
  return and(scopeCondition(scope, screens.clientId), restaurantCondition(scope, screens.restaurantId));
}

/**
 * Pour un compte gérant : condition « `column` (identifiant d'écran) désigne
 * un écran de ses restaurants » (sous-requête). Undefined pour tout autre
 * compte (le filtre par client reste celui de chaque table).
 */
export function restrictedScreenCondition(
  tx: Executor,
  scope: Scope,
  column: SQLWrapper,
): SQL | undefined {
  if (!isRestricted(scope)) return undefined;
  return inArray(column, tx.select({ id: screens.id }).from(screens).where(screenScopeCondition(scope)));
}
