// T196 (QA) — parcours de bout en bout contre le Xibo simulé : un gérant
// (limité à son restaurant) modifie une campagne en ajoutant un écran, la
// met en pause puis la reprend, alors qu'un lien vers l'écran du client B a
// été posé par erreur en base. À chaque étape la tâche de synchro réussit,
// les passages visent les seuls écrans de A, rien n'est écrit pour B.
// Dates relatives à l'horloge du banc (règle T38) : aucune date fixe.
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { createDataAccess, type AccessContext, type DataAccess } from "@/server/auth";
import { addDays, parisDayOf } from "@/server/campaigns/calendar";
import { createCampaign, pauseCampaign, resumeCampaign, updateCampaign, type CampaignFormInput } from "@/server/campaigns/service";
import { campaignScreens, jobs, screens, userRestaurants, users } from "@/server/db/schema";
import { assignScreen } from "@/server/screens/assignment";
import { XIBO_EVENT_TYPE } from "@/server/xibo";
import { expressWorkerHelpers } from "@/test-utils/express-worker";
import { closeSharedDatabase, createBench, type Bench } from "./test-utils";

let b: Bench;
let data: DataAccess;
let gerant: AccessContext;
const db = () => b.handle.db;
const now = () => b.deps.now();
const { runAll, makeMedia } = expressWorkerHelpers(() => b, () => data);
const group = { A1: 0, A3: 0, B: 0 };

beforeEach(async () => {
  b = await createBench({ jobRetryBaseMs: 0 }, { collectDelayMs: 0 });
  data = createDataAccess(db());
  for (const [screenId, clientId, name] of [
    [b.ids.screen1, b.ids.A, "Vitrine"],
    [b.ids.screen3, b.ids.A, "Caisse"],
    [b.ids.screen2, b.ids.B, "Comptoir B"],
  ] as const) {
    await db().update(screens).set({ clientId: null, restaurantId: null }).where(eq(screens.id, screenId));
    await assignScreen(b.ctx.admin, screenId, clientId, name, { data, storageDir: b.deps.config.storageDir });
  }
  await runAll();
  await db().update(screens).set({ restaurantId: b.ids.restaurantA }).where(eq(screens.id, b.ids.screen1));
  await db().update(screens).set({ restaurantId: b.ids.restaurantA }).where(eq(screens.id, b.ids.screen3));
  const groupOf = async (id: string) => (await db().select().from(screens).where(eq(screens.id, id)))[0]!.xiboDisplayGroupId!;
  group.A1 = await groupOf(b.ids.screen1);
  group.A3 = await groupOf(b.ids.screen3);
  group.B = await groupOf(b.ids.screen2);
  const [g] = await db()
    .insert(users)
    .values({ email: "gerant-qa196@example.com", name: "Gérant", role: "client", clientId: b.ids.A, limitedToRestaurants: true })
    .returning();
  await db().insert(userRestaurants).values({ userId: g!.id, restaurantId: b.ids.restaurantA, clientId: b.ids.A });
  gerant = { userId: g!.id, role: "client", clientId: b.ids.A, restaurantIds: [b.ids.restaurantA] };
});
afterEach(async () => {
  await b?.close();
});
afterAll(closeSharedDatabase);

const job = async (id: string) => (await db().select().from(jobs).where(eq(jobs.id, id)))[0]!;
const campaignGroups = () =>
  [...b.mock.state.events.values()].filter((e) => e.eventTypeId === XIBO_EVENT_TYPE.campaign).flatMap((e) => e.displayGroupIds);
const foreignLink = (campaignId: string) => db().insert(campaignScreens).values({ campaignId, screenId: b.ids.screen2 });

describe("T196 QA — parcours gérant contre le Xibo simulé, avec un lien vers l'écran de B", () => {
  it("modification (écran ajouté), pause puis reprise : chaque tâche réussit, passages sur les écrans de A seulement", async () => {
    const today = parisDayOf(now());
    const mediaId = await makeMedia(b.ids.A, "promo-qa196");
    const input = (screenIds: string[]) =>
      ({
        name: "Happy hour",
        frequency: "daily",
        allDay: true,
        startTime: "",
        endTime: "",
        startDate: today,
        endDate: addDays(today, 30),
        mode: "replace",
        mediaIds: [mediaId],
        screenIds,
      }) as unknown as CampaignFormInput;
    const { campaign, job: created } = await createCampaign(gerant, input([b.ids.screen1]), { data, now: now() });
    await runAll();
    expect((await job(created.id)).status).toBe("succeeded");

    // 1. Lien étranger posé, puis le gérant ajoute « Caisse » : réussi, le lien vers B disparaît.
    await foreignLink(campaign.id);
    const { job: updated } = await updateCampaign(gerant, campaign.id, input([b.ids.screen3, b.ids.screen1]), { data, now: now() });
    await runAll();
    const u = await job(updated.id);
    expect(u.status, u.error ?? "").toBe("succeeded");
    expect(new Set(campaignGroups())).toEqual(new Set([group.A1, group.A3]));
    const linked = (await db().select().from(campaignScreens).where(eq(campaignScreens.campaignId, campaign.id))).map((l) => l.screenId);
    expect(linked.sort()).toEqual([b.ids.screen1, b.ids.screen3].sort());

    // 2. Pause : plus aucun passage de la campagne.
    const { job: paused } = await pauseCampaign(gerant, campaign.id, { data, now: now() });
    await runAll();
    expect((await job(paused.id)).status).toBe("succeeded");
    expect(campaignGroups()).toEqual([]);

    // 3. Lien étranger reposé pendant la pause, puis reprise : réussie, rien pour B.
    await foreignLink(campaign.id);
    const { job: resumed } = await resumeCampaign(gerant, campaign.id, { data, now: now() });
    await runAll();
    const r = await job(resumed.id);
    expect(r.status, r.error ?? "").toBe("succeeded");
    expect(new Set(campaignGroups())).toEqual(new Set([group.A1, group.A3]));
    expect(campaignGroups()).not.toContain(group.B);
  });
});
