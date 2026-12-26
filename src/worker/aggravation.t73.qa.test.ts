// T73 (QA) : alerte « place faible » malmenée (place qui oscille au hasard,
// redémarrages, deux workers, alertes traitées, serveur d'e-mail en panne),
// refus partiels bizarres et secrets étranges, vignettes refaites.
import { chmod, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { asc, eq } from "drizzle-orm";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { readAlertEmailConfig, redactSmtpSecrets } from "@/server/alerts/email-config";
import { createDataAccess } from "@/server/auth";
import { alerts, jobs, media, serviceHeartbeat, serviceState } from "@/server/db/schema";
import { emailTestState } from "@/server/health/service-state";
import { deleteMedia, importMedia } from "@/server/media";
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
let b: Bench;
beforeEach(async () => {
  b = await createBench({ storageLimits: { lowFreeBytes: 5 * GB, reserveBytes: GB } });
});
afterEach(() => b.close());
afterAll(closeSharedDatabase);

const env = { ALERT_SMTP_URL: "smtp://127.0.0.1:2525", ALERT_EMAIL_TO: "equipe@example.com", ALERT_EMAIL_FROM: "tevee@example.com" };
const check = (free: number, deps = b.deps) => checkStorageSpace(deps, async () => free);
const rows = () => b.handle.db.select().from(alerts).orderBy(asc(alerts.createdAt), asc(alerts.id));
const open = async () => (await rows()).filter((a) => !a.resolved);

describe("place qui s'aggrave, dans le désordre", () => {
  const notifierOf = (send: (m: AlertMail) => Promise<void>) =>
    createAlertNotifier({ config: readAlertEmailConfig(env), mailer: { send } });

  it.each([1, 2, 3, 4])("place au hasard, redémarrages, deux workers, alertes traitées : 2 e-mails au plus par période (tirage %i)", async (seed) => {
    let x = seed * 7919;
    const random = () => (x = (x * 48271) % 2147483647) / 2147483647;
    const data = createDataAccess(b.handle.db);
    let mails = 0;
    let period: { low: boolean; critical: boolean } = { low: false, critical: false };
    let time = 0;
    const history: number[] = [];
    for (let i = 0; i < 60; i++) {
      b.shift((time += 5 * MIN));
      const r = random();
      // Surtout autour des deux limites (1 Go et 5 Go), parfois un vrai retour (5,5 Go et plus).
      const free = r < 0.4 ? 0.9 + random() * 0.2 : r < 0.8 ? 4.8 + random() * 0.6 : r < 0.93 ? random() * 5 : 5.5 + random() * 5;
      history.push(Number(free.toFixed(2)));
      await Promise.all(random() < 0.3 ? [check(free * GB, { ...b.deps }), check(free * GB, { ...b.deps })] : [check(free * GB)]);
      let expected = 0;
      if (free >= 5.5) period = { low: false, critical: false };
      else if (free < 1 && !period.critical) [expected, period] = [1, { low: true, critical: true }];
      else if (free < 5 && !period.low) [expected, period] = [1, { low: true, critical: false }];
      const before = mails;
      // Notificateurs neufs : worker redémarré à chaque passage.
      await Promise.all([1, 2].map(() => notifierOf(async (m) => {
        mails++;
        expect(m.text.includes("(critique)")).toBe(period.critical);
      }).run(b.deps)));
      expect({ history, mails: mails - before }).toEqual({ history, mails: expected });
      const now = await open();
      expect(now.length).toBeLessThanOrEqual(1);
      if (!period.low) expect(now).toEqual([]);
      if (now[0]) expect(now[0].level).toBe(period.critical ? "critical" : "warning");
      if (now[0] && random() < 0.15) await data.alerts.markHandled(b.ctx.admin, now[0].id);
    }
  });

  it("serveur d'e-mail en panne pendant l'aggravation : un seul e-mail ensuite, le critique", async () => {
    const sent: AlertMail[] = [];
    let down = true;
    const notifier = notifierOf(async (m) => {
      if (down) throw new Error("ECONNREFUSED");
      sent.push(m);
    });
    await check(3 * GB);
    await notifier.run(b.deps);
    b.shift(5 * MIN);
    await check(0.5 * GB);
    await notifier.run(b.deps);
    down = false;
    for (const minutes of [60, 120, 180]) {
      b.shift(minutes * MIN);
      await check(0.5 * GB);
      await notifier.run(b.deps);
    }
    expect(sent).toHaveLength(1);
    expect(sent[0]!.text).toContain("(critique)");
    expect(sent[0]!.text).toContain("les envois de fichiers des commerçants sont refusés");
  });

  it("premier e-mail encore en cours d'envoi quand la place passe sous la réserve : l'aggravation part aussi, une fois", async () => {
    const sent: string[] = [];
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    await check(3 * GB);
    const slow = notifierOf(async (m) => {
      await gate;
      sent.push(m.text);
    }).run(b.deps);
    while (!(await rows())[0]!.notifyClaimedAt) await new Promise((r) => setTimeout(r, 5));
    await check(0.5 * GB);
    const other = notifierOf(async (m) => void sent.push(m.text));
    await other.run(b.deps);
    release();
    await slow;
    await other.run(b.deps);
    expect(sent.map((t) => t.includes("(critique)"))).toEqual([true, false]);
    expect((await rows()).every((a) => a.notifiedAt)).toBe(true);
  });

  it("réglages limites : réserve éteinte, réserve au-dessus du seuil, alerte éteinte", async () => {
    const withLimits = (low: number, reserve: number) => ({
      ...b.deps,
      config: { ...b.deps.config, storageLimits: { lowFreeBytes: low * GB, reserveBytes: reserve * GB } },
    });
    await check(0, withLimits(5, 0));
    expect((await open()).map((a) => a.level)).toEqual(["warning"]);
    expect((await open())[0]!.message).not.toContain("refusés");
    // Réserve réglée pendant la période (worker redémarré) : s'aggrave une fois.
    await check(0, withLimits(5, 1));
    await check(0, withLimits(5, 1));
    expect((await rows()).map((a) => a.level)).toEqual(["warning", "critical"]);
    await check(0, withLimits(0, 1));
    expect(await open()).toEqual([]);
    b.shift(10 * MIN);
    await check(5 * GB, withLimits(2, 6));
    expect((await open()).map((a) => a.level)).toEqual(["critical"]);
  });
});

describe("serveur SMTP capricieux (vrai dialogue)", () => {
  let server: Server;
  let port = 0;
  let mails = 0;
  let rcpt: (address: string) => string;
  let dataReply = "250 ok";
  beforeEach(async () => {
    mails = 0;
    dataReply = "250 ok";
    rcpt = () => "250 ok";
    server = createServer((socket) => {
      let data = false;
      socket.on("error", () => {});
      socket.write("220 local\r\n");
      socket.on("data", (chunk) => {
        for (const line of chunk.toString().split("\r\n").filter(Boolean)) {
          if (data) {
            if (line !== ".") continue;
            data = false;
            if (dataReply.startsWith("2")) mails++;
            socket.write(`${dataReply}\r\n`);
          } else if (/^RCPT/.test(line)) socket.write(`${rcpt(/<(.+)>/.exec(line)![1]!)}\r\n`);
          else if (line === "DATA") {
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
  const options = (to: string) => {
    const config = readAlertEmailConfig({ ...env, ALERT_SMTP_URL: `smtp://127.0.0.1:${port}`, ALERT_EMAIL_TO: to });
    if (!config.enabled) throw new Error(config.reason);
    return { config, mailer: createSmtpMailer(config) };
  };

  it("une seule adresse acceptée sur quarante : envoyée une fois, /admin reste lisible et borné", async () => {
    const to = Array.from({ length: 40 }, (_, i) => `destinataire-numero-${i}@example.com`).join(", ");
    rcpt = (a) => (a.startsWith("destinataire-numero-0@") ? "250 ok" : "452 4.5.3 trop de destinataires");
    await check(3 * GB);
    for (const m of [0, 30, 60]) {
      b.shift(m * MIN);
      await createAlertNotifier(options(to)).run(b.deps);
    }
    expect(mails).toBe(1);
    await b.handle.db.insert(serviceHeartbeat).values({ id: 1, lastRunAt: b.deps.now(), lastSyncOkAt: b.deps.now() });
    const tester = createEmailTester(options(to));
    await tester.run(b.deps);
    expect(await createDataAccess(b.handle.db).serviceState.requestEmailTest(b.ctx.admin, b.deps.now())).toBeNull();
    await tester.run(b.deps);
    const state = emailTestState((await b.handle.db.select().from(serviceState))[0]!, b.deps.now());
    expect(state).toMatchObject({ kind: "partial" });
    const rejected = (state as { rejected: string }).rejected;
    expect(rejected).toContain("destinataire-numero-1@example.com");
    expect(rejected.length).toBeLessThanOrEqual(500);
  });

  it("une adresse refusée puis message refusé (DATA 554) : personne ne l'a reçu, donc nouvel essai plus tard", async () => {
    rcpt = (a) => (a.startsWith("non@") ? "550 inconnu" : "250 ok");
    dataReply = "554 contenu refuse";
    await check(3 * GB);
    const notifier = createAlertNotifier(options("oui@example.com,non@example.com"));
    expect(await notifier.run(b.deps)).toEqual({ sent: 0 });
    expect((await b.handle.db.select().from(serviceState))[0]!.emailFailingSince).not.toBeNull();
    dataReply = "250 ok";
    b.shift(10 * MIN);
    expect(await notifier.run(b.deps)).toEqual({ sent: 1 });
    expect(mails).toBe(1);
    expect((await b.handle.db.select().from(serviceState))[0]!.emailFailingSince).toBeNull();
  });
});

describe("identifiants SMTP étranges", () => {
  const b64 = (t: string) => Buffer.from(t).toString("base64");
  it.each([
    ["utilisateur préfixe du mot de passe", "abcdef", "abcdefSECRETFIN"],
    ["identiques", "factice", "factice"],
    ["emoji et accents", "équipe🙂", "mdp🙂é"],
    ["barres et guillemets", 'a"b\\c/d', 'p"q\\r/s'],
    ["espaces et retour à la ligne", "a b\nc", "p q\tr"],
    ["très long", "u".repeat(300), "p".repeat(300)],
  ])("%s : rien ne dépasse du masque", (_l, user, password) => {
    const url = `smtp://${encodeURIComponent(user)}:${encodeURIComponent(password)}@smtp.example.com:587`;
    for (const form of [user, password, b64(user), b64(password), b64(`\u0000${user}\u0000${password}`)]) {
      expect(redactSmtpSecrets(`[${form}]`, url)).toBe("[***]");
      expect(redactSmtpSecrets(JSON.stringify({ e: form }), url)).toBe('{"e":"***"}');
    }
    // Les deux à la suite, comme dans un dialogue AUTH LOGIN recopié.
    const both = redactSmtpSecrets(`334 ${b64(user)}\r\n334 ${b64(password)}`, url);
    expect(both).not.toContain(b64(user));
    expect(both).not.toContain(b64(password));
  });

  it("identifiants courts : un message ordinaire du serveur reste lisible", () => {
    const text = "Error: Invalid login: 535 5.7.8 Authentication failed (ETLS, code EAUTH) smtp.example.com";
    for (const user of ["a", "é", "ab", "%20", "0"]) expect(redactSmtpSecrets(text, `smtp://${user}:motdepasse@serveur.example.com`)).toBe(text);
  });
});

describe("seconde chance des vignettes", () => {
  let scratch: string;
  beforeEach(async () => {
    scratch = await mkdtemp(path.join(tmpdir(), "tevee-t73qa-"));
  });
  afterEach(() => rm(scratch, { recursive: true, force: true }));

  async function bench() {
    const ffmpeg = path.join(scratch, "ffmpeg");
    const mode = async (script: string) => {
      await writeFile(ffmpeg, `#!/bin/sh\nfor last in "$@"; do :; done\n${script}\n`);
      await chmod(ffmpeg, 0o755);
    };
    const full = 'echo "No space left on device" >&2; exit 228';
    await mode(full);
    const data = createDataAccess(b.handle.db);
    const deps = { data, storageDir: b.deps.config.storageDir, tools: async () => ({ ffmpeg: null, ffprobe: null, canEncodeH264: false }) };
    const handler = createUploadMediaHandler({ tools: async () => ({ ffmpeg, ffprobe: null, canEncodeH264: true }) });
    const run = async () => {
      let count = 0;
      while (count < 20 && (await runNextJob(b.deps, { upload_media: handler }))) count++;
      return count;
    };
    const { media: m } = await importMedia(b.ctx.a, { fileName: "menu.png", buffer: MAGIC.png() }, deps);
    await run();
    return { mode, full, run, deps, id: m.id, row: async () => (await b.handle.db.select().from(media).where(eq(media.id, m.id)))[0]! };
  }

  it("fichier d'origine disparu, ou Xibo en panne pendant la seconde chance : le média reste « prêt », une seule tâche, aucune alerte", async () => {
    const t = await bench();
    await t.mode('echo "No such file or directory" >&2; exit 1');
    b.mock.control({ type: "http", path: "/api/library", method: "GET", status: 500, times: 50 });
    for (let i = 0; i < 3; i++) {
      b.shift((i + 1) * 10 * MIN);
      await check(8 * GB);
      await t.run();
    }
    expect(await b.handle.db.select().from(jobs)).toHaveLength(2);
    expect((await listLibrary(b.ctx.a, {}, t.deps))[0]!.state).toEqual({ kind: "ready" });
    expect(await rows()).toEqual([]);
  });

  it("worker tué pendant la seconde chance : reprise, une vignette, aucun fichier en trop", async () => {
    const t = await bench();
    await t.mode('printf x > "$last"');
    await check(8 * GB);
    const job = (await b.handle.db.select().from(jobs)).find((j) => j.payload.thumbnailRetry)!;
    await b.handle.db
      .update(jobs)
      .set({ status: "running", startedAt: new Date(Date.now() - 60 * MIN), runAfter: new Date(Date.now() - MIN) })
      .where(eq(jobs.id, job.id));
    await check(8 * GB);
    await t.run();
    expect((await t.row()).thumbnailPath).not.toBeNull();
    const files = await readdir(path.join(b.deps.config.storageDir, path.dirname((await t.row()).thumbnailPath!)));
    expect(files).toHaveLength(1);
    expect(await b.handle.db.select().from(jobs)).toHaveLength(2);
  });

  it("suppression demandée pendant l'attente : acceptée, seule la tâche de vignette est retirée ; ensuite, pas de nouvelle seconde chance", async () => {
    const t = await bench();
    await t.mode('printf x > "$last"');
    await check(8 * GB);
    const tasks = () => b.handle.db.select().from(jobs).orderBy(asc(jobs.createdAt), asc(jobs.id));
    const [sent, retry, ...others] = await tasks();
    expect(others).toEqual([]);
    expect(retry).toMatchObject({ type: "upload_media", status: "pending", payload: { mediaId: t.id, thumbnailRetry: true } });
    const before = await t.row();
    // T75b : la vignette à refaire n'empêche plus de supprimer (un vrai envoi, si : vignette-suppression.t75b.qa).
    const deletion = await deleteMedia(b.ctx.a, t.id, t.deps);
    expect(deletion).toMatchObject({ type: "delete_media", status: "pending", payload: { mediaId: t.id } });
    const after = await t.row();
    expect(after.deletingAt).not.toBeNull();
    expect(after).toEqual({ ...before, deletingAt: after.deletingAt, updatedAt: after.updatedAt });
    expect(await tasks()).toEqual([sent, deletion]);
    // L'envoi d'origine garde « plus de place » : seule la suppression demandée empêche une nouvelle seconde chance.
    await check(8 * GB);
    expect(await tasks()).toEqual([sent, deletion]);
    await b.handle.db.delete(jobs).where(eq(jobs.type, "upload_media"));
    await check(8 * GB);
    expect((await b.handle.db.select().from(jobs)).map((j) => j.type)).toEqual(["delete_media"]);
  });

  it("tâche d'un autre client qui cite ce média : ne déclenche rien", async () => {
    const t = await bench();
    await b.handle.db.update(jobs).set({ clientId: b.ids.B });
    await check(8 * GB);
    expect(await b.handle.db.select().from(jobs)).toHaveLength(1);
    expect((await t.row()).thumbnailPath).toBeNull();
  });
});
