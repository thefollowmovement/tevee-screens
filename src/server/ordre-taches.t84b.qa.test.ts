// QA T84b : deux tâches de la même milliseconde, à une microseconde d'écart.
// Dates écrites telles quelles en base (sans l'horloge des tests), identifiants
// dans les deux sens, tâches insérées dans les deux ordres : ce que voient le
// commerçant et l'équipe est toujours l'état de la plus récente.
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { and, eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createFixture, type Fixture } from "@/server/auth/test-fixtures";
import { listCampaignRows } from "@/server/campaigns/overview";
import { campaignJobHistory } from "@/server/campaigns/sync-state";
import { campaigns, jobs, media } from "@/server/db/schema";
import { listLibrary, mediaStateById } from "@/server/media/library";
import { getPublicationState } from "@/server/publish";
import { loadScreenCard } from "@/server/screens/overview";

type Statut = (typeof jobs.$inferInsert)["status"];
type Type = (typeof jobs.$inferInsert)["type"];

let f: Fixture;
let storageDir: string;
beforeAll(async () => {
  storageDir = mkdtempSync(path.join(os.tmpdir(), "t84b-qa-"));
  f = await createFixture();
});
afterAll(async () => {
  await f?.handle.close();
  rmSync(storageDir, { recursive: true, force: true });
});
beforeEach(async () => {
  await f.handle.db.delete(jobs);
});

/** Même milliseconde (1 h UTC, le jour du passage à l'heure d'hiver), microseconde choisie. */
const NOW = new Date("2026-10-25T01:00:30Z");
const instant = (micro: number) => sql`${`2026-10-25T01:00:00.123${String(micro).padStart(3, "0")}Z`}::timestamptz`;

interface Tache {
  type: Type;
  status: Statut;
}
const IDS = [
  ["a", "z"],
  ["z", "a"],
] as const;

/** Joue `verifier` pour les quatre cas : identifiants dans un sens ou l'autre, insertion dans un ordre ou l'autre. */
async function dansTousLesSens(payload: Record<string, unknown>, ancienne: Tache, recente: Tache, verifier: (ids: { ancienne: string; recente: string }) => Promise<void>) {
  for (const [idAncienne, idRecente] of IDS) {
    for (const inverse of [false, true]) {
      await f.handle.db.delete(jobs);
      const lignes = [
        { ...ancienne, id: idAncienne, createdAt: instant(500) },
        { ...recente, id: idRecente, createdAt: instant(501) },
      ];
      for (const l of inverse ? lignes.reverse() : lignes) await f.handle.db.insert(jobs).values({ clientId: f.ids.A, payload, ...l });
      await verifier({ ancienne: idAncienne, recente: idRecente });
    }
  }
}
const contextes = () => [f.ctx.a, f.ctx.admin, f.ctx.adminAsA];

describe("QA T84b : la tâche la plus récente, à la microseconde", () => {
  it("campagnes : échec récent affiché en échec, reprise récente affichée en cours (client, équipe, espace ouvert)", async () => {
    const [campagne] = await f.handle.db.select().from(campaigns).where(eq(campaigns.clientId, f.ids.A));
    const etat = async (i: number) =>
      (await listCampaignRows(contextes()[i]!, NOW, { data: f.data, library: [] })).find((r) => r.id === campagne!.id)?.sync?.kind;
    for (const [avant, apres, attendu] of [
      ["running", "failed", "failed"],
      ["waiting", "failed", "failed"],
      ["failed", "pending", "running"],
      ["failed", "succeeded", undefined],
    ] as const) {
      await dansTousLesSens({ campaignId: campagne!.id }, { type: "sync_campaign", status: avant }, { type: "sync_campaign", status: apres }, async (ids) => {
        for (const i of [0, 1, 2]) expect(await etat(i), `${avant} puis ${apres}`).toBe(attendu);
        const lues = await f.data.jobs.list(f.ctx.a, { type: "sync_campaign" });
        expect(campaignJobHistory(lues).get(campagne!.id)!.map((j) => j.id)).toEqual([ids.recente, ids.ancienne]);
        // L'autre client ne voit ni la campagne ni ses tâches.
        expect(await f.data.jobs.list(f.ctx.b)).toEqual([]);
        expect((await listCampaignRows(f.ctx.b, NOW, { data: f.data, library: [] })).map((r) => r.sync)).toEqual([null]);
      });
    }
  });

  it("médias : l'échec de l'envoi repris, l'échec de la suppression, l'envoi relancé", async () => {
    const [m] = await f.handle.db.select().from(media).where(and(eq(media.clientId, f.ids.A)));
    const deps = { data: f.data, storageDir };
    for (const [avant, apres, attendu] of [
      [{ type: "upload_media", status: "succeeded" }, { type: "upload_media", status: "failed" }, "upload_failed"],
      [{ type: "upload_media", status: "failed" }, { type: "upload_media", status: "running" }, "uploading"],
      [{ type: "upload_media", status: "failed" }, { type: "delete_media", status: "failed" }, "delete_failed"],
      [{ type: "delete_media", status: "failed" }, { type: "upload_media", status: "failed" }, "upload_failed"],
    ] as const) {
      await dansTousLesSens({ mediaId: m!.id }, avant, apres, async () => {
        for (const ctx of contextes()) {
          expect((await mediaStateById(ctx, m!.id, deps)).state.kind).toBe(attendu);
          expect((await listLibrary(ctx, {}, deps)).find((l) => l.id === m!.id)?.state.kind).toBe(attendu);
        }
        await expect(mediaStateById(f.ctx.b, m!.id, deps)).rejects.toThrow();
        expect(await f.data.jobs.latestMediaJobs(f.ctx.b, [m!.id])).toEqual([]);
      });
    }
  });

  it("médias : dernière tâche et tâche active, la plus récente d'abord, pour plusieurs médias mêlés", async () => {
    const [m] = await f.handle.db.select().from(media).where(eq(media.clientId, f.ids.A));
    const autres = ["m-1", "m-2", "m-3"];
    for (const [i, mediaId] of [m!.id, ...autres].entries()) {
      await f.handle.db.insert(jobs).values([
        { id: `z${i}`, clientId: f.ids.A, type: "upload_media", status: "running", payload: { mediaId }, createdAt: instant(10 + i) },
        { id: `a${i}`, clientId: f.ids.A, type: "delete_media", status: "failed", payload: { mediaId }, createdAt: instant(900 - i) },
      ]);
    }
    const lues = await f.data.jobs.latestMediaJobs(f.ctx.a, [m!.id, ...autres]);
    expect(lues).toHaveLength(8);
    for (const mediaId of [m!.id, ...autres]) {
      expect(lues.filter((j) => j.payload.mediaId === mediaId).map((j) => j.type)).toEqual(["delete_media", "upload_media"]);
    }
  });

  it("captures : échec récent signalé, nouvelle demande récente qui l'efface", async () => {
    const screenId = f.ids.screenA;
    const payload = { screenId };
    await dansTousLesSens(payload, { type: "screenshot", status: "succeeded" }, { type: "screenshot", status: "failed" }, async ({ recente }) => {
      for (const ctx of contextes()) expect((await loadScreenCard(ctx, screenId, NOW, { data: f.data })).captureFailureId).toBe(recente);
      await expect(loadScreenCard(f.ctx.b, screenId, NOW, { data: f.data })).rejects.toThrow();
    });
    await dansTousLesSens(payload, { type: "screenshot", status: "failed" }, { type: "screenshot", status: "running" }, async () => {
      expect((await loadScreenCard(f.ctx.a, screenId, NOW, { data: f.data })).captureFailureId).toBeNull();
    });
  });

  it("publication d'un écran : jamais l'état de la précédente", async () => {
    const screenId = f.ids.screenA;
    for (const [avant, apres] of [["running", "failed"], ["failed", "running"], ["succeeded", "failed"], ["failed", "succeeded"]] as const) {
      await dansTousLesSens({ screenId }, { type: "publish", status: avant }, { type: "publish", status: apres }, async ({ recente }) => {
        for (const ctx of contextes()) {
          const p = await getPublicationState(ctx, screenId, f.data);
          expect(p.jobId).toBe(recente);
          expect(p.canRetry).toBe(apres === "failed");
        }
        await expect(getPublicationState(f.ctx.b, screenId, f.data)).rejects.toThrow();
      });
    }
  });
});
