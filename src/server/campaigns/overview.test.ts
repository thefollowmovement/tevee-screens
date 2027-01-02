// T09c : « mise à jour des écrans » d'une ligne = dernière tâche sync_campaign.
// Deux tâches de la même milliseconde : l'ordre de la base est respecté (T84b, elle
// connaît la microseconde). Même microseconde : `taches-meme-milliseconde.t84b`.
import { describe, expect, it } from "vitest";
import type { AccessContext, Campaign, DataAccess, Job } from "@/server/auth";
import { listCampaignRows } from "./overview";

const createdAt = new Date("2026-11-25T09:00:00Z");
const campaign = {
  id: "camp-1",
  clientId: "client-a",
  name: "Promo",
  frequency: "daily",
  weekdays: [],
  allDay: true,
  startTime: null,
  endTime: null,
  startDate: "2026-11-20",
  endDate: "2026-12-31",
  mode: "rotation",
  status: "active",
  priority: 0,
  deletingAt: null,
  xiboCampaignId: null,
  xiboLayoutIds: [],
  xiboContentKey: null,
  createdAt,
  updatedAt: createdAt,
} as unknown as Campaign;

const job = (id: string, status: string): Job =>
  ({ id, type: "sync_campaign", status, payload: { campaignId: "camp-1" }, error: "échec", createdAt }) as unknown as Job;

function fakeData(jobs: Job[]): DataAccess {
  return {
    campaigns: { list: async () => [campaign], mediaByCampaign: async () => new Map(), screensByCampaign: async () => new Map(), accessInfo: async () => new Map() },
    screens: { list: async () => [] },
    jobs: { list: async () => jobs },
  } as unknown as DataAccess;
}

describe("listCampaignRows : tâches créées au même instant", () => {
  it("ordre de la base respecté, quels que soient les identifiants", async () => {
    const ctx = {} as AccessContext;
    const now = new Date("2026-11-25T10:00:00Z");
    const a = job("job-a", "failed");
    const b = job("job-b", "running");
    const syncOf = async (order: Job[]) => (await listCampaignRows(ctx, now, { data: fakeData(order), library: [] }))[0]?.sync;
    expect(await syncOf([b, a])).toEqual({ kind: "running" });
    expect(await syncOf([a, b])).toMatchObject({ kind: "failed" });
  });
});
