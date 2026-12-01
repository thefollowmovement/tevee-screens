// QA T14m : la limite maximale d'une liste d'alertes de la garde passe de 500
// à 501 (ligne témoin de la page des écarts). Elle ne doit ni laisser un
// client lire plus de 501 lignes, ni lui montrer les alertes d'un autre
// client ou celles réservées à l'équipe Tevee.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { alerts } from "@/server/db/schema";
import { AccessDeniedError } from "./errors";
import { createFixture, type Fixture } from "./test-fixtures";

let f: Fixture;
const N = 600;

beforeAll(async () => {
  f = await createFixture();
  const base = Date.parse("2026-10-25T00:00:00Z"); // nuit du passage à l'heure d'hiver
  const rows = (clientId: string, adminOnly: boolean, tag: string) =>
    Array.from({ length: N }, (_, i) => ({
      clientId,
      type: "reconcile_drift",
      level: "warning" as const,
      adminOnly,
      message: `${tag} ${i}`,
      targetType: "reconcile",
      targetId: `${tag}-${i}`,
      details: { screenId: "00000000-0000-4000-8000-000000000000", key: `${tag}-${i}` },
      createdAt: new Date(base + i * 60_000),
    }));
  // Client A : 600 visibles + 600 réservées à l'équipe ; client B : 600 visibles.
  await f.handle.db.insert(alerts).values(rows(f.ids.A, false, "qa-a"));
  await f.handle.db.insert(alerts).values(rows(f.ids.A, true, "qa-a-equipe"));
  await f.handle.db.insert(alerts).values(rows(f.ids.B, false, "qa-b"));
}, 60_000);
afterAll(async () => {
  await f.handle.close();
});

describe("QA T14m — limite 501 des listes d'alertes", () => {
  it("client A : jamais plus de 501 lignes, toutes à lui, aucune réservée à l'équipe", async () => {
    for (const limit of [501, 502, 1000, 10_000, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER]) {
      const list = await f.data.alerts.list(f.ctx.a, { limit });
      expect(list).toHaveLength(501);
      expect(new Set(list.map((a) => a.clientId))).toEqual(new Set([f.ids.A]));
      expect(list.some((a) => a.adminOnly)).toBe(false);
      for (const a of list) expect(a).not.toHaveProperty("message");
    }
  });

  it("client B : 501 au plus, seulement les siennes", async () => {
    const list = await f.data.alerts.list(f.ctx.b, { limit: 10_000, type: "reconcile_drift" });
    expect(list).toHaveLength(501);
    expect(list.every((a) => a.clientId === f.ids.B)).toBe(true);
  });

  it("admin dans l'espace de A : 501 au plus, seulement celles de A visibles du client", async () => {
    const list = await f.data.alerts.list(f.ctx.adminAsA, { limit: 10_000 });
    expect(list).toHaveLength(501);
    expect(list.every((a) => a.clientId === f.ids.A && !a.adminOnly)).toBe(true);
  });

  it("valeurs de limite piégées : bornées entre 1 et 501", async () => {
    expect(await f.data.alerts.list(f.ctx.a, { limit: 500 })).toHaveLength(500);
    expect(await f.data.alerts.list(f.ctx.a, { limit: 500.9 })).toHaveLength(500);
    expect(await f.data.alerts.list(f.ctx.a, { limit: Number.NaN })).toHaveLength(1);
    expect(await f.data.alerts.list(f.ctx.a, { limit: 0 })).toHaveLength(1);
    expect(await f.data.alerts.list(f.ctx.a, { limit: -501 })).toHaveLength(1);
    expect(await f.data.alerts.list(f.ctx.a, { limit: "999" as unknown as number })).toHaveLength(501);
  });

  it("listForTeam : 501 au plus pour l'admin global, refusée au client et à l'admin dans un espace", async () => {
    const all = await f.data.alerts.listForTeam(f.ctx.admin, { limit: 10_000, oldestFirst: true, type: "reconcile_drift" });
    expect(all).toHaveLength(501);
    for (const ctx of [f.ctx.a, f.ctx.b, f.ctx.adminAsA]) {
      await expect(f.data.alerts.listForTeam(ctx, { limit: 501 })).rejects.toBeInstanceOf(AccessDeniedError);
    }
  });
});
