// T05b (tour 2) : un identifiant mal formé (caractère NUL, contrôle, vide,
// démesuré) est refusé par la garde AVANT toute requête : « introuvable »,
// jamais une erreur PostgreSQL (500).
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { assertIdentifier, MAX_IDENTIFIER_LENGTH } from "./context";
import { AccessDeniedError, NotFoundError, type AccessContext } from "./index";
import { createFixture, type Fixture } from "./test-fixtures";

let f: Fixture;
beforeAll(async () => {
  f = await createFixture();
}, 30_000);
afterAll(async () => {
  await f?.handle.close();
});

const BAD_IDS = ["abc\u0000def", "\u0000", "", "a\nb", "a\u001fb", "a\u007fb", "x".repeat(MAX_IDENTIFIER_LENGTH + 1)];

describe("assertIdentifier", () => {
  it.each(BAD_IDS.map((id) => [JSON.stringify(id.slice(0, 12)), id]))("%s : NotFoundError", (_label, id) => {
    expect(() => assertIdentifier(id, "écran")).toThrow(NotFoundError);
  });

  it("refuse aussi ce qui n'est pas du texte", () => {
    for (const value of [null, undefined, 42, {}, ["a"]]) {
      expect(() => assertIdentifier(value, "écran")).toThrow(NotFoundError);
    }
  });

  it("accepte un UUID et les identifiants de démonstration", () => {
    expect(() => assertIdentifier("4f3c2b1a-0000-4000-8000-123456789abc", "écran")).not.toThrow();
    expect(() => assertIdentifier("demo-screen-comptoir-vitrine", "écran")).not.toThrow();
    expect(() => assertIdentifier("x".repeat(MAX_IDENTIFIER_LENGTH), "écran")).not.toThrow();
  });
});

describe("chaque lecture par identifiant de la garde", () => {
  const getters: [string, (ctx: AccessContext, id: string) => Promise<unknown>][] = [
    ["clients", (c, id) => f.data.clients.get(c, id)],
    ["users", (c, id) => f.data.users.get(c, id)],
    ["screens", (c, id) => f.data.screens.get(c, id)],
    ["screenItems", (c, id) => f.data.screenItems.get(c, id)],
    ["screenItems.list", (c, id) => f.data.screenItems.list(c, id)],
    ["media", (c, id) => f.data.media.get(c, id)],
    ["campaigns", (c, id) => f.data.campaigns.get(c, id)],
    ["expressBroadcasts", (c, id) => f.data.expressBroadcasts.get(c, id)],
    ["jobs", (c, id) => f.data.jobs.get(c, id)],
    ["alerts", (c, id) => f.data.alerts.get(c, id)],
    ["auditLog", (c, id) => f.data.auditLog.get(c, id)],
  ];

  it.each(getters)("%s : NUL et autres identifiants mal formés → introuvable, sans requête en base", async (_name, get) => {
    const query = vi.spyOn(f.handle.db, "select");
    try {
      for (const ctx of [f.ctx.a, f.ctx.admin, f.ctx.adminAsA]) {
        for (const id of BAD_IDS) {
          await expect(get(ctx, id), JSON.stringify(id.slice(0, 12))).rejects.toBeInstanceOf(NotFoundError);
        }
      }
      expect(query).not.toHaveBeenCalled();
    } finally {
      query.mockRestore();
    }
  });

  it("non connecté : toujours « vous devez être connecté » (le contexte est vérifié d'abord)", async () => {
    const nobody = { userId: "", role: "client", clientId: null } as AccessContext;
    await expect(f.data.screens.get(nobody, "\u0000")).rejects.toBeInstanceOf(AccessDeniedError);
  });
});
