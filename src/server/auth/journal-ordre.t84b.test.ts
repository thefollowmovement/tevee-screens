// T84b : page « Journal ». La ligne écrite en dernier est affichée en premier,
// même dans une seule transaction ; ordre stable d'une page à l'autre, y compris
// pour les lignes d'avant T84b, écrites avec la même date.
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { auditLog } from "@/server/db/schema";
import { reglerHorlogeBase } from "@/test-utils/horloge-base";
import { writeAudit } from "./audit";
import { createFixture, type Fixture } from "./test-fixtures";

let f: Fixture;
beforeAll(async () => {
  f = await createFixture();
  // Comme PostgreSQL : l'heure avance d'au moins une microseconde par requête.
  reglerHorlogeBase(f.handle.db, () => Date.now());
});
afterAll(() => f.handle.close());
beforeEach(async () => {
  await f.handle.db.delete(auditLog);
});

const inverse = (n: number) => Array.from({ length: n }, (_, i) => `ligne-${n - 1 - i}`);

/** Toutes les lignes de la page « Journal », lues page par page. */
async function parPages(pageSize: number, clientId?: string): Promise<string[]> {
  const vues: string[] = [];
  for (let page = 1; ; page++) {
    const { rows, total } = await f.data.auditLog.search(f.ctx.admin, { page, pageSize, clientId });
    vues.push(...rows.map((r) => r.targetId!));
    if (rows.length === 0 || vues.length >= total) return vues;
  }
}

describe("T84b : ordre du journal", () => {
  it("lignes d'une même transaction : la dernière écrite d'abord, sur chaque page et dans la liste du client", async () => {
    vi.spyOn(Date, "now").mockReturnValue(Date.UTC(2026, 9, 25, 1, 0)); // une seule milliseconde, pendant l'heure répétée
    try {
      await f.handle.db.transaction(async (tx) => {
        for (let i = 0; i < 40; i++) {
          await writeAudit(tx, f.ctx.admin, { action: "client.update", targetType: "client", targetId: `ligne-${i}`, clientId: f.ids.A });
        }
      });
    } finally {
      vi.restoreAllMocks();
    }
    expect(await parPages(7)).toEqual(inverse(40));
    expect(await parPages(7, f.ids.A)).toEqual(inverse(40));
    expect((await f.data.auditLog.list(f.ctx.a)).map((r) => r.targetId)).toEqual(inverse(40));
    expect((await f.data.auditLog.list(f.ctx.a, { limit: 3 })).map((r) => r.targetId)).toEqual(inverse(40).slice(0, 3));
    // Un autre client n'en voit aucune.
    expect(await f.data.auditLog.list(f.ctx.b)).toEqual([]);
  });

  it("date d'une ligne : l'heure de son écriture, pas celle du début de la transaction", async () => {
    await f.handle.db.transaction(async (tx) => {
      await writeAudit(tx, f.ctx.admin, { action: "x", targetType: "client", targetId: "tardive", clientId: null });
      const [ligne] = await tx.select({ apres: sql<boolean>`${auditLog.createdAt} > now()` }).from(auditLog);
      expect(ligne!.apres).toBe(true);
    });
  });

  it("anciennes lignes de même date : ordre stable, aucune perdue ni doublée, sous les nouvelles", async () => {
    const date = new Date("2026-03-29T01:00:00Z");
    await f.handle.db.insert(auditLog).values(
      Array.from({ length: 30 }, (_, i) => ({ actorUserId: f.ids.admin, clientId: f.ids.A, action: "x", targetType: "client", targetId: `ancienne-${i}`, createdAt: date })),
    );
    await writeAudit(f.handle.db, f.ctx.admin, { action: "x", targetType: "client", targetId: "nouvelle", clientId: f.ids.A });
    const tout = await parPages(100);
    expect(tout[0]).toBe("nouvelle");
    expect(new Set(tout).size).toBe(31);
    for (const taille of [1, 7, 30]) expect(await parPages(taille)).toEqual(tout);
    expect((await f.data.auditLog.list(f.ctx.a)).map((r) => r.targetId)).toEqual(tout);
    expect((await f.data.auditLog.list(f.ctx.a, { limit: 9 })).map((r) => r.targetId)).toEqual(tout.slice(0, 9));
  });
});
