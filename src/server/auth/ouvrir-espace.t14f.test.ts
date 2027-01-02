// T14f (reprise T06b) : « Ouvrir l'espace » avec un identifiant mal formé →
// refus propre (NotFoundError, comme un client inconnu), jamais une erreur
// PostgreSQL, rien d'écrit.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { auditLog, sessions } from "@/server/db/schema";
import { createAuthFixture, type AuthFixture } from "./auth-test-helpers";
import { MAX_IDENTIFIER_LENGTH } from "./context";
import { NotFoundError } from "./errors";

let f: AuthFixture;
beforeEach(async () => {
  f = await createAuthFixture();
});
afterEach(async () => {
  vi.restoreAllMocks();
  await f.close();
});

describe("openClientSpace : identifiant mal formé", () => {
  const malformed: [string, string][] = [
    ["caractère nul seul", "\u0000"],
    ["caractère nul au milieu", "abc\u0000def"],
    ["chaîne vide", ""],
    ["trop long", "a".repeat(MAX_IDENTIFIER_LENGTH + 1)],
    ["caractère de contrôle", "abc\u001bdef"],
    ["DEL", "abc\u007f"],
  ];

  // Avant T14f, le caractère nul donnait « Failed query » (erreur PostgreSQL).
  it.each(malformed)("%s : NotFoundError, aucune transaction, rien d'écrit", async (_label, target) => {
    const headers = await f.login("admin");
    const session = (await f.service.getSession(headers))!;
    const transaction = vi.spyOn(f.handle.db, "transaction");
    await expect(f.service.openClientSpace(session, target)).rejects.toBeInstanceOf(NotFoundError);
    expect(transaction).not.toHaveBeenCalled();
    vi.restoreAllMocks();
    expect((await f.service.getSession(headers))?.actingAs).toBe(false);
    expect(await f.handle.db.select().from(auditLog)).toHaveLength(0);
    expect((await f.handle.db.select().from(sessions)).every((s) => s.actingAsClientId === null)).toBe(true);
  });

  it("identifiant à la longueur maximale mais inconnu : refus normal (requête faite, rien trouvé)", async () => {
    const session = (await f.service.getSession(await f.login("admin")))!;
    await expect(f.service.openClientSpace(session, "a".repeat(MAX_IDENTIFIER_LENGTH))).rejects.toBeInstanceOf(
      NotFoundError,
    );
  });

  it("un vrai client s'ouvre toujours", async () => {
    const session = (await f.service.getSession(await f.login("admin")))!;
    await expect(f.service.openClientSpace(session, f.ids.A)).resolves.toEqual({ id: f.ids.A, name: "Le Comptoir" });
  });
});
