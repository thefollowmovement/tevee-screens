// T103 — « Revérifier » (page « Écarts avec Xibo ») : une campagne en pause,
// terminée ou retirée de l'écran dont la dernière mise à jour (`sync_campaign`)
// a échoué passe peut-être encore à l'écran. Le résultat n'est plus « aucun
// écart » mais « vérification partielle », avec le nom de la campagne, tant
// qu'une mise à jour plus récente n'a pas réussi ou que la campagne n'a pas été
// supprimée (décision de Mehdi du 2026-12-24). Banc : PGlite + Xibo simulé.
// Aucune date fixe : tout est calculé depuis l'horloge du banc (règle T38).
import { and, desc, eq, sql } from "drizzle-orm";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { nextId } from "../../mock-xibo/state";
import { loadDriftsPage } from "@/server/admin/drifts";
import { parseReconcileResult, reconcileCheckView } from "@/server/admin/reconcile-check";
import { createDataAccess, type AccessContext, type DataAccess } from "@/server/auth";
import { createCampaign, deleteCampaign, pauseCampaign, resumeCampaign } from "@/server/campaigns/service";
import { alerts, campaignScreens, campaignXiboEvents, campaigns, jobs, media, screens } from "@/server/db/schema";
import { assignScreen } from "@/server/screens/assignment";
import { withQueryLog, type LoggedQuery } from "@/test-utils/query-log";
import { JOB_HANDLERS } from "./jobs/handlers";
import { runNextJob } from "./jobs/runner";
import { RECONCILE_DRIFT_ALERT, readExpected } from "./reconcile";
import { closeSharedDatabase, createBench, type Bench } from "./test-utils";

const DAY = 86_400_000;
const MINUTE = 60_000;

let b: Bench;
let data: DataAccess;

beforeEach(async () => {
  b = await createBench({ jobRetryBaseMs: 0 });
  data = createDataAccess(b.handle.db);
  await prepare(b.ids.screen1, b.ids.A, "Vitrine");
});
afterEach(async () => {
  await b?.close();
});
afterAll(closeSharedDatabase);

async function runAll(maxRuns = 80) {
  for (let i = 0; i < maxRuns; i++) if (!(await runNextJob(b.deps, JOB_HANDLERS))) return;
}

/** Jour (AAAA-MM-JJ) à `d` jours de l'horloge du banc. */
const day = (d: number) => new Date(b.deps.now().getTime() + d * DAY).toISOString().slice(0, 10);

/** Écran remis à zéro puis attribué et préparé dans le Xibo simulé. */
async function prepare(screenId: string, clientId: string, name: string) {
  await b.handle.db.update(screens).set({ clientId: null }).where(eq(screens.id, screenId));
  await assignScreen(b.ctx.admin, screenId, clientId, name, { data, storageDir: b.deps.config.storageDir });
  await runAll();
}

/** Image du client, déjà envoyée dans le Xibo simulé. */
async function addMedia(clientId: string): Promise<string> {
  const xiboMediaId = nextId(b.mock.state, "media");
  b.mock.state.media.set(xiboMediaId, {
    mediaId: xiboMediaId,
    name: `tevee-media-${xiboMediaId}`,
    mediaType: "image",
    storedAs: `${xiboMediaId}.bin`,
    fileName: "visuel",
    fileSize: 10,
    duration: 10,
    retired: 0,
    folderId: 1,
    tags: null,
    contentType: "image/png",
    bytes: new Uint8Array([1]),
  });
  const [row] = await b.handle.db
    .insert(media)
    .values({ clientId, name: "Visuel", type: "image", sizeBytes: 10, mimeType: "image/png", xiboMediaId })
    .returning();
  return row!.id;
}

/** Campagne en cours toute la journée, envoyée sur l'écran (sa tâche a réussi). */
async function addCampaign(name: string, options: { ctx?: AccessContext; clientId?: string; screenId?: string } = {}) {
  const ctx = options.ctx ?? b.ctx.a;
  const mediaId = await addMedia(options.clientId ?? b.ids.A);
  const { campaign } = await createCampaign(
    ctx,
    {
      name,
      frequency: "daily",
      allDay: true,
      startTime: null,
      endTime: null,
      startDate: day(0),
      endDate: day(30),
      mode: "replace",
      mediaIds: [mediaId],
      screenIds: [options.screenId ?? b.ids.screen1],
    },
    { data, now: b.deps.now() },
  );
  await runAll();
  return campaign.id;
}

const lastSync = async (campaignId: string) =>
  (
    await b.handle.db
      .select()
      .from(jobs)
      .where(and(eq(jobs.type, "sync_campaign"), sql`${jobs.payload} ->> 'campaignId' = ${campaignId}`))
      .orderBy(desc(jobs.createdAt), desc(jobs.id))
      .limit(1)
  )[0]!;

/** La tâche n'a pas pu passer (Xibo injoignable jusqu'au dernier essai) : rien n'a changé dans Xibo. */
const markFailed = (jobId: string) =>
  b.handle.db
    .update(jobs)
    .set({ status: "failed", error: "Xibo injoignable.", finishedAt: b.deps.now() })
    .where(eq(jobs.id, jobId));

/** Pause demandée par le commerçant, mais sa tâche échoue : le passage reste dans Xibo. */
async function pauseFails(campaignId: string, ctx: AccessContext = b.ctx.a) {
  const { job } = await pauseCampaign(ctx, campaignId, { data });
  await markFailed(job.id);
}

/** Dernière mise à jour de la campagne en échec (tâche plus récente que les autres). */
async function failedUpdate(campaignId: string, clientId = b.ids.A) {
  const previous = await lastSync(campaignId);
  await b.handle.db.insert(jobs).values({
    clientId,
    type: "sync_campaign",
    payload: previous.payload,
    status: "failed",
    error: "Xibo injoignable.",
    createdByRole: "client",
    createdAt: new Date(previous.createdAt.getTime() + MINUTE),
    finishedAt: new Date(previous.createdAt.getTime() + MINUTE),
  });
}

async function reverify(screenId = b.ids.screen1) {
  const { job } = await data.jobs.requestReconcile(b.ctx.admin, screenId);
  await runAll();
  const [done] = await b.handle.db.select().from(jobs).where(eq(jobs.id, job.id));
  const now = b.deps.now();
  return {
    result: parseReconcileResult(done!.payload),
    state: reconcileCheckView(done!, now, "fr", { showCampaigns: true }).state,
    fr: reconcileCheckView(done!, now, "fr", { showCampaigns: true }).text,
    en: reconcileCheckView(done!, now, "en", { showCampaigns: true }).text,
  };
}

const openDrifts = async () =>
  (await b.handle.db.select().from(alerts).where(and(eq(alerts.type, RECONCILE_DRIFT_ALERT), eq(alerts.resolved, false)))).map(
    (a) => a.details.kind,
  );

const CLEAN = { outcome: "checked", drifts: 0 };
const PARTIAL = { outcome: "checked", drifts: 0, partial: true };
const named = (...names: string[]) => ({ ...PARTIAL, campaigns: names });

const FR_ONE = (name: string) =>
  `La campagne «\u00a0${name}\u00a0» n'est plus prévue sur cet écran, mais sa dernière mise à jour a échoué\u00a0: elle passe peut-être encore.`;
const EN_ONE = (name: string) =>
  `Campaign “${name}” is no longer scheduled on this screen, but its last update failed: it may still be showing.`;

describe("campagne plus attendue dont la dernière mise à jour a échoué : vérification partielle, campagne nommée", () => {
  it("en pause : partielle nommée, et le message reste à la vérification suivante", async () => {
    const id = await addCampaign("Happy hour");
    expect((await reverify()).result).toEqual(CLEAN);
    const recorded = await b.handle.db.select().from(campaignXiboEvents).where(eq(campaignXiboEvents.campaignId, id));
    await pauseFails(id);
    // Le passage est toujours dans Xibo : la campagne passe peut-être encore.
    expect(b.mock.state.events.has(recorded[0]!.xiboEventId)).toBe(true);

    const first = await reverify();
    expect(first.result).toEqual(named("Happy hour"));
    expect(first.state).toBe("partial");
    expect(first.fr).toContain("vérification partielle");
    expect(first.fr).not.toContain("aucun écart.");
    expect(first.fr.endsWith(` ${FR_ONE("Happy hour")}`)).toBe(true);
    expect(await openDrifts()).toEqual([]);

    expect((await reverify()).result).toEqual(named("Happy hour"));
  });

  it("terminée : partielle nommée ; terminée et mise à jour réussie : aucun écart (inchangé)", async () => {
    const id = await addCampaign("Soldes d'hiver");
    await b.handle.db.update(campaigns).set({ startDate: day(-6), endDate: day(-2) }).where(eq(campaigns.id, id));
    expect((await reverify()).result).toEqual(CLEAN);
    await failedUpdate(id);
    expect(await reverify()).toMatchObject({ result: named("Soldes d'hiver"), state: "partial" });
    expect(await openDrifts()).toEqual([]);
  });

  it("retirée de l'écran (passage encore enregistré sur son groupe) : partielle nommée", async () => {
    const id = await addCampaign("Menu du midi");
    // Le commerçant retire l'écran de la campagne ; la mise à jour qui devait retirer le passage échoue.
    await b.handle.db.delete(campaignScreens).where(eq(campaignScreens.campaignId, id));
    await failedUpdate(id);
    expect(await reverify()).toMatchObject({ result: named("Menu du midi"), state: "partial" });
    expect(await openDrifts()).toEqual([]);
  });

  it("échec puis mise à jour plus récente réussie : plus de message", async () => {
    const id = await addCampaign("Happy hour");
    await pauseFails(id);
    expect((await reverify()).result).toEqual(named("Happy hour"));
    // Le commerçant reprend la campagne : la mise à jour réussit.
    await resumeCampaign(b.ctx.a, id, { data, now: b.deps.now() });
    await runAll();
    expect((await lastSync(id)).status).toBe("succeeded");
    const resumed = await reverify();
    expect(resumed.result).toEqual(CLEAN);
    expect(resumed.fr).not.toContain("Happy hour");
    // Puis la met en pause, et cette fois tout passe : toujours aucun écart.
    await pauseCampaign(b.ctx.a, id, { data });
    await runAll();
    expect(await reverify()).toMatchObject({ result: CLEAN, state: "clean" });
  });

  it("campagne supprimée : plus de message (et rien d'inconnu sur l'écran)", async () => {
    const id = await addCampaign("Happy hour");
    await pauseFails(id);
    expect((await reverify()).result).toEqual(named("Happy hour"));
    await deleteCampaign(b.ctx.a, id, { data });
    await runAll();
    expect(await b.handle.db.select().from(campaigns).where(eq(campaigns.id, id))).toEqual([]);
    expect(await reverify()).toMatchObject({ result: CLEAN, state: "clean" });
    expect(await openDrifts()).toEqual([]);
  });

  it("campagne en cours : comportement inchangé (aucun écart, ou partielle sans nom après un échec, T51)", async () => {
    const id = await addCampaign("Happy hour");
    expect(await reverify()).toMatchObject({ result: CLEAN, state: "clean" });
    await failedUpdate(id);
    const failed = await reverify();
    expect(failed.result).toEqual(PARTIAL);
    expect(failed.fr).not.toContain("Happy hour");
    expect(failed.en).not.toContain("Happy hour");
  });

  it("campagne en pause sans échec : aucun écart (inchangé)", async () => {
    const id = await addCampaign("Happy hour");
    await pauseCampaign(b.ctx.a, id, { data });
    await runAll();
    expect(await reverify()).toMatchObject({ result: CLEAN, state: "clean" });
  });
});

describe("textes FR et EN", () => {
  it("une campagne, puis deux (ordre alphabétique), dans les deux langues", async () => {
    const happy = await addCampaign("Happy hour");
    await pauseFails(happy);
    const one = await reverify();
    expect(one.fr.endsWith(`Aucun écart sur la partie comparée. ${FR_ONE("Happy hour")}`)).toBe(true);
    expect(one.fr).toMatch(/^Revérifié .+\u00a0: vérification partielle, /);
    expect(one.en).toMatch(/^Checked again .+: partial check, /);
    expect(one.en.endsWith(`No differences on the compared part. ${EN_ONE("Happy hour")}`)).toBe(true);

    const brunch = await addCampaign("Brunch");
    await pauseFails(brunch);
    const two = await reverify();
    expect(two.result).toEqual(named("Brunch", "Happy hour"));
    expect(
      two.fr.endsWith(
        " Les campagnes «\u00a0Brunch\u00a0», «\u00a0Happy hour\u00a0» ne sont plus prévues sur cet écran, mais leur dernière mise à jour a échoué\u00a0: elles passent peut-être encore.",
      ),
    ).toBe(true);
    expect(
      two.en.endsWith(
        " Campaigns “Brunch”, “Happy hour” are no longer scheduled on this screen, but their last update failed: they may still be showing.",
      ),
    ).toBe(true);
    // Le nom seul : ni numéro Xibo, ni chemin, ni code.
    for (const text of [two.fr, two.en]) expect(text).not.toMatch(/\d{3}|\/|Xibo|sync_campaign|campaignId/);
  });

  it("nom avec des caractères spéciaux : écrit tel quel, sans casse, et échappé à l'affichage", async () => {
    const name = `Promo <b>"Noël" & 'Été'</b> {names} $&`;
    const id = await addCampaign(name);
    await pauseFails(id);
    const check = await reverify();
    expect(check.result).toEqual(named(name));
    expect(check.fr.endsWith(` ${FR_ONE(name)}`)).toBe(true);
    expect(check.en.endsWith(` ${EN_ONE(name)}`)).toBe(true);
    const html = renderToStaticMarkup(createElement("p", null, check.fr));
    expect(html).toContain("Promo &lt;b&gt;&quot;Noël&quot; &amp; &#x27;Été&#x27;&lt;/b&gt; {names} $&amp;");
    expect(html).not.toContain("<b>");
  });
});

describe("isolation des clients", () => {
  it("chaque écran ne nomme que les campagnes de son client, même avec un passage d'un autre client enregistré sur son groupe", async () => {
    await prepare(b.ids.screen2, b.ids.B, "Comptoir");
    const happy = await addCampaign("Happy hour");
    const croissants = await addCampaign("Croissants", { ctx: b.ctx.b, clientId: b.ids.B, screenId: b.ids.screen2 });
    await pauseFails(happy);
    await pauseFails(croissants, b.ctx.b);
    // Données incohérentes : un passage de la campagne de B enregistré sur le groupe de l'écran de A.
    const [screen1] = await b.handle.db.select().from(screens).where(eq(screens.id, b.ids.screen1));
    await b.handle.db
      .insert(campaignXiboEvents)
      .values({ campaignId: croissants, displayGroupId: screen1!.xiboDisplayGroupId!, xiboEventId: 990_001 });

    const a = await reverify(b.ids.screen1);
    expect(a.result).toEqual(named("Happy hour"));
    expect(a.fr).not.toContain("Croissants");
    const other = await reverify(b.ids.screen2);
    expect(other.result).toEqual(named("Croissants"));
    expect(other.fr).not.toContain("Happy hour");

    // Page « Écarts avec Xibo » (équipe Tevee) : chaque carte d'écran garde les noms de son client.
    const page = await loadDriftsPage(b.ctx.admin, b.deps.now(), { data });
    const card = (screenId: string) => page.groups.find((g) => g.screenId === screenId)!;
    expect(card(b.ids.screen1).check!.text).toContain("«\u00a0Happy hour\u00a0»");
    expect(card(b.ids.screen1).check!.text).not.toContain("Croissants");
    expect(card(b.ids.screen2).check!.text).toContain("«\u00a0Croissants\u00a0»");
    expect(card(b.ids.screen2).check!.text).not.toContain("Happy hour");
    expect(page.incomplete).toBe(true);
  });
});

describe("écran libéré ou réattribué : jamais les noms de l'ancien client", () => {
  it("la carte de l'écran ne cite plus « Happy hour » (FR et EN), une fois libéré puis attribué à B", async () => {
    const id = await addCampaign("Happy hour");
    await pauseFails(id);
    expect((await reverify()).result).toEqual(named("Happy hour"));
    const card = async (locale: "fr" | "en") =>
      (await loadDriftsPage(b.ctx.admin, b.deps.now(), { data, locale })).groups.find((g) => g.screenId === b.ids.screen1);
    expect((await card("fr"))!.check!.text).toContain("«\u00a0Happy hour\u00a0»");
    expect((await card("en"))!.check!.text).toContain("“Happy hour”");

    // Écran libéré (sans client) : la dernière vérification reste affichée, sans nom.
    await b.handle.db.update(screens).set({ clientId: null }).where(eq(screens.id, b.ids.screen1));
    for (const locale of ["fr", "en"] as const) {
      const check = (await card(locale))!.check!;
      expect(check.state).toBe("partial");
      expect(check.text).not.toContain("Happy hour");
    }
    expect((await card("fr"))!.check!.text).toContain("vérification partielle");

    // Attribué au client B (lien de l'ancienne campagne retiré d'abord) : toujours sans le nom de la campagne de A.
    await b.handle.db.delete(campaignScreens).where(eq(campaignScreens.screenId, b.ids.screen1));
    await assignScreen(b.ctx.admin, b.ids.screen1, b.ids.B, "Comptoir B", { data, storageDir: b.deps.config.storageDir });
    await runAll();
    const [screen] = await b.handle.db.select().from(screens).where(eq(screens.id, b.ids.screen1));
    expect(screen!.clientId).toBe(b.ids.B);
    for (const locale of ["fr", "en"] as const) {
      const check = (await card(locale))!.check!;
      expect(check.state).toBe("partial");
      expect(check.text).not.toContain("Happy hour");
    }
  });
});

describe("nombre de requêtes", () => {
  it("lecture de l'attendu : même nombre de requêtes avec 1 ou 4 campagnes arrêtées en échec, la dernière tâche de chacune seulement", async () => {
    const count = async () => {
      const log: LoggedQuery[] = [];
      const { db } = withQueryLog(b.handle.db, log);
      const expected = await readExpected(db, b.ids.screen1, b.deps.now());
      return { expected, log };
    };
    const first = await addCampaign("Campagne 1");
    await pauseFails(first);
    const one = await count();
    expect(one.expected!.campaigns.filter((c) => c.lastSyncFailed).map((c) => c.name)).toEqual(["Campagne 1"]);
    for (const n of [2, 3, 4]) {
      const id = await addCampaign(`Campagne ${n}`);
      await pauseFails(id);
      await failedUpdate(id);
    }
    const four = await count();
    expect(four.expected!.campaigns.filter((c) => c.lastSyncFailed)).toHaveLength(4);
    expect(four.log.length).toBe(one.log.length);
    const syncReads = four.log.filter((q) => q.query.includes("sync_campaign") || q.params.includes("sync_campaign"));
    expect(syncReads.some((q) => /distinct on/i.test(q.query))).toBe(true);
  });
});
