import "server-only";
import type { AccessContext, Executor } from "../context";
import { AccessDeniedError, ValidationError } from "../errors";
import { findMediaForUse } from "./media";
import { findVisibleScreen } from "./screens";

function assertNoDuplicates(ids: readonly string[], what: string): void {
  if (new Set(ids).size !== ids.length) {
    throw new ValidationError(`Le même ${what} est choisi deux fois.`);
  }
}

/**
 * Vérifie que chaque média est visible ET appartient au client `ownerId`.
 * (Un admin global voit tout : sans ce contrôle, il pourrait mélanger deux clients.)
 * Refuse un média en cours de suppression (ligne verrouillée en partage).
 */
export async function assertMediaOwnedBy(
  tx: Executor,
  ctx: AccessContext,
  ownerId: string,
  mediaIds: readonly string[],
): Promise<void> {
  assertNoDuplicates(mediaIds, "média");
  for (const id of mediaIds) {
    const row = await findMediaForUse(tx, ctx, id);
    if (row.clientId !== ownerId) {
      throw new AccessDeniedError("Ce média appartient à un autre client.");
    }
  }
}

/** Même contrôle pour des écrans. */
export async function assertScreensOwnedBy(
  tx: Executor,
  ctx: AccessContext,
  ownerId: string,
  screenIds: readonly string[],
): Promise<void> {
  assertNoDuplicates(screenIds, "écran");
  for (const id of screenIds) {
    const row = await findVisibleScreen(tx, ctx, id);
    if (row.clientId !== ownerId) {
      throw new AccessDeniedError("Cet écran appartient à un autre client.");
    }
  }
}
