// T09e (réponse 5 de Mehdi) : le service refuse un nom avec emoji à la
// création et à la modification ; un nom déjà enregistré n'est jamais modifié.
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createFixture, type Fixture } from "@/server/auth/test-fixtures";
import { campaignXiboEvents, campaigns, jobs, media, screens } from "@/server/db/schema";
import { CAMPAIGN_MESSAGES as M } from "./index";
import {
  CampaignFormError,
  createCampaign,
  duplicateCampaign,
  getCampaign,
  updateCampaign,
  type CampaignFormInput,
} from "./service";

let f: Fixture;
const NOW = new Date("2026-11-26T09:00:00Z");

beforeEach(async () => {
  f = await createFixture();
  const { db } = f.handle;
  await db.update(media).set({ xiboMediaId: 9001 }).where(eq(media.id, f.ids.mediaA));
  await db.update(screens).set({ xiboPlaylistId: 301 }).where(eq(screens.id, f.ids.screenA));
  await db.insert(jobs).values([
    { clientId: f.ids.A, type: "prepare_screen", status: "succeeded", createdByRole: "admin", payload: { screenId: f.ids.screenA } },
  ]);
  await db.delete(campaignXiboEvents);
});
afterEach(async () => {
  await f.handle.close();
});

const opts = () => ({ data: f.data, now: NOW });
const formA = (patch: Partial<CampaignFormInput> = {}): CampaignFormInput => ({
  name: "Happy hour",
  frequency: "daily",
  allDay: false,
  startTime: "17:00",
  endTime: "19:00",
  startDate: "2026-12-01",
  endDate: "2026-12-31",
  mode: "replace",
  mediaIds: [f.ids.mediaA],
  screenIds: [f.ids.screenA],
  ...patch,
});

async function nameErrorOf(p: Promise<unknown>): Promise<string | undefined> {
  const error = await p.then(
    () => null,
    (e: unknown) => e,
  );
  expect(error).toBeInstanceOf(CampaignFormError);
  return (error as CampaignFormError).errors.name;
}

describe("T09e — emojis dans le nom (service)", () => {
  it("création refusée avec le message, rien d'enregistré", async () => {
    expect(await nameErrorOf(createCampaign(f.ctx.a, formA({ name: "Happy hour 🍻" }), opts()))).toBe(M.nameEmoji);
    const names = (await f.handle.db.select().from(campaigns)).map((c) => c.name);
    expect(names).not.toContain("Happy hour 🍻");
  });

  it("modification refusée, le nom enregistré ne change pas", async () => {
    const { campaign } = await createCampaign(f.ctx.a, formA(), opts());
    expect(await nameErrorOf(updateCampaign(f.ctx.a, campaign.id, formA({ name: "Happy 👨‍👩‍👧" }), opts()))).toBe(
      M.nameEmoji,
    );
    expect((await getCampaign(f.ctx.a, campaign.id, opts())).name).toBe("Happy hour");
  });

  it("nom ancien avec emoji : relu et copié tel quel, jamais réécrit", async () => {
    const { campaign } = await createCampaign(f.ctx.a, formA(), opts());
    await f.handle.db.update(campaigns).set({ name: "Noël 🎄" }).where(eq(campaigns.id, campaign.id));
    expect((await getCampaign(f.ctx.a, campaign.id, opts())).name).toBe("Noël 🎄");
    const copy = await duplicateCampaign(f.ctx.a, campaign.id, opts());
    expect(copy.name).toBe("Copie de Noël 🎄");
    // Un nouvel enregistrement est contrôlé : il faut retirer l'emoji.
    expect(await nameErrorOf(updateCampaign(f.ctx.a, campaign.id, formA({ name: "Noël 🎄" }), opts()))).toBe(M.nameEmoji);
    await updateCampaign(f.ctx.a, campaign.id, formA({ name: "Noël" }), opts());
    expect((await getCampaign(f.ctx.a, campaign.id, opts())).name).toBe("Noël");
  });
});
