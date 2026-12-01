// T10b2a : lecture `expressBroadcasts.preparedScreenIds` (écrans qu'une
// diffusion express accepterait) — même règle que la création, et isolation :
// jamais un écran d'un autre client, même préparé.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { makeExpressReady } from "@/test-utils/express-ready";
import { createFixture, type Fixture } from "./test-fixtures";

let f: Fixture;

beforeAll(async () => {
  f = await createFixture();
});
afterAll(async () => {
  await f.handle.close();
});

describe("écrans prêts pour une diffusion express", () => {
  it("un écran non préparé n'y est pas ; une fois préparé, il y est — pour son client seulement", async () => {
    expect(await f.data.expressBroadcasts.preparedScreenIds(f.ctx.a)).not.toContain(f.ids.screenA);
    await makeExpressReady(f.handle.db, { screenIds: [f.ids.screenA, f.ids.screenB] });
    const a = await f.data.expressBroadcasts.preparedScreenIds(f.ctx.a);
    const b = await f.data.expressBroadcasts.preparedScreenIds(f.ctx.b);
    expect([...a]).toEqual([f.ids.screenA]);
    expect([...b]).toEqual([f.ids.screenB]);
    // Admin dans l'espace de A : ceux de A seulement.
    expect([...(await f.data.expressBroadcasts.preparedScreenIds(f.ctx.adminAsA))]).toEqual([f.ids.screenA]);
    // Un écran sans client n'est jamais prêt.
    expect(await f.data.expressBroadcasts.preparedScreenIds(f.ctx.admin)).not.toContain(f.ids.screenFree);
  });
});
