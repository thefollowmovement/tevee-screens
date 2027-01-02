// T75b : une diffusion peut-être encore à l'écran reste listée, même si plus de
// 20 autres ont commencé après elle ; l'historique, lui, garde ses 20 lignes.
import { afterEach, beforeEach, expect, it } from "vitest";
import { createFixture, type Fixture } from "@/server/auth/test-fixtures";
import { expressBroadcasts, expressBroadcastScreens, jobs } from "@/server/db/schema";
import { expressOverview } from "./overview";
import { listExpressBroadcasts, RECENT_LIMIT } from "./service";

const NOW = new Date("2026-11-26T09:30:00Z");
const MIN = 60_000;
const at = (minutes: number) => new Date(NOW.getTime() + minutes * MIN);

let f: Fixture;
beforeEach(async () => {
  f = await createFixture();
  await f.handle.db.delete(expressBroadcasts);
});
afterEach(() => f.handle.close());

type Row = Partial<typeof expressBroadcasts.$inferInsert>;
async function add(who: "A" | "B", over: Row, job: Partial<typeof jobs.$inferInsert> = {}) {
  const { db } = f.handle;
  const clientId = f.ids[who];
  const [row] = await db
    .insert(expressBroadcasts)
    .values({ clientId, mediaId: who === "A" ? f.ids.mediaA : f.ids.mediaB, startsAt: at(-600), endsAt: at(600), status: "failed", ...over })
    .returning();
  await db.insert(expressBroadcastScreens).values({ broadcastId: row!.id, screenId: who === "A" ? f.ids.screenA : f.ids.screenB });
  const { payload, ...rest } = job;
  await db.insert(jobs).values({ clientId, type: "sync_express", status: "failed", payload: { broadcastId: row!.id, ...payload }, ...rest });
  return row!.id;
}
const maybe = { payload: { eventMaybe: true } };

it("« Peut-être en cours », « Arrêt en cours » et « En cours » au-delà des 20 plus récentes : toujours là ; l'historique reste à 20", async () => {
  const uncertain = await add("A", {}, maybe);
  const stopping = await add("A", { status: "cancelled", xiboEventId: 5 });
  const live = await add("A", { status: "active", xiboEventId: 6 }, { status: "succeeded" });
  const unconfirmed = await add("A", { status: "pending" }, { ...maybe, status: "pending" });
  // Plus anciennes que les 20 aussi, mais sûrement plus à l'écran : seulement de l'historique.
  const gone = [
    await add("A", {}), // refus clair
    await add("A", { startsAt: at(-900), endsAt: at(-1) }, maybe), // sa fin est passée
    await add("A", { status: "cancelled" }, { status: "succeeded" }),
    await add("A", { status: "ended" }, { status: "succeeded" }),
  ];
  const newer: string[] = [];
  for (let n = 1; n <= RECENT_LIMIT + 5; n++) newer.push(await add("A", { status: "ended", startsAt: at(-500 + n), endsAt: at(-400 + n) }, { status: "succeeded" }));
  const other = await add("B", {}, maybe);

  const overview = await expressOverview(f.ctx.a, { data: f.data, now: NOW });
  const labels = new Map([...overview.current, ...overview.recent].map((v) => [v.id, v.statusLabel]));
  expect([uncertain, stopping, live, unconfirmed].map((id) => labels.get(id))).toEqual(["Peut-être en cours", "Arrêt en cours", "En cours", "Mise à jour"]);
  expect(overview.recent.filter((v) => v.status === "ended").map((v) => v.id)).toEqual(newer.reverse().slice(0, RECENT_LIMIT));
  for (const id of [...gone, other]) expect(labels.has(id)).toBe(false);

  // Isolation : chacun les siennes.
  const forB = await listExpressBroadcasts(f.ctx.b, { data: f.data, now: NOW });
  expect([...forB.current, ...forB.upcoming, ...forB.recent].map((b) => b.id)).toEqual([other]);
  const restricted = await listExpressBroadcasts({ ...f.ctx.a, restaurantIds: [] }, { data: f.data, now: NOW });
  expect([...restricted.current, ...restricted.recent]).toEqual([]);

  // À l'heure de fin : plus de doute, elle quitte la page.
  const later = await expressOverview(f.ctx.a, { data: f.data, now: at(600) });
  expect([...later.current, ...later.recent].map((v) => v.id)).not.toContain(uncertain);
});
