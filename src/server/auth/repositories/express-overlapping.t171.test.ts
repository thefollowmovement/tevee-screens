// T171 (reprise T122) : `expressBroadcasts.listOverlapping` sur la garde réelle
// (PGlite). Date invalide → `ValidationError` sans aucune requête ; fenêtre vide
// ou à l'envers (`from >= to`) → liste vide, sans erreur ; un client ne reçoit
// jamais les diffusions d'un autre client dans la fenêtre.
// Dates fixes, sans `now` : `listOverlapping` ne lit que `starts_at` / `ends_at`,
// posés par le test ; rien ne dépend de la vraie date (règle T38,
// `TEST_AVANCE_JOURS=366`).
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { expressBroadcastScreens, expressBroadcasts } from "@/server/db/schema";
import type { AccessContext } from "../context";
import { AccessDeniedError, ValidationError } from "../errors";
import { createFixture, type Fixture } from "../test-fixtures";

let f: Fixture;
beforeEach(async () => {
  f = await createFixture();
}, 30_000);
afterEach(async () => {
  vi.restoreAllMocks();
  await f?.handle.close();
});

const at = (iso: string) => new Date(iso);
/** Fenêtre d'essai : la semaine du lundi 23 novembre 2026 (heure de Paris). */
const FROM = at("2026-11-22T23:00:00Z");
const TO = at("2026-11-29T23:00:00Z");

async function addBroadcast(client: "A" | "B", startsAt: Date, endsAt: Date): Promise<string> {
  const { db } = f.handle;
  const { ids } = f;
  const [b] = await db
    .insert(expressBroadcasts)
    .values({ clientId: ids[client], mediaId: client === "A" ? ids.mediaA : ids.mediaB, status: "active", startsAt, endsAt })
    .returning();
  await db.insert(expressBroadcastScreens).values({ broadcastId: b!.id, screenId: client === "A" ? ids.screenA : ids.screenB });
  return b!.id;
}

/** Compte les lectures faites par la garde (constructeur de requête et client PGlite). */
function spyQueries() {
  const db = f.handle.db as unknown as { select: () => unknown; $client: { query: () => unknown; exec: () => unknown } };
  const spies = [vi.spyOn(db, "select"), vi.spyOn(db.$client, "query"), vi.spyOn(db.$client, "exec")];
  return () => spies.reduce((n, s) => n + s.mock.calls.length, 0);
}

function errorOf(p: Promise<unknown>): Promise<unknown> {
  return p.then(
    () => null,
    (e: unknown) => e,
  );
}

describe("listOverlapping : dates invalides", () => {
  it("témoin : une fenêtre valide lit bien la base (l'espion voit les requêtes)", async () => {
    const queries = spyQueries();
    await f.data.expressBroadcasts.listOverlapping(f.ctx.a, FROM, TO);
    expect(queries()).toBeGreaterThan(0);
  });

  for (const [label, bad] of [
    ["from", (valid: Date) => [new Date(Number.NaN), valid] as const],
    ["to", (valid: Date) => [valid, new Date(Number.NaN)] as const],
  ] as const) {
    it(`\`${label}\` = new Date(NaN) : ValidationError, aucune requête en base`, async () => {
      const queries = spyQueries();
      for (const ctx of [f.ctx.a, f.ctx.b, f.ctx.adminAsA, f.ctx.admin]) {
        const [from, to] = bad(label === "from" ? TO : FROM);
        const error = await errorOf(f.data.expressBroadcasts.listOverlapping(ctx, from, to));
        expect(error).toBeInstanceOf(ValidationError);
      }
      expect(queries()).toBe(0);
    });
  }
});

describe("listOverlapping : fenêtre vide ou à l'envers", () => {
  it("from > to : liste vide, pas d'erreur, même si une diffusion couvre les deux dates", async () => {
    const covers = await addBroadcast("A", at("2026-11-01T00:00:00Z"), at("2026-12-01T00:00:00Z"));
    const from = at("2026-11-25T12:00:00Z");
    const to = at("2026-11-24T12:00:00Z");
    // Sans le retour anticipé, la diffusion passerait les deux conditions (`ends_at > from`, `starts_at < to`).
    const all = await f.data.expressBroadcasts.list(f.ctx.a);
    expect(all.filter((b) => b.endsAt > from && b.startsAt < to).map((b) => b.id)).toEqual([covers]);
    const queries = spyQueries();
    for (const ctx of [f.ctx.a, f.ctx.adminAsA, f.ctx.admin]) {
      await expect(f.data.expressBroadcasts.listOverlapping(ctx, from, to)).resolves.toEqual([]);
    }
    expect(queries()).toBe(0);
  });

  it("from == to : liste vide aussi", async () => {
    await addBroadcast("A", at("2026-11-01T00:00:00Z"), at("2026-12-01T00:00:00Z"));
    const instant = at("2026-11-24T12:00:00Z");
    for (const ctx of [f.ctx.a, f.ctx.adminAsA, f.ctx.admin]) {
      await expect(f.data.expressBroadcasts.listOverlapping(ctx, instant, new Date(instant.getTime()))).resolves.toEqual([]);
    }
    // Une milliseconde de plus : la diffusion est bien là (la fenêtre vide seule l'écarte).
    expect(await f.data.expressBroadcasts.listOverlapping(f.ctx.a, instant, new Date(instant.getTime() + 1))).toHaveLength(1);
  });

  it("un contexte invalide reste refusé avant tout, même avec une fenêtre vide", async () => {
    const bad = { userId: f.ids.userA, role: "client", clientId: null } as unknown as AccessContext;
    await expect(f.data.expressBroadcasts.listOverlapping(bad, TO, FROM)).rejects.toBeInstanceOf(AccessDeniedError);
  });
});

describe("listOverlapping : isolation des clients", () => {
  it("un client ne reçoit jamais les diffusions d'un autre client dans la fenêtre", async () => {
    // Mêmes heures pour A et B, plus une diffusion de B qui couvre toute la fenêtre.
    const startsAt = at("2026-11-24T10:00:00Z");
    const endsAt = at("2026-11-24T12:00:00Z");
    const a = await addBroadcast("A", startsAt, endsAt);
    const b = await addBroadcast("B", startsAt, endsAt);
    const bCovers = await addBroadcast("B", at("2026-11-01T00:00:00Z"), at("2026-12-31T00:00:00Z"));

    const seenByA = (await f.data.expressBroadcasts.listOverlapping(f.ctx.a, FROM, TO)).map((x) => x.id);
    const seenByB = (await f.data.expressBroadcasts.listOverlapping(f.ctx.b, FROM, TO)).map((x) => x.id);
    const seenAsA = (await f.data.expressBroadcasts.listOverlapping(f.ctx.adminAsA, FROM, TO)).map((x) => x.id);
    const seenByAdmin = (await f.data.expressBroadcasts.listOverlapping(f.ctx.admin, FROM, TO)).map((x) => x.id);

    expect(seenByA).toEqual([a]);
    expect(seenAsA).toEqual([a]);
    expect(new Set(seenByB)).toEqual(new Set([b, bCovers]));
    expect(new Set(seenByAdmin)).toEqual(new Set([a, b, bCovers]));
    // Aucune ligne renvoyée à A n'appartient à B (client, média).
    for (const row of await f.data.expressBroadcasts.listOverlapping(f.ctx.a, FROM, TO)) {
      expect(row.clientId).toBe(f.ids.A);
      expect(row.mediaId).not.toBe(f.ids.mediaB);
    }
  });
});
