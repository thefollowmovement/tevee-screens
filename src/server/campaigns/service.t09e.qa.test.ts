// QA T09e : bout en bout côté service (base PGlite) — 24:00 enregistré et relu,
// nom avec emoji refusé sans rien écrire, copie d'un ancien nom avec emoji,
// isolation (un autre client ne peut pas copier).
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createFixture, type Fixture } from "@/server/auth/test-fixtures";
import { campaignXiboEvents, campaigns, jobs, media, screens } from "@/server/db/schema";
import { CAMPAIGN_MESSAGES as M } from "./index";
import { CampaignFormError, createCampaign, duplicateCampaign, getCampaign, updateCampaign, type CampaignFormInput } from "./service";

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
  startTime: "23:30",
  endTime: "24:00",
  startDate: "2026-12-01",
  endDate: "2026-12-31",
  mode: "replace",
  mediaIds: [f.ids.mediaA],
  screenIds: [f.ids.screenA],
  ...patch,
});
async function errorsOf(p: Promise<unknown>) {
  const e = await p.then(() => null, (x: unknown) => x);
  expect(e).toBeInstanceOf(CampaignFormError);
  return (e as CampaignFormError).errors;
}

describe("QA T09e — service", () => {
  it("23:30 → 24:00 (« jusqu'à minuit ») : enregistré et relu à 24:00", async () => {
    const { campaign } = await createCampaign(f.ctx.a, formA(), opts());
    const back = await getCampaign(f.ctx.a, campaign.id, opts());
    expect(back.startTime).toBe("23:30");
    expect(back.endTime).toBe("24:00");
  });

  it.each(["Café ☕", "Merci 🫶", "Soirée 🇫🇷", "Menu 1️⃣", "  🎉  "])("création « %s » refusée, aucune ligne", async (name) => {
    const before = (await f.handle.db.select().from(campaigns)).length;
    expect((await errorsOf(createCampaign(f.ctx.a, formA({ name }), opts()))).name).toBe(M.nameEmoji);
    expect((await f.handle.db.select().from(campaigns)).length).toBe(before);
  });

  it.each(["Noël", "Menu 2€", "L'Été — Promo", "50 %", "Marque ®", "« Soldes » ™ ©"])("création « %s » acceptée", async (name) => {
    const { campaign } = await createCampaign(f.ctx.a, formA({ name }), opts());
    expect((await getCampaign(f.ctx.a, campaign.id, opts())).name).toBe(name);
  });

  it("copie d'un ancien nom avec emoji : la copie garde l'emoji ; la modifier sans retirer l'emoji est refusé", async () => {
    const { campaign } = await createCampaign(f.ctx.a, formA(), opts());
    await f.handle.db.update(campaigns).set({ name: "Café ☕" }).where(eq(campaigns.id, campaign.id));
    const copy = await duplicateCampaign(f.ctx.a, campaign.id, opts());
    expect(copy.name).toBe("Copie de Café ☕");
    expect((await errorsOf(updateCampaign(f.ctx.a, copy.id, formA({ name: copy.name }), opts()))).name).toBe(M.nameEmoji);
    // L'original n'est pas touché.
    expect((await getCampaign(f.ctx.a, campaign.id, opts())).name).toBe("Café ☕");
  });

  it("un autre client ne peut ni copier ni modifier la campagne (même avec un nom valide)", async () => {
    const { campaign } = await createCampaign(f.ctx.a, formA(), opts());
    await expect(duplicateCampaign(f.ctx.b, campaign.id, opts())).rejects.toThrow();
    await expect(updateCampaign(f.ctx.b, campaign.id, formA({ name: "Noël" }), opts())).rejects.toThrow();
    expect((await getCampaign(f.ctx.a, campaign.id, opts())).name).toBe("Happy hour");
  });
});
