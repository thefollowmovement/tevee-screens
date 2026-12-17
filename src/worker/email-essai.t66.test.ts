// T66 : état des e-mails d'alerte écrit par le worker, et e-mail d'essai. Faux
// transport, puis vraie connexion SMTP vers un serveur local (127.0.0.1).
import { createServer, type Server, type Socket } from "node:net";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readAlertEmailConfig } from "@/server/alerts/email-config";
import { createDataAccess } from "@/server/auth";
import type { Database } from "@/server/db";
import { alerts, auditLog, serviceHeartbeat, serviceState } from "@/server/db/schema";
import { createEmailTester } from "./email-test";
import { createWorkerLoop, type WorkerSteps } from "./loop";
import { createSmtpMailer } from "./mailer";
import { createAlertNotifier, type AlertMail, type AlertMailer } from "./notify";
import { closeSharedDatabase, createBench, type Bench } from "./test-utils";

const PASSWORD = `p@ss:w/rd?#%&é"'<>+ ;=$`;
const USER = "alertes@example.com";
const envFor = (port: number) => ({
  ALERT_SMTP_URL: `smtp://${encodeURIComponent(USER)}:${encodeURIComponent(PASSWORD)}@127.0.0.1:${port}`,
  ALERT_EMAIL_TO: "equipe@example.com, astreinte@example.com",
  ALERT_EMAIL_FROM: "tevee-screens@example.com",
});
const config = readAlertEmailConfig(envFor(2525));
const MIN = 60_000;

let b: Bench;
let server: Server | undefined;
const sockets: Socket[] = [];
beforeEach(async () => {
  b = await createBench();
  await b.handle.db.insert(serviceHeartbeat).values({ id: 1, lastRunAt: new Date(), lastSyncOkAt: new Date() });
});
afterEach(async () => {
  for (const s of sockets.splice(0)) s.destroy();
  if (server) await new Promise((r) => server!.close(r));
  server = undefined;
  await b.close();
});
afterAll(closeSharedDatabase);

const state = async () => (await b.handle.db.select().from(serviceState))[0];
const request = () => createDataAccess(b.handle.db).serviceState.requestEmailTest(b.ctx.admin, b.deps.now());
const openAlert = () =>
  b.handle.db.insert(alerts).values({ clientId: b.ids.A, type: "job_failed", message: "Échec." }).returning();

function fakeMailer(send: AlertMailer["send"] = async () => {}) {
  const sent: AlertMail[] = [];
  const mailer: AlertMailer = {
    async send(mail, signal) {
      sent.push(mail);
      await send(mail, signal);
    },
  };
  return { mailer, sent };
}
const refuse = async () => {
  throw new Error(`535 refus pour ${USER} ${PASSWORD} ${envFor(2525).ALERT_SMTP_URL}`);
};
function expectNoSecret(text: string) {
  for (const secret of [PASSWORD, encodeURIComponent(PASSWORD), USER, Buffer.from(PASSWORD).toString("base64")]) {
    expect(text).not.toContain(secret);
  }
}

describe("e-mail d'essai", () => {
  it("parti aux destinataires réglés, une seule fois ; état « actif » ; tracé dans l'audit", async () => {
    const { mailer, sent } = fakeMailer();
    const tester = createEmailTester({ config, mailer, appUrl: "https://ecrans.example.com/" });
    await tester.run(b.deps);
    expect(sent).toHaveLength(0);
    expect((await state())!.emailEnabled).toBe(true);
    expect(await request()).toBeNull();
    await tester.run(b.deps);
    await tester.run(b.deps);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({
      to: ["equipe@example.com", "astreinte@example.com"],
      from: "tevee-screens@example.com",
      subject: "[Tevee Screens] E-mail d'essai",
    });
    expect(sent[0]!.text).toContain("https://ecrans.example.com/admin");
    const row = (await state())!;
    expect(row).toMatchObject({ emailTestStatus: "sent", emailFailingSince: null });
    expect(row.emailLastOkAt).toEqual(row.emailTestFinishedAt);
    const audit = await b.handle.db.select().from(auditLog);
    expect(audit).toMatchObject([{ action: "email.test", actorUserId: b.ids.admin, clientId: null }]);
  });

  it("raté : compte dans l'état, sans aucun identifiant ; un envoi réussi remet « actif »", async () => {
    let broken = true;
    const { mailer } = fakeMailer(() => (broken ? refuse() : Promise.resolve()));
    const tester = createEmailTester({ config, mailer });
    await tester.run(b.deps);
    await request();
    await tester.run(b.deps);
    const first = (await state())!;
    expect(first.emailTestStatus).toBe("failed");
    expect(first.emailTestError).toContain("535 refus pour ***");
    expectNoSecret(JSON.stringify(first));
    expectNoSecret(JSON.stringify(b.logs));
    b.shift(2 * MIN);
    await b.handle.db.update(serviceHeartbeat).set({ lastRunAt: b.deps.now() });
    await request();
    await tester.run(b.deps);
    // Deuxième échec : la date du premier est gardée.
    expect((await state())!.emailFailingSince).toEqual(first.emailFailingSince);
    b.shift(4 * MIN);
    broken = false;
    await request();
    await tester.run(b.deps);
    expect(await state()).toMatchObject({ emailTestStatus: "sent", emailTestError: null, emailFailingSince: null, emailLastError: null });
  });

  it("jamais plus de 10 min après la demande", async () => {
    const { mailer, sent } = fakeMailer();
    const tester = createEmailTester({ config, mailer });
    await tester.run(b.deps);
    await request();
    b.shift(10 * MIN + 1000);
    await tester.run(b.deps);
    expect(sent).toHaveLength(0);
    expect((await state())!.emailTestStatus).toBe("pending");
  });

  it("deux workers, deux demandes en même temps : un seul e-mail", async () => {
    const { mailer, sent } = fakeMailer();
    const testers = [createEmailTester({ config, mailer }), createEmailTester({ config, mailer })];
    await testers[0]!.run(b.deps);
    expect((await Promise.all([request(), request()])).sort()).toEqual(["busy", null].sort());
    await Promise.all(testers.map((t) => t.run(b.deps)));
    expect(sent).toHaveLength(1);
    expect(await request()).toBe("too_soon");
  });

  it("e-mails éteints : raison notée sans valeur, demande refusée, rien n'est cherché ni envoyé", async () => {
    const off = readAlertEmailConfig({ ALERT_SMTP_URL: "http://u:mdp-factice@smtp.example.com", ALERT_EMAIL_TO: "a@example.com", ALERT_EMAIL_FROM: "b@example.com" });
    const tester = createEmailTester({ config: off, mailer: null });
    await tester.run(b.deps);
    expect(await state()).toMatchObject({ emailEnabled: false, emailDisabledReason: "ALERT_SMTP_URL doit commencer par smtp:// ou smtps://" });
    expect(await request()).toBe("off");
  });

  it("serveur muet : abandonné après le délai (connexion fermée), compté en échec", async () => {
    let signal: AbortSignal | undefined;
    const { mailer } = fakeMailer((_, s) => ((signal = s), new Promise(() => {})));
    const tester = createEmailTester({ config, mailer, timeoutMs: 30 });
    await tester.run(b.deps);
    await request();
    await tester.run(b.deps);
    expect(signal!.aborted).toBe(true);
    expect((await state())!.emailTestError).toContain("délai d'envoi dépassé");
  });

  it("n'avance pas et ne retarde pas les vraies alertes (attente progressive, réservation)", async () => {
    let calls = 0;
    const failing = createAlertNotifier({ config, mailer: { send: async () => (calls++, refuse()) } });
    const [alert] = await openAlert();
    await failing.run(b.deps);
    expect((await state())!.emailFailingSince).not.toBeNull();
    const { mailer } = fakeMailer();
    const tester = createEmailTester({ config, mailer });
    await tester.run(b.deps);
    await request();
    await tester.run(b.deps);
    expect((await state())!.emailFailingSince).toBeNull();
    // Toujours dans la minute d'attente après l'échec : pas de nouvel envoi d'alerte.
    await failing.run(b.deps);
    expect(calls).toBe(1);
    const [after] = await b.handle.db.select().from(alerts);
    expect(after).toMatchObject({ id: alert!.id, notifiedAt: null, notifyClaimedAt: null });
  });

  it("table illisible : une seule ligne au journal, jamais d'erreur levée", async () => {
    const tester = createEmailTester({ config, mailer: fakeMailer().mailer });
    const db = { insert: () => { throw new Error("base coupée"); } } as unknown as Database;
    for (let i = 0; i < 3; i++) await tester.run({ ...b.deps, db });
    expect(b.logs.filter((l) => l.level === "error")).toHaveLength(1);
  });
});

describe("vraies alertes : état noté", () => {
  it("envoi réussi, puis raté (sans identifiant)", async () => {
    await openAlert();
    await createAlertNotifier({ config, mailer: fakeMailer().mailer }).run(b.deps);
    expect((await state())!.emailLastOkAt).not.toBeNull();
    await openAlert();
    await createAlertNotifier({ config, mailer: fakeMailer(refuse).mailer }).run(b.deps);
    const row = (await state())!;
    expect(row.emailFailingSince).not.toBeNull();
    expectNoSecret(row.emailLastError!);
  });
});

describe("dans la boucle", () => {
  const steps: WorkerSteps = { sync: (async () => ({ ok: true })) as unknown as WorkerSteps["sync"], runJob: async () => false };

  it("réglage noté dès le démarrage, essai envoyé sans attendre la synchro suivante", async () => {
    const { mailer, sent } = fakeMailer();
    const deps = { ...b.deps, config: { ...b.deps.config, syncIntervalMs: 600_000, jobPollMs: 5 } };
    const loop = createWorkerLoop(deps, {}, steps, undefined, { emailTester: createEmailTester({ config, mailer }) });
    const running = loop.run();
    await vi.waitFor(async () => expect((await state())?.emailEnabled).toBe(true));
    await request();
    await vi.waitFor(async () => expect((await state())!.emailTestStatus).toBe("sent"));
    loop.stop();
    await running;
    expect(sent).toHaveLength(1);
  });

  it("arrêt pendant l'essai : attendu au plus le délai, abandonné, remis en attente, plus aucun accès à la base", async () => {
    let signal: AbortSignal | undefined;
    const { mailer } = fakeMailer((_, s) => ((signal = s), new Promise(() => {})));
    let closed = false;
    const late: string[] = [];
    const db = new Proxy(b.handle.db, {
      get(target, prop, receiver) {
        if (closed) late.push(String(prop));
        return Reflect.get(target, prop, receiver) as unknown;
      },
    });
    const deps = { ...b.deps, db, config: { ...b.deps.config, jobPollMs: 5 } };
    const loop = createWorkerLoop(deps, {}, steps, undefined, {
      emailTester: createEmailTester({ config, mailer }),
      shutdownEmailWaitMs: 50,
    });
    const running = loop.run();
    await vi.waitFor(async () => expect((await state())?.emailEnabled).toBe(true));
    await request();
    await vi.waitFor(() => expect(signal).toBeDefined());
    loop.stop();
    await running;
    closed = true;
    expect(signal!.aborted).toBe(true);
    expect(await state()).toMatchObject({ emailTestStatus: "pending", emailFailingSince: null, emailLastOkAt: null });
    await new Promise((r) => setTimeout(r, 50));
    expect(late).toEqual([]);
    // Repris par le worker suivant, dans les 10 min.
    const next = fakeMailer();
    await createEmailTester({ config, mailer: next.mailer }).run(b.deps);
    expect(next.sent).toHaveLength(1);
  });
});

describe("vraie connexion SMTP locale", () => {
  async function listen(accept: boolean): Promise<{ port: number; data: () => string }> {
    let received = "";
    server = createServer((socket) => {
      sockets.push(socket);
      socket.on("error", () => {});
      socket.write("220 smtp.example.com ESMTP\r\n");
      let inData = false;
      socket.on("data", (chunk) => {
        const text = chunk.toString();
        if (inData) {
          received += text;
          if (/\r\n\.\r\n$/.test(received)) {
            inData = false;
            socket.write("250 OK\r\n");
          }
          return;
        }
        for (const line of text.split("\r\n").filter(Boolean)) {
          if (/^EHLO/i.test(line)) socket.write("250-smtp.example.com\r\n250 AUTH PLAIN\r\n");
          else if (/^AUTH PLAIN /i.test(line)) {
            const decoded = Buffer.from(line.slice(11), "base64").toString("utf8").replace(/\0/g, " ");
            socket.write(accept ? "235 OK\r\n" : `535 refus de ${line.slice(11)} soit ${decoded}\r\n`);
          } else if (/^DATA/i.test(line)) {
            inData = true;
            socket.write("354 go\r\n");
          } else if (/^QUIT/i.test(line)) socket.end("221 bye\r\n");
          else socket.write("250 OK\r\n");
        }
      });
    });
    await new Promise<void>((r) => server!.listen(0, "127.0.0.1", () => r()));
    return { port: (server!.address() as { port: number }).port, data: () => received };
  }

  it.each([true, false])("serveur qui accepte : %s", async (accept) => {
    const { port, data } = await listen(accept);
    const real = readAlertEmailConfig(envFor(port));
    if (!real.enabled) throw new Error("config attendue");
    const tester = createEmailTester({ config: real, mailer: createSmtpMailer(real) });
    await tester.run(b.deps);
    await request();
    await tester.run(b.deps);
    const row = (await state())!;
    expect(row.emailTestStatus).toBe(accept ? "sent" : "failed");
    if (accept) expect(data()).toContain("equipe@example.com, astreinte@example.com");
    else expect(row.emailLastError).toContain("535");
    expectNoSecret(`${JSON.stringify(row)} ${JSON.stringify(b.logs)}`);
  }, 30_000);
});
