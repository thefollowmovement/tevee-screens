// QA T66 : parcours complet (vraie boucle, Xibo simulé en panne), horloges
// décalées, changement d'heure, seuils exacts, redémarrage, reprise d'une vidéo.
import { chmod, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AlertEmailConfig } from "@/server/alerts/email-config";
import { createDataAccess } from "@/server/auth";
import { alerts, auditLog, jobs, media, serviceHeartbeat, serviceState } from "@/server/db/schema";
import { emailTestState } from "@/server/health/service-state";
import { importMedia } from "@/server/media";
import { SERVER_FULL_VIDEO } from "@/server/media/formats";
import { MAGIC } from "@/server/media/test-samples";
import { createEmailTester } from "./email-test";
import { recordHeartbeat } from "./heartbeat";
import { createUploadMediaHandler } from "./jobs/media";
import { runNextJob } from "./jobs/runner";
import { createWorkerLoop, DEFAULT_WORKER_STEPS } from "./loop";
import { createAlertNotifier, type AlertMail } from "./notify";
import { checkStorageSpace } from "./storage-space";
import { closeSharedDatabase, createBench, type Bench } from "./test-utils";

const GB = 1024 ** 3;
const MIN = 60_000;
const config: AlertEmailConfig = {
  enabled: true,
  smtpUrl: "smtp://u:mdp-factice@smtp.example.com",
  to: ["equipe@example.com"],
  from: "t@example.com",
  server: "x",
};
let b: Bench;
beforeEach(async () => {
  b = await createBench({ storageLimits: { lowFreeBytes: 5 * GB, reserveBytes: GB } });
});
afterEach(() => b.close());
afterAll(closeSharedDatabase);

const state = async () => (await b.handle.db.select().from(serviceState))[0]!;
const rows = () => b.handle.db.select().from(alerts).orderBy(alerts.createdAt, alerts.id);
const request = (now = b.deps.now()) => createDataAccess(b.handle.db).serviceState.requestEmailTest(b.ctx.admin, now);
const beat = (at = b.deps.now()) =>
  b.handle.db
    .insert(serviceHeartbeat)
    .values({ id: 1, lastRunAt: at, lastSyncOkAt: at })
    .onConflictDoUpdate({ target: serviceHeartbeat.id, set: { lastRunAt: at, lastSyncOkAt: at } });
function box(send: () => Promise<void> = async () => {}) {
  const sent: AlertMail[] = [];
  return { sent, mailer: { send: async (mail: AlertMail) => (sent.push(mail), send()) } };
}

describe("QA : parcours complet", () => {
  it("Xibo en panne : place faible signalée et e-mail d'essai parti quand même, sans mélange avec l'alerte", async () => {
    b.mock.control({ type: "http", path: "/api/*", status: 500 });
    const { mailer, sent } = box();
    const loop = createWorkerLoop(
      { ...b.deps, config: { ...b.deps.config, syncIntervalMs: 50, jobPollMs: 5 } },
      {},
      { sync: DEFAULT_WORKER_STEPS.sync, runJob: async () => false, heartbeat: recordHeartbeat, checkStorage: (d) => checkStorageSpace(d, async () => 2 * GB) },
      createAlertNotifier({ config, mailer }),
      { emailTester: createEmailTester({ config, mailer }) },
    );
    const running = loop.run();
    await vi.waitFor(async () => expect(await b.handle.db.select().from(serviceHeartbeat)).toHaveLength(1), { timeout: 8000 });
    await vi.waitFor(async () => expect(await request()).toBeNull(), { timeout: 8000 });
    await vi.waitFor(async () => expect((await state()).emailTestStatus).toBe("sent"), { timeout: 8000 });
    await vi.waitFor(async () => expect((await rows()).find((a) => a.type === "storage_low")?.notifiedAt).toBeTruthy(), { timeout: 8000 });
    loop.stop();
    await running;
    expect((await b.handle.db.select().from(serviceHeartbeat))[0]!.lastSyncOkAt).toBeNull();
    expect(sent.map((m) => m.subject).sort()).toEqual(["[Tevee Screens] E-mail d'essai", "[Tevee Screens] Place faible sur le disque"]);
    expect(await b.handle.db.select().from(auditLog).where(eq(auditLog.action, "email.test"))).toHaveLength(1);
  }, 30_000);

  it("vidéo : disque plein au premier essai, place revenue ensuite → vidéo prête, aucune alerte", async () => {
    const scratch = await mkdtemp(path.join(tmpdir(), "tevee-t66qa-"));
    const ffmpeg = path.join(scratch, "ffmpeg");
    await writeFile(
      ffmpeg,
      `#!/bin/sh\nfor last in "$@"; do :; done\nprintf x > "$last"\nfor a in "$@"; do if [ "$a" = libx264 ] && [ ! -e "${scratch}/deja" ]; then touch "${scratch}/deja"; echo "x: No space left on device" >&2; exit 228; fi; done\n`,
    );
    await chmod(ffmpeg, 0o755);
    const none = { ffmpeg: null, ffprobe: null, canEncodeH264: false };
    const data = createDataAccess(b.handle.db);
    await importMedia(b.ctx.a, { fileName: "promo.mp4", buffer: MAGIC.mp4() }, { data, storageDir: b.deps.config.storageDir, tools: async () => none });
    const handlers = { upload_media: createUploadMediaHandler({ tools: async () => ({ ffmpeg, ffprobe: null, canEncodeH264: true }) }) };
    expect(await runNextJob(b.deps, handlers)).toBe(true);
    const [waiting] = await b.handle.db.select().from(jobs);
    expect(waiting).toMatchObject({ status: "pending", error: SERVER_FULL_VIDEO });
    expect((await b.handle.db.select().from(media))[0]!.xiboMediaId).toBeNull();
    while (await runNextJob(b.deps, handlers)) {
      // nouvel essai
    }
    expect((await b.handle.db.select().from(jobs))[0]).toMatchObject({ status: "succeeded", error: null });
    expect((await b.handle.db.select().from(media))[0]!.xiboMediaId).not.toBeNull();
    expect(await rows()).toEqual([]);
    expect(await readdir(path.join(b.deps.config.storageDir, "media/incoming")).catch(() => [])).toEqual([]);
    await rm(scratch, { recursive: true, force: true });
  });
});

describe("QA : e-mail d'essai", () => {
  it("10 min juste : part encore ; 1 ms de plus : jamais, et la page dit expiré au même instant", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-12-17T10:00:00Z") });
    try {
      const { mailer, sent } = box();
      const tester = createEmailTester({ config, mailer });
      await tester.run(b.deps);
      await beat();
      expect(await request()).toBeNull();
      b.shift(10 * MIN + 1);
      expect(emailTestState(await state(), b.deps.now())?.kind).toBe("expired");
      await tester.run(b.deps);
      expect(sent).toHaveLength(0);
      b.shift(10 * MIN);
      expect(emailTestState(await state(), b.deps.now())?.kind).toBe("waiting");
      await tester.run(b.deps);
      expect(sent).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("horloge de l'application en avance de 3 min sur le worker : l'essai part, une seule fois, et s'affiche", async () => {
    const { mailer, sent } = box();
    const tester = createEmailTester({ config, mailer });
    await tester.run(b.deps);
    await beat();
    const app = new Date(b.deps.now().getTime() + 3 * MIN);
    expect(await request(app)).toBeNull();
    await tester.run(b.deps);
    await tester.run(b.deps);
    expect(sent).toHaveLength(1);
    expect(emailTestState(await state(), app)?.kind).toBe("sent");
  });

  it.each([
    ["passage à l'heure d'hiver", "2026-10-25T00:57:00Z"],
    ["passage à l'heure d'été", "2026-03-29T00:57:00Z"],
    ["minuit", "2026-12-31T22:57:00Z"],
  ])("%s pendant l'attente : ni expiré trop tôt, ni bloqué une heure", async (_name, at) => {
    const requested = new Date(at);
    const row = { emailTestRequestedAt: requested, emailTestStatus: "pending", emailTestFinishedAt: null, emailTestError: null } as never;
    expect(emailTestState(row, new Date(requested.getTime() + 9 * MIN))?.kind).toBe("waiting");
    expect(emailTestState(row, new Date(requested.getTime() + 11 * MIN))?.kind).toBe("expired");
  });

  it("résultat tardif d'un ancien essai : n'écrase pas la nouvelle demande", async () => {
    let end!: () => void;
    const slow = box(() => new Promise<void>((r) => (end = r)));
    const old = createEmailTester({ config, mailer: slow.mailer });
    await old.run({ ...b.deps });
    await beat();
    await request();
    const running = old.run(b.deps);
    await vi.waitFor(() => expect(slow.sent).toHaveLength(1));
    b.shift(13 * MIN);
    await beat();
    expect(await request()).toBeNull();
    const { emailTestId } = await state();
    end();
    await running;
    expect(await state()).toMatchObject({ emailTestId, emailTestStatus: "pending", emailTestFinishedAt: null });
  });
});

describe("QA : place libre", () => {
  const check = (free: number, deps = b.deps) => checkStorageSpace(deps, async () => free);

  it("bornes exactes : au seuil pas d'alerte, 1 octet dessous oui ; fermée pile au seuil + 10 %", async () => {
    await check(5 * GB);
    expect(await rows()).toHaveLength(0);
    await check(5 * GB - 1);
    expect(await rows()).toHaveLength(1);
    await check(5.5 * GB - 1);
    expect((await rows())[0]!.resolved).toBe(false);
    await check(5.5 * GB);
    expect((await rows())[0]!.resolved).toBe(true);
  });

  it("redémarrages du worker pendant que le disque est plein : une alerte et un e-mail en tout", async () => {
    const { mailer, sent } = box();
    for (let i = 0; i < 4; i++) {
      b.shift(i * 30 * MIN);
      await check(GB / 2, { ...b.deps });
      await createAlertNotifier({ config, mailer }).run(b.deps);
    }
    expect(await rows()).toHaveLength(1);
    expect(sent).toHaveLength(1);
    expect(sent[0]!.text).toContain("(critique) — Équipe Tevee");
  });

  it.each([Number.NaN, -1, Number.POSITIVE_INFINITY])("mesure absurde (%s) : rien d'écrit, pas d'alerte, pas d'erreur", async (value) => {
    await check(value);
    expect(await rows()).toEqual([]);
    expect(await state()).toBeUndefined();
  });

  it("un commerçant, un gérant et l'équipe dans un espace ne peuvent pas traiter cette alerte", async () => {
    await check(GB);
    const [alert] = await rows();
    const data = createDataAccess(b.handle.db);
    for (const ctx of [b.ctx.a, { ...b.ctx.a, restaurantIds: [b.ids.restaurantA] }, { ...b.ctx.admin, actingAsClientId: b.ids.A }]) {
      await expect(data.alerts.markHandled(ctx, alert!.id)).rejects.toThrow();
    }
    expect((await rows())[0]!.resolved).toBe(false);
  });
});
