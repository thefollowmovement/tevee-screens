// T66 : alerte « place faible » (mesure injectée, jamais le vrai disque) et
// préparation d'un média quand le disque est plein (faux ffmpeg).
import { chmod, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { loadAdminAlerts, loadClientAlerts } from "@/server/alerts/view";
import { createDataAccess } from "@/server/auth";
import { alerts, jobs, media, serviceState } from "@/server/db/schema";
import { importMedia } from "@/server/media";
import { SERVER_FULL_VIDEO } from "@/server/media/formats";
import { clientMessageForJob } from "@/server/media/library";
import { MAGIC } from "@/server/media/test-samples";
import { createUploadMediaHandler } from "./jobs/media";
import { runNextJob } from "./jobs/runner";
import { createWorkerLoop } from "./loop";
import { createAlertNotifier, type AlertMail } from "./notify";
import { checkStorageSpace, STORAGE_CHECK_INTERVAL_MS } from "./storage-space";
import { closeSharedDatabase, createBench, type Bench } from "./test-utils";

const GB = 1024 ** 3;
let b: Bench;
let scratch: string;
beforeEach(async () => {
  scratch = await mkdtemp(path.join(tmpdir(), "tevee-t66-"));
  b = await createBench({ storageLimits: { lowFreeBytes: 5 * GB, reserveBytes: GB } });
});
afterEach(async () => {
  await b.close();
  await rm(scratch, { recursive: true, force: true });
});
afterAll(closeSharedDatabase);

const check = (free: number, deps = b.deps) => checkStorageSpace(deps, async () => free);
const rows = () => b.handle.db.select().from(alerts).orderBy(alerts.createdAt, alerts.id);
const state = async () => (await b.handle.db.select().from(serviceState))[0]!;

describe("alerte « place faible sur le disque »", () => {
  it("ouverte sous le seuil, une seule, gardée dans la marge, fermée quand la place revient nettement, rouverte ensuite", async () => {
    await check(5 * GB);
    expect(await rows()).toHaveLength(0);
    expect((await state()).diskFreeBytes).toBe(5 * GB);
    await check(3.25 * GB);
    await check(3 * GB);
    const [alert] = await rows();
    expect(alert).toMatchObject({ type: "storage_low", adminOnly: true, clientId: null, level: "warning", resolved: false });
    expect(alert!.message).toContain("3,2 Go");
    expect(alert!.message).toContain("À faire\u00a0: ");
    await check(5.4 * GB);
    expect((await rows()).map((a) => a.resolved)).toEqual([false]);
    await check(5.6 * GB);
    expect((await rows()).map((a) => a.resolved)).toEqual([true]);
    expect((await state()).diskLowSince).toBeNull();
    b.shift(10 * 60_000);
    await check(0.5 * GB);
    expect((await rows()).map((a) => [a.level, a.resolved])).toEqual([["warning", true], ["critical", false]]);
  });

  it("deux workers en même temps : une seule alerte", async () => {
    await Promise.all([check(GB, { ...b.deps }), check(GB, { ...b.deps }), check(GB)]);
    expect(await rows()).toHaveLength(1);
  });

  it("marquée comme traitée : pas rouverte tant que la place n'est pas revenue", async () => {
    await check(2 * GB);
    const data = createDataAccess(b.handle.db);
    await data.alerts.markHandled(b.ctx.admin, (await rows())[0]!.id);
    await check(2 * GB);
    expect(await rows()).toHaveLength(1);
  });

  it("mesure impossible : rien n'est ouvert ni fermé, noté une seule fois au journal, la reprise aussi", async () => {
    await check(2 * GB);
    const broken = async () => {
      throw Object.assign(new Error("statfs"), { code: "EIO" });
    };
    for (let i = 0; i < 3; i++) await checkStorageSpace(b.deps, broken);
    expect((await rows()).map((a) => a.resolved)).toEqual([false]);
    expect(b.logs.filter((l) => /impossible à mesurer/.test(l.message))).toHaveLength(1);
    await check(2 * GB);
    expect(b.logs.filter((l) => /de nouveau mesurée/.test(l.message))).toHaveLength(1);
  });

  it("seuil à 0 : jamais d'alerte, et celle déjà ouverte se ferme ; seuil sous la réserve : la réserve compte", async () => {
    await check(2 * GB);
    const off = { ...b.deps, config: { ...b.deps.config, storageLimits: { lowFreeBytes: 0, reserveBytes: GB } } };
    await check(0, off);
    expect((await rows()).map((a) => a.resolved)).toEqual([true]);
    const small = { ...b.deps, config: { ...b.deps.config, storageLimits: { lowFreeBytes: 1, reserveBytes: GB } } };
    await check(GB - 1, small);
    expect((await rows()).filter((a) => !a.resolved)).toHaveLength(1);
  });

  it("e-mail à l'équipe ; jamais chez un commerçant ni dans son espace ; filtre et libellé FR/EN sur /admin", async () => {
    await check(2 * GB);
    const sent: AlertMail[] = [];
    const notifier = createAlertNotifier({
      config: { enabled: true, smtpUrl: "smtp://u:mdp-factice@smtp.example.com", to: ["equipe@example.com"], from: "t@example.com", server: "x" },
      mailer: { send: async (mail) => void sent.push(mail) },
    });
    expect(await notifier.run(b.deps)).toEqual({ sent: 1 });
    expect(sent[0]!.subject).toBe("[Tevee Screens] Place faible sur le disque");
    expect(sent[0]!.text).toContain("Il restait 2 Go de libre");

    const data = createDataAccess(b.handle.db);
    const inSpace = { ...b.ctx.admin, actingAsClientId: b.ids.A };
    for (const ctx of [b.ctx.a, b.ctx.b, inSpace, { ...b.ctx.a, restaurantIds: [b.ids.restaurantA] }]) {
      expect(await data.alerts.list(ctx)).toEqual([]);
      expect((await loadClientAlerts(ctx, new Date(), { data })).open).toEqual([]);
    }
    const fr = await loadAdminAlerts(b.ctx.admin, { data, type: "storage_low" });
    expect(fr).toMatchObject({ type: "storage_low", alerts: [{ typeLabel: "Place faible sur le disque", target: "Disque du serveur", emailed: true }] });
    const en = await loadAdminAlerts(b.ctx.admin, { data, type: "storage_low", locale: "en" });
    expect(en.alerts[0]).toMatchObject({ typeLabel: "Low disk space", target: "Server disk" });
  });

  it("boucle : mesurée dès le premier tour puis toutes les 5 min, avant l'e-mail ; une erreur ne l'arrête pas", async () => {
    let checks = 0;
    let tours = 0;
    const order: string[] = [];
    const loop = createWorkerLoop(
      { ...b.deps, config: { ...b.deps.config, syncIntervalMs: 1, jobPollMs: 1 } },
      {},
      {
        sync: (async () => ({ ok: true, n: tours++ })) as never,
        runJob: async () => false,
        checkStorage: async () => {
          checks++;
          order.push("place");
          throw new Error("boum");
        },
      },
      { run: async () => (order.push("e-mail"), { sent: 0 }) },
    );
    const running = loop.run();
    await vi.waitFor(() => expect(tours).toBeGreaterThan(5), { timeout: 5000 });
    expect(checks).toBe(1);
    b.shift(STORAGE_CHECK_INTERVAL_MS);
    await vi.waitFor(() => expect(checks).toBe(2), { timeout: 5000 });
    loop.stop();
    await running;
    expect(order.slice(0, 2)).toEqual(["place", "e-mail"]);
    expect(b.logs.some((l) => /Contrôle de la place sur le disque interrompu/.test(l.message))).toBe(true);
  });
});

describe("préparation d'un média, disque plein", () => {
  async function fakeFfmpeg(failWhen: string): Promise<string> {
    const file = path.join(scratch, "ffmpeg");
    // Comme le vrai ffmpeg : code 228 et « No space left on device », fichier de sortie entamé.
    await writeFile(
      file,
      `#!/bin/sh\nfor last in "$@"; do :; done\nfor a in "$@"; do if [ "$a" = "${failWhen}" ]; then printf x > "$last"; echo "Error muxing a packet: No space left on device" >&2; exit 228; fi; done\nprintf x > "$last"\n`,
    );
    await chmod(file, 0o755);
    return file;
  }
  async function upload(buffer: Uint8Array, fileName: string, ffmpeg: string) {
    const data = createDataAccess(b.handle.db);
    const noTools = { ffmpeg: null, ffprobe: null, canEncodeH264: false };
    await importMedia(b.ctx.a, { fileName, buffer }, { data, storageDir: b.deps.config.storageDir, tools: async () => noTools });
    const handler = createUploadMediaHandler({ tools: async () => ({ ffmpeg, ffprobe: null, canEncodeH264: true }) });
    while (await runNextJob(b.deps, { upload_media: handler })) {
      // jusqu'à l'issue définitive
    }
    const [job] = await b.handle.db.select().from(jobs).orderBy(jobs.createdAt, jobs.id);
    const [row] = await b.handle.db.select().from(media);
    return { job: job!, row: row! };
  }
  const files = (folder: string) => readdir(path.join(b.deps.config.storageDir, folder)).catch(() => []);

  it("conversion d'une vidéo : réessayée, puis échec qui n'accuse pas le fichier ; temporaires supprimés, rien d'envoyé", async () => {
    const { job, row } = await upload(MAGIC.mp4(), "promo.mp4", await fakeFfmpeg("libx264"));
    expect(job).toMatchObject({ status: "failed", error: SERVER_FULL_VIDEO, attempts: b.deps.config.jobMaxAttempts });
    expect(clientMessageForJob(job)).toBe(SERVER_FULL_VIDEO);
    expect(row.xiboMediaId).toBeNull();
    expect(await files("media/incoming")).toEqual([]);
    expect(await files("media")).toContain(`${row.id}.mp4`);
  });

  it("vignette : l'image part quand même, la raison est juste, aucun fichier entamé ne reste", async () => {
    const { job, row } = await upload(MAGIC.png(), "menu.png", await fakeFfmpeg("mjpeg"));
    expect(job.status).toBe("succeeded");
    expect(row.thumbnailPath).toBeNull();
    expect(job.steps.find((s) => s.key === "thumbnail")).toMatchObject({
      status: "skipped",
      label: "Vignette\u00a0: non créée (plus assez de place sur le serveur)",
    });
    expect(await files("thumbnails")).toEqual([]);
  });
});
