// Tests QA (T05a, tour 2) : cas limites des corrections du tour 2.
import { readdir } from "node:fs/promises";
import path from "node:path";
import { eq, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { AccessDeniedError, createDataAccess, NotFoundError, type DataAccess } from "@/server/auth";
import { alerts, jobs, screens } from "@/server/db/schema";
import { requestScreenshot } from "@/server/screens/screenshot";
import { computeScreenState, isScreenOnline } from "@/server/screens/status";
import { MAX_SCREENSHOT_BYTES } from "@/server/storage";
import type { XiboClient, XiboDisplay } from "@/server/xibo";
import { JOB_HANDLERS } from "./jobs/handlers";
import { INTERRUPTED_TOO_OFTEN, runNextJob, type JobHandlers } from "./jobs/runner";
import { JOB_FAILED_ALERT } from "@/server/alerts/types";
import { syncScreens } from "./sync";
import { closeSharedDatabase, createBench, type Bench } from "./test-utils";

let b: Bench;
let data: DataAccess;
beforeEach(async () => {
  b = await createBench();
  data = createDataAccess(b.handle.db);
  await syncScreens(b.deps);
});
afterEach(async () => {
  await b.handle.db.execute(sql`DROP TRIGGER IF EXISTS qa_echec_ecran ON screens`);
  await b?.close();
});
afterAll(closeSharedDatabase);

const job = async (id: string) => (await b.handle.db.select().from(jobs).where(eq(jobs.id, id)))[0]!;
const allJobs = () => b.handle.db.select().from(jobs);
const screen = async (id: string) => (await b.handle.db.select().from(screens).where(eq(screens.id, id)))[0]!;
const byDisplay = async () => new Map((await b.handle.db.select().from(screens)).map((s) => [s.xiboDisplayId, s]));
// T12 : l'erreur interne est portée par l'alerte « tâche en échec » (details.internal).
const internalAlerts = async () =>
  (await b.handle.db.select().from(alerts).where(eq(alerts.type, JOB_FAILED_ALERT))).filter((a) => a.details.internal === true);
const run = () => runNextJob(b.deps, JOB_HANDLERS);
const storedFiles = async () => {
  try {
    return await readdir(path.join(b.deps.config.storageDir, "screenshots"));
  } catch {
    return [];
  }
};

/** Handler qui compte ses appels et réussit. */
function countingHandlers(): { handlers: JobHandlers; calls: () => number } {
  let calls = 0;
  return {
    calls: () => calls,
    handlers: {
      publish: {
        verifyUncertain: async () => "retry",
        run: async () => {
          calls++;
          return { status: "succeeded" };
        },
      },
    },
  };
}

describe("QA T05a tour 2 — job repris avec 2, 3 ou 10 tentatives", () => {
  const past = () => new Date(Date.now() - 1000);

  it("en attente (pending) avec 2 erreurs : 3e et dernier essai exécuté", async () => {
    const { handlers, calls } = countingHandlers();
    const [j] = await b.handle.db.insert(jobs).values({ type: "publish", clientId: b.ids.A, attempts: 2 }).returning();
    await runNextJob(b.deps, handlers);
    expect(calls()).toBe(1);
    expect(await job(j!.id)).toMatchObject({ status: "succeeded", attempts: 2 });
  });

  it("en attente avec 2 erreurs, 3e essai en erreur : échec définitif à 3", async () => {
    const [j] = await b.handle.db.insert(jobs).values({ type: "publish", clientId: b.ids.A, attempts: 2 }).returning();
    let calls = 0;
    const handlers: JobHandlers = {
      publish: {
        run: async () => {
          calls++;
          throw new Error("boom");
        },
      },
    };
    for (let i = 0; i < 5; i++) await runNextJob(b.deps, handlers);
    expect(calls).toBe(1);
    expect(await job(j!.id)).toMatchObject({ status: "failed", attempts: 3 });
  });

  for (const attempts of [2, 3, 10]) {
    it(`« running » au bail expiré avec ${attempts} tentatives : échec sans exécution, plafonné à 3, résultat incertain`, async () => {
      const { handlers, calls } = countingHandlers();
      const [j] = await b.handle.db
        .insert(jobs)
        .values({ type: "publish", clientId: b.ids.A, status: "running", runAfter: past(), attempts })
        .returning();
      await runNextJob(b.deps, handlers);
      expect(calls()).toBe(0);
      const r = await job(j!.id);
      expect(r).toMatchObject({ status: "failed", resultUncertain: true, error: INTERRUPTED_TOO_OFTEN });
      expect(r.attempts).toBeLessThanOrEqual(b.deps.config.jobMaxAttempts);
      expect(r.finishedAt).toBeInstanceOf(Date);
      // Terminé : plus jamais repris.
      expect(await runNextJob(b.deps, handlers)).toBe(false);
    });
  }

  for (const status of ["pending", "waiting"] as const) {
    it(`« ${status} » avec 10 tentatives (valeur incohérente) : pas exécuté`, async () => {
      const { handlers, calls } = countingHandlers();
      const [j] = await b.handle.db
        .insert(jobs)
        .values({ type: "publish", clientId: b.ids.A, status, attempts: 10 })
        .returning();
      await runNextJob(b.deps, handlers);
      expect(calls()).toBe(0);
      expect((await job(j!.id)).status).toBe("failed");
    });
  }

  it("« waiting » avec 2 tentatives : exécuté normalement (l'attente ne compte pas)", async () => {
    const { handlers, calls } = countingHandlers();
    const [j] = await b.handle.db
      .insert(jobs)
      .values({ type: "publish", clientId: b.ids.A, status: "waiting", attempts: 2, runAfter: past() })
      .returning();
    await runNextJob(b.deps, handlers);
    expect(calls()).toBe(1);
    expect((await job(j!.id)).status).toBe("succeeded");
  });
});

describe("QA T05a tour 2 — alerte admin pour une erreur interne", () => {
  const exploding: JobHandlers = {
    publish: {
      run: async () => {
        throw new TypeError("Cannot read properties of undefined");
      },
    },
  };
  const failCompletely = async () => {
    for (let i = 0; i < 4; i++) await runNextJob(b.deps, exploding);
  };

  it("un même job en échec plusieurs fois : une seule alerte non résolue ; nouvelle alerte seulement après résolution", async () => {
    const j = await data.jobs.create(b.ctx.a, { type: "publish" });
    await failCompletely();
    expect(await internalAlerts()).toHaveLength(1);

    // Relancé (remis en attente) puis de nouveau en échec, deux fois.
    for (let k = 0; k < 2; k++) {
      await b.handle.db.update(jobs).set({ status: "pending", attempts: 0, runAfter: null }).where(eq(jobs.id, j.id));
      await failCompletely();
    }
    let list = await internalAlerts();
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ clientId: b.ids.A, resolved: false, level: "critical" });
    expect(list[0]!.message).toContain(j.id);

    // L'admin résout l'alerte ; nouvel échec : nouvelle alerte.
    await b.handle.db.update(alerts).set({ resolved: true }).where(eq(alerts.id, list[0]!.id));
    await b.handle.db.update(jobs).set({ status: "pending", attempts: 0, runAfter: null }).where(eq(jobs.id, j.id));
    await failCompletely();
    list = await internalAlerts();
    expect(list).toHaveLength(2);
    expect(list.filter((a) => !a.resolved)).toHaveLength(1);
  });

  it("deux jobs différents : deux alertes ; chaque client ne voit que la sienne, l'admin les deux", async () => {
    await data.jobs.create(b.ctx.a, { type: "publish" });
    await data.jobs.create(b.ctx.b, { type: "publish" });
    for (let i = 0; i < 8; i++) await runNextJob(b.deps, exploding);
    expect(await internalAlerts()).toHaveLength(2);
    const jobAlerts = async (ctx: typeof b.ctx.a) => (await data.alerts.list(ctx)).filter((a) => a.type === JOB_FAILED_ALERT);
    expect((await jobAlerts(b.ctx.a)).map((a) => a.clientId)).toEqual([b.ids.A]);
    expect((await jobAlerts(b.ctx.b)).map((a) => a.clientId)).toEqual([b.ids.B]);
    expect(await jobAlerts(b.ctx.admin)).toHaveLength(2);
    // Le détail technique (« Cannot read properties… ») n'est jamais renvoyé au client
    // ni à l'admin « dans l'espace », ni par list ni par get.
    const adminInA = { ...b.ctx.admin, actingAsClientId: b.ids.A };
    for (const ctx of [b.ctx.a, adminInA]) {
      const rows = await jobAlerts(ctx);
      expect(rows).toHaveLength(1);
      for (const row of [rows[0], await data.alerts.get(ctx, rows[0]!.id)]) {
        expect(row).not.toHaveProperty("message");
        expect(JSON.stringify(row)).not.toMatch(/Cannot read|TypeError/);
      }
    }
  });

  it("le message d'erreur du job, visible du client, ne contient pas le détail technique", async () => {
    const j = await data.jobs.create(b.ctx.a, { type: "publish" });
    await failCompletely();
    const r = await job(j.id);
    expect(r.status).toBe("failed");
    expect(r.error).not.toMatch(/Cannot read|TypeError|undefined/);
  });
});

describe("QA T05a tour 2 — double clic", () => {
  it("10 demandes simultanées du même client pour le même écran : un seul job, même identifiant pour tous", async () => {
    const results = await Promise.all(
      Array.from({ length: 10 }, () => requestScreenshot(b.ctx.a, b.ids.screen1, data)),
    );
    expect(new Set(results.map((r) => r.id)).size).toBe(1);
    expect(await allJobs()).toHaveLength(1);
  });

  it("client et admin « dans l'espace » du client en même temps : un seul job", async () => {
    const adminInA = { ...b.ctx.admin, actingAsClientId: b.ids.A };
    const results = await Promise.all([
      ...Array.from({ length: 5 }, () => requestScreenshot(b.ctx.a, b.ids.screen1, data)),
      ...Array.from({ length: 5 }, () => requestScreenshot(adminInA, b.ids.screen1, data)),
    ]);
    expect(new Set(results.map((r) => r.id)).size).toBe(1);
  });

  it("deux clients sur des écrans différents, en rafale : un job par écran, chacun chez son client", async () => {
    const results = await Promise.all([
      ...Array.from({ length: 5 }, () => requestScreenshot(b.ctx.a, b.ids.screen1, data)),
      ...Array.from({ length: 5 }, () => requestScreenshot(b.ctx.b, b.ids.screen2, data)),
      ...Array.from({ length: 5 }, () => requestScreenshot(b.ctx.a, b.ids.screen3, data)),
    ]);
    const all = await allJobs();
    expect(all).toHaveLength(3);
    expect(all.filter((j) => j.clientId === b.ids.A)).toHaveLength(2);
    expect(all.filter((j) => j.clientId === b.ids.B)).toHaveLength(1);
    // Aucun client ne reçoit le job d'un autre.
    for (const r of results.slice(0, 5)) expect(r.clientId).toBe(b.ids.A);
    for (const r of results.slice(5, 10)) expect(r.clientId).toBe(b.ids.B);
  });

  it("écran non attribué, admin en double clic : un seul job", async () => {
    const [free] = await b.handle.db.insert(screens).values({ clientId: null, name: "Libre", xiboDisplayId: 77 }).returning();
    const results = await Promise.all(Array.from({ length: 5 }, () => requestScreenshot(b.ctx.admin, free!.id, data)));
    expect(new Set(results.map((r) => r.id)).size).toBe(1);
  });

  it("A en rafale sur l'écran de B : toujours introuvable, aucun job", async () => {
    const results = await Promise.allSettled(Array.from({ length: 10 }, () => requestScreenshot(b.ctx.a, b.ids.screen2, data)));
    for (const r of results) {
      expect(r.status).toBe("rejected");
      expect((r as PromiseRejectedResult).reason).toBeInstanceOf(NotFoundError);
    }
    expect(await allJobs()).toHaveLength(0);
  });

  it("après la fin du job, une nouvelle demande crée un nouveau job (index limité aux jobs actifs)", async () => {
    const first = await requestScreenshot(b.ctx.a, b.ids.screen1, data);
    await run();
    expect((await job(first.id)).status).toBe("succeeded");
    const again = await Promise.all(Array.from({ length: 3 }, () => requestScreenshot(b.ctx.a, b.ids.screen1, data)));
    expect(new Set(again.map((r) => r.id)).size).toBe(1);
    expect(again[0]!.id).not.toBe(first.id);
  });
});

describe("QA T05a tour 2 — dernier contact dans le futur (tolérance 5 min)", () => {
  const now = new Date("2026-11-19T10:00:00Z");
  const at = (ms: number) => new Date(now.getTime() + ms);

  it("4 min 59 s dans le futur : en ligne ; 5 min pile : en ligne ; 5 min 01 s : hors ligne", () => {
    expect(isScreenOnline({ loggedIn: true, lastSeenAt: at(4 * 60_000 + 59_000) }, now)).toBe(true);
    expect(isScreenOnline({ loggedIn: true, lastSeenAt: at(5 * 60_000) }, now)).toBe(true);
    expect(isScreenOnline({ loggedIn: true, lastSeenAt: at(5 * 60_000 + 1_000) }, now)).toBe(false);
    expect(
      computeScreenState({ online: true, mediaStatus: "up_to_date", lastSeenAt: at(5 * 60_000 + 1_000) }, now),
    ).toBe("offline");
  });

  it("le même écran, vu de la page 6 minutes plus tard : en ligne (4 min 59 s) devient un contact passé normal", () => {
    const lastSeenAt = at(4 * 60_000 + 59_000);
    expect(computeScreenState({ online: true, mediaStatus: "up_to_date", lastSeenAt }, at(6 * 60_000))).toBe("online");
    // 10 minutes après ce contact : hors ligne.
    expect(
      computeScreenState({ online: true, mediaStatus: "up_to_date", lastSeenAt }, at(4 * 60_000 + 59_000 + 10 * 60_000 + 1)),
    ).toBe("offline");
  });

  it("synchro : lastAccessed à +4 min 59 s = en ligne, à +5 min 01 s = hors ligne, journalisé une fois", async () => {
    const t = Math.floor(Date.now() / 1000);
    const xibo = {
      listDisplays: async () =>
        [
          { displayId: 1, display: "a", licensed: 1, loggedIn: 1, mediaInventoryStatus: 1, lastAccessed: t + 299 },
          { displayId: 3, display: "b", licensed: 1, loggedIn: 1, mediaInventoryStatus: 1, lastAccessed: t + 301 + 2 },
        ] as XiboDisplay[],
    } as unknown as XiboClient;
    await syncScreens({ ...b.deps, xibo });
    await syncScreens({ ...b.deps, xibo });
    const rows = await byDisplay();
    expect(rows.get(1)!.online).toBe(true);
    expect(rows.get(3)!.online).toBe(false);
    expect(b.logs.filter((l) => /Horloge du CMS/.test(l.message))).toHaveLength(1);
  });
});

describe("QA T05a tour 2 — écriture d'un écran qui échoue en pleine synchro", () => {
  /** Déclencheur PostgreSQL qui fait échouer toute écriture sur un écran Xibo donné. */
  const breakScreen = async (displayId: number) => {
    await b.handle.db.execute(sql.raw(`
      CREATE OR REPLACE FUNCTION qa_echec_ecran() RETURNS trigger AS $$
      BEGIN
        IF NEW.xibo_display_id = ${displayId} THEN RAISE EXCEPTION 'panne simulée sur l''écran %', NEW.xibo_display_id; END IF;
        RETURN NEW;
      END $$ LANGUAGE plpgsql`));
    await b.handle.db.execute(sql`DROP TRIGGER IF EXISTS qa_echec_ecran ON screens`);
    await b.handle.db.execute(
      sql`CREATE TRIGGER qa_echec_ecran BEFORE INSERT OR UPDATE ON screens FOR EACH ROW EXECUTE FUNCTION qa_echec_ecran()`,
    );
  };

  it("mise à jour d'un écran connu en échec : les autres écrans sont mis à jour, celui-ci reste intact", async () => {
    b.mock.control({ type: "displayOffline", displayId: 1 });
    b.mock.control({ type: "displayOnline", displayId: 2 });
    b.mock.control({ type: "displayOffline", displayId: 3 });
    const before = (await byDisplay()).get(3)!;
    await breakScreen(3);
    const result = await syncScreens(b.deps);
    expect(result).toMatchObject({ ok: true, updated: 2 });
    const rows = await byDisplay();
    expect(rows.get(1)!.online).toBe(false);
    expect(rows.get(2)!.online).toBe(true);
    expect(rows.get(3)).toEqual(before);
    expect(b.logs.some((l) => l.level === "warn" && /Écran Xibo 3/.test(l.message))).toBe(true);
    // L'échec n'est pas confondu avec Xibo injoignable.
    // (T12 : l'écran 2, hors ligne depuis 3 h dans le mock, a sa propre alerte « hors ligne ».)
    expect((await b.handle.db.select().from(alerts)).filter((a) => !a.resolved && a.type === "xibo_unreachable")).toHaveLength(0);
  });

  it("compteur « absent » d'un écran en échec : les autres écrans absents sont comptés", async () => {
    b.mock.state.displays.delete(1);
    b.mock.state.displays.delete(3);
    await breakScreen(3);
    await syncScreens(b.deps);
    const rows = await byDisplay();
    expect(rows.get(1)!.xiboMissingReads).toBe(1);
    expect(rows.get(3)!.xiboMissingReads).toBe(0);
  });

  it("insertion d'un nouvel écran en échec : les autres nouveaux écrans sont ajoutés", async () => {
    const real = b.xibo;
    const extra = (id: number) =>
      ({ displayId: id, display: `Nouveau ${id}`, licensed: 1, loggedIn: 1, mediaInventoryStatus: 1, lastAccessed: Math.floor(Date.now() / 1000) }) as XiboDisplay;
    const xibo = {
      listDisplays: async () => [...(await real.listDisplays()), extra(50), extra(51), extra(52)],
    } as unknown as XiboClient;
    await breakScreen(51);
    expect(await syncScreens({ ...b.deps, xibo })).toMatchObject({ ok: true, created: 2 });
    const rows = await byDisplay();
    expect(rows.has(50)).toBe(true);
    expect(rows.has(51)).toBe(false);
    expect(rows.has(52)).toBe(true);
    // Le trigger retiré, l'écran 51 est ajouté au tour suivant.
    await b.handle.db.execute(sql`DROP TRIGGER IF EXISTS qa_echec_ecran ON screens`);
    expect(await syncScreens({ ...b.deps, xibo })).toMatchObject({ ok: true, created: 1 });
  });
});

describe("QA T05a tour 2 — taille des captures", () => {
  const pngOfSize = (size: number) => {
    const buf = Buffer.alloc(size, 0);
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(buf);
    return buf.toString("base64");
  };

  it("10 Mo pile : acceptée et enregistrée", async () => {
    b.mock.control({ type: "screenshotImage", displayId: 1, base64: pngOfSize(MAX_SCREENSHOT_BYTES) });
    const j = await requestScreenshot(b.ctx.a, b.ids.screen1, data);
    await run();
    expect(await job(j.id)).toMatchObject({ status: "succeeded" });
    const files = await storedFiles();
    expect(files).toHaveLength(1);
    const { stat } = await import("node:fs/promises");
    expect((await stat(path.join(b.deps.config.storageDir, "screenshots", files[0]!))).size).toBe(MAX_SCREENSHOT_BYTES);
  });

  it("10 Mo + 1 octet : refusée, aucun fichier, aucune date de capture, échec après 3 essais", async () => {
    b.mock.control({ type: "screenshotImage", displayId: 1, base64: pngOfSize(MAX_SCREENSHOT_BYTES + 1) });
    const j = await requestScreenshot(b.ctx.a, b.ids.screen1, data);
    for (let i = 0; i < 5; i++) await run();
    const r = await job(j.id);
    expect(r).toMatchObject({ status: "failed", attempts: 3 });
    expect(r.error).toMatch(/10 Mo/);
    expect(await storedFiles()).toEqual([]);
    expect((await screen(b.ids.screen1)).lastScreenshotAt).toBeNull();
  });
});

describe("QA T05a tour 2 — synchros manuelles rapprochées", () => {
  it("5 synchros manuelles (jobs « sync » de l'admin) d'affilée : toutes réussies, un écran absent compté une seule fois", async () => {
    b.deps.config.syncIntervalMs = 60_000;
    b.mock.state.displays.delete(3);
    const created = [];
    for (let i = 0; i < 5; i++) created.push(await data.jobs.create(b.ctx.admin, { type: "sync" }));
    for (let i = 0; i < 5; i++) await run();
    for (const j of created) expect((await job(j.id)).status).toBe("succeeded");
    const row = (await byDisplay()).get(3)!;
    expect(row.xiboMissingReads).toBe(1);
    expect(row.xiboMissingAt).toBeNull();
    expect(computeScreenState(row, b.deps.now())).not.toBe("missing");
  });

  it("rythme normal ensuite : « introuvable » après 3 intervalles, pas avant", async () => {
    b.deps.config.syncIntervalMs = 60_000;
    b.mock.state.displays.delete(3);
    for (let i = 0; i < 5; i++) await syncScreens(b.deps);
    b.shift(31_000);
    for (let i = 0; i < 5; i++) await syncScreens(b.deps);
    expect((await byDisplay()).get(3)!.xiboMissingAt).toBeNull();
    b.shift(62_000);
    await syncScreens(b.deps);
    const row = (await byDisplay()).get(3)!;
    expect(row.xiboMissingReads).toBe(3);
    expect(row.xiboMissingAt).toBeInstanceOf(Date);
  });

  it("l'écran revient entre deux synchros rapprochées : compteur remis à zéro immédiatement", async () => {
    b.deps.config.syncIntervalMs = 60_000;
    const saved = b.mock.state.displays.get(3)!;
    b.mock.state.displays.delete(3);
    await syncScreens(b.deps);
    b.mock.state.displays.set(3, saved);
    await syncScreens(b.deps);
    expect((await byDisplay()).get(3)).toMatchObject({ xiboMissingReads: 0, xiboMissingCountedAt: null });
  });
});

describe("QA T05a tour 2 — job d'un client relu avec le contexte client", () => {
  const insertJob = (values: Partial<typeof jobs.$inferInsert>) =>
    b.handle.db.insert(jobs).values({ type: "screenshot", ...values }).returning().then((r) => r[0]!);

  it("job client A pour l'écran de A : réussi ; pour l'écran de B : échec, rien chez B", async () => {
    const ok = await insertJob({ clientId: b.ids.A, createdByRole: "client", payload: { screenId: b.ids.screen1 } });
    const bad = await insertJob({ clientId: b.ids.A, createdByRole: "client", payload: { screenId: b.ids.screen2 } });
    b.mock.control({ type: "displayOnline", displayId: 2 });
    await run();
    await run();
    expect((await job(ok.id)).status).toBe("succeeded");
    expect((await job(bad.id)).status).toBe("failed");
    expect((await screen(b.ids.screen2)).lastScreenshotAt).toBeNull();
  });

  it("job de l'équipe Tevee pour A visant l'écran de B : échec aussi (contexte limité à A)", async () => {
    const bad = await insertJob({ clientId: b.ids.A, createdByRole: "admin", payload: { screenId: b.ids.screen2 } });
    b.mock.control({ type: "displayOnline", displayId: 2 });
    await run();
    expect((await job(bad.id)).status).toBe("failed");
  });

  it("job de l'équipe Tevee sans client visant l'écran de B : échec (le job n'est pas au nom de B)", async () => {
    const bad = await insertJob({ clientId: null, createdByRole: "admin", payload: { screenId: b.ids.screen2 } });
    b.mock.control({ type: "displayOnline", displayId: 2 });
    await run();
    expect((await job(bad.id)).status).toBe("failed");
    expect((await screen(b.ids.screen2)).lastScreenshotAt).toBeNull();
  });

  it("job « system » pour B sur l'écran de B : exécuté", async () => {
    const j = await insertJob({ clientId: b.ids.B, createdByRole: "system", payload: { screenId: b.ids.screen2 } });
    b.mock.control({ type: "displayOnline", displayId: 2 });
    await run();
    expect((await job(j.id)).status).toBe("succeeded");
  });
});

describe("QA T05a tour 2 — lastScreenshotPath écrit via la garde", () => {
  const adminInA = () => ({ ...b.ctx.admin, actingAsClientId: b.ids.A });

  for (const value of ["screenshots/00000000-0000-0000-0000-000000000000.png", "../../etc/passwd", "", "/etc/passwd"]) {
    it(`admin (global et dans l'espace) : ${JSON.stringify(value)} refusé`, async () => {
      await expect(data.screens.update(b.ctx.admin, b.ids.screen1, { lastScreenshotPath: value })).rejects.toBeInstanceOf(
        AccessDeniedError,
      );
      await expect(data.screens.update(adminInA(), b.ids.screen1, { lastScreenshotPath: value })).rejects.toBeInstanceOf(
        AccessDeniedError,
      );
      await expect(
        data.screens.create(b.ctx.admin, { name: "X", xiboDisplayId: 900, lastScreenshotPath: value }),
      ).rejects.toBeInstanceOf(AccessDeniedError);
      expect((await screen(b.ids.screen1)).lastScreenshotPath).toBeNull();
    });
  }

  it("admin : remise à zéro (null) acceptée ; client : refusée", async () => {
    await requestScreenshot(b.ctx.a, b.ids.screen1, data);
    await run();
    expect((await screen(b.ids.screen1)).lastScreenshotPath).not.toBeNull();
    await expect(data.screens.update(b.ctx.a, b.ids.screen1, { lastScreenshotPath: null })).rejects.toThrow();
    await data.screens.update(b.ctx.admin, b.ids.screen1, { lastScreenshotPath: null });
    expect((await screen(b.ids.screen1)).lastScreenshotPath).toBeNull();
  });
});
