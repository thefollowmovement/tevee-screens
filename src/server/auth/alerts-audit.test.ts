// T12 : garde d'accès des alertes (alertes réservées à l'équipe Tevee,
// « Marquer comme traitée ») et du journal d'audit (recherche paginée).
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { alerts, auditLog } from "@/server/db/schema";
import { AccessDeniedError, NotFoundError } from "./errors";
import { clampPage } from "./repositories/audit-log";
import { createFixture, type Fixture } from "./test-fixtures";

let f: Fixture;
let adminOnlyA: string;
beforeAll(async () => {
  f = await createFixture();
  const [row] = await f.handle.db
    .insert(alerts)
    .values({ clientId: f.ids.A, type: "screen_missing", message: "introuvable dans Xibo", adminOnly: true })
    .returning();
  adminOnlyA = row!.id;
});
afterAll(async () => {
  await f.handle.close();
});

describe("alertes : visibilité", () => {
  it("le client B ne voit ni les alertes de A ni les alertes réservées à l'équipe Tevee", async () => {
    const ids = (await f.data.alerts.list(f.ctx.b)).map((a) => a.id);
    expect(ids).toEqual([f.ids.alertB]);
    await expect(f.data.alerts.get(f.ctx.b, f.ids.alertA)).rejects.toBeInstanceOf(NotFoundError);
    await expect(f.data.alerts.get(f.ctx.b, adminOnlyA)).rejects.toBeInstanceOf(NotFoundError);
  });

  it("client et admin dans un espace : ni `message`, ni épisode, ni auteur du traitement (list, get, update)", async () => {
    await f.handle.db
      .update(alerts)
      .set({ message: "boom Xibo 500 /api/display", episode: "e1" })
      .where(eq(alerts.id, f.ids.alertA));
    for (const ctx of [f.ctx.a, f.ctx.adminAsA]) {
      const rows = [
        (await f.data.alerts.list(ctx)).find((a) => a.id === f.ids.alertA),
        await f.data.alerts.get(ctx, f.ids.alertA),
      ];
      for (const row of rows) {
        expect(row).toBeDefined();
        for (const key of ["message", "episode", "handledByUserId", "notifyClaimedAt"]) expect(row).not.toHaveProperty(key);
        expect(JSON.stringify(row)).not.toContain("boom");
      }
    }
    expect(await f.data.alerts.update(f.ctx.adminAsA, f.ids.alertA, { level: "warning" })).not.toHaveProperty("message");
    // L'équipe Tevee hors espace lit le détail par `listForTeam` (refusé aux autres).
    expect((await f.data.alerts.listForTeam(f.ctx.admin)).find((a) => a.id === f.ids.alertA)?.message).toContain("boom");
    for (const ctx of [f.ctx.a, f.ctx.adminAsA]) {
      await expect(f.data.alerts.listForTeam(ctx)).rejects.toBeInstanceOf(AccessDeniedError);
    }
  });

  it("le client A et l'admin dans l'espace de A : seulement les alertes de A visibles du client", async () => {
    for (const ctx of [f.ctx.a, f.ctx.adminAsA]) {
      const ids = (await f.data.alerts.list(ctx)).map((a) => a.id);
      expect(ids).toEqual([f.ids.alertA]);
      await expect(f.data.alerts.get(ctx, adminOnlyA)).rejects.toBeInstanceOf(NotFoundError);
      await expect(f.data.alerts.update(ctx, adminOnlyA, { message: "x" })).rejects.toBeInstanceOf(NotFoundError);
    }
  });

  it("l'admin global voit tout, et compte les alertes ouvertes par client", async () => {
    const ids = (await f.data.alerts.list(f.ctx.admin)).map((a) => a.id);
    expect(ids).toEqual(expect.arrayContaining([f.ids.alertA, f.ids.alertB, f.ids.alertSystem, adminOnlyA]));
    const counts = await f.data.alerts.countOpenByClient(f.ctx.admin);
    expect(counts.get(f.ids.A)).toBe(2);
    expect(counts.get(f.ids.B)).toBe(1);
    expect(counts.get(null)).toBe(1);
    for (const ctx of [f.ctx.a, f.ctx.adminAsA]) {
      await expect(f.data.alerts.countOpenByClient(ctx)).rejects.toBeInstanceOf(AccessDeniedError);
    }
  });

  it("filtres : par type, ouvertes seulement, ouvertes ou résolues récemment, limite", async () => {
    expect((await f.data.alerts.list(f.ctx.admin, { type: "xibo_unreachable" })).map((a) => a.id)).toEqual([
      f.ids.alertSystem,
    ]);
    expect(await f.data.alerts.list(f.ctx.admin, { limit: 1 })).toHaveLength(1);
    expect(await f.data.alerts.list(f.ctx.admin, { limit: -5 })).toHaveLength(1);
    // Filtre piégé (NUL, caractère de contrôle) : aucune ligne, jamais d'erreur SQL.
    expect(await f.data.alerts.list(f.ctx.admin, { type: "a\u0000b" })).toEqual([]);
    expect(await f.data.alerts.listForTeam(f.ctx.admin, { type: "x\u0007" })).toEqual([]);
  });
});

describe("alertes : « Marquer comme traitée »", () => {
  it("refusé au client et à l'admin dans un espace ; l'alerte reste ouverte", async () => {
    for (const ctx of [f.ctx.a, f.ctx.b, f.ctx.adminAsA]) {
      await expect(f.data.alerts.markHandled(ctx, f.ids.alertA)).rejects.toBeInstanceOf(AccessDeniedError);
    }
    expect((await f.data.alerts.get(f.ctx.admin, f.ids.alertA)).resolved).toBe(false);
  });

  it("admin global : résolue, auteur noté, tracé dans l'audit ; une 2e fois ne trace rien de plus", async () => {
    const [extra] = await f.handle.db
      .insert(alerts)
      .values({ clientId: f.ids.B, type: "job_failed", message: "m" })
      .returning();
    const row = await f.data.alerts.markHandled(f.ctx.admin, extra!.id);
    expect(row).toMatchObject({ resolved: true, handledByUserId: f.ids.admin });
    expect(row.resolvedAt).toBeInstanceOf(Date);
    const audit = await f.handle.db.select().from(auditLog).where(eq(auditLog.targetId, extra!.id));
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({
      action: "alert.handle",
      actorUserId: f.ids.admin,
      actingAsClientId: null,
      clientId: f.ids.B,
      targetType: "alert",
    });
    await f.data.alerts.markHandled(f.ctx.admin, extra!.id);
    expect(await f.handle.db.select().from(auditLog).where(eq(auditLog.targetId, extra!.id))).toHaveLength(1);
  });

  it("identifiant inconnu ou mal formé : introuvable", async () => {
    await expect(f.data.alerts.markHandled(f.ctx.admin, "inconnue")).rejects.toBeInstanceOf(NotFoundError);
    await expect(f.data.alerts.markHandled(f.ctx.admin, "a\u0000b")).rejects.toBeInstanceOf(NotFoundError);
  });
});

describe("journal d'audit : recherche paginée", () => {
  it("réservée à l'admin global (client et admin dans un espace refusés)", async () => {
    for (const ctx of [f.ctx.a, f.ctx.b, f.ctx.adminAsA]) {
      await expect(f.data.auditLog.search(ctx)).rejects.toBeInstanceOf(AccessDeniedError);
      await expect(f.data.auditLog.actions(ctx)).rejects.toBeInstanceOf(AccessDeniedError);
    }
  });

  it("pagination, filtres par client et par action, noms lisibles, « dans l'espace de »", async () => {
    const base = Date.parse("2026-03-29T00:00:00Z");
    await f.handle.db.insert(auditLog).values(
      Array.from({ length: 7 }, (_, i) => ({
        actorUserId: f.ids.admin,
        actingAsClientId: f.ids.A,
        clientId: f.ids.A,
        action: "qa.page",
        targetType: "screen",
        targetId: `s${i}`,
        createdAt: new Date(base + i * 60_000),
      })),
    );
    const p1 = await f.data.auditLog.search(f.ctx.admin, { action: "qa.page", pageSize: 3 });
    expect(p1.total).toBe(7);
    expect(p1.rows.map((r) => r.targetId)).toEqual(["s6", "s5", "s4"]);
    expect(p1.rows[0]).toMatchObject({
      actorName: "Admin Tevee",
      actorRole: "admin",
      clientName: "Le Comptoir",
      actingAsClientName: "Le Comptoir",
    });
    const p3 = await f.data.auditLog.search(f.ctx.admin, { action: "qa.page", pageSize: 3, page: 3 });
    expect(p3.rows.map((r) => r.targetId)).toEqual(["s0"]);
    const beyond = await f.data.auditLog.search(f.ctx.admin, { action: "qa.page", pageSize: 3, page: 99 });
    expect(beyond.rows).toEqual([]);
    expect(beyond.total).toBe(7);

    const onlyB = await f.data.auditLog.search(f.ctx.admin, { clientId: f.ids.B });
    expect(onlyB.rows.every((r) => r.clientId === f.ids.B)).toBe(true);
    expect(onlyB.rows.map((r) => r.id)).toContain(f.ids.auditB);
    expect((await f.data.auditLog.actions(f.ctx.admin))).toEqual(expect.arrayContaining(["qa.page", "test"]));
    await expect(f.data.auditLog.search(f.ctx.admin, { clientId: "x\u0001" })).rejects.toBeInstanceOf(NotFoundError);
    for (const action of ["qa.page\u0000", "\u0000", "a\nb", "x".repeat(201)]) {
      expect(await f.data.auditLog.search(f.ctx.admin, { action })).toMatchObject({ rows: [], total: 0 });
    }
  });

  it("numéro de page lu dans l'URL : entier ≥ 1", () => {
    expect(clampPage(undefined)).toBe(1);
    expect(clampPage("abc")).toBe(1);
    expect(clampPage("-3")).toBe(1);
    expect(clampPage("2.7")).toBe(2);
    expect(clampPage("1e9")).toBe(100_000);
  });
});
