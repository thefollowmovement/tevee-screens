// T53 (QA, tour 2) : casser le nouvel essai automatique d'un retrait de
// diffusion express. Vrai parcours contre le Xibo simulé (écrans préparés,
// vrais événements), base PGlite : panne de plusieurs heures avec l'e-mail
// d'alerte, beaucoup d'échecs de plusieurs commerçants, boutons « Réessayer
// l'arrêt » et « Relancer l'arrêt » avant / pendant / après un essai,
// diffusion encore à l'antenne, nouvelle diffusion sur le même écran, worker
// arrêté en plein essai, client désactivé puis réactivé, ce que voit le
// commerçant. Règle T38 : dates calculées depuis l'horloge réelle.
import { and, eq, inArray, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { nextId } from "../../mock-xibo/state";
import { createDataAccess, type AccessContext, type DataAccess } from "@/server/auth";
import { loadClientScreensStateWithLinks } from "@/server/admin/client-state";
import { retryClientStop, setClientActive } from "@/server/admin/management";
import { readAlertEmailConfig } from "@/server/alerts/email-config";
import { alerts, expressBroadcasts, jobs, media, screens } from "@/server/db/schema";
import { expressOverview } from "@/server/express/overview";
import { cancelExpressBroadcast, createExpressBroadcast } from "@/server/express/service";
import { assignScreen } from "@/server/screens/assignment";
import { EXPRESS_RETRY_DELAY_MS, EXPRESS_RETRY_MAX_ACTIVE, expressLayoutName, scheduleExpressCleanups } from "./jobs/express";
import { JOB_HANDLERS } from "./jobs/handlers";
import { claimNextJob, runNextJob } from "./jobs/runner";
import { createAlertNotifier, type AlertMail } from "./notify";
import { closeSharedDatabase, createBench, type Bench } from "./test-utils";

const MIN = 60_000;
const HOUR = 60 * MIN;
const RETRY_WAIT = EXPRESS_RETRY_DELAY_MS + 1_000;

let b: Bench;
let data: DataAccess;
let offset = 0;
/** Visuel prêt de chaque client. */
const visuel = { A: "", B: "" };

const db = () => b.handle.db;
const now = () => b.deps.now();
const advance = (ms: number) => b.shift((offset += ms));
const xiboDown = () => b.mock.control({ type: "http", path: "/api/*", status: 500, times: 1_000_000 });
const row = async (id: string) => (await db().select().from(expressBroadcasts).where(eq(expressBroadcasts.id, id)))[0]!;
const jobsOf = async (id: string) =>
  db().select().from(jobs).where(and(eq(jobs.type, "sync_express"), sql`${jobs.payload} ->> 'broadcastId' = ${id}`)).orderBy(jobs.createdAt, jobs.id);
const openAlerts = async () => db().select().from(alerts).where(eq(alerts.resolved, false));
const groupOf = async (screenId: string) => (await db().select().from(screens).where(eq(screens.id, screenId)))[0]!.xiboDisplayGroupId!;
/** Événements prioritaires (diffusions express) de l'écran dans le Xibo simulé. */
async function flashOn(screenId: string) {
  const group = await groupOf(screenId);
  return [...b.mock.state.events.values()].filter((e) => Number(e.isPriority) > 0 && e.displayGroupIds.includes(group));
}
const nothingLeftOf = (id: string) => {
  const name = expressLayoutName(id);
  expect([...b.mock.state.layouts.values()].filter((l) => l.layout.startsWith(name))).toEqual([]);
  expect([...b.mock.state.playlists.values()].filter((p) => p.name.startsWith(name))).toEqual([]);
};

async function runAll(max = 200) {
  let n = 0;
  while (await runNextJob(b.deps, JOB_HANDLERS)) if (++n > max) throw new Error("boucle ?");
  return n;
}
/** Un tour de la boucle du worker : prévoir, puis exécuter. */
async function cycle() {
  const created = await scheduleExpressCleanups(b.deps);
  await runAll();
  return created;
}
/** Tours jusqu'à ce qu'il n'y ait plus rien à prévoir ni à exécuter tout de suite. */
async function settle() {
  for (let i = 0; i < 10; i++) {
    const created = await scheduleExpressCleanups(b.deps);
    if ((await runAll()) === 0 && created === 0) return;
  }
  throw new Error("boucle ?");
}
const launch = async (ctx: AccessContext, screenIds: string[], ms = HOUR) =>
  (
    await createExpressBroadcast(
      ctx,
      { mediaId: ctx.clientId === b.ids.A ? visuel.A : visuel.B, screenIds, endsAt: new Date(now().getTime() + ms) },
      { data, now: now() },
    )
  ).broadcast.id;
const stop = (id: string, ctx = b.ctx.a) => cancelExpressBroadcast(ctx, id, { data, now: now() });
/** L'écran peut-il quitter son client ? (essai réel, sans rien garder si oui n'est pas attendu) */
const leave = (screenId: string) =>
  data.screens.assignWithXiboJob(b.ctx.admin, screenId, null).then(
    () => "parti",
    () => "refusé",
  );
const view = async (id: string, locale: "fr" | "en" = "fr") => {
  const all = await expressOverview(b.ctx.a, { data, now: now(), locale });
  return [...all.current, ...all.upcoming, ...all.recent].find((x) => x.id === id)!;
};

beforeEach(async () => {
  offset = 0;
  b = await createBench({ jobRetryBaseMs: 0 });
  data = createDataAccess(db());
  for (const [screenId, clientId, name] of [
    [b.ids.screen1, b.ids.A, "Vitrine"],
    [b.ids.screen3, b.ids.A, "Caisse"],
    [b.ids.screen2, b.ids.B, "Comptoir"],
  ] as const) {
    await db().update(screens).set({ clientId: null }).where(eq(screens.id, screenId));
    await assignScreen(b.ctx.admin, screenId, clientId, name, { data, storageDir: b.deps.config.storageDir });
  }
  await runAll();
  for (const key of ["A", "B"] as const) {
    const id = nextId(b.mock.state, "media");
    b.mock.state.media.set(id, {
      mediaId: id,
      name: `tevee-media-${key}`,
      mediaType: "image",
      storedAs: `${id}.bin`,
      fileName: "promo.png",
      fileSize: 10,
      duration: 10,
      retired: 0,
      folderId: 1,
      tags: null,
      contentType: "image/png",
      bytes: new Uint8Array([1]),
    });
    visuel[key] = (
      await db().insert(media).values({ clientId: b.ids[key], name: "Promo", type: "image", sizeBytes: 10, mimeType: "image/png", xiboMediaId: id }).returning()
    )[0]!.id;
  }
});
afterEach(async () => {
  await b?.close();
});
afterAll(closeSharedDatabase);

/** Diffusion arrêtée pendant une panne : retrait et retrait après échec ratés. */
async function stoppedDuringOutage(screenIds = [b.ids.screen1]) {
  const id = await launch(b.ctx.a, screenIds);
  await runAll();
  expect((await row(id)).status).toBe("active");
  await stop(id);
  xiboDown();
  await settle();
  // Le retrait, puis l'unique retrait après échec : tous les deux ratés.
  expect((await jobsOf(id)).slice(-2).map((j) => [j.status, j.payload.afterFailure ?? false, j.payload.autoRetry ?? false])).toEqual([
    ["failed", false, false],
    ["failed", true, false],
  ]);
  return id;
}

describe("T53 (QA 2) : Xibo en panne pendant des heures", () => {
  it("6 h de panne, un tour de worker par minute : un essai toutes les 10 min au plus, e-mails et lignes bornés, tout est propre au retour", async () => {
    // Vrais réglages d'attente entre les essais rapprochés.
    b.deps.config.jobRetryBaseMs = 30_000;
    const sent: AlertMail[] = [];
    const notifier = createAlertNotifier({
      config: readAlertEmailConfig({
        ALERT_SMTP_URL: "smtp://exemple:factice@smtp.example.com:587",
        ALERT_EMAIL_TO: "equipe@example.com",
        ALERT_EMAIL_FROM: "tevee-screens@example.com",
      }),
      mailer: { send: async (mail) => void sent.push(mail) },
    });
    const id = await launch(b.ctx.a, [b.ids.screen1]);
    const ending = await launch(b.ctx.b, [b.ids.screen2]);
    await runAll();
    await stop(id);
    xiboDown();
    let autoRetries = 0;
    let mostRows = 0;
    const seen = new Set<string>();
    for (let minute = 0; minute < 6 * 60; minute++) {
      advance(MIN);
      await cycle();
      await notifier.run(b.deps);
      const all = [...(await jobsOf(id)), ...(await jobsOf(ending))];
      mostRows = Math.max(mostRows, all.length);
      for (const j of all) {
        if (j.payload.autoRetry === true && !seen.has(j.id)) {
          seen.add(j.id);
          autoRetries++;
        }
      }
      // Jamais deux tâches actives pour la même diffusion.
      for (const x of [id, ending]) {
        expect((await jobsOf(x)).filter((j) => ["pending", "running", "waiting"].includes(j.status)).length).toBeLessThanOrEqual(1);
      }
    }
    // Deux diffusions, dont une finie après une heure : au plus 36 + 31 essais, au moins 50.
    expect(autoRetries).toBeGreaterThanOrEqual(50);
    expect(autoRetries).toBeLessThanOrEqual(67);
    expect(mostRows).toBeLessThanOrEqual(8);
    // Au plus deux alertes par diffusion (retrait, puis retrait après échec), comme avant T53.
    const opened = await openAlerts();
    expect(opened.length).toBeLessThanOrEqual(4);
    expect(sent.length).toBeLessThanOrEqual(4);
    expect(sent.length).toBeGreaterThanOrEqual(1);
    expect(await leave(b.ids.screen1)).toBe("refusé");

    b.mock.clearFaults();
    for (let minute = 0; minute < 11; minute++) {
      advance(MIN);
      await cycle();
    }
    const mails = sent.length;
    await notifier.run(b.deps);
    expect(sent).toHaveLength(mails);
    expect(await row(id)).toMatchObject({ status: "cancelled", xiboEventId: null });
    expect(await row(ending)).toMatchObject({ status: "ended", xiboEventId: null });
    expect(await openAlerts()).toEqual([]);
    for (const x of [id, ending]) nothingLeftOf(x);
    expect(await leave(b.ids.screen1)).toBe("parti");
    const total = (await db().select().from(jobs)).length;
    advance(24 * HOUR);
    expect(await cycle()).toBe(0);
    expect((await db().select().from(jobs)).length).toBe(total);
  }, 60_000);
});

describe("T53 (QA 2) : beaucoup d'échecs au démarrage", () => {
  it("12 diffusions en échec de deux commerçants : jamais plus de 5 à la fois, les deux avancent, la demande d'un autre passe après 5 tâches au plus", async () => {
    const old: string[] = [];
    for (let i = 0; i < 12; i++) {
      const isA = i % 2 === 0;
      const id = await launch(isA ? b.ctx.a : b.ctx.b, [isA ? b.ids.screen1 : b.ids.screen2]);
      await runNextJob(b.deps, JOB_HANDLERS);
      old.push(id);
      await stop(id, isA ? b.ctx.a : b.ctx.b);
      await db().delete(jobs).where(and(eq(jobs.type, "sync_express"), inArray(jobs.status, ["pending"])));
      // Trace laissée par l'ancienne version : dernier retrait après échec raté.
      await db().insert(jobs).values({
        type: "sync_express",
        clientId: isA ? b.ids.A : b.ids.B,
        status: "failed",
        createdByRole: "system",
        error: "Panne.",
        payload: { broadcastId: id, syncRequests: 0, afterFailure: true },
        createdAt: now(),
        finishedAt: now(),
      });
    }
    expect(new Set(old).size).toBe(12);
    advance(30 * 24 * HOUR);
    const tour = async () => {
      await scheduleExpressCleanups(b.deps);
      const active = await db().select().from(jobs).where(and(eq(jobs.type, "sync_express"), eq(jobs.status, "pending")));
      expect(active.length).toBeLessThanOrEqual(EXPRESS_RETRY_MAX_ACTIVE);
      return active;
    };
    const first = await tour();
    expect(first).toHaveLength(EXPRESS_RETRY_MAX_ACTIVE);
    // B lance une diffusion juste après la rafale : elle passe au plus tard après ces 5 essais.
    const fresh = await launch(b.ctx.b, [b.ids.screen2]);
    let before = 0;
    while ((await row(fresh)).status === "pending") {
      expect(await runNextJob(b.deps, JOB_HANDLERS)).toBe(true);
      before++;
    }
    expect(before).toBeLessThanOrEqual(EXPRESS_RETRY_MAX_ACTIVE + 1);
    await runAll();
    for (let i = 0; i < 2; i++) {
      await tour();
      await runAll();
    }
    expect(await tour()).toEqual([]);
    for (const id of old) {
      expect(await row(id)).toMatchObject({ status: "cancelled", xiboEventId: null });
      nothingLeftOf(id);
    }
    // La diffusion lancée entre-temps est restée à l'antenne.
    expect((await row(fresh)).status).toBe("active");
    expect((await flashOn(b.ids.screen2)).map((e) => e.eventId)).toEqual([(await row(fresh)).xiboEventId]);
    expect(await leave(b.ids.screen1)).toBe("parti");
  });

  it("une diffusion dont le retrait est toujours refusé par Xibo ne prive pas les autres de leur tour", async () => {
    const stuck = await stoppedDuringOutage();
    const other = await launch(b.ctx.b, [b.ids.screen2]);
    await settle();
    expect((await row(other)).status).toBe("failed");
    b.mock.clearFaults();
    b.mock.control({ type: "http", path: `/api/schedule/${(await row(stuck)).xiboEventId}`, method: "DELETE", status: 422, times: 1_000 });
    for (let i = 0; i < 4; i++) {
      advance(RETRY_WAIT);
      await cycle();
    }
    expect((await jobsOf(other)).at(-1)!.status).toBe("succeeded");
    expect((await jobsOf(stuck)).at(-1)!.status).toBe("failed");
    expect(await leave(b.ids.screen2)).toBe("parti");
    expect(await leave(b.ids.screen1)).toBe("refusé");
    // Toujours signalée à l'équipe Tevee, sans une alerte par essai.
    const opened = (await openAlerts()).filter((a) => a.details?.broadcastId === stuck);
    expect(opened.length).toBeGreaterThan(0);
    expect(opened.length).toBeLessThanOrEqual(2);
    b.mock.clearFaults();
    advance(RETRY_WAIT);
    await cycle();
    expect(await flashOn(b.ids.screen1)).toEqual([]);
    expect(await leave(b.ids.screen1)).toBe("parti");
  });
});

describe("T53 (QA 2) : boutons autour d'un essai automatique", () => {
  /** Clic `click` au moment `when` par rapport à l'essai automatique ; Xibo est revenu. */
  async function around(when: "entre deux essais" | "essai en attente" | "essai en cours", click: () => Promise<unknown>) {
    b.mock.clearFaults();
    if (when === "entre deux essais") {
      advance(2 * MIN);
      await click();
    } else {
      advance(RETRY_WAIT);
      expect(await scheduleExpressCleanups(b.deps)).toBe(1);
      if (when === "essai en attente") await click();
      else {
        b.mock.control({ type: "http", path: "/api/schedule/*", method: "DELETE", delayMs: 400, times: 1 });
        const running = runNextJob(b.deps, JOB_HANDLERS);
        while ((await db().select().from(jobs).where(and(eq(jobs.type, "sync_express"), eq(jobs.status, "running")))).length === 0) {
          await new Promise((r) => setTimeout(r, 5));
        }
        await click();
        await running;
      }
    }
    await settle();
  }

  it.each(["entre deux essais", "essai en attente", "essai en cours"] as const)(
    "« Réessayer l'arrêt », %s : une seule tâche active, diffusion retirée, alertes fermées, écran libre",
    async (when) => {
      const id = await stoppedDuringOutage();
      expect((await openAlerts()).length).toBeGreaterThan(0);
      await around(when, async () => {
        await stop(id);
        expect((await jobsOf(id)).filter((j) => ["pending", "running", "waiting"].includes(j.status))).toHaveLength(1);
      });
      expect(await row(id)).toMatchObject({ status: "cancelled", xiboEventId: null });
      nothingLeftOf(id);
      expect(await view(id)).toMatchObject({ status: "cancelled", message: null, canCancel: false });
      // Même résultat que l'essai automatique seul : plus rien à traiter pour l'équipe Tevee.
      expect(await openAlerts()).toEqual([]);
      expect(await leave(b.ids.screen1)).toBe("parti");
    },
  );

  it.each(["entre deux essais", "essai en attente", "essai en cours"] as const)(
    "client désactivé, « Relancer l'arrêt », %s : arrêt complet sur la fiche, alertes fermées, écran libre",
    async (when) => {
      const id = await launch(b.ctx.a, [b.ids.screen1, b.ids.screen3]);
      await runAll();
      await setClientActive(b.ctx.admin, b.ids.A, false, { data, now: now() });
      xiboDown();
      await settle();
      expect(await leave(b.ids.screen1)).toBe("refusé");
      await around(when, async () => {
        expect(await retryClientStop(b.ctx.admin, b.ids.A, { data, now: now() })).toMatchObject({ status: "requested" });
      });
      expect(await row(id)).toMatchObject({ status: "cancelled", xiboEventId: null });
      nothingLeftOf(id);
      const state = await loadClientScreensStateWithLinks(b.ctx.admin, { id: b.ids.A, active: false }, now(), { data });
      expect(state.view).toMatchObject({ kind: "stopped", canRetryStop: false });
      expect((await openAlerts()).filter((a) => a.details?.jobType === "sync_express")).toEqual([]);
      expect(await leave(b.ids.screen1)).toBe("parti");
    },
  );

  it.each(["essai en attente", "essai en cours"] as const)(
    "« Réessayer l'arrêt », %s, et Xibo retombe en panne : une alerte de plus au maximum, puis l'essai automatique reprend et ferme tout (tour 3)",
    async (when) => {
      const id = await stoppedDuringOutage();
      b.deps.config.jobRetryBaseMs = 30_000;
      const first = (await openAlerts()).map((a) => a.id);
      advance(RETRY_WAIT);
      expect(await scheduleExpressCleanups(b.deps)).toBe(1);
      const jobId = (await jobsOf(id)).at(-1)!.id;
      const thisJob = async () => (await jobsOf(id)).find((j) => j.id === jobId)!;
      if (when === "essai en attente") {
        await stop(id);
        // Demande normale : trois passages espacés avant l'échec.
        const tries: [string, number][] = [];
        for (let i = 0; i < 3; i++) {
          expect(await runAll()).toBe(1);
          tries.push([(await thisJob()).status, (await thisJob()).attempts]);
          expect(await scheduleExpressCleanups(b.deps)).toBe(0);
          advance(2 * MIN);
        }
        expect(tries).toEqual([["pending", 1], ["pending", 2], ["failed", 3]]);
      } else {
        b.mock.clearFaults();
        b.mock.control({ type: "http", path: "/api/*", delayMs: 400, status: 500, times: 1_000 });
        const running = runNextJob(b.deps, JOB_HANDLERS);
        while ((await thisJob()).status !== "running") await new Promise((r) => setTimeout(r, 5));
        await stop(id);
        await running;
        expect((await thisJob()).status).toBe("failed");
        b.mock.clearFaults();
        xiboDown();
      }
      const added = (await openAlerts()).filter((a) => !first.includes(a.id));
      expect(added.length).toBeLessThanOrEqual(1);
      expect((await openAlerts()).length).toBeGreaterThan(0);
      expect(await view(id)).toMatchObject({ status: "stopping", canCancel: true });
      expect((await view(id)).message).toBeTruthy();
      // La panne dure : l'essai automatique reprend seul, sans nouvelle alerte ni lignes en plus.
      const opened = (await openAlerts()).map((a) => a.id).sort();
      const rows = (await jobsOf(id)).length;
      for (let i = 0; i < 4; i++) {
        advance(RETRY_WAIT);
        expect(await cycle()).toBe(1);
        expect((await jobsOf(id)).at(-1)).toMatchObject({ status: "failed", payload: { autoRetry: true } });
        expect((await openAlerts()).map((a) => a.id).sort()).toEqual(opened);
        expect((await jobsOf(id)).length).toBeLessThanOrEqual(rows + 1);
      }
      expect(await leave(b.ids.screen1)).toBe("refusé");
      b.mock.clearFaults();
      advance(RETRY_WAIT);
      expect(await cycle()).toBe(1);
      expect(await row(id)).toMatchObject({ status: "cancelled", xiboEventId: null });
      nothingLeftOf(id);
      expect(await openAlerts()).toEqual([]);
      expect(await leave(b.ids.screen1)).toBe("parti");
    },
  );

  it("double clic et clics répétés pendant la panne : jamais deux tâches actives, l'essai automatique reprend ensuite tout seul", async () => {
    const id = await stoppedDuringOutage();
    for (let i = 0; i < 3; i++) {
      advance(MIN);
      await Promise.allSettled([stop(id), stop(id), scheduleExpressCleanups(b.deps)]);
      expect((await jobsOf(id)).filter((j) => j.status === "pending")).toHaveLength(1);
      await settle();
    }
    // Plus personne ne clique : l'essai suivant attend 10 min depuis le DERNIER échec.
    advance(9 * MIN);
    expect(await cycle()).toBe(0);
    b.mock.clearFaults();
    advance(MIN + 1_000);
    expect(await cycle()).toBe(1);
    expect(await row(id)).toMatchObject({ status: "cancelled", xiboEventId: null });
    expect(await openAlerts()).toEqual([]);
    expect(await leave(b.ids.screen1)).toBe("parti");
  });
});

describe("T53 (QA 2) : ce qui est à l'antenne n'est jamais touché", () => {
  it("diffusion en cours dont une mise à jour a échoué : pas retirée avant sa fin, retirée après", async () => {
    const older = await launch(b.ctx.a, [b.ids.screen1, b.ids.screen3], 3 * HOUR);
    await runAll();
    const newer = await launch(b.ctx.a, [b.ids.screen1], 3 * HOUR);
    xiboDown();
    await settle();
    b.mock.clearFaults();
    expect((await row(older)).status).toBe("active");
    expect((await jobsOf(older)).at(-1)!.status).toBe("failed");
    const jobsBefore = (await jobsOf(older)).length;
    for (let i = 0; i < 8; i++) {
      advance(20 * MIN);
      await cycle();
      expect(await jobsOf(older)).toHaveLength(jobsBefore);
      expect(await flashOn(b.ids.screen3)).toHaveLength(1);
      expect(await view(older)).toMatchObject({ status: "live" });
      expect(await leave(b.ids.screen3)).toBe("refusé");
    }
    advance(25 * MIN);
    await settle();
    expect(await row(older)).toMatchObject({ status: "ended", xiboEventId: null });
    expect(await flashOn(b.ids.screen3)).toEqual([]);
    for (const id of [older, newer]) nothingLeftOf(id);
    expect(await leave(b.ids.screen3)).toBe("parti");
  });

  it("nouvelle diffusion sur le même écran avant et pendant l'essai de l'ancienne : la nouvelle reste intacte", async () => {
    const old = await stoppedDuringOutage();
    b.mock.clearFaults();
    const fresh = await launch(b.ctx.a, [b.ids.screen1], 2 * HOUR);
    await runAll();
    const { xiboEventId } = await row(fresh);
    const event = structuredClone(b.mock.state.events.get(xiboEventId!));
    advance(RETRY_WAIT);
    expect(await scheduleExpressCleanups(b.deps)).toBe(1);
    // Pendant l'essai : encore une nouvelle diffusion, sur l'autre écran du même commerçant.
    b.mock.control({ type: "http", path: "/api/schedule/*", method: "DELETE", delayMs: 200, times: 1 });
    const running = runNextJob(b.deps, JOB_HANDLERS);
    const third = await launch(b.ctx.a, [b.ids.screen3]);
    await running;
    await settle();
    nothingLeftOf(old);
    expect(b.mock.state.events.get(xiboEventId!)).toEqual(event);
    expect((await flashOn(b.ids.screen1)).map((e) => e.eventId)).toEqual([xiboEventId]);
    expect((await flashOn(b.ids.screen3)).map((e) => e.eventId)).toEqual([(await row(third)).xiboEventId]);
    for (const id of [fresh, third]) expect((await row(id)).status).toBe("active");
  });

  it("l'essai d'une diffusion de A ne touche rien de B, même avec une tâche forgée au nom de B", async () => {
    const ofB = await launch(b.ctx.b, [b.ids.screen2], 5 * HOUR);
    await runAll();
    const id = await stoppedDuringOutage();
    b.mock.clearFaults();
    await db().insert(jobs).values({
      type: "sync_express",
      clientId: b.ids.A,
      status: "failed",
      createdByRole: "client",
      payload: { broadcastId: ofB, syncRequests: 0, afterFailure: true, autoRetry: true },
      createdAt: now(),
      finishedAt: now(),
    });
    advance(RETRY_WAIT);
    expect(await cycle()).toBe(1);
    nothingLeftOf(id);
    expect((await row(ofB)).status).toBe("active");
    expect(await flashOn(b.ids.screen2)).toHaveLength(1);
  });
});

describe("T53 (QA 2) : worker arrêté, client désactivé puis réactivé", () => {
  it("worker tué en plein essai : repris tout seul, sans alerte de plus, l'écran se débloque", async () => {
    const id = await stoppedDuringOutage();
    const alertsBefore = (await openAlerts()).map((a) => a.id).sort();
    b.mock.clearFaults();
    advance(RETRY_WAIT);
    expect(await scheduleExpressCleanups(b.deps)).toBe(1);
    const taken = await claimNextJob(b.deps);
    expect(taken!.payload).toMatchObject({ broadcastId: id, autoRetry: true });
    // Redémarrage immédiat : la tâche est encore réservée, rien n'est doublé.
    expect(await cycle()).toBe(0);
    expect(await leave(b.ids.screen1)).toBe("refusé");
    let minutes = 0;
    while ((await row(id)).xiboEventId !== null && minutes < 60) {
      advance(MIN);
      minutes++;
      await cycle();
      expect((await openAlerts()).map((a) => a.id).filter((x) => !alertsBefore.includes(x))).toEqual([]);
    }
    expect(minutes).toBeLessThanOrEqual(25);
    nothingLeftOf(id);
    expect(await openAlerts()).toEqual([]);
    expect(await leave(b.ids.screen1)).toBe("parti");
  });

  it("client désactivé pendant une longue panne, réactivé avant l'essai : la diffusion ne revient pas, la liste habituelle oui", async () => {
    const id = await launch(b.ctx.a, [b.ids.screen1, b.ids.screen3], 6 * HOUR);
    await runAll();
    await setClientActive(b.ctx.admin, b.ids.A, false, { data, now: now() });
    xiboDown();
    await settle();
    advance(RETRY_WAIT);
    await cycle();
    b.mock.clearFaults();
    await setClientActive(b.ctx.admin, b.ids.A, true, { data, now: now() });
    await settle();
    advance(RETRY_WAIT);
    await settle();
    expect(await row(id)).toMatchObject({ status: "cancelled", xiboEventId: null });
    nothingLeftOf(id);
    for (const screenId of [b.ids.screen1, b.ids.screen3]) {
      const group = await groupOf(screenId);
      const on = [...b.mock.state.events.values()].filter((e) => e.displayGroupIds.includes(group));
      expect(on.map((e) => Number(e.isPriority))).toEqual([0]);
    }
    expect(await view(id)).toMatchObject({ status: "cancelled", canCancel: false });
    expect(await leave(b.ids.screen1)).toBe("parti");
  });

  it("client resté désactivé, personne ne clique : débloqué tout seul", async () => {
    const id = await launch(b.ctx.a, [b.ids.screen1, b.ids.screen3], 6 * HOUR);
    await runAll();
    await setClientActive(b.ctx.admin, b.ids.A, false, { data, now: now() });
    xiboDown();
    await settle();
    b.mock.clearFaults();
    advance(RETRY_WAIT);
    await settle();
    nothingLeftOf(id);
    expect((await openAlerts()).filter((a) => a.details?.jobType === "sync_express")).toEqual([]);
    expect(await leave(b.ids.screen1)).toBe("parti");
  });
});

describe("T53 (QA 2) : ce que voit le commerçant", () => {
  const JARGON = /xibo|worker|job|layout|playlist|autoRetry|undefined|\b[45]\d\d\b/i;
  const shown = async (id: string) => {
    const out: Record<string, unknown> = {};
    for (const locale of ["fr", "en"] as const) {
      const v = await view(id, locale);
      expect(`${v.statusLabel} ${v.message} ${v.warning}`).not.toMatch(JARGON);
      out[locale] = [v.status, v.statusLabel, v.message, v.warning, v.canCancel];
    }
    return out;
  };

  it("lancement en échec et diffusion finie : exactement la même chose avant, pendant et après l'essai (FR, EN)", async () => {
    const over = await launch(b.ctx.a, [b.ids.screen3]);
    await runAll();
    xiboDown();
    const failed = await launch(b.ctx.a, [b.ids.screen1], 2 * HOUR);
    await settle();
    advance(HOUR + MIN);
    await settle();
    const before = [await shown(failed), await shown(over)];
    expect((await view(failed)).status).toBe("failed");
    expect((await view(over)).status).toBe("ended");
    for (let i = 0; i < 2; i++) {
      advance(RETRY_WAIT);
      expect(await scheduleExpressCleanups(b.deps)).toBe(2);
      expect([await shown(failed), await shown(over)]).toEqual(before);
      await runAll();
      expect([await shown(failed), await shown(over)]).toEqual(before);
    }
    b.mock.clearFaults();
    advance(RETRY_WAIT);
    await settle();
    expect([await shown(failed), await shown(over)]).toEqual(before);
    for (const id of [failed, over]) nothingLeftOf(id);
  });

  it("arrêt raté : « Arrêt en cours » et le bouton restent pendant toute la panne, puis « Annulée »", async () => {
    const id = await stoppedDuringOutage();
    const before = await shown(id);
    expect(await view(id)).toMatchObject({ status: "stopping", canCancel: true });
    expect((await view(id)).message).toBeTruthy();
    advance(RETRY_WAIT);
    await scheduleExpressCleanups(b.deps);
    expect(await view(id)).toMatchObject({ status: "stopping", canCancel: true, syncing: true });
    await runAll();
    expect(await shown(id)).toEqual(before);
    b.mock.clearFaults();
    advance(RETRY_WAIT);
    await cycle();
    expect(await view(id)).toMatchObject({ status: "cancelled", message: null, canCancel: false, syncing: false });
  });
});
