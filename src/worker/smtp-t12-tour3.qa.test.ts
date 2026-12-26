// T12 tour 3 — QA : envoi suivi au-delà du délai global, limite dure qui
// ferme la connexion, reprise par un autre worker, SMTP qui coupe, 50
// alertes sur un SMTP lent, arrêt du worker pendant un envoi long.
// Vrai nodemailer contre un faux serveur SMTP LOCAL (127.0.0.1) : aucun envoi
// réel, adresses example.com uniquement. Délais réduits (ms au lieu de minutes).
import { createServer, type Server, type Socket } from "node:net";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { readAlertEmailConfig } from "@/server/alerts/email-config";
import { alerts } from "@/server/db/schema";
import { createWorkerLoop } from "./loop";
import { createSmtpMailer } from "./mailer";
import { createAlertNotifier, type AlertMail, type AlertMailer } from "./notify";
import { syncScreens } from "./sync";
import { closeSharedDatabase, createBench, type Bench } from "./test-utils";

let b: Bench;
const servers: Server[] = [];
beforeEach(async () => {
  b = await createBench();
});
afterEach(async () => {
  for (const s of servers.splice(0)) {
    s.close();
  }
  await b?.close();
});
afterAll(closeSharedDatabase);

const delay = (ms: number) => new Promise((r) => setTimeout(r, ms));

interface FakeSmtp {
  port: number;
  /** Messages reçus en entier (le « . » final est arrivé). */
  received: string[];
  /** Messages dont le « 250 » final a été écrit sur une connexion encore ouverte. */
  acked: number;
  /** Connexions ouvertes en ce moment / au plus. */
  open: number;
  maxOpen: number;
  connections: number;
}

/**
 * Faux serveur SMTP minimal (sans authentification ni STARTTLS).
 * - `replyDelayMs` : délai avant chaque réponse (accueil compris) ;
 * - `finalDelayMs` : délai supplémentaire avant le « 250 » qui suit le « . » ;
 * - `afterGreeting: "close"` : coupe juste après l'accueil ;
 * - `afterDot` : « close » (coupe sans répondre) ou « ack-close » (répond 250 puis coupe).
 */
async function fakeSmtp(options: {
  replyDelayMs?: number;
  finalDelayMs?: number;
  afterGreeting?: "close";
  afterDot?: "close" | "ack-close";
} = {}): Promise<FakeSmtp> {
  const state: FakeSmtp = { port: 0, received: [], acked: 0, open: 0, maxOpen: 0, connections: 0 };
  const wait = options.replyDelayMs ?? 0;
  const server = createServer((socket: Socket) => {
    state.connections++;
    state.open++;
    state.maxOpen = Math.max(state.maxOpen, state.open);
    let closed = false;
    socket.on("close", () => {
      closed = true;
      state.open--;
    });
    socket.on("error", () => {});
    const reply = (text: string, ms = wait) =>
      setTimeout(() => {
        if (!closed) socket.write(text);
      }, ms);
    let inData = false;
    let buffer = "";
    let data = "";
    setTimeout(() => {
      if (closed) return;
      socket.write("220 smtp.example.com ESMTP\r\n");
      if (options.afterGreeting === "close") socket.end();
    }, wait);
    socket.on("data", (chunk) => {
      buffer += chunk.toString("utf8");
      for (;;) {
        if (inData) {
          const end = buffer.indexOf("\r\n.\r\n");
          if (end < 0) return;
          data += buffer.slice(0, end);
          buffer = buffer.slice(end + 5);
          inData = false;
          state.received.push(data);
          data = "";
          if (options.afterDot === "close") {
            socket.destroy();
            return;
          }
          setTimeout(() => {
            if (closed) return;
            socket.write("250 2.0.0 Ok: queued\r\n");
            state.acked++;
            if (options.afterDot === "ack-close") socket.end();
          }, wait + (options.finalDelayMs ?? 0));
          continue;
        }
        const nl = buffer.indexOf("\r\n");
        if (nl < 0) return;
        const line = buffer.slice(0, nl);
        buffer = buffer.slice(nl + 2);
        if (/^(EHLO|HELO)/i.test(line)) reply("250-smtp.example.com\r\n250 8BITMIME\r\n");
        else if (/^MAIL FROM/i.test(line)) reply("250 2.1.0 Ok\r\n");
        else if (/^RCPT TO/i.test(line)) reply("250 2.1.5 Ok\r\n");
        else if (/^DATA/i.test(line)) {
          inData = true;
          reply("354 End data with <CR><LF>.<CR><LF>\r\n");
        } else if (/^QUIT/i.test(line)) {
          setTimeout(() => {
            if (!closed) socket.end("221 2.0.0 Bye\r\n");
          }, 0);
        } else if (/^RSET/i.test(line)) reply("250 Ok\r\n");
        else reply("502 5.5.2 Error\r\n");
      }
    });
  });
  servers.push(server);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  state.port = (server.address() as { port: number }).port;
  return state;
}

const envFor = (port: number) => ({
  ALERT_SMTP_URL: `smtp://127.0.0.1:${port}`,
  ALERT_EMAIL_TO: "equipe@example.com",
  ALERT_EMAIL_FROM: "tevee-screens@example.com",
});

function realNotifier(port: number, options: { sendTimeoutMs?: number; hardLimitMs?: number; claimStaleMs?: number } = {}) {
  const config = readAlertEmailConfig(envFor(port));
  if (!config.enabled) throw new Error("configuration attendue");
  return createAlertNotifier({ config, mailer: createSmtpMailer(config), ...options });
}

async function cutScreen1() {
  const d = b.mock.state.displays.get(1)!;
  d.loggedIn = 0;
  d.lastAccessed = Math.floor(Date.now() / 1000) - 3600;
  b.mock.state.displays.get(2)!.loggedIn = 1;
  await syncScreens(b.deps);
}
const screen1Alert = async () =>
  (await b.handle.db.select().from(alerts).where(eq(alerts.targetId, b.ids.screen1)))[0]!;
const until = async (cond: () => boolean | Promise<boolean>, ms = 5000) => {
  const start = Date.now();
  while (!(await cond())) {
    if (Date.now() - start > ms) return false;
    await delay(20);
  }
  return true;
};

class FakeMailer implements AlertMailer {
  sent: AlertMail[] = [];
  async send(mail: AlertMail) {
    this.sent.push(mail);
  }
}

describe("envoi qui aboutit autour de la limite dure", () => {
  it("juste AVANT la limite (après le délai global) : un seul e-mail reçu, noté envoyé, rien ne repart, connexion fermée", async () => {
    const smtp = await fakeSmtp({ replyDelayMs: 100 }); // ~600 ms au total
    const notifier = realNotifier(smtp.port, { sendTimeoutMs: 100, hardLimitMs: 1500, claimStaleMs: 1600 });
    await cutScreen1();
    expect(await notifier.run(b.deps)).toEqual({ sent: 0 }); // délai global dépassé
    // Pendant l'envoi qui traîne : réservation gardée, pas encore « envoyé ».
    let row = await screen1Alert();
    expect(row.notifyClaimedAt).toBeInstanceOf(Date);
    expect(row.notifiedAt).toBeNull();
    expect(await until(async () => (await screen1Alert()).notifiedAt !== null)).toBe(true);
    expect(smtp.acked).toBe(1);
    // Passages suivants (même après le délai de reprise) : rien ne repart.
    await delay(1700);
    b.shift(10 * 60_000);
    await notifier.run(b.deps);
    await realNotifier(smtp.port, { claimStaleMs: 1600 }).run(b.deps);
    await delay(300);
    expect(smtp.received).toHaveLength(1);
    row = await screen1Alert();
    expect(row.notifiedAt).toBeInstanceOf(Date);
    expect(await until(() => smtp.open === 0)).toBe(true);
  }, 30_000);

  it("juste APRÈS la limite (le message n'est pas encore transmis) : envoi abandonné, connexion fermée, aucun message reçu ; renvoyé une seule fois ensuite", async () => {
    const smtp = await fakeSmtp({ replyDelayMs: 300 }); // « . » vers 1,5 s
    const notifier = realNotifier(smtp.port, { sendTimeoutMs: 100, hardLimitMs: 1000, claimStaleMs: 1100 });
    await cutScreen1();
    await notifier.run(b.deps);
    await delay(1300);
    expect(await until(() => smtp.open === 0, 2000)).toBe(true);
    await delay(1000); // le serveur aurait reçu le « . » vers 1,5 s s'il avait continué
    expect(smtp.received).toHaveLength(0);
    expect((await screen1Alert()).notifiedAt).toBeNull();
    // Nouvel essai (délai d'attente passé) via un serveur rapide : un seul e-mail au total.
    const fast = await fakeSmtp();
    b.shift(2 * 60_000);
    const retry = realNotifier(fast.port);
    expect(await retry.run(b.deps)).toEqual({ sent: 1 });
    expect(fast.received).toHaveLength(1);
    expect(smtp.received.length + fast.received.length).toBe(1);
    expect((await screen1Alert()).notifiedAt).toBeInstanceOf(Date);
  }, 30_000);
});

describe("reprise par un autre worker pendant un envoi qui traîne", () => {
  it("le 1er worker est coupé par sa limite dure AVANT que le 2e reprenne : un seul e-mail au total", async () => {
    const slow = await fakeSmtp({ replyDelayMs: 500 }); // ne finirait que vers 3 s
    const a = realNotifier(slow.port, { sendTimeoutMs: 100, hardLimitMs: 60_000, claimStaleMs: 1500 });
    await cutScreen1();
    await a.run(b.deps);
    // Le 2e worker essaie avant la reprise : rien.
    const m = new FakeMailer();
    const config = readAlertEmailConfig(envFor(slow.port));
    if (!config.enabled) throw new Error("configuration attendue");
    const other = createAlertNotifier({ config, mailer: m, claimStaleMs: 1500 });
    await other.run(b.deps);
    expect(m.sent).toHaveLength(0);
    // Après le délai de reprise (réel), il reprend.
    await delay(1600);
    await other.run(b.deps);
    expect(m.sent).toHaveLength(1);
    // L'envoi du 1er a été abandonné avant (limite dure ramenée sous le délai de reprise) : rien n'arrive au serveur lent.
    await delay(2500);
    expect(slow.received).toHaveLength(0);
    expect(slow.open).toBe(0);
    expect((await screen1Alert()).notifiedAt).toBeInstanceOf(Date);
  }, 30_000);
});

describe("SMTP qui accepte puis coupe", () => {
  it("coupe juste après l'accueil : échec, réservation levée, nouvel essai plus tard, une seule connexion à la fois", async () => {
    const smtp = await fakeSmtp({ afterGreeting: "close" });
    const notifier = realNotifier(smtp.port);
    await cutScreen1();
    expect(await notifier.run(b.deps)).toEqual({ sent: 0 });
    const row = await screen1Alert();
    expect(row.notifyClaimedAt).toBeNull();
    expect(row.notifiedAt).toBeNull();
    expect(b.logs.map((l) => l.message).join("\n")).toMatch(/E-mail d'alerte non envoyé/);
    expect(await until(() => smtp.open === 0)).toBe(true);
  });

  it("répond 250 au message puis coupe sans attendre QUIT : compté comme envoyé, rien ne repart", async () => {
    const smtp = await fakeSmtp({ afterDot: "ack-close" });
    const notifier = realNotifier(smtp.port);
    await cutScreen1();
    expect(await notifier.run(b.deps)).toEqual({ sent: 1 });
    b.shift(10 * 60_000);
    await notifier.run(b.deps);
    expect(smtp.received).toHaveLength(1);
    expect((await screen1Alert()).notifiedAt).toBeInstanceOf(Date);
    expect(await until(() => smtp.open === 0)).toBe(true);
  });
});

describe("50 alertes sur un SMTP lent", () => {
  it("un seul message de 50 alertes, une seule connexion, refermée ; passages répétés avec abandons : toutes les connexions refermées", async () => {
    await b.handle.db.insert(alerts).values(
      Array.from({ length: 50 }, (_, i) => ({
        clientId: b.ids.A,
        type: "job_failed",
        message: `échec ${i}`,
        targetType: "job",
        targetId: `job-${i}`,
        details: { jobId: `job-${i}`, jobType: "publish" },
      })),
    );
    const smtp = await fakeSmtp({ replyDelayMs: 80 });
    const notifier = realNotifier(smtp.port, { sendTimeoutMs: 50, hardLimitMs: 3000, claimStaleMs: 3100 });
    await notifier.run(b.deps);
    expect(await until(() => smtp.acked === 1, 5000)).toBe(true);
    expect(smtp.received).toHaveLength(1);
    expect(smtp.received[0]!.match(/=E2=80=A2|•/g)?.length).toBe(50);
    expect(smtp.connections).toBe(1);
    expect(await until(() => smtp.open === 0)).toBe(true);
    expect((await b.handle.db.select().from(alerts)).filter((a) => a.notifiedAt === null)).toHaveLength(0);

    // SMTP qui ne finit jamais : 5 passages successifs (chaque délai d'attente passé), chacun abandonné.
    await b.handle.db.insert(alerts).values(
      Array.from({ length: 5 }, (_, i) => ({
        clientId: b.ids.A,
        type: "job_failed",
        message: `nouvel échec ${i}`,
        targetType: "job",
        targetId: `job-b-${i}`,
      })),
    );
    const stuck = await fakeSmtp({ replyDelayMs: 60_000 });
    const n2 = realNotifier(stuck.port, { sendTimeoutMs: 50, hardLimitMs: 400, claimStaleMs: 500 });
    let shift = 0;
    for (let i = 0; i < 5; i++) {
      await n2.run(b.deps);
      await delay(600);
      shift += 3_700_000; // au-delà du délai d'attente (1 h au plus)
      b.shift(shift);
    }
    expect(stuck.connections).toBeGreaterThanOrEqual(2);
    expect(stuck.maxOpen).toBeLessThanOrEqual(2);
    expect(await until(() => stuck.open === 0, 3000)).toBe(true);
    expect(stuck.received).toHaveLength(0);
  }, 60_000);
});

describe("arrêt du worker pendant un envoi long", () => {
  it("l'arrêt n'attend pas plus que le délai global ; l'envoi est ensuite abandonné (connexion fermée) et l'alerte reste à envoyer", async () => {
    const smtp = await fakeSmtp({ replyDelayMs: 60_000 });
    const notifier = realNotifier(smtp.port, { sendTimeoutMs: 300, hardLimitMs: 1200, claimStaleMs: 1300 });
    await cutScreen1();
    const loop = createWorkerLoop(
      { ...b.deps, config: { ...b.deps.config, syncIntervalMs: 50, jobPollMs: 10 } },
      {},
      { sync: syncScreens, runJob: async () => false },
      notifier,
    );
    const running = loop.run();
    expect(await until(() => smtp.connections > 0, 3000)).toBe(true);
    const stopAt = Date.now();
    loop.stop();
    await running;
    expect(Date.now() - stopAt).toBeLessThan(1500);
    // Après la limite dure, la connexion est fermée et la réservation levée (rien n'est parti).
    expect(await until(() => smtp.open === 0, 3000)).toBe(true);
    expect(smtp.received).toHaveLength(0);
    expect(await until(async () => (await screen1Alert()).notifyClaimedAt === null, 2000)).toBe(true);
    expect((await screen1Alert()).notifiedAt).toBeNull();
  }, 30_000);
});
