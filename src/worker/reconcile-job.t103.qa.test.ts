// QA T103 — « Revérifier » nomme une campagne plus attendue (en pause,
// terminée, retirée, en cours de suppression) dont la dernière tâche
// `sync_campaign` a échoué. Cas limites : ordre des tâches (même à la
// milliseconde près), suppression, deux écrans, fin de campagne à 23:59 Paris
// autour des changements d'heure, noms (long, vide, identiques), isolation des
// clients, ancien résultat en base, anglais. Banc : PGlite + Xibo simulé.
// Aucune date fixe : tout est calculé depuis l'horloge du banc (règle T38).
import { and, desc, eq, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { nextId } from "../../mock-xibo/state";
import { RECONCILE_RESULT_KEY, parseReconcileResult, reconcileCheckView } from "@/server/admin/reconcile-check";
import { createDataAccess, type AccessContext, type DataAccess } from "@/server/auth";
import { createCampaign, deleteCampaign, pauseCampaign } from "@/server/campaigns/service";
import { alerts, campaignScreens, campaignXiboEvents, campaigns, jobs, media, screens } from "@/server/db/schema";
import { assignScreen } from "@/server/screens/assignment";
import { JOB_HANDLERS } from "./jobs/handlers";
import { runNextJob } from "./jobs/runner";
import { RECONCILE_DRIFT_ALERT, reconcileScreens } from "./reconcile";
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

const day = (d: number) => new Date(b.deps.now().getTime() + d * DAY).toISOString().slice(0, 10);

async function prepare(screenId: string, clientId: string, name: string) {
  await b.handle.db.update(screens).set({ clientId: null }).where(eq(screens.id, screenId));
  await assignScreen(b.ctx.admin, screenId, clientId, name, { data, storageDir: b.deps.config.storageDir });
  await runAll();
}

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

async function addCampaign(
  name: string,
  options: { ctx?: AccessContext; clientId?: string; screenIds?: string[] } = {},
): Promise<string> {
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
      screenIds: options.screenIds ?? [b.ids.screen1],
    },
    { data, now: b.deps.now() },
  );
  await runAll();
  return campaign.id;
}

const syncJobs = (campaignId: string) =>
  b.handle.db
    .select()
    .from(jobs)
    .where(and(eq(jobs.type, "sync_campaign"), sql`${jobs.payload} ->> 'campaignId' = ${campaignId}`))
    .orderBy(desc(jobs.createdAt), desc(jobs.id));
const lastSync = async (campaignId: string) => (await syncJobs(campaignId))[0]!;

const markFailed = (jobId: string) =>
  b.handle.db
    .update(jobs)
    .set({ status: "failed", error: "Xibo injoignable.", finishedAt: b.deps.now() })
    .where(eq(jobs.id, jobId));

async function pauseFails(campaignId: string, ctx: AccessContext = b.ctx.a) {
  const { job } = await pauseCampaign(ctx, campaignId, { data });
  await markFailed(job.id);
}

/**
 * Tâche `sync_campaign` terminée à `at`, même payload que la dernière de la
 * campagne (createdAt distincts : jamais deux tâches dans la même
 * milliseconde, leçon prepare-screen.qa2).
 */
async function addSync(
  campaignId: string,
  status: "failed" | "succeeded",
  at: Date,
  clientId: string = b.ids.A,
): Promise<void> {
  const previous = await lastSync(campaignId);
  await b.handle.db.insert(jobs).values({
    clientId,
    type: "sync_campaign",
    payload: previous.payload,
    status,
    error: status === "failed" ? "Xibo injoignable." : null,
    createdByRole: "client",
    createdAt: at,
    finishedAt: at,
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

describe("ordre des tâches : seule la dernière compte", () => {
  it("échec, puis réussite, puis nouvel échec, puis réussite : nommée, propre, nommée, propre", async () => {
    const id = await addCampaign("Happy hour");
    await pauseCampaign(b.ctx.a, id, { data });
    await runAll();
    const base = (await lastSync(id)).createdAt.getTime();
    expect((await reverify()).result).toEqual(CLEAN);
    await addSync(id, "failed", new Date(base + MINUTE));
    expect((await reverify()).result).toEqual(named("Happy hour"));
    await addSync(id, "succeeded", new Date(base + 2 * MINUTE));
    const ok = await reverify();
    expect(ok.result).toEqual(CLEAN);
    expect(ok.fr).not.toContain("Happy hour");
    await addSync(id, "failed", new Date(base + 3 * MINUTE));
    expect(await reverify()).toMatchObject({ result: named("Happy hour"), state: "partial" });
    await addSync(id, "succeeded", new Date(base + 4 * MINUTE));
    expect(await reverify()).toMatchObject({ result: CLEAN, state: "clean" });
    expect(await openDrifts()).toEqual([]);
  });

  it("tâches à 1 ms d'écart, insérées dans le désordre : l'ordre suit la date de création, pas l'insertion", async () => {
    const id = await addCampaign("Happy hour");
    await pauseCampaign(b.ctx.a, id, { data });
    await runAll();
    const base = (await lastSync(id)).createdAt.getTime() + MINUTE;
    // La plus récente (réussie) est insérée avant la plus ancienne (en échec).
    await addSync(id, "succeeded", new Date(base + 2));
    await addSync(id, "failed", new Date(base + 1));
    for (let i = 0; i < 3; i++) expect((await reverify()).result).toEqual(CLEAN);
    // Un nouvel échec, 1 ms après la réussite.
    await addSync(id, "failed", new Date(base + 3));
    for (let i = 0; i < 3; i++) expect((await reverify()).result).toEqual(named("Happy hour"));
  });

  it("en pause sans aucune tâche de mise à jour : aucun écart (rien n'a échoué)", async () => {
    const id = await addCampaign("Happy hour");
    await b.handle.db.update(campaigns).set({ status: "paused" }).where(eq(campaigns.id, id));
    await b.handle.db.delete(jobs).where(and(eq(jobs.type, "sync_campaign"), sql`${jobs.payload} ->> 'campaignId' = ${id}`));
    expect(await reverify()).toMatchObject({ result: CLEAN, state: "clean" });
  });
});

describe("suppression et plusieurs écrans", () => {
  it("campagne en cours de suppression dont la tâche a échoué : nommée ; suppression relancée et réussie : plus rien", async () => {
    const id = await addCampaign("Fête des mères");
    await deleteCampaign(b.ctx.a, id, { data });
    const job = await lastSync(id);
    expect(job.status).toBe("pending");
    await markFailed(job.id);
    const [row] = await b.handle.db.select().from(campaigns).where(eq(campaigns.id, id));
    expect(row!.deletingAt).not.toBeNull();
    const check = await reverify();
    expect(check).toMatchObject({ result: named("Fête des mères"), state: "partial" });
    expect(check.fr.endsWith(` ${FR_ONE("Fête des mères")}`)).toBe(true);
    expect(check.en.endsWith(` ${EN_ONE("Fête des mères")}`)).toBe(true);
    expect(await openDrifts()).toEqual([]);

    // Relance de la même tâche : la suppression aboutit.
    await b.handle.db
      .update(jobs)
      .set({ status: "pending", error: null, finishedAt: null, attempts: 0, runAfter: null, startedAt: null })
      .where(eq(jobs.id, job.id));
    await runAll();
    expect(await b.handle.db.select().from(campaigns).where(eq(campaigns.id, id))).toEqual([]);
    expect(await reverify()).toMatchObject({ result: CLEAN, state: "clean" });
  });

  it("en pause sur deux écrans, la tâche a retiré le passage d'un seul avant d'échouer : nommée sur les deux (dernière tâche en échec)", async () => {
    await prepare(b.ids.screen3, b.ids.A, "Comptoir");
    const id = await addCampaign("Happy hour", { screenIds: [b.ids.screen1, b.ids.screen3] });
    expect((await reverify(b.ids.screen1)).result).toEqual(CLEAN);
    expect((await reverify(b.ids.screen3)).result).toEqual(CLEAN);
    await pauseFails(id);
    // Le passage de l'écran 3 a été retiré (dans Xibo et chez nous) avant l'échec.
    const [s3] = await b.handle.db.select().from(screens).where(eq(screens.id, b.ids.screen3));
    const recorded = await b.handle.db
      .select()
      .from(campaignXiboEvents)
      .where(and(eq(campaignXiboEvents.campaignId, id), eq(campaignXiboEvents.displayGroupId, s3!.xiboDisplayGroupId!)));
    expect(recorded).toHaveLength(1);
    b.mock.state.events.delete(recorded[0]!.xiboEventId);
    await b.handle.db.delete(campaignXiboEvents).where(eq(campaignXiboEvents.id, recorded[0]!.id));

    expect((await reverify(b.ids.screen1)).result).toEqual(named("Happy hour"));
    expect((await reverify(b.ids.screen3)).result).toEqual(named("Happy hour"));
    expect(await openDrifts()).toEqual([]);
  });

  it("retirée d'un seul des deux écrans, la tâche échoue : l'écran gardé reste « partielle » sans nom (T51), l'écran retiré est propre", async () => {
    await prepare(b.ids.screen3, b.ids.A, "Comptoir");
    const id = await addCampaign("Happy hour", { screenIds: [b.ids.screen1, b.ids.screen3] });
    const [s3] = await b.handle.db.select().from(screens).where(eq(screens.id, b.ids.screen3));
    await b.handle.db
      .delete(campaignScreens)
      .where(and(eq(campaignScreens.campaignId, id), eq(campaignScreens.screenId, b.ids.screen3)));
    const recorded = await b.handle.db
      .select()
      .from(campaignXiboEvents)
      .where(and(eq(campaignXiboEvents.campaignId, id), eq(campaignXiboEvents.displayGroupId, s3!.xiboDisplayGroupId!)));
    b.mock.state.events.delete(recorded[0]!.xiboEventId);
    await b.handle.db.delete(campaignXiboEvents).where(eq(campaignXiboEvents.id, recorded[0]!.id));
    await addSync(id, "failed", new Date((await lastSync(id)).createdAt.getTime() + MINUTE));

    const kept = await reverify(b.ids.screen1);
    expect(kept.result).toEqual(PARTIAL);
    expect(kept.fr).not.toContain("Happy hour");
    expect((await reverify(b.ids.screen3)).result).toEqual(CLEAN);
  });

  it("campagne active en échec à côté d'une campagne en pause en échec : seule la seconde est nommée", async () => {
    const active = await addCampaign("Menu du midi");
    const paused = await addCampaign("Happy hour");
    await addSync(active, "failed", new Date((await lastSync(active)).createdAt.getTime() + MINUTE));
    await pauseFails(paused);
    const check = await reverify();
    expect(check.result).toEqual(named("Happy hour"));
    expect(check.fr).not.toContain("Menu du midi");
    expect(check.en).not.toContain("Menu du midi");
  });
});

// --- Heure de Paris (calculée par Intl, indépendamment du code testé) ---
const PARIS = new Intl.DateTimeFormat("en-CA", {
  timeZone: "Europe/Paris",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  hourCycle: "h23",
});
const parisWall = (d: Date) => {
  const p = Object.fromEntries(PARIS.formatToParts(d).map((x) => [x.type, x.value]));
  return `${p.year}-${p.month}-${p.day} ${p.hour}:${p.minute}`;
};
/** Instant où il est `hhmm` le jour `date` à Paris. */
function paris(date: string, hhmm: string): Date {
  const guess = Date.parse(`${date}T${hhmm}:00Z`);
  for (const offsetH of [1, 2]) {
    const candidate = new Date(guess - offsetH * 3_600_000);
    if (parisWall(candidate) === `${date} ${hhmm}`) return candidate;
  }
  throw new Error(`Heure introuvable à Paris : ${date} ${hhmm}`);
}
const isoDay = (ms: number) => new Date(ms).toISOString().slice(0, 10);
/** Prochain dernier dimanche du mois (0 = janvier), au moins 3 jours après `now`. */
function nextLastSunday(month: number, now: Date): string {
  for (let year = now.getUTCFullYear(); ; year++) {
    const last = new Date(Date.UTC(year, month + 1, 0));
    last.setUTCDate(last.getUTCDate() - last.getUTCDay());
    if (last.getTime() > now.getTime() + 3 * DAY) return isoDay(last.getTime());
  }
}

describe("fin de campagne à 23:59 (Paris) le jour d'un changement d'heure", () => {
  for (const [label, month, wallBefore] of [
    ["dernier dimanche d'octobre (jour de 25 h)", 9, "23:30"],
    ["dernier dimanche de mars (jour de 23 h)", 2, "23:30"],
  ] as const) {
    it(`${label} : partielle sans nom jusqu'à 23:59, puis nommée à 00:30 le lendemain`, async () => {
      const sunday = nextLastSunday(month, b.deps.now());
      const monday = isoDay(Date.parse(`${sunday}T12:00:00Z`) + DAY);
      const id = await addCampaign("Soirée DJ");
      await b.handle.db
        .update(campaigns)
        .set({
          allDay: false,
          startTime: "22:00",
          endTime: "23:59",
          startDate: isoDay(Date.parse(`${sunday}T12:00:00Z`) - 2 * DAY),
          endDate: sunday,
        })
        .where(eq(campaigns.id, id));
      const base = (await lastSync(id)).createdAt.getTime();
      await addSync(id, "failed", new Date(base + MINUTE));

      // Dimanche 23:30 à Paris : le dernier créneau est en cours (T51 : sans nom).
      const before = paris(sunday, wallBefore);
      b.shift(before.getTime() - Date.now());
      const live = await reverify();
      expect(live.result).toEqual(PARTIAL);
      expect(live.fr).not.toContain("Soirée DJ");

      // Dimanche 23:59 à Paris : fin du dernier créneau, la campagne est terminée.
      b.shift(paris(sunday, "23:59").getTime() - Date.now());
      expect((await reverify()).result).toEqual(named("Soirée DJ"));

      // Lundi 00:30 à Paris (« terminée hier soir ») : toujours nommée, FR et EN.
      b.shift(paris(monday, "00:30").getTime() - Date.now());
      const ended = await reverify();
      expect(ended).toMatchObject({ result: named("Soirée DJ"), state: "partial" });
      expect(ended.fr.endsWith(` ${FR_ONE("Soirée DJ")}`)).toBe(true);
      expect(ended.en.endsWith(` ${EN_ONE("Soirée DJ")}`)).toBe(true);
      expect(await openDrifts()).toEqual([]);
    });
  }
});

describe("noms", () => {
  it("nom au maximum autorisé (80 caractères, accents) et nom très long venu d'une ancienne donnée : écrits en entier", async () => {
    const max = `${"É".repeat(40)}${"ç".repeat(39)}!`;
    expect([...max]).toHaveLength(80);
    const id = await addCampaign(max);
    await pauseFails(id);
    const one = await reverify();
    expect(one.result).toEqual(named(max));
    expect(one.fr.endsWith(` ${FR_ONE(max)}`)).toBe(true);
    expect(one.en.endsWith(` ${EN_ONE(max)}`)).toBe(true);

    const legacy = "Promotion ".repeat(50).trim();
    await b.handle.db.update(campaigns).set({ name: legacy }).where(eq(campaigns.id, id));
    const long = await reverify();
    expect(long.result).toEqual(named(legacy));
    expect(long.fr).toContain(`«\u00a0${legacy}\u00a0»`);
  });

  it("nom vide ou fait d'espaces (ancienne donnée) : « partielle » sans phrase vide, les autres noms restent", async () => {
    const empty = await addCampaign("Provisoire");
    await pauseFails(empty);
    await b.handle.db.update(campaigns).set({ name: "" }).where(eq(campaigns.id, empty));
    const alone = await reverify();
    expect(alone.result).toEqual(PARTIAL);
    expect(alone.state).toBe("partial");
    expect(alone.fr).not.toMatch(/«\s*»/);
    // T132 : la phrase « partielle » cite « mise à jour d'une campagne » ; aucune
    // phrase de campagne arrêtée après elle (texte exact jusqu'au bout).
    // T181 : moment exact (horloge réelle) : « à 10:32 », ou « hier à 23:59 » si
    // minuit passe entre la fin de la tâche et la lecture.
    expect(alone.fr).toMatch(/^Revérifié (?:hier )?à (?:[01]\d|2[0-3]):[0-5]\d\u00a0: vérification partielle, une partie de l'écran n'a pas pu être comparée \(dernière publication ou mise à jour d'une campagne en échec, ou élément manquant\)\. Aucun écart sur la partie comparée\.$/);
    expect(alone.en).not.toContain("Campaign");

    await b.handle.db.update(campaigns).set({ name: "   " }).where(eq(campaigns.id, empty));
    const brunch = await addCampaign("Brunch");
    await pauseFails(brunch);
    const two = await reverify();
    expect(two.result).toEqual(named("Brunch"));
    expect(two.fr.endsWith(` ${FR_ONE("Brunch")}`)).toBe(true);
  });

  it("deux campagnes du même client au même nom : le nom n'est écrit qu'une fois", async () => {
    const first = await addCampaign("Soldes");
    const second = await addCampaign("Soldes");
    await pauseFails(first);
    await pauseFails(second);
    const check = await reverify();
    expect(check.result).toEqual(named("Soldes"));
    expect(check.fr.split("«\u00a0Soldes\u00a0»")).toHaveLength(2);
  });
});

describe("isolation des clients", () => {
  it("même nom chez deux clients : seul l'écran dont la campagne a échoué est nommé", async () => {
    await prepare(b.ids.screen2, b.ids.B, "Comptoir");
    const a = await addCampaign("Soldes");
    await addCampaign("Soldes", { ctx: b.ctx.b, clientId: b.ids.B, screenIds: [b.ids.screen2] });
    await pauseFails(a);
    expect((await reverify(b.ids.screen1)).result).toEqual(named("Soldes"));
    const other = await reverify(b.ids.screen2);
    expect(other).toMatchObject({ result: CLEAN, state: "clean" });
    expect(other.fr).not.toContain("Soldes");
  });

  it("une tâche en échec d'un autre client qui porte le numéro de la campagne n'est pas lue comme sa dernière mise à jour", async () => {
    await prepare(b.ids.screen2, b.ids.B, "Comptoir");
    const id = await addCampaign("Happy hour");
    await pauseCampaign(b.ctx.a, id, { data });
    await runAll();
    expect((await lastSync(id)).status).toBe("succeeded");
    // Donnée incohérente : tâche de B, plus récente, en échec, avec l'identifiant de la campagne de A.
    await addSync(id, "failed", new Date((await lastSync(id)).createdAt.getTime() + MINUTE), b.ids.B);
    expect(await reverify(b.ids.screen1)).toMatchObject({ result: CLEAN, state: "clean" });
  });

  it("vérification de tous les écrans d'un coup (passage périodique) : chaque écran ne garde que les noms de son client", async () => {
    await prepare(b.ids.screen2, b.ids.B, "Comptoir");
    const happy = await addCampaign("Happy hour");
    const croissants = await addCampaign("Croissants", { ctx: b.ctx.b, clientId: b.ids.B, screenIds: [b.ids.screen2] });
    await pauseFails(happy);
    await pauseFails(croissants, b.ctx.b);
    const result = await reconcileScreens(b.deps);
    const outcome = (screenId: string) => result.outcomes.find((o) => o.screenId === screenId);
    expect(outcome(b.ids.screen1)).toMatchObject({ status: "checked", stoppedCampaigns: ["Happy hour"] });
    expect(outcome(b.ids.screen2)).toMatchObject({ status: "checked", stoppedCampaigns: ["Croissants"] });
    for (const o of result.outcomes) {
      if (o.screenId === b.ids.screen1 || o.screenId === b.ids.screen2 || o.status !== "checked") continue;
      expect(o.stoppedCampaigns).toBeUndefined();
    }
    expect(await openDrifts()).toEqual([]);
  });
});

describe("ancien résultat en base, lecture prudente", () => {
  const job = (result: unknown) => ({
    id: "00000000-0000-4000-8000-000000000103",
    status: "succeeded" as const,
    payload: { screenId: "00000000-0000-4000-8000-000000000001", [RECONCILE_RESULT_KEY]: result },
    error: null,
    finishedAt: new Date(Date.now() - 5 * MINUTE),
    updatedAt: new Date(Date.now() - 5 * MINUTE),
  });
  const view = (result: unknown, locale: "fr" | "en" = "fr") =>
    reconcileCheckView(job(result) as Parameters<typeof reconcileCheckView>[0], new Date(), locale, { showCampaigns: true });

  it("sans le champ `campaigns` : partielle d'avant, texte d'avant", () => {
    const old = { outcome: "checked", drifts: 0, partial: true };
    expect(parseReconcileResult(job(old).payload)).toEqual(PARTIAL);
    expect(view(old)).toMatchObject({ state: "partial" });
    // T132 : la phrase « partielle » cite « mise à jour d'une campagne » ; aucune
    // phrase de campagne arrêtée après elle (texte exact jusqu'au bout).
    // T181 : moment exact (horloge réelle) : « à 10:32 », ou « hier à 23:59 » si
    // minuit passe entre la fin de la tâche et la lecture.
    expect(view(old).text).toMatch(/^Revérifié (?:hier )?à (?:[01]\d|2[0-3]):[0-5]\d\u00a0: vérification partielle, une partie de l'écran n'a pas pu être comparée \(dernière publication ou mise à jour d'une campagne en échec, ou élément manquant\)\. Aucun écart sur la partie comparée\.$/);
    expect(view(old, "en").text).toMatch(/^Checked again (?:yesterday )?at (?:1[0-2]|[1-9]):[0-5]\d\u00a0[AP]M: partial check, part of the screen couldn't be compared \(last publish or campaign update failed, or an item is missing\)\. No differences on the compared part\.$/);
  });

  it("`campaigns` illisible : ignoré, jamais d'erreur ni de nom inventé", () => {
    for (const campaigns of ["Soldes", 3, null, {}, { 0: "Soldes" }, [], [1, null, "", "  ", {}]]) {
      const raw = { outcome: "checked", drifts: 2, partial: true, campaigns };
      expect(parseReconcileResult(job(raw).payload)).toEqual({ outcome: "checked", drifts: 2, partial: true });
      expect(view(raw).state).toBe("partial");
      expect(view(raw).text).not.toContain("Soldes");
    }
    const mixed = { outcome: "checked", drifts: 0, partial: true, campaigns: [7, "", "Brunch", null] };
    expect(parseReconcileResult(job(mixed).payload)).toEqual(named("Brunch"));
    expect(view(mixed).text.endsWith(` ${FR_ONE("Brunch")}`)).toBe(true);
    expect(view(mixed, "en").text.endsWith(` ${EN_ONE("Brunch")}`)).toBe(true);
  });

  it("`campaigns` sans `partial` : jamais nommé, « aucun écart » d'avant", () => {
    const raw = { outcome: "checked", drifts: 0, campaigns: ["Soldes"] };
    expect(parseReconcileResult(job(raw).payload)).toEqual(CLEAN);
    expect(view(raw).state).toBe("clean");
    expect(view(raw).text).not.toContain("Soldes");
  });
});
