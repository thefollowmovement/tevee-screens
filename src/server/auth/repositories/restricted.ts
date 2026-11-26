import "server-only";
import { isRestricted, resolveScope, RESTRICTED_ACCOUNT_DENIED, type AccessContext } from "../context";
import { AccessDeniedError } from "../errors";

type RepositoryMethod = (ctx: AccessContext, ...args: never[]) => Promise<unknown>;

/**
 * Ferme un dépôt aux comptes gérant (T15c1, en attendant T15c2 pour les
 * campagnes et diffusions express) : pour un contexte limité à des
 * restaurants, les méthodes de `emptyResults` renvoient une valeur vide (une
 * page qui liste ne plante pas et ne montre rien) et toutes les autres sont
 * refusées (`AccessDeniedError`). Fermé par défaut : une méthode ajoutée plus
 * tard au dépôt est refusée tant qu'elle n'est pas listée ici. Tout autre
 * contexte (y compris invalide, que la méthode d'origine refuse elle-même)
 * passe sans changement.
 */
export function closedToRestrictedAccounts<T extends Record<string, RepositoryMethod>>(
  repository: T,
  emptyResults: { [K in keyof T]?: () => Awaited<ReturnType<T[K]>> },
): T {
  const wrapped: Record<string, RepositoryMethod> = {};
  for (const [name, method] of Object.entries(repository)) {
    const empty = emptyResults[name as keyof T];
    wrapped[name] = async (ctx: AccessContext, ...args: never[]) => {
      let restricted = false;
      try {
        restricted = isRestricted(resolveScope(ctx));
      } catch {
        // Contexte invalide : la méthode d'origine le refuse avec son propre message.
      }
      if (restricted) {
        if (empty) return empty();
        throw new AccessDeniedError(RESTRICTED_ACCOUNT_DENIED);
      }
      return method(ctx, ...args);
    };
  }
  return wrapped as T;
}
