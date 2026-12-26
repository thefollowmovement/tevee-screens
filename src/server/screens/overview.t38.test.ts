// T38 : « Mes écrans » sans aucun écran → le contenu des écrans n'est pas lu.
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import { createDataAccess } from "@/server/auth";
import { createFixture, type Fixture } from "@/server/auth/test-fixtures";
import { screens } from "@/server/db/schema";
import { withQueryLog, type LoggedQuery } from "@/test-utils/query-log";
import { loadScreensOverview } from "./overview";

let f: Fixture;
beforeAll(async () => {
  f = await createFixture();
});
afterAll(() => f.handle.close());

it("aucune lecture de `screen_items` sans écran ; une seule avec un écran", async () => {
  const log: LoggedQuery[] = [];
  const data = createDataAccess(withQueryLog(f.handle.db, log).db);
  const contentReads = () => log.filter(({ query }) => query.includes('"screen_items"')).length;

  expect((await loadScreensOverview(f.ctx.a, new Date(), { data })).total).toBe(1);
  expect(contentReads()).toBe(1);

  await f.handle.db.update(screens).set({ clientId: null, restaurantId: null }).where(eq(screens.clientId, f.ids.A));
  log.length = 0;
  expect(await loadScreensOverview(f.ctx.a, new Date(), { data })).toMatchObject({ total: 0, screens: [] });
  expect(log.length).toBeGreaterThan(0);
  expect(contentReads()).toBe(0);
});
