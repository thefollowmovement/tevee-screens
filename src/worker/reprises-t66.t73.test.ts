// T73 : alerte « place faible » qui s'aggrave, e-mail refusé pour une partie
// des destinataires, vignette refaite quand la place revient.
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { readAlertEmailConfig } from "@/server/alerts/email-config";
import { createDataAccess } from "@/server/auth";
import { alerts, clients, jobs, media, serviceHeartbeat, serviceState } from "@/server/db/schema";
import { emailTestState } from "@/server/health/service-state";
import { importMedia } from "@/server/media";
import { listLibrary } from "@/server/media/library";
import { MAGIC } from "@/server/media/test-samples";
import { createEmailTester } from "./email-test";
import { createUploadMediaHandler } from "./jobs/media";
import { runNextJob } from "./jobs/runner";
import { createSmtpMailer } from "./mailer";
import { createAlertNotifier, type AlertMail } from "./notify";
import { checkStorageSpace } from "./storage-space";
import { closeSharedDatabase, createBench, type Bench } from "./test-utils";

const GB = 1024 ** 3;
const MIN = 60_000;
const envFor = (port: number) => ({
  ALERT_SMTP_URL: `smtp://127.0.0.1:${port}`,
  ALERT_EMAIL_TO: "equipe@example.com, partie@example.com",
  ALERT_EMAIL_FROM: "tevee@example.com",
});
let b: Bench;
beforeEach(async () => {
  b = await createBench({ storageLimits: { lowFreeBytes: 5 * GB, reserveBytes: GB } });
});
afterEach(() => b.close());
afterAll(closeSharedDatabase);

const check = (free: number, deps = b.deps) => checkStorageSpace(deps, async () => free);
const rows = () => b.handle.db.select().from(alerts).orderBy(alerts.createdAt, alerts.id);
const open = async () => (await rows()).filter((a) => !a.resolved);

describe("alerte « place faible » qui s'aggrave", () => {
  const sent: AlertMail[] = [];
  /** Notificateur neuf à chaque passage : comme un worker redémarré. */
  const notify = () =>
    createAlertNotifier({ config: readAlertEmailConfig(envFor(2525)), mailer: { send: async (m) => void sent.push(m) } }).run(b.deps);
  beforeEach(() => void sent.splice(0));

  it("sous la réserve : critique, message à jour, un e-mail de plus, et un seul tant que la place n'est pas revenue", async () => {
    await check(3 * GB);
    await notify();
    expect(sent).toHaveLength(1);
    await check(GB);
    await notify();
    expect((await open()).map((a) => a.level)).toEqual(["warning"]);
    expect(sent).toHaveLength(1);

    await check(0.5 * GB);
    await notify();
    const [alert, ...others] = await open();
    expect(others).toEqual([]);
    expect(alert).toMatchObject({ type: "storage_low", level: "critical", adminOnly: true, clientId: null });
    expect(alert!.message).toContain("Il restait 512 Mo de libre");
    expect(alert!.message).toContain("moins que la réserve de 1 Go\u00a0: les envois de fichiers des commerçants sont refusés");
    expect(sent).toHaveLength(2);
    expect(sent[1]!.text).toContain("(critique)");

    // Autour de la limite, des heures durant : ni clignotement, ni autre e-mail.
    for (const free of [1.1, 0.9, 3, 0.2, 5.2, 0.5]) {
      await check(free * GB);
      await notify();
      expect((await open()).map((a) => a.id)).toEqual([alert!.id]);
    }
    expect(sent).toHaveLength(2);

    // Place revenue, puis nouvelle période : de nouveau une alerte et une aggravation.
    await check(8 * GB);
    expect(await open()).toEqual([]);
    b.shift(10 * MIN);
    await check(3 * GB);
    await notify();
    await check(0.5 * GB);
    await notify();
    expect(sent).toHaveLength(4);
    expect(await rows()).toHaveLength(4);
  });

  it("marquée comme traitée, et ouverte depuis plusieurs jours : l'aggravation prévient quand même, une fois", async () => {
    await check(3 * GB);
    await notify();
    const data = createDataAccess(b.handle.db);
    await b.handle.db.update(alerts).set({ createdAt: new Date(Date.now() - 5 * 24 * 60 * MIN) });
    await data.alerts.markHandled(b.ctx.admin, (await rows())[0]!.id);
    await check(2 * GB);
    expect(await open()).toEqual([]);
    await check(0.5 * GB);
    await notify();
    expect(sent).toHaveLength(2);
    const [first, second] = await rows();
    expect(first).toMatchObject({ level: "warning", handledByUserId: b.ids.admin });
    // Traitée à son tour : plus rien jusqu'à la fin de la période.
    await data.alerts.markHandled(b.ctx.admin, second!.id);
    await check(0.4 * GB);
    await notify();
    expect(sent).toHaveLength(2);
    expect(await rows()).toHaveLength(2);
  });

  it("critique dès l'ouverture, ou deux workers à la fois : rien en double", async () => {
    await check(0.5 * GB);
    await check(0.4 * GB);
    expect(await rows()).toHaveLength(1);
    await check(8 * GB);
    b.shift(10 * MIN);
    await check(3 * GB);
    await Promise.all([1, 2, 3].map(() => check(0.5 * GB, { ...b.deps })));
    expect((await rows()).map((a) => [a.level, a.resolved])).toEqual([
      ["critical", true],
      ["warning", true],
      ["critical", false],
    ]);
  });
});

describe("e-mail refusé pour une partie des destinataires (vrai dialogue SMTP, serveur local)", () => {
  let server: Server;
  let port = 0;
  let accepted: string[];
  let refuse: (address: string) => boolean;
  beforeEach(async () => {
    accepted = [];
    refuse = (address) => address.startsWith("partie@");
    server = createServer((socket) => {
      let data = false;
      socket.on("error", () => {});
      socket.write("220 local\r\n");
      socket.on("data", (chunk) => {
        for (const line of chunk.toString().split("\r\n").filter(Boolean)) {
          if (data) {
            if (line === ".") {
              data = false;
              socket.write("250 ok\r\n");
            }
          } else if (/^RCPT/.test(line)) {
            const address = /<(.+)>/.exec(line)![1]!;
            if (!refuse(address)) accepted.push(address);
            socket.write(refuse(address) ? "550 boite inconnue\r\n" : "250 ok\r\n");
          } else if (line === "DATA") {
            data = true;
            socket.write("354 go\r\n");
          } else socket.write("250 ok\r\n");
        }
      });
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    port = (server.address() as { port: number }).port;
  });
  afterEach(() => new Promise((r) => server.close(r)));

  const options = () => {
    const config = readAlertEmailConfig(envFor(port));
    if (!config.enabled) throw new Error("réglage");
    return { config, mailer: createSmtpMailer(config) };
  };
  const state = async () => (await b.handle.db.select().from(serviceState))[0]!;

  it("vraie alerte : envoyée, jamais renvoyée, l'adresse refusée est au journal", async () => {
    await check(3 * GB);
    const notifier = createAlertNotifier(options());
    expect(await notifier.run(b.deps)).toEqual({ sent: 1 });
    b.shift(30 * MIN);
    await notifier.run(b.deps);
    await createAlertNotifier(options()).run(b.deps);
    expect(accepted).toEqual(["equipe@example.com"]);
    expect((await rows())[0]!.notifiedAt).not.toBeNull();
    expect(await state()).toMatchObject({ emailFailingSince: null });
    const noted = b.logs.filter((l) => l.level === "warn" && l.message.includes("partie@example.com"));
    expect(noted.map((l) => l.message)).toEqual([
      "E-mail d'alerte parti, sauf pour ces adresses, refusées par le serveur d'e-mail\u00a0: partie@example.com",
    ]);
  });

  it("essai : parti, avec l'adresse refusée ; tout accepté → parti ; tout refusé → raté", async () => {
    await b.handle.db.insert(serviceHeartbeat).values({ id: 1, lastRunAt: new Date(), lastSyncOkAt: new Date() });
    const data = createDataAccess(b.handle.db);
    const tester = createEmailTester(options());
    await tester.run(b.deps);
    const attempt = async (minutes: number) => {
      b.shift(minutes * MIN);
      await b.handle.db.update(serviceHeartbeat).set({ lastRunAt: b.deps.now(), lastSyncOkAt: b.deps.now() });
      expect(await data.serviceState.requestEmailTest(b.ctx.admin, b.deps.now())).toBeNull();
      await tester.run(b.deps);
      return emailTestState(await state(), b.deps.now());
    };
    expect(await attempt(0)).toMatchObject({ kind: "partial", rejected: "partie@example.com" });
    expect((await state()).emailFailingSince).toBeNull();
    expect(b.logs.some((l) => l.level === "warn" && l.message.includes("partie@example.com"))).toBe(true);
    refuse = () => false;
    expect(await attempt(2)).toMatchObject({ kind: "sent" });
    refuse = () => true;
    expect(await attempt(4)).toMatchObject({ kind: "failed" });
  });
});

describe("vignette ratée parce que le disque était plein", () => {
  let scratch: string;
  beforeEach(async () => {
    scratch = await mkdtemp(path.join(tmpdir(), "tevee-t73-"));
  });
  afterEach(() => rm(scratch, { recursive: true, force: true }));

  /** Faux ffmpeg : « disque plein » tant que le fichier témoin existe. */
  async function bench() {
    const ffmpeg = path.join(scratch, "ffmpeg");
    const full = path.join(scratch, "plein");
    await writeFile(
      ffmpeg,
      `#!/bin/sh\nfor last in "$@"; do :; done\nprintf x > "$last"\nif [ -e "${full}" ]; then echo "No space left on device" >&2; exit 228; fi\n`,
    );
    await chmod(ffmpeg, 0o755);
    const data = createDataAccess(b.handle.db);
    const deps = { data, storageDir: b.deps.config.storageDir, tools: async () => ({ ffmpeg: null, ffprobe: null, canEncodeH264: false }) };
    const handler = createUploadMediaHandler({ tools: async () => ({ ffmpeg, ffprobe: null, canEncodeH264: true }) });
    return {
      setFull: (on: boolean) => (on ? writeFile(full, "") : rm(full, { force: true })),
      importAs: async (who: "a" | "b") => (await importMedia(b.ctx[who], { fileName: "menu.png", buffer: MAGIC.png() }, deps)).media.id,
      run: async () => {
        let count = 0;
        while (await runNextJob(b.deps, { upload_media: handler })) count++;
        return count;
      },
      library: (who: "a" | "b") => listLibrary(b.ctx[who], {}, deps),
    };
  }
  const one = async (id: string) => (await b.handle.db.select().from(media).where(eq(media.id, id)))[0]!;

  it("place revenue : refaite, une tâche par média, chez le bon client ; le média reste « prêt »", async () => {
    const t = await bench();
    await t.setFull(true);
    const a = await t.importAs("a");
    const other = await t.importAs("b");
    await t.run();
    expect((await one(a)).thumbnailPath).toBeNull();
    const sentToXibo = (await one(a)).xiboMediaId;
    expect(sentToXibo).not.toBeNull();

    // Encore plein, ou place à peine revenue : rien.
    await check(0.5 * GB);
    await check(5.2 * GB);
    expect(await t.run()).toBe(0);

    await t.setFull(false);
    await check(8 * GB);
    await check(8 * GB);
    expect((await t.library("a"))[0]!.state).toEqual({ kind: "ready" });
    expect(await t.run()).toBe(2);
    for (const id of [a, other]) expect((await one(id)).thumbnailPath).not.toBeNull();
    expect((await one(a)).xiboMediaId).toBe(sentToXibo);
    expect((await t.library("a"))[0]).toMatchObject({ preview: "thumbnail", state: { kind: "ready" } });
    const tasks = await b.handle.db.select().from(jobs);
    for (const task of tasks) expect(task.clientId).toBe((await one(task.payload.mediaId as string)).clientId);
    await check(8 * GB);
    expect(await t.run()).toBe(0);
  });

  it("de nouveau plein pendant la seconde chance : pas d'échec, pas d'alerte, pas de boucle", async () => {
    const t = await bench();
    await t.setFull(true);
    const id = await t.importAs("a");
    await t.run();
    for (let i = 0; i < 3; i++) {
      await check(8 * GB);
      expect(await t.run()).toBe(i === 0 ? 1 : 0);
    }
    expect((await one(id)).thumbnailPath).toBeNull();
    expect((await b.handle.db.select().from(jobs)).map((j) => j.status)).toEqual(["succeeded", "succeeded"]);
    expect(await rows()).toEqual([]);
  });

  it("alerte éteinte (STORAGE_LOW_FREE_MB=0) : refaite aussi ; client désactivé ou vignette illisible : rien", async () => {
    const t = await bench();
    await t.setFull(true);
    await t.importAs("a");
    await t.run();
    const off = { ...b.deps, config: { ...b.deps.config, storageLimits: { lowFreeBytes: 0, reserveBytes: GB } } };
    await b.handle.db.update(clients).set({ active: false }).where(eq(clients.id, b.ids.A));
    await check(8 * GB, off);
    expect(await b.handle.db.select().from(jobs)).toHaveLength(1);
    await b.handle.db.update(clients).set({ active: true });
    await b.handle.db.update(jobs).set({ steps: [{ key: "thumbnail", label: "Vignette : non créée (fichier illisible)", status: "skipped" }] });
    await check(8 * GB, off);
    expect(await b.handle.db.select().from(jobs)).toHaveLength(1);
    await b.handle.db
      .update(jobs)
      .set({ steps: [{ key: "thumbnail", label: "Vignette : non créée (plus assez de place sur le serveur)", status: "skipped" }] });
    await check(8 * GB, off);
    expect(await b.handle.db.select().from(jobs)).toHaveLength(2);
  });
});
