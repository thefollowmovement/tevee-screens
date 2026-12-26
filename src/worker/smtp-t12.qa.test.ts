// T12 — QA : vrai transport SMTP (nodemailer) contre de faux serveurs SMTP
// LOCAUX (127.0.0.1, aucun envoi réel, adresses example.com uniquement).
import { createServer, type Server, type Socket } from "node:net";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { readAlertEmailConfig } from "@/server/alerts/email-config";
import { createSmtpMailer } from "./mailer";
import { createWorkerLoop } from "./loop";
import { createAlertNotifier } from "./notify";
import { syncScreens } from "./sync";
import { closeSharedDatabase, createBench, type Bench } from "./test-utils";

// Mot de passe factice plein de caractères spéciaux.
const PASSWORD = `p@ss:w/rd?#%&é"'<>+ ;=$`;
const USER = "alertes@example.com";

let b: Bench;
const servers: Server[] = [];
const sockets: Socket[] = [];
beforeEach(async () => {
  b = await createBench();
});
afterEach(async () => {
  for (const s of sockets.splice(0)) s.destroy();
  await Promise.all(servers.splice(0).map((s) => new Promise((r) => s.close(r))));
  await b?.close();
});
afterAll(closeSharedDatabase);

async function listen(onConnection: (socket: Socket) => void): Promise<number> {
  const server = createServer((socket) => {
    sockets.push(socket);
    socket.on("error", () => {});
    onConnection(socket);
  });
  servers.push(server);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  return (server.address() as { port: number }).port;
}

const envFor = (port: number) => ({
  ALERT_SMTP_URL: `smtp://${encodeURIComponent(USER)}:${encodeURIComponent(PASSWORD)}@127.0.0.1:${port}`,
  ALERT_EMAIL_TO: "equipe@example.com",
  ALERT_EMAIL_FROM: "tevee-screens@example.com",
});

const cut = (id: number) => {
  const d = b.mock.state.displays.get(id)!;
  d.loggedIn = 0;
  d.lastAccessed = Math.floor(Date.now() / 1000) - 3600;
};

/** Toutes les formes du secret qui ne doivent jamais apparaître. */
function secretForms(): string[] {
  return [
    PASSWORD,
    encodeURIComponent(PASSWORD),
    Buffer.from(PASSWORD).toString("base64"),
    Buffer.from(`\u0000${USER}\u0000${PASSWORD}`).toString("base64"),
  ];
}

describe("SMTP réel (nodemailer) contre un faux serveur local", () => {
  it("le mot de passe (caractères spéciaux) est bien lu depuis l'adresse : le serveur le reçoit décodé", async () => {
    let received = "";
    const port = await listen((socket) => {
      socket.write("220 smtp.example.com ESMTP\r\n");
      socket.on("data", (chunk) => {
        for (const line of chunk.toString().split("\r\n").filter(Boolean)) {
          if (/^EHLO/i.test(line)) socket.write("250-smtp.example.com\r\n250 AUTH PLAIN\r\n");
          else if (/^AUTH PLAIN /i.test(line)) {
            received = Buffer.from(line.slice(11), "base64").toString("utf8");
            socket.write("535 5.7.8 Authentication failed\r\n");
          } else if (/^QUIT/i.test(line)) socket.end("221 bye\r\n");
        }
      });
    });
    const config = readAlertEmailConfig(envFor(port));
    expect(config.enabled).toBe(true);
    if (!config.enabled) return;
    await expect(createSmtpMailer(config).send({ from: config.from, to: config.to, subject: "t", text: "t" })).rejects.toThrow();
    expect(received).toBe(`\u0000${USER}\u0000${PASSWORD}`);
  });

  it("serveur qui renvoie les identifiants dans son erreur : aucune forme du mot de passe dans les journaux", async () => {
    const port = await listen((socket) => {
      socket.write("220 smtp.example.com ESMTP\r\n");
      socket.on("data", (chunk) => {
        for (const line of chunk.toString().split("\r\n").filter(Boolean)) {
          if (/^EHLO/i.test(line)) socket.write("250-smtp.example.com\r\n250 AUTH PLAIN LOGIN\r\n");
          else if (/^AUTH PLAIN /i.test(line)) {
            const b64 = line.slice(11);
            const decoded = Buffer.from(b64, "base64").toString("utf8").replace(/\u0000/g, " ");
            socket.write(`535 5.7.8 Refus de ${b64} soit ${decoded} pour ${envFor(port).ALERT_SMTP_URL}\r\n`);
          } else if (/^QUIT/i.test(line)) socket.end("221 bye\r\n");
        }
      });
    });
    const config = readAlertEmailConfig(envFor(port));
    if (!config.enabled) throw new Error("config attendue");
    const notifier = createAlertNotifier({ config, mailer: createSmtpMailer(config) });
    cut(1);
    await syncScreens(b.deps);
    expect(await notifier.run(b.deps)).toEqual({ sent: 0 });
    const logs = b.logs.map((l) => l.message).join("\n");
    expect(logs).toMatch(/E-mail d'alerte non envoyé/);
    for (const secret of secretForms()) expect(logs).not.toContain(secret);
  }, 30_000);

  it("serveur SMTP qui accepte la connexion et ne répond jamais : la synchro et les tâches continuent ; l'envoi échoue proprement", async () => {
    let syncs = 0;
    let jobs = 0;
    let connected = false;
    const port = await listen(() => {
      // Silence total. Seul ce qui tourne PENDANT l'envoi compte.
      connected = true;
      syncs = 0;
      jobs = 0;
    });
    const config = readAlertEmailConfig(envFor(port));
    if (!config.enabled) throw new Error("config attendue");
    const notifier = createAlertNotifier({ config, mailer: createSmtpMailer(config) });
    cut(1);
    const sendFailed = () => b.logs.some((l) => /E-mail d'alerte non envoyé/.test(l.message));
    const loop = createWorkerLoop(
      { ...b.deps, config: { ...b.deps.config, syncIntervalMs: 50, jobPollMs: 10 } },
      {},
      {
        sync: async (deps) => {
          syncs++;
          return syncScreens(deps);
        },
        runJob: async () => {
          jobs++;
          return false;
        },
      },
      notifier,
    );
    const started = Date.now();
    const running = loop.run();
    try {
      // Au plus jusqu'à l'échec de l'envoi (délai d'accueil SMTP, 10 s) : après, il ne bloque plus rien.
      while (!(connected && syncs > 5 && jobs > 10) && !sendFailed() && Date.now() - started < 15_000)
        await new Promise((r) => setTimeout(r, 10));
      expect(connected).toBe(true);
      expect(sendFailed(), "envoi encore en cours quand la boucle a assez avancé").toBe(false);
      expect(syncs).toBeGreaterThan(5);
      expect(jobs).toBeGreaterThan(10);
    } finally {
      loop.stop();
      await running;
    }
    // L'arrêt attend la fin de l'envoi, borné par le délai d'accueil SMTP (10 s).
    expect(Date.now() - started).toBeLessThan(25_000);
    const logs = b.logs.map((l) => l.message).join("\n");
    expect(logs).toMatch(/E-mail d'alerte non envoyé/);
    for (const secret of secretForms()) expect(logs).not.toContain(secret);
  }, 40_000);
});
