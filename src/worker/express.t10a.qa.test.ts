// Tests QA (T10a) : cas limites de la diffusion express contre le Xibo simulé.
// Annulations concurrentes (pendant la tâche de lancement, juste après la
// création de l'événement, en double, après la fin), fin naturelle pendant une
// panne, deux diffusions sur le même écran, écran réattribué, média supprimé,
// bornes exactes (± 1 ms), changements d'heure, fuseau machine, isolation
// (client B, admin « ouvrir l'espace »), cycle de nettoyage appelé en rafale,
// messages sans jargon.
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { nextId } from "../../mock-xibo/state";
import {
  createDataAccess,
  EXPRESS_ALREADY_OVER,
  NotFoundError,
  ValidationError,
  type AccessContext,
  type DataAccess,
} from "@/server/auth";
import { alerts, expressBroadcasts, jobs, media, screens } from "@/server/db/schema";
import {
  EXPRESS_FORM_MESSAGES,
  EXPRESS_MESSAGES,
  EXPRESS_PRIORITY,
  expressSyncFailureMessage,
  validateExpressEnd,
} from "@/server/express/rules";
import {
  cancelExpressBroadcast,
  createExpressBroadcast,
  ExpressFormError,
  listExpressBroadcasts,
} from "@/server/express/service";
import { deleteMedia } from "@/server/media/delete";
import { assignScreen } from "@/server/screens/assignment";
import type { XiboClient } from "@/server/xibo";
import type { WorkerDeps } from "./deps";
import { expressLayoutName, expressXiboWindow, scheduleExpressCleanups } from "./jobs/express";
import { JOB_HANDLERS } from "./jobs/handlers";
import { runNextJob } from "./jobs/runner";
import { closeSharedDatabase, createBench, type Bench } from "./test-utils";

let b: Bench;
let data: DataAccess;
beforeEach(async () => {
  b = await createBench({ jobRetryBaseMs: 0 });
  data = createDataAccess(b.handle.db);
});
afterEach(async () => {
  await b?.close();
});
afterAll(closeSharedDatabase);

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const JARGON = /xibo|widget|playlist|layout|http|\b[1-5]\d\d\b|token|displaygroup|schedule|campaignId|api\//i;

const job = async (id: string) => (await b.handle.db.select().from(jobs).where(eq(jobs.id, id)))[0]!;
const jobsOf = async (broadcastId: string) =>
  (await b.handle.db.select().from(jobs).where(eq(jobs.type, "sync_express"))).filter(
    (j) => j.payload.broadcastId === broadcastId,
  );
const row = async (id: string) => (await b.handle.db.select().from(expressBroadcasts).where(eq(expressBroadcasts.id, id)))[0]!;
const expressEvents = () => [...b.mock.state.events.values()].filter((e) => e.isPriority === EXPRESS_PRIORITY);
const layoutsOf = (id: string) => [...b.mock.state.layouts.values()].filter((l) => l.layout === expressLayoutName(id));

async function runAll(deps: WorkerDeps = b.deps, maxRuns = 30) {
  for (let i = 0; i < maxRuns; i++) if (!(await runNextJob(deps, JOB_HANDLERS))) return;
}

async function prepare(screenId: string, clientId: string, name: string) {
  await b.handle.db.update(screens).set({ clientId: null }).where(eq(screens.id, screenId));
  const { job: j } = await assignScreen(b.ctx.admin, screenId, clientId, name, { data, storageDir: b.deps.config.storageDir });
  await runAll();
  expect((await job(j.id)).status).toBe("succeeded");
  return (await b.handle.db.select().from(screens).where(eq(screens.id, screenId)))[0]!;
}

async function makeMedia(name: string, clientId = b.ids.A) {
  const s = b.mock.state;
  const xiboMediaId = nextId(s, "media");
  s.media.set(xiboMediaId, {
    mediaId: xiboMediaId,
    name: `tevee-media-${name}`,
    mediaType: "image",
    storedAs: `${xiboMediaId}.bin`,
    fileName: name,
    fileSize: 10,
    duration: 10,
    retired: 0,
    folderId: 1,
    tags: null,
    contentType: "image/png",
    bytes: new Uint8Array([1]),
  });
  const [m] = await b.handle.db
    .insert(media)
    .values({ clientId, name, type: "image", sizeBytes: 10, mimeType: "image/png", xiboMediaId })
    .returning();
  return m!;
}

const clockAt = (at: Date) => b.shift(at.getTime() - Date.now());

/** Comme en production : les tâches de lancement datent du début de la diffusion (horloge de la base). */
async function backdateJobs(broadcastId: string, at: Date) {
  for (const j of (await b.handle.db.select().from(jobs)).filter((x) => x.payload.broadcastId === broadcastId)) {
    await b.handle.db.update(jobs).set({ createdAt: at }).where(eq(jobs.id, j.id));
  }
}

/**
 * Tâche de synchro « système » insérée à la main. Utile quand l'horloge du
 * worker est décalée : `scheduleExpressCleanups` compare `jobs.created_at`
 * (horloge de la base) à la fin de la diffusion (horloge du worker), ce qu'un
 * décalage de test fausse.
 */
async function systemResync(broadcastId: string, clientId = b.ids.A) {
  await b.handle.db
    .insert(jobs)
    .values({ type: "sync_express", clientId, createdByRole: "system", payload: { broadcastId, syncRequests: 0 } });
}

/** Client Xibo dont une méthode exécute `hook` juste après l'appel réel (une fois). */
function xiboWithHook(method: keyof XiboClient, hook: () => Promise<void>, when: "before" | "after" = "after"): WorkerDeps {
  let done = false;
  const real = b.deps.xibo;
  const proxy = new Proxy(real, {
    get(target, prop) {
      const value = Reflect.get(target, prop, target) as unknown;
      if (typeof value !== "function") return value;
      if (prop !== method) return (value as (...a: unknown[]) => unknown).bind(target);
      return async (...args: unknown[]) => {
        if (!done && when === "before") {
          done = true;
          await hook();
        }
        const result = await (value as (...a: unknown[]) => Promise<unknown>).apply(target, args);
        if (!done && when === "after") {
          done = true;
          await hook();
        }
        return result;
      };
    },
  });
  return { ...b.deps, xibo: proxy };
}

describe("diffusion express — cas limites QA", () => {
  let s1: typeof screens.$inferSelect;
  let m1: typeof media.$inferSelect;
  beforeEach(async () => {
    s1 = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    m1 = await makeMedia("Promo");
  });

  async function launch(
    opts: { now?: Date; endsAt?: Date; screenIds?: string[]; mediaId?: string; ctx?: AccessContext } = {},
  ) {
    const now = opts.now ?? new Date();
    clockAt(now);
    return createExpressBroadcast(
      opts.ctx ?? b.ctx.a,
      {
        mediaId: opts.mediaId ?? m1.id,
        screenIds: opts.screenIds ?? [s1.id],
        endsAt: opts.endsAt ?? new Date(now.getTime() + HOUR),
      },
      { data, now },
    );
  }

  describe("annulations concurrentes", () => {
    it("annulation juste après la création de l'événement (avant son enregistrement) : retiré, pas de résidu", async () => {
      const { broadcast, job: j } = await launch();
      const deps = xiboWithHook("createScheduleEvent", async () => {
        await cancelExpressBroadcast(b.ctx.a, broadcast.id, { data });
      });
      await runAll(deps);
      expect((await job(j.id)).status).toBe("succeeded");
      expect(await row(broadcast.id)).toMatchObject({ status: "cancelled", xiboEventId: null });
      expect(expressEvents()).toHaveLength(0);
      expect(layoutsOf(broadcast.id)).toHaveLength(0);
      expect(await jobsOf(broadcast.id)).toHaveLength(1);
    });

    it("annulation pendant la préparation du visuel (avant l'événement) : rien ne reste dans Xibo", async () => {
      const { broadcast } = await launch();
      const deps = xiboWithHook("createFullscreenLayout", async () => {
        await cancelExpressBroadcast(b.ctx.a, broadcast.id, { data });
      });
      await runAll(deps);
      expect(await row(broadcast.id)).toMatchObject({ status: "cancelled", xiboEventId: null });
      expect(expressEvents()).toHaveLength(0);
      expect(layoutsOf(broadcast.id)).toHaveLength(0);
    });

    it("annulation pendant que le lancement est en attente de nouvel essai (Xibo en panne une fois)", async () => {
      b.mock.control({ type: "http", path: "/api/schedule", method: "POST", status: 500, times: 1 });
      const { broadcast, job: j } = await launch();
      await runNextJob(b.deps, JOB_HANDLERS); // 1er essai : échec, tâche à refaire
      expect((await job(j.id)).status).toBe("pending");
      const { job: again } = await cancelExpressBroadcast(b.ctx.a, broadcast.id, { data });
      expect(again.id).toBe(j.id);
      await runAll();
      expect(await row(broadcast.id)).toMatchObject({ status: "cancelled", xiboEventId: null });
      expect(expressEvents()).toHaveLength(0);
      expect(layoutsOf(broadcast.id)).toHaveLength(0);
    });

    it("double annulation simultanée avant le lancement : une seule acceptée, l'autre « déjà terminée », une seule tâche", async () => {
      const { broadcast } = await launch();
      const results = await Promise.allSettled([
        cancelExpressBroadcast(b.ctx.a, broadcast.id, { data }),
        cancelExpressBroadcast(b.ctx.a, broadcast.id, { data }),
      ]);
      expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
      const rejected = results.find((r) => r.status === "rejected") as PromiseRejectedResult;
      expect((rejected.reason as Error).message).toBe(EXPRESS_ALREADY_OVER);
      expect(await jobsOf(broadcast.id)).toHaveLength(1);
      await runAll();
      expect(expressEvents()).toHaveLength(0);
    });

    it("double annulation d'une diffusion lancée : une seule tâche active, un seul retrait", async () => {
      const { broadcast } = await launch();
      await runAll();
      const eventId = (await row(broadcast.id)).xiboEventId!;
      const first = await cancelExpressBroadcast(b.ctx.a, broadcast.id, { data });
      const second = await cancelExpressBroadcast(b.ctx.a, broadcast.id, { data }); // encore dans Xibo : nouvel essai permis
      expect(second.job.id).toBe(first.job.id);
      const before = b.mock.requests().length;
      await runAll();
      const deletes = b.mock
        .requests()
        .slice(before)
        .filter((r) => r.method === "DELETE" && r.path === `/api/schedule/${eventId}`);
      expect(deletes.length).toBeGreaterThanOrEqual(1);
      expect(await row(broadcast.id)).toMatchObject({ status: "cancelled", xiboEventId: null });
      await expect(cancelExpressBroadcast(b.ctx.a, broadcast.id, { data })).rejects.toThrow(EXPRESS_ALREADY_OVER);
    });

    it("réponse perdue au retrait (DELETE fait mais 500) : nouvel essai sans erreur, rien ne reste", async () => {
      const { broadcast } = await launch();
      await runAll();
      b.mock.control({ type: "http", path: "/api/schedule/*", method: "DELETE", status: 500, afterHandler: true, times: 1 });
      const { job: j } = await cancelExpressBroadcast(b.ctx.a, broadcast.id, { data });
      await runAll();
      expect((await job(j.id)).status).toBe("succeeded");
      expect(expressEvents()).toHaveLength(0);
      expect(layoutsOf(broadcast.id)).toHaveLength(0);
      expect(await row(broadcast.id)).toMatchObject({ status: "cancelled", xiboEventId: null });
    });
  });

  describe("fin de diffusion", () => {
    // Une diffusion dont la fin est passée mais que le worker n'a pas encore marquée
    // « terminée » (quelques secondes en temps normal, plus longtemps si la tâche de fin a
    // échoué) n'est pas « annulable » : l'annulation est refusée avec « Cette diffusion est
    // déjà terminée. » (pas d'annulation dans l'historique ni dans le journal d'audit), et
    // le cycle du worker la passe « terminée ».
    it("annulation après la fin (fin passée, cycle pas encore passé) : refusée, la diffusion finit « terminée »", async () => {
      const real = new Date();
      const now = new Date(real.getTime() - 10 * MIN);
      const { broadcast } = await launch({ now, endsAt: new Date(real.getTime() - 1000) });
      await runAll();
      await backdateJobs(broadcast.id, now);
      const after = new Date();
      b.shift(0);
      // Comme la liste (« récente » dès que la fin est passée), le service doit dire « déjà terminée ».
      await expect(cancelExpressBroadcast(b.ctx.a, broadcast.id, { data, now: after })).rejects.toThrow(EXPRESS_ALREADY_OVER);
      await scheduleExpressCleanups(b.deps);
      await runAll();
      expect((await row(broadcast.id)).status).toBe("ended");
    });

    it("fin naturelle pendant une panne Xibo : tâche en échec après 3 essais, alerte, pas recréée en boucle, message sans jargon", async () => {
      // Lancée il y a 10 min, finie il y a 1 s : l'horloge du worker revient à l'heure réelle
      // (même horloge que la base, comme en production).
      const real = new Date();
      const now = new Date(real.getTime() - 10 * MIN);
      const { broadcast } = await launch({ now, endsAt: new Date(real.getTime() - 1000) });
      await runAll();
      expect((await row(broadcast.id)).status).toBe("active");
      await backdateJobs(broadcast.id, now);
      b.mock.control({ type: "http", path: "/api/schedule/*", method: "DELETE", status: 500 });
      b.shift(0);
      expect(await scheduleExpressCleanups(b.deps)).toBe(1);
      await runAll();
      const cleanup = (await jobsOf(broadcast.id)).find((j) => j.createdByRole === "system")!;
      expect(cleanup.status).toBe("failed");
      expect(cleanup.error).not.toMatch(JARGON);
      // Jamais « en échec » pour une diffusion qui a bien été diffusée.
      expect((await row(broadcast.id)).status).toBe("active");
      expect(await b.handle.db.select().from(alerts).where(eq(alerts.type, "job_failed"))).toHaveLength(1);
      for (let i = 0; i < 5; i++) expect(await scheduleExpressCleanups(b.deps)).toBe(0);
      // La liste la range déjà parmi les récentes (fin passée).
      const list = await listExpressBroadcasts(b.ctx.a, { data });
      expect(list.recent.map((x) => x.id)).toEqual([broadcast.id]);
    });

    it("tâche de lancement exécutée après la fin (worker en retard) : rien n'est créé dans Xibo", async () => {
      const now = new Date();
      const { broadcast } = await launch({ now, endsAt: new Date(now.getTime() + 5 * MIN) });
      clockAt(new Date(now.getTime() + 6 * MIN));
      await runAll();
      expect(expressEvents()).toHaveLength(0);
      expect(layoutsOf(broadcast.id)).toHaveLength(0);
      expect((await row(broadcast.id)).xiboEventId).toBeNull();
    });
  });

  describe("plusieurs diffusions, écrans et médias", () => {
    // T10b1b : sur un même écran, la plus récente remplace l'ancienne (décision de
    // Mehdi) ; les deux diffusions simultanées sont donc sur deux écrans.
    it("deux diffusions simultanées sur deux écrans : deux événements ; annuler l'une ne touche pas l'autre", async () => {
      const m2 = await makeMedia("Soldes");
      const s3 = await prepare(b.ids.screen3, b.ids.A, "Caisse");
      const first = await launch({ screenIds: [s3.id] });
      const second = await launch({ mediaId: m2.id });
      await runAll();
      expect(expressEvents()).toHaveLength(2);
      const keepId = (await row(second.broadcast.id)).xiboEventId!;
      await cancelExpressBroadcast(b.ctx.a, first.broadcast.id, { data });
      await runAll();
      expect(expressEvents().map((e) => e.eventId)).toEqual([keepId]);
      expect(layoutsOf(second.broadcast.id)).toHaveLength(1);
      expect(layoutsOf(first.broadcast.id)).toHaveLength(0);
      expect(await row(second.broadcast.id)).toMatchObject({ status: "active", xiboEventId: keepId });
    });

    it("deux diffusions avec le même média sur deux écrans : deux layouts distincts, fin de l'une sans toucher l'autre", async () => {
      const now = new Date();
      const s3 = await prepare(b.ids.screen3, b.ids.A, "Caisse");
      const short = await launch({ now, endsAt: new Date(now.getTime() + 10 * MIN), screenIds: [s3.id] });
      const long = await launch({ now, endsAt: new Date(now.getTime() + 2 * HOUR) });
      await runAll();
      expect(layoutsOf(short.broadcast.id)).toHaveLength(1);
      expect(layoutsOf(long.broadcast.id)).toHaveLength(1);
      clockAt(new Date(now.getTime() + 11 * MIN));
      expect(await scheduleExpressCleanups(b.deps)).toBe(1);
      await runAll();
      expect((await row(short.broadcast.id)).status).toBe("ended");
      expect(await row(long.broadcast.id)).toMatchObject({ status: "active" });
      expect(expressEvents().map((e) => e.eventId)).toEqual([(await row(long.broadcast.id)).xiboEventId]);
    });

    it("écran réattribué à un autre client pendant une diffusion : refusé avec un message clair", async () => {
      await launch();
      await runAll();
      const error = await assignScreen(b.ctx.admin, s1.id, b.ids.B, "Comptoir B", {
        data,
        storageDir: b.deps.config.storageDir,
      }).then(
        () => null,
        (e: unknown) => e,
      );
      expect(error).toBeInstanceOf(ValidationError);
      expect((error as Error).message).not.toMatch(JARGON);
      expect((await b.handle.db.select().from(screens).where(eq(screens.id, s1.id)))[0]!.clientId).toBe(b.ids.A);
    });

    it("écran passé à un autre client hors service (base modifiée) : l'annulation retire l'événement sans prévenir l'écran de B", async () => {
      const { broadcast } = await launch();
      await runAll();
      const eventId = (await row(broadcast.id)).xiboEventId!;
      await b.handle.db.update(screens).set({ clientId: b.ids.B }).where(eq(screens.id, s1.id));
      const before = b.mock.requests().length;
      await cancelExpressBroadcast(b.ctx.a, broadcast.id, { data });
      await runAll();
      expect(b.mock.state.events.has(eventId)).toBe(false);
      const collects = b.mock
        .requests()
        .slice(before)
        .filter((r) => /collectNow$/.test(r.path));
      expect(collects).toHaveLength(0);
      expect(await row(broadcast.id)).toMatchObject({ status: "cancelled", xiboEventId: null });
    });

    it("média supprimé pendant la diffusion : suppression refusée tant que la diffusion l'utilise", async () => {
      await launch();
      await runAll();
      const error = await deleteMedia(b.ctx.a, m1.id, {
        data,
        storageDir: b.deps.config.storageDir,
        tools: () => Promise.reject(new Error("pas d'outils en test")),
      }).then(
        () => null,
        (e: unknown) => e,
      );
      expect(error).toBeInstanceOf(ValidationError);
      expect((await b.handle.db.select().from(media).where(eq(media.id, m1.id)))[0]!.deletingAt).toBeNull();
    });

    it("média passé « en suppression » pendant la diffusion : l'annulation et la fin naturelle retirent quand même tout", async () => {
      const now = new Date();
      const s3 = await prepare(b.ids.screen3, b.ids.A, "Caisse"); // T10b1b : un écran chacune
      const a1 = await launch({ now, endsAt: new Date(now.getTime() + 10 * MIN), screenIds: [s3.id] });
      const a2 = await launch({ now });
      await runAll();
      await b.handle.db.update(media).set({ deletingAt: new Date() }).where(eq(media.id, m1.id));
      await cancelExpressBroadcast(b.ctx.a, a2.broadcast.id, { data });
      clockAt(new Date(now.getTime() + 11 * MIN));
      await scheduleExpressCleanups(b.deps);
      await runAll();
      expect(await row(a1.broadcast.id)).toMatchObject({ status: "ended", xiboEventId: null });
      expect(await row(a2.broadcast.id)).toMatchObject({ status: "cancelled", xiboEventId: null });
      expect(expressEvents()).toHaveLength(0);
    });
  });

  describe("bornes exactes (± 1 ms)", () => {
    const at = new Date("2026-12-02T09:15:00.000Z");
    const end = (ms: number) => new Date(at.getTime() + ms);

    it("règle pure : 5 min − 1 ms refusé, 5 min et 5 min + 1 ms acceptés ; 7 j acceptés, 7 j + 1 ms refusé", () => {
      expect(validateExpressEnd(end(5 * MIN - 1), at)).toBe(EXPRESS_FORM_MESSAGES.endTooSoon);
      expect(validateExpressEnd(end(5 * MIN), at)).toBeNull();
      expect(validateExpressEnd(end(5 * MIN + 1), at)).toBeNull();
      expect(validateExpressEnd(end(7 * DAY - 1), at)).toBeNull();
      expect(validateExpressEnd(end(7 * DAY), at)).toBeNull();
      expect(validateExpressEnd(end(7 * DAY + 1), at)).toBe(EXPRESS_FORM_MESSAGES.endTooLate);
      expect(validateExpressEnd(end(0), at)).toBe(EXPRESS_FORM_MESSAGES.endTooSoon);
      expect(validateExpressEnd(end(-HOUR), at)).toBe(EXPRESS_FORM_MESSAGES.endTooSoon);
      expect(validateExpressEnd("2026-12-02T10:00", at)).toBe(EXPRESS_FORM_MESSAGES.endMissing);
      expect(validateExpressEnd(null, at)).toBe(EXPRESS_FORM_MESSAGES.endMissing);
      expect(validateExpressEnd(Date.now() + HOUR, at)).toBe(EXPRESS_FORM_MESSAGES.endMissing);
    });

    it("service : 5 min − 1 ms et 7 j + 1 ms refusés sur le champ « endsAt », sans rien créer", async () => {
      for (const ms of [5 * MIN - 1, 7 * DAY + 1]) {
        const error = await createExpressBroadcast(b.ctx.a, { mediaId: m1.id, screenIds: [s1.id], endsAt: end(ms) }, { data, now: at }).then(
          () => null,
          (e: unknown) => e,
        );
        expect(error).toBeInstanceOf(ExpressFormError);
        expect(Object.keys((error as ExpressFormError).errors)).toEqual(["endsAt"]);
      }
      expect(await b.handle.db.select().from(expressBroadcasts)).toHaveLength(0);
      await expect(
        createExpressBroadcast(b.ctx.a, { mediaId: m1.id, screenIds: [s1.id], endsAt: end(5 * MIN) }, { data, now: at }),
      ).resolves.toBeDefined();
      await expect(
        createExpressBroadcast(b.ctx.a, { mediaId: m1.id, screenIds: [s1.id], endsAt: end(7 * DAY) }, { data, now: at }),
      ).resolves.toBeDefined();
    });

    it("entrées invalides : écrans en double, identifiants non textuels, saisie absente", async () => {
      const bad = (input: unknown) =>
        createExpressBroadcast(b.ctx.a, input as never, { data, now: at }).then(
          () => null,
          (e: unknown) => e,
        );
      expect(await bad({ mediaId: m1.id, screenIds: [42], endsAt: end(HOUR) })).toBeInstanceOf(ValidationError);
      expect(await bad({ mediaId: 42, screenIds: [s1.id], endsAt: end(HOUR) })).toBeInstanceOf(ExpressFormError);
      expect(await bad({ mediaId: m1.id, screenIds: "x", endsAt: end(HOUR) })).toBeInstanceOf(ExpressFormError);
      expect(await bad(undefined)).toBeInstanceOf(ExpressFormError);
      expect(await bad({ mediaId: "../x", screenIds: [s1.id], endsAt: end(HOUR) })).toBeInstanceOf(Error);
      const dup = await bad({ mediaId: m1.id, screenIds: [s1.id, s1.id], endsAt: end(HOUR) });
      // Un écran coché deux fois : refus lisible ou dédoublonnage, jamais une erreur technique de base.
      if (dup !== null) {
        expect(dup).toBeInstanceOf(ValidationError);
        expect((dup as Error).message).not.toMatch(/duplicate|constraint|violat/i);
      }
    });
  });

  describe("changements d'heure", () => {
    it("fin juste avant / dans / après l'heure sautée du 29/03/2026 (02:00 → 03:00)", () => {
      const start = new Date("2026-03-28T23:00:00Z"); // 00:00 heure d'hiver
      expect(expressXiboWindow(start, new Date("2026-03-29T00:59:59Z")).toDt).toBe("2026-03-29 01:59:59");
      // 01:00Z = 03:00 d'été : l'instant qui suit 01:59:59 d'hiver.
      expect(expressXiboWindow(start, new Date("2026-03-29T01:00:00Z")).toDt).toBe("2026-03-29 03:00:00");
      // « 02:30 » n'existe pas : l'instant 01:30Z s'écrit 03:30.
      expect(expressXiboWindow(start, new Date("2026-03-29T01:30:00Z")).toDt).toBe("2026-03-29 03:30:00");
      expect(expressXiboWindow(start, new Date("2026-03-29T01:30:00Z")).fromDt).toBe("2026-03-29 00:00:00");
    });

    it("diffusion lancée à 01:30 le 29/03/2026 pour 1 h réelle : fin 03:30, nettoyage à l'heure réelle", async () => {
      const now = new Date("2026-03-29T00:30:00Z");
      const endsAt = new Date("2026-03-29T01:30:00Z");
      const { broadcast } = await launch({ now, endsAt });
      await runAll();
      expect(expressEvents()[0]).toMatchObject({ fromDt: "2026-03-29 01:30:00", toDt: "2026-03-29 03:30:00" });
      clockAt(new Date(endsAt.getTime() - 5_000));
      expect(await scheduleExpressCleanups(b.deps)).toBe(0);
      await systemResync(broadcast.id);
      await runAll();
      expect((await row(broadcast.id)).status).toBe("active"); // quelques secondes avant la fin : toujours en cours
      clockAt(endsAt);
      await systemResync(broadcast.id);
      await runAll();
      expect(await row(broadcast.id)).toMatchObject({ status: "ended", xiboEventId: null });
    });

    it("fin à 02:30 dans l'heure répétée du 25/10/2026 : les deux occurrences s'écrivent pareil, le nettoyage suit l'instant réel", async () => {
      const first = new Date("2026-10-25T00:30:00Z"); // 02:30 d'été
      const second = new Date("2026-10-25T01:30:00Z"); // 02:30 d'hiver
      const start = new Date("2026-10-24T22:00:00Z");
      expect(expressXiboWindow(start, first).toDt).toBe("2026-10-25 02:30:00");
      expect(expressXiboWindow(start, second).toDt).toBe("2026-10-25 02:30:00");

      const now = new Date("2026-10-24T23:00:00Z"); // 01:00 d'été
      const s3 = await prepare(b.ids.screen3, b.ids.A, "Caisse"); // T10b1b : un écran chacune
      const early = await launch({ now, endsAt: first, screenIds: [s3.id] });
      const late = await launch({ now, endsAt: second });
      await runAll();
      clockAt(new Date(first.getTime() + 1));
      await systemResync(early.broadcast.id);
      await systemResync(late.broadcast.id);
      await runAll();
      expect((await row(early.broadcast.id)).status).toBe("ended");
      expect((await row(late.broadcast.id)).status).toBe("active");
      clockAt(new Date(second.getTime()));
      await systemResync(late.broadcast.id);
      await runAll();
      expect((await row(late.broadcast.id)).status).toBe("ended");
      expect(expressEvents()).toHaveLength(0);
    });
  });

  describe("fuseau de la machine différent de Paris", () => {
    const original = process.env.TZ;
    afterEach(() => {
      process.env.TZ = original;
    });

    for (const tz of ["Pacific/Auckland", "America/Los_Angeles", "UTC"]) {
      it(`TZ=${tz} : mêmes heures murales de Paris envoyées à Xibo`, async () => {
        process.env.TZ = tz;
        if (tz !== "UTC") expect(new Date("2026-07-01T00:00:00Z").getTimezoneOffset()).not.toBe(-120);
        expect(expressXiboWindow(new Date("2026-10-25T00:30:00Z"), new Date("2026-10-25T03:00:00Z"))).toEqual({
          fromDt: "2026-10-25 00:30:00", // 02:30 d'été, ambiguë : envoyée 2 h plus tôt
          toDt: "2026-10-25 04:00:00",
        });
        const now = new Date("2026-12-02T09:15:00Z");
        await launch({ now, endsAt: new Date("2026-12-02T11:15:00Z") });
        await runAll();
        expect(expressEvents()[0]).toMatchObject({ fromDt: "2026-12-02 10:15:00", toDt: "2026-12-02 12:15:00" });
      });
    }
  });

  describe("isolation", () => {
    const actingAs = (clientId: string): AccessContext => ({
      userId: b.ids.admin,
      role: "admin",
      clientId: null,
      actingAsClientId: clientId,
    });

    it("client B : ne liste pas, n'annule pas, ne lit pas les écrans de la diffusion de A", async () => {
      const { broadcast } = await launch();
      await runAll();
      await expect(cancelExpressBroadcast(b.ctx.b, broadcast.id, { data })).rejects.toBeInstanceOf(NotFoundError);
      await expect(data.expressBroadcasts.get(b.ctx.b, broadcast.id)).rejects.toBeInstanceOf(NotFoundError);
      await expect(data.expressBroadcasts.listScreens(b.ctx.b, broadcast.id)).rejects.toBeInstanceOf(NotFoundError);
      expect((await data.expressBroadcasts.screensByBroadcast(b.ctx.b, [broadcast.id])).size).toBe(0);
      const list = await listExpressBroadcasts(b.ctx.b, { data });
      expect([...list.current, ...list.upcoming, ...list.recent]).toHaveLength(0);
      expect((await row(broadcast.id)).status).toBe("active");
    });

    it("client B ne peut pas créer une diffusion au nom de A (clientId forgé)", async () => {
      const at = new Date();
      const error = await createExpressBroadcast(
        b.ctx.b,
        { mediaId: m1.id, screenIds: [s1.id], endsAt: new Date(at.getTime() + HOUR), clientId: b.ids.A },
        { data, now: at },
      ).then(
        () => null,
        (e: unknown) => e,
      );
      expect(error).not.toBeNull();
      expect(await b.handle.db.select().from(expressBroadcasts)).toHaveLength(0);
    });

    it("tâche forgée par B (son clientId) sur une diffusion « en attente » de A : rien n'est lancé pour A", async () => {
      const { broadcast, job: j } = await launch();
      // La vraie tâche de A est mise de côté pour isoler la tâche forgée.
      await b.handle.db.update(jobs).set({ status: "failed" }).where(eq(jobs.id, j.id));
      const [forged] = await b.handle.db
        .insert(jobs)
        .values({ type: "sync_express", clientId: b.ids.B, payload: { broadcastId: broadcast.id, syncRequests: 0 } })
        .returning();
      await runAll();
      expect((await job(forged!.id)).status).toBe("succeeded");
      expect(expressEvents()).toHaveLength(0);
      expect(layoutsOf(broadcast.id)).toHaveLength(0);
      expect((await row(broadcast.id)).status).toBe("pending");
    });

    it("admin « ouvrir l'espace » de B : n'annule pas la diffusion de A ; dans l'espace de A : crée et annule pour A", async () => {
      const { broadcast } = await launch();
      await runAll();
      await expect(cancelExpressBroadcast(actingAs(b.ids.B), broadcast.id, { data })).rejects.toBeInstanceOf(NotFoundError);
      const listB = await listExpressBroadcasts(actingAs(b.ids.B), { data });
      expect([...listB.current, ...listB.upcoming, ...listB.recent]).toHaveLength(0);
      // Média de A depuis l'espace de B : introuvable.
      const at = new Date();
      await expect(
        createExpressBroadcast(actingAs(b.ids.B), { mediaId: m1.id, screenIds: [s1.id], endsAt: new Date(at.getTime() + HOUR) }, { data, now: at }),
      ).rejects.toBeInstanceOf(NotFoundError);

      const created = await launch({ ctx: actingAs(b.ids.A) });
      expect(created.broadcast.clientId).toBe(b.ids.A);
      expect(created.job.clientId).toBe(b.ids.A);
      const { broadcast: cancelled } = await cancelExpressBroadcast(actingAs(b.ids.A), broadcast.id, { data });
      expect(cancelled.status).toBe("cancelled");
      await runAll();
      expect(await row(broadcast.id)).toMatchObject({ status: "cancelled", xiboEventId: null });
      expect((await row(created.broadcast.id)).status).toBe("active");
    });
  });

  describe("cycle de nettoyage", () => {
    it("appelé 20 fois puis 10 fois en parallèle : une seule tâche de fin par diffusion", async () => {
      const real = new Date();
      const now = new Date(real.getTime() - 10 * MIN);
      const s3 = await prepare(b.ids.screen3, b.ids.A, "Caisse"); // T10b1b : un écran chacune
      clockAt(now);
      const one = await launch({ now, endsAt: new Date(real.getTime() - 1000), screenIds: [s3.id] });
      const two = await launch({ now, endsAt: new Date(real.getTime() - 2000) });
      await runAll();
      await backdateJobs(one.broadcast.id, now);
      await backdateJobs(two.broadcast.id, now);
      b.shift(0);
      let total = 0;
      for (let i = 0; i < 20; i++) total += await scheduleExpressCleanups(b.deps);
      const parallel = await Promise.all(Array.from({ length: 10 }, () => scheduleExpressCleanups(b.deps)));
      total += parallel.reduce((s, n) => s + n, 0);
      expect(total).toBe(2);
      for (const id of [one.broadcast.id, two.broadcast.id]) {
        expect((await jobsOf(id)).filter((j) => j.status === "pending")).toHaveLength(1);
      }
      await runAll();
      for (let i = 0; i < 5; i++) expect(await scheduleExpressCleanups(b.deps)).toBe(0);
      expect((await row(one.broadcast.id)).status).toBe("ended");
      expect((await row(two.broadcast.id)).status).toBe("ended");
    });

    it("lancement encore en cours au moment de la fin : pas de seconde tâche, la tâche existante fait le retrait", async () => {
      const now = new Date();
      const { broadcast, job: j } = await launch({ now, endsAt: new Date(now.getTime() + 5 * MIN) });
      clockAt(new Date(now.getTime() + 6 * MIN));
      expect(await scheduleExpressCleanups(b.deps)).toBe(0);
      await runAll();
      expect((await job(j.id)).status).toBe("succeeded");
      expect(await jobsOf(broadcast.id)).toHaveLength(1);
    });
  });

  describe("messages au commerçant", () => {
    it("aucun message (formulaire, tâche, refus) ne contient de jargon technique ni de code HTTP", async () => {
      for (const message of [
        ...Object.values(EXPRESS_FORM_MESSAGES),
        ...Object.values(EXPRESS_MESSAGES),
        EXPRESS_ALREADY_OVER,
        expressSyncFailureMessage("HTTP 500 sur /api/schedule"),
        expressSyncFailureMessage(null),
      ]) {
        expect(message).not.toMatch(JARGON);
      }
      expect(expressSyncFailureMessage("HTTP 500 sur /api/schedule")).toBe(EXPRESS_MESSAGES.failed);
      expect(expressSyncFailureMessage(EXPRESS_MESSAGES.requestedAgain)).toBe(EXPRESS_MESSAGES.failed);
    });

    it("échec définitif d'une annulation (Xibo en panne) : message « arrêt » sans jargon, étapes lisibles", async () => {
      const { broadcast } = await launch();
      await runAll();
      b.mock.control({ type: "http", path: "/api/schedule/*", method: "DELETE", status: 503 });
      const { job: j } = await cancelExpressBroadcast(b.ctx.a, broadcast.id, { data });
      await runAll();
      const failed = await job(j.id);
      expect(failed.status).toBe("failed");
      expect(failed.error).toBe(EXPRESS_MESSAGES.cancelFailed);
      for (const step of failed.steps ?? []) expect(step.label).not.toMatch(JARGON);
      // Toujours enregistrée dans Xibo : l'interface ne doit pas dire « arrêtée ».
      expect((await row(broadcast.id)).xiboEventId).not.toBeNull();
      // Une nouvelle annulation reste possible (nouvel essai du retrait).
      const retry = await cancelExpressBroadcast(b.ctx.a, broadcast.id, { data });
      expect(retry.job.id).not.toBe(j.id);
    });

    it("lancement refusé car le média n'est plus prêt : message lisible sans jargon, statut « en échec »", async () => {
      const { broadcast, job: j } = await launch();
      await b.handle.db.update(media).set({ xiboMediaId: null }).where(eq(media.id, m1.id));
      await runAll();
      const failed = await job(j.id);
      expect(failed.status).toBe("failed");
      expect(failed.error).toBe(EXPRESS_MESSAGES.mediaNotReady);
      expect(failed.error).not.toMatch(JARGON);
      expect((await row(broadcast.id)).status).toBe("failed");
      expect(expressEvents()).toHaveLength(0);
    });
  });
});
