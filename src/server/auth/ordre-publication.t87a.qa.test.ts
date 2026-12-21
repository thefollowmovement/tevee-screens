// QA T87a : ordre de lecture des médias au moment de publier. La position passe
// d'abord, puis la date d'ajout, et seulement ensuite l'identifiant ; même
// ordre pour l'équipe Tevee, hors espace ou dans l'espace du client.
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";
import { jobs, media, screenItems, screens } from "@/server/db/schema";
import { NotFoundError } from "./errors";
import { createFixture, type Fixture } from "./test-fixtures";

let f: Fixture;
beforeAll(async () => {
  f = await createFixture();
  const { db } = f.handle;
  await db.update(screens).set({ xiboPlaylistId: 901, xiboDisplayGroupId: 902 }).where(eq(screens.id, f.ids.screenA));
  await db.insert(jobs).values({ clientId: f.ids.A, type: "prepare_screen", status: "succeeded", createdByRole: "admin", payload: { screenId: f.ids.screenA } });
});
beforeEach(async () => {
  await f.handle.db.delete(screenItems).where(eq(screenItems.screenId, f.ids.screenA));
});
afterAll(() => f.handle.close());

/** `[identifiant, position, minute d'ajout]`, insérés dans cet ordre ; aucun média n'est encore dans Xibo. */
async function put(rows: [string, number, number][]) {
  const { db } = f.handle;
  for (const [id, position, minute] of rows) {
    await db.insert(media).values({ id: `m-${id}`, clientId: f.ids.A, name: `Média ${id}`, type: "image", sizeBytes: 10, mimeType: "image/png" });
    await db.insert(screenItems).values({ id, screenId: f.ids.screenA, mediaId: `m-${id}`, position, createdAt: new Date(Date.UTC(2026, 9, 25, 1, minute)) });
  }
}
const refusal = (ctx: Fixture["ctx"]["a"]) => f.data.publications.request(ctx, f.ids.screenA).then(() => "acceptée", (e: Error) => e.message);

it.each<[string, [string, number, number][], string]>([
  ["la date d'ajout passe avant l'identifiant", [["q1-a", 0, 9], ["q1-z", 0, 1], ["q1-m", 0, 5]], "Média q1-z"],
  ["la position passe avant la date d'ajout", [["q2-a", 1, 0], ["q2-z", 0, 9]], "Média q2-z"],
])("%s", async (_t, rows, expected) => {
  await put(rows);
  for (const ctx of [f.ctx.a, f.ctx.adminAsA, f.ctx.admin]) expect(await refusal(ctx)).toContain(expected);
  for (const [id] of rows) await f.handle.db.update(screenItems).set({ durationSeconds: 7 }).where(eq(screenItems.id, id));
  expect(await refusal(f.ctx.a)).toContain(expected);
  await expect(f.data.publications.request(f.ctx.b, f.ids.screenA)).rejects.toThrow(NotFoundError);
});
