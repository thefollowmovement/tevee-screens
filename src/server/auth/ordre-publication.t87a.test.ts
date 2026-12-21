// T87a : publier un écran dont plusieurs médias ont la même position. Le média
// cité dans le refus est toujours le même : position, date d'ajout, identifiant.
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import { jobs, media, screenItems, screens } from "@/server/db/schema";
import { NotFoundError } from "./errors";
import { createFixture, type Fixture } from "./test-fixtures";

let f: Fixture;
beforeAll(async () => {
  f = await createFixture();
});
afterAll(() => f.handle.close());

it("à position et date égales, l'identifiant départage ; un autre client ne peut pas publier cet écran", async () => {
  const { db } = f.handle;
  const createdAt = new Date("2026-10-25T01:00:00Z");
  await db.update(screens).set({ xiboPlaylistId: 901, xiboDisplayGroupId: 902 }).where(eq(screens.id, f.ids.screenA));
  await db.insert(jobs).values({ clientId: f.ids.A, type: "prepare_screen", status: "succeeded", createdByRole: "admin", payload: { screenId: f.ids.screenA } });
  await db.delete(screenItems).where(eq(screenItems.screenId, f.ids.screenA));
  for (const n of [3, 1, 4, 0, 2]) {
    await db.insert(media).values({ id: `egal-m${n}`, clientId: f.ids.A, name: `Média ${n}`, type: "image", sizeBytes: 10, mimeType: "image/png" });
    await db.insert(screenItems).values({ id: `egal-${n}`, screenId: f.ids.screenA, mediaId: `egal-m${n}`, position: 0, createdAt });
  }
  const refusal = () => f.data.publications.request(f.ctx.a, f.ids.screenA).then(() => null, (e: Error) => e.message);
  expect(await refusal()).toContain("Média 0");
  // Une ligne modifiée change de place dans la base, pas dans la lecture.
  await db.update(screenItems).set({ durationSeconds: 12 }).where(eq(screenItems.id, "egal-0"));
  expect(await refusal()).toContain("Média 0");
  await expect(f.data.publications.request(f.ctx.b, f.ids.screenA)).rejects.toThrow(NotFoundError);
  const published = await db.select().from(jobs).where(eq(jobs.type, "publish"));
  expect(published.filter((j) => j.payload.screenId === f.ids.screenA)).toEqual([]);
});
