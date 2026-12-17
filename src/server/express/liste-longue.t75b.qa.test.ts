// QA T75b : page « Diffusion express » avec une longue histoire : beaucoup de
// diffusions incertaines, mélangées aux terminées, annulées et échouées ; changement
// d'heure ; gérant d'un seul restaurant.
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, expect, it } from "vitest";
import { createFixture, type Fixture } from "@/server/auth/test-fixtures";
import { expressBroadcasts, expressBroadcastScreens, jobs, restaurants, screens } from "@/server/db/schema";
import type { AccessContext } from "@/server/auth";
import { expressOverview } from "./overview";
import { RECENT_LIMIT } from "./service";

const MIN = 60_000;
const HOUR = 60 * MIN;
let f: Fixture;
beforeEach(async () => {
  f = await createFixture();
  await f.handle.db.delete(expressBroadcasts);
  await f.handle.db.delete(jobs);
});
afterEach(() => f.handle.close());

type Row = Partial<typeof expressBroadcasts.$inferInsert>;
async function add(over: Row & { startsAt: Date; endsAt: Date }, job: Partial<typeof jobs.$inferInsert> = {}, screenId = f.ids.screenA) {
  const { db } = f.handle;
  const [row] = await db.insert(expressBroadcasts).values({ clientId: f.ids.A, mediaId: f.ids.mediaA, status: "failed", ...over }).returning();
  await db.insert(expressBroadcastScreens).values({ broadcastId: row!.id, screenId });
  const { payload, ...rest } = job;
  await db.insert(jobs).values({ clientId: f.ids.A, type: "sync_express", status: "failed", payload: { broadcastId: row!.id, ...payload }, ...rest });
  return row!.id;
}
const maybe = { payload: { eventMaybe: true } };
const shown = async (ctx: AccessContext, now: Date) => {
  const o = await expressOverview(ctx, { data: f.data, now });
  const all = [...o.current, ...o.upcoming, ...o.recent];
  expect(new Set(all.map((v) => v.id)).size, "jamais deux fois la même").toBe(all.length);
  return new Map(all.map((v) => [v.id, v.statusLabel]));
};

it("25 « Peut-être en cours » et 25 « En cours » sous 25 terminées, annulées ou échouées plus récentes : les 50 sont listées, l'historique reste à 20", async () => {
  const now = new Date("2026-11-26T09:30:00Z");
  const at = (m: number) => new Date(now.getTime() + m * MIN);
  const uncertain: string[] = [];
  const live: string[] = [];
  for (let n = 0; n < 25; n++) {
    uncertain.push(await add({ startsAt: at(-2000 + n), endsAt: at(1 + n) }, maybe));
    live.push(await add({ status: "active", xiboEventId: 100 + n, startsAt: at(-2000 + n), endsAt: at(1 + n) }, { status: "succeeded" }));
  }
  const history: string[] = [];
  for (let n = 0; n < 25; n++) {
    const over = { startsAt: at(-900 + n), endsAt: at(-100 + n) };
    history.push(
      await (n % 3 === 0
        ? add({ ...over, status: "ended" }, { status: "succeeded" })
        : n % 3 === 1
          ? add({ ...over, status: "cancelled" }, { status: "succeeded" })
          : add({ ...over, endsAt: at(300) })), // échec clair, sa fin n'est pas passée
    );
  }
  const labels = await shown(f.ctx.a, now);
  expect(uncertain.map((id) => labels.get(id))).toEqual(uncertain.map(() => "Peut-être en cours"));
  expect(live.map((id) => labels.get(id))).toEqual(live.map(() => "En cours"));
  expect(history.filter((id) => labels.has(id))).toEqual(history.slice(-RECENT_LIMIT));
  // Dix minutes plus tard, les neuf premières paires ont fini : plus annoncées à l'écran.
  const later = await shown(f.ctx.a, at(10));
  expect(uncertain.filter((id) => later.get(id) === "Peut-être en cours")).toEqual(uncertain.slice(10));
  expect(live.filter((id) => later.get(id) === "En cours")).toEqual(live.slice(10));
  expect((await shown(f.ctx.b, now)).size).toBe(0);
});

it.each([
  ["octobre (03:00 redevient 02:00)", "2026-10-24T22:00:00Z", "2026-10-25T01:30:00Z"],
  ["mars (02:00 devient 03:00)", "2026-03-28T22:00:00Z", "2026-03-29T01:30:00Z"],
])("changement d'heure d'%s : « Peut-être en cours » jusqu'à sa vraie fin, à la minute près", async (_, start, end) => {
  const [startsAt, endsAt] = [new Date(start), new Date(end)];
  const id = await add({ startsAt, endsAt }, maybe);
  for (let n = 1; n <= RECENT_LIMIT + 1; n++) await add({ status: "ended", startsAt: new Date(startsAt.getTime() + n * 1000), endsAt: new Date(startsAt.getTime() + n * 2000) }, { status: "succeeded" });
  for (const now of [new Date(startsAt.getTime() + HOUR), new Date(endsAt.getTime() - 90 * MIN), new Date(endsAt.getTime() - MIN)]) {
    expect((await shown(f.ctx.a, now)).get(id)).toBe("Peut-être en cours");
  }
  for (const now of [endsAt, new Date(endsAt.getTime() + 30 * MIN)]) expect((await shown(f.ctx.a, now)).has(id)).toBe(false);
});

it("gérant d'un seul restaurant : il retrouve la sienne, jamais celle d'un autre restaurant du même client", async () => {
  const now = new Date("2026-11-26T09:30:00Z");
  const at = (m: number) => new Date(now.getTime() + m * MIN);
  const { db } = f.handle;
  const [here, there] = await db.insert(restaurants).values([{ clientId: f.ids.A, name: "Ici" }, { clientId: f.ids.A, name: "Là-bas" }]).returning();
  await db.update(screens).set({ restaurantId: here!.id }).where(eq(screens.id, f.ids.screenA));
  const [other] = await db.insert(screens).values({ clientId: f.ids.A, name: "Ailleurs", xiboDisplayId: 909, restaurantId: there!.id }).returning();
  const mine = await add({ startsAt: at(-600), endsAt: at(600) }, maybe);
  const theirs = await add({ startsAt: at(-600), endsAt: at(600) }, maybe, other!.id);
  for (let n = 1; n <= RECENT_LIMIT + 1; n++) await add({ status: "ended", startsAt: at(-300 + n), endsAt: at(-200 + n) }, { status: "succeeded" });
  const labels = await shown({ ...f.ctx.a, restaurantIds: [here!.id] }, now);
  expect(labels.get(mine)).toBe("Peut-être en cours");
  expect(labels.has(theirs)).toBe(false);
  const whole = await shown(f.ctx.a, now);
  expect([mine, theirs].map((id) => whole.get(id))).toEqual(["Peut-être en cours", "Peut-être en cours"]);
});
