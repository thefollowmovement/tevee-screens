// T12 : e-mail d'alerte à l'équipe Tevee (faux transport : aucun envoi réel,
// adresses example.com uniquement).
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { readAlertEmailConfig, redactSmtpSecrets, isAlertEmailConfigured } from "@/server/alerts/email-config";
import { alerts } from "@/server/db/schema";
import { createDataAccess } from "@/server/auth";
import type { JobHandlers } from "./jobs/runner";
import { runNextJob } from "./jobs/runner";
import { createWorkerLoop } from "./loop";
import { createAlertNotifier, MAX_ALERTS_PER_EMAIL, type AlertMail, type AlertMailer } from "./notify";
import { syncScreens } from "./sync";
import { closeSharedDatabase, createBench, type Bench } from "./test-utils";

const PASSWORD = "S3cr3t-SMTP-pa55";
const ENV = {
  ALERT_SMTP_URL: `smtps://alertes%40example.com:${PASSWORD}@smtp.example.com:465`,
  ALERT_EMAIL_TO: "equipe@example.com, mehdi@example.com",
  ALERT_EMAIL_FROM: "tevee-screens@example.com",
};

class FakeMailer implements AlertMailer {
  sent: AlertMail[] = [];
  calls = 0;
  failWith: Error | null = null;
  async send(mail: AlertMail) {
    this.calls++;
    if (this.failWith) throw this.failWith;
    this.sent.push(mail);
  }
}

let b: Bench;
beforeEach(async () => {
  b = await createBench();
});
afterEach(async () => {
  await b?.close();
});
afterAll(closeSharedDatabase);

const allLogs = () => b.logs.map((l) => l.message).join("\n");
const cut = (displayId: number) => {
  const d = b.mock.state.displays.get(displayId)!;
  d.loggedIn = 0;
  d.lastAccessed = Math.floor(Date.now() / 1000) - 3600;
};

describe("configuration de l'e-mail d'alerte", () => {
  it("rien de renseigné : désactivé, avec une raison claire", () => {
    const c = readAlertEmailConfig({});
    expect(c.enabled).toBe(false);
    expect(isAlertEmailConfigured({})).toBe(false);
    if (!c.enabled) expect(c.reason).toMatch(/ALERT_SMTP_URL/);
  });

  it("réglage partiel ou invalide : désactivé, sans jamais citer le secret", () => {
    const cases: Record<string, string | undefined>[] = [
      { ...ENV, ALERT_EMAIL_TO: "" },
      { ...ENV, ALERT_SMTP_URL: `http://u:${PASSWORD}@smtp.example.com` },
      { ...ENV, ALERT_SMTP_URL: `pas une url ${PASSWORD}` },
      { ...ENV, ALERT_EMAIL_TO: "pas-une-adresse" },
      { ...ENV, ALERT_EMAIL_FROM: "x" },
    ];
    for (const env of cases) {
      const c = readAlertEmailConfig(env);
      expect(c.enabled).toBe(false);
      expect(JSON.stringify(c)).not.toContain(PASSWORD);
    }
  });

  it("complet : activé ; le serveur affiché ne contient pas les identifiants", () => {
    const c = readAlertEmailConfig(ENV);
    expect(c).toMatchObject({
      enabled: true,
      to: ["equipe@example.com", "mehdi@example.com"],
      from: "tevee-screens@example.com",
      server: "smtps://smtp.example.com:465",
    });
    if (c.enabled) {
      expect(c.server).not.toContain(PASSWORD);
      expect(c.server).not.toContain("alertes");
    }
  });

  it("le nettoyage retire l'adresse complète, l'utilisateur et le mot de passe (en clair, encodés, en base64)", () => {
    const b64 = Buffer.from(`\u0000alertes@example.com\u0000${PASSWORD}`).toString("base64");
    const text = `Erreur ${ENV.ALERT_SMTP_URL} user alertes@example.com pass ${PASSWORD} ${encodeURIComponent(PASSWORD)} AUTH PLAIN ${b64}`;
    const cleaned = redactSmtpSecrets(text, ENV.ALERT_SMTP_URL);
    expect(cleaned).not.toContain(PASSWORD);
    expect(cleaned).not.toContain("alertes@example.com");
    expect(cleaned).not.toContain(b64);
  });
});

describe("envoi de l'e-mail d'alerte", () => {
  it("SMTP non réglé : aucune tentative, aucune écriture, synchro normale", async () => {
    const mailer = new FakeMailer();
    const notifier = createAlertNotifier({ config: readAlertEmailConfig({}), mailer });
    cut(1);
    const result = await syncScreens(b.deps);
    expect(result.ok).toBe(true);
    expect(await notifier.run(b.deps)).toEqual({ sent: 0 });
    expect(mailer.calls).toBe(0);
    expect((await b.handle.db.select().from(alerts)).every((a) => a.notifiedAt === null)).toBe(true);
  });

  it("réglé : un seul e-mail par ouverture, regroupé, puis plus rien tant que rien de nouveau ne s'ouvre", async () => {
    const mailer = new FakeMailer();
    const notifier = createAlertNotifier({
      config: readAlertEmailConfig(ENV),
      mailer,
      appUrl: "https://ecrans.example.com/",
    });
    // Deux écrans hors ligne (1 chez A, 2 chez B) et une tâche en échec, dans la même minute.
    cut(1);
    await syncScreens(b.deps);
    await syncScreens(b.deps);
    const data = createDataAccess(b.handle.db);
    await data.jobs.create(b.ctx.a, { type: "publish", payload: { screenId: b.ids.screen1 } });
    const failing: JobHandlers = { publish: { run: async () => ({ status: "failed", message: "Xibo 500 <b>" }) } };
    await runNextJob(b.deps, failing);

    expect(await notifier.run(b.deps)).toEqual({ sent: 3 });
    expect(mailer.sent).toHaveLength(1);
    const mail = mailer.sent[0]!;
    expect(mail.to).toEqual(["equipe@example.com", "mehdi@example.com"]);
    expect(mail.from).toBe("tevee-screens@example.com");
    expect(mail.subject).toBe("[Tevee Screens] 3 nouvelles alertes");
    expect(mail.text).toContain("Le Comptoir");
    expect(mail.text).toContain("Boulangerie Martin");
    expect(mail.text).toContain("Écran hors ligne");
    expect(mail.text).toContain("Tâche en échec");
    expect(mail.text).toContain("https://ecrans.example.com/admin");
    expect(mail.text).toMatch(/heure de Paris/);

    // Passages suivants (synchros) : pas de nouvel envoi.
    await syncScreens(b.deps);
    expect(await notifier.run(b.deps)).toEqual({ sent: 0 });
    expect(mailer.calls).toBe(1);
    expect((await b.handle.db.select().from(alerts)).filter((a) => a.notifiedAt === null && !a.resolved && a.type !== "xibo_unreachable")).toHaveLength(0);

    // Nouvelle coupure : un nouvel e-mail, pour cette seule alerte.
    cut(3);
    await syncScreens(b.deps);
    expect(await notifier.run(b.deps)).toEqual({ sent: 1 });
    expect(mailer.sent[1]!.subject).toBe("[Tevee Screens] Écran hors ligne — Le Comptoir");
  });

  it("alerte résolue avant l'envoi, ou alerte non importante (introuvable, Xibo injoignable) : pas d'e-mail", async () => {
    const mailer = new FakeMailer();
    const notifier = createAlertNotifier({ config: readAlertEmailConfig(ENV), mailer });
    cut(1);
    await syncScreens(b.deps);
    b.mock.state.displays.get(1)!.loggedIn = 1;
    b.mock.state.displays.get(2)!.loggedIn = 1;
    await syncScreens(b.deps);
    b.mock.control({ type: "http", path: "/api/display", status: 500 });
    await syncScreens(b.deps);
    expect(await notifier.run(b.deps)).toEqual({ sent: 0 });
    expect(mailer.calls).toBe(0);
  });

  it("deux notificateurs (deux workers) en même temps : chaque alerte n'est envoyée qu'une fois", async () => {
    const m1 = new FakeMailer();
    const m2 = new FakeMailer();
    const n1 = createAlertNotifier({ config: readAlertEmailConfig(ENV), mailer: m1 });
    const n2 = createAlertNotifier({ config: readAlertEmailConfig(ENV), mailer: m2 });
    cut(1);
    await syncScreens(b.deps);
    const [r1, r2] = await Promise.all([n1.run(b.deps), n2.run(b.deps)]);
    expect(r1.sent + r2.sent).toBe(2);
    expect(m1.sent.length + m2.sent.length).toBe(1);
  });

  it("au plus 50 alertes par e-mail, les suivantes au passage suivant", async () => {
    const mailer = new FakeMailer();
    const notifier = createAlertNotifier({ config: readAlertEmailConfig(ENV), mailer });
    await b.handle.db.insert(alerts).values(
      Array.from({ length: MAX_ALERTS_PER_EMAIL + 3 }, (_, i) => ({
        clientId: b.ids.A,
        type: "job_failed",
        message: `échec ${i}`,
        targetType: "job",
        targetId: `job-${i}`,
      })),
    );
    expect(await notifier.run(b.deps)).toEqual({ sent: MAX_ALERTS_PER_EMAIL });
    expect(await notifier.run(b.deps)).toEqual({ sent: 3 });
    expect(mailer.sent).toHaveLength(2);
  });

  it("SMTP en panne : la synchro continue, l'erreur est journalisée sans le secret, nouvel essai plus tard", async () => {
    const mailer = new FakeMailer();
    mailer.failWith = new Error(
      `Invalid login: 535 5.7.8 Authentication failed for ${ENV.ALERT_SMTP_URL} (user alertes@example.com, password ${PASSWORD})`,
    );
    const notifier = createAlertNotifier({ config: readAlertEmailConfig(ENV), mailer });
    cut(1);
    await syncScreens(b.deps);
    expect(await notifier.run(b.deps)).toEqual({ sent: 0 });
    expect(mailer.calls).toBe(1);
    // Les alertes sont de nouveau « à envoyer ».
    expect((await b.handle.db.select().from(alerts)).filter((a) => a.notifiedAt !== null)).toHaveLength(0);
    // La synchro suivante se déroule normalement.
    expect((await syncScreens(b.deps)).ok).toBe(true);
    // Pas de nouvel essai immédiat (délai), puis nouvel essai une fois le délai passé.
    expect(await notifier.run(b.deps)).toEqual({ sent: 0 });
    expect(mailer.calls).toBe(1);
    mailer.failWith = null;
    b.shift(61_000);
    expect(await notifier.run(b.deps)).toEqual({ sent: 2 });
    expect(mailer.calls).toBe(2);

    const logs = allLogs();
    expect(logs).toMatch(/E-mail d'alerte non envoyé/);
    expect(logs).not.toContain(PASSWORD);
    expect(logs).not.toContain(encodeURIComponent(PASSWORD));
    expect(logs).not.toContain("alertes@example.com");
    expect(logs).not.toContain(ENV.ALERT_SMTP_URL);
  });

  it("délai global dépassé : la réservation est gardée, personne ne renvoie avant l'issue de l'envoi", async () => {
    const stuck: AlertMailer = { send: () => new Promise<void>(() => {}) };
    const notifier = createAlertNotifier({ config: readAlertEmailConfig(ENV), mailer: stuck, sendTimeoutMs: 50 });
    cut(1);
    await syncScreens(b.deps);
    const started = Date.now();
    expect(await notifier.run(b.deps)).toEqual({ sent: 0 });
    expect(Date.now() - started).toBeLessThan(5_000);
    expect(allLogs()).toMatch(/délai d'envoi dépassé/);
    const rows = await b.handle.db.select().from(alerts).where(eq(alerts.type, "screen_offline"));
    expect(rows.every((a) => a.notifiedAt === null && a.notifyClaimedAt !== null)).toBe(true);
    // Un autre worker, tout de suite : rien (réservation en cours).
    const other = new FakeMailer();
    expect(await createAlertNotifier({ config: readAlertEmailConfig(ENV), mailer: other }).run(b.deps)).toEqual({ sent: 0 });
    expect(other.calls).toBe(0);
  });

  it("l'e-mail aboutit après le délai, puis passage suivant : un seul e-mail reçu, notified_at rempli", async () => {
    const delivered: AlertMail[] = [];
    const slow: AlertMailer = {
      send: async (mail) => {
        await new Promise((r) => setTimeout(r, 200));
        delivered.push(mail);
      },
    };
    const notifier = createAlertNotifier({ config: readAlertEmailConfig(ENV), mailer: slow, sendTimeoutMs: 50 });
    cut(1);
    await syncScreens(b.deps);
    expect(await notifier.run(b.deps)).toEqual({ sent: 0 });
    await new Promise((r) => setTimeout(r, 400));
    expect(delivered).toHaveLength(1);
    const rows = await b.handle.db.select().from(alerts).where(eq(alerts.type, "screen_offline"));
    expect(rows.every((a) => a.notifiedAt instanceof Date)).toBe(true);
    b.shift(10 * 60_000); // délai avant nouvel essai et délai de reprise passés
    expect(await notifier.run(b.deps)).toEqual({ sent: 0 });
    const other = new FakeMailer();
    expect(await createAlertNotifier({ config: readAlertEmailConfig(ENV), mailer: other }).run(b.deps)).toEqual({ sent: 0 });
    expect(delivered).toHaveLength(1);
    expect(other.calls).toBe(0);
    expect(allLogs()).toMatch(/finalement envoyé/);
  });

  it("limite dure dépassée : envoi abandonné (connexion fermée), réservation levée, un seul e-mail au passage suivant", async () => {
    let aborted = false;
    const delivered: AlertMail[] = [];
    // SMTP qui ne finit jamais, mais respecte l'abandon (comme nodemailer avec `signal`).
    const hanging: AlertMailer = {
      send: (mail, signal) =>
        new Promise<void>((_, reject) => {
          signal?.addEventListener("abort", () => {
            aborted = true;
            reject(new Error("connexion fermée"));
          });
          // Ne livrerait qu'après la reprise : ne doit jamais arriver.
          setTimeout(() => {
            if (!aborted) delivered.push(mail);
          }, 2_000).unref();
        }),
    };
    const notifier = createAlertNotifier({
      config: readAlertEmailConfig(ENV),
      mailer: hanging,
      sendTimeoutMs: 50,
      hardLimitMs: 150,
      claimStaleMs: 1_000,
    });
    cut(1);
    await syncScreens(b.deps);
    expect(await notifier.run(b.deps)).toEqual({ sent: 0 });
    await new Promise((r) => setTimeout(r, 400));
    expect(aborted).toBe(true);
    const rows = await b.handle.db.select().from(alerts).where(eq(alerts.type, "screen_offline"));
    expect(rows.every((a) => a.notifiedAt === null && a.notifyClaimedAt === null)).toBe(true);
    const next = new FakeMailer();
    expect(await createAlertNotifier({ config: readAlertEmailConfig(ENV), mailer: next }).run(b.deps)).toEqual({ sent: 2 });
    await new Promise((r) => setTimeout(r, 2_200));
    expect(delivered).toHaveLength(0);
    expect(next.sent).toHaveLength(1);
  });

  it("transport SMTP réel (nodemailer) : l'abandon ferme la connexion d'un serveur qui ne répond plus", async () => {
    const net = await import("node:net");
    const { createSmtpMailer } = await import("./mailer");
    let closed = false;
    const server = net.createServer((socket) => {
      socket.write("220 smtp.example.com ESMTP\r\n"); // puis plus rien : serveur muet
      socket.on("data", () => undefined);
      socket.on("close", () => {
        closed = true;
      });
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const port = (server.address() as { port: number }).port;
    try {
      const config = readAlertEmailConfig({ ...ENV, ALERT_SMTP_URL: `smtp://127.0.0.1:${port}` });
      if (!config.enabled) throw new Error("configuration attendue");
      const mailer = createSmtpMailer(config);
      const abort = new AbortController();
      setTimeout(() => abort.abort(), 200);
      const started = Date.now();
      await expect(
        mailer.send({ from: config.from, to: config.to, subject: "s", text: "t" }, abort.signal),
      ).rejects.toThrow();
      expect(Date.now() - started).toBeLessThan(5_000);
      await new Promise((r) => setTimeout(r, 200));
      expect(closed).toBe(true);
    } finally {
      server.close();
    }
  });

  it("« Xibo injoignable » : e-mail seulement si la panne dure depuis plus de 10 min", async () => {
    const mailer = new FakeMailer();
    const notifier = createAlertNotifier({ config: readAlertEmailConfig(ENV), mailer });
    b.mock.state.displays.get(2)!.loggedIn = 1;
    b.mock.control({ type: "http", path: "/api/display", status: 500 });
    await syncScreens(b.deps);
    expect(await notifier.run(b.deps)).toEqual({ sent: 0 });
    b.shift(9 * 60_000);
    expect(await notifier.run(b.deps)).toEqual({ sent: 0 });
    b.shift(11 * 60_000);
    expect(await notifier.run(b.deps)).toEqual({ sent: 1 });
    expect(mailer.sent[0]!.subject).toBe("[Tevee Screens] Xibo injoignable");
    expect(await notifier.run(b.deps)).toEqual({ sent: 0 });
  });

  it("noms piégés : nom du client et de l'écran aplatis sur une ligne dans le sujet et le corps", async () => {
    const { clients, screens } = await import("@/server/db/schema");
    await b.handle.db.update(clients).set({ name: "Comptoir\r\nBcc: x@example.com\u0007" }).where(eq(clients.id, b.ids.A));
    await b.handle.db.update(screens).set({ name: "Vitrine\nX-Test: 1" }).where(eq(screens.id, b.ids.screen1));
    b.mock.state.displays.get(2)!.loggedIn = 1;
    cut(1);
    await syncScreens(b.deps);
    const mailer = new FakeMailer();
    await createAlertNotifier({ config: readAlertEmailConfig(ENV), mailer }).run(b.deps);
    const mail = mailer.sent[0]!;
    expect(mail.subject).toBe("[Tevee Screens] Écran hors ligne — Comptoir Bcc: x@example.com");
    expect(mail.text).not.toMatch(/^(Bcc|X-Test):/m);
    expect(mail.text).not.toMatch(/[\u0000-\u0009\u000b-\u001f]/);
  });

  it("boucle du worker : un envoi lent ne retient ni la synchro ni les tâches", async () => {
    let syncs = 0;
    let jobsTried = 0;
    let sending = false;
    let release: () => void = () => {};
    const slow: AlertMailer = {
      send: () =>
        new Promise<void>((resolve) => {
          // Seul ce qui tourne PENDANT l'envoi compte.
          syncs = 0;
          jobsTried = 0;
          sending = true;
          release = () => {
            sending = false;
            resolve();
          };
        }),
    };
    const notifier = createAlertNotifier({ config: readAlertEmailConfig(ENV), mailer: slow });
    cut(1);
    const loop = createWorkerLoop(
      { ...b.deps, config: { ...b.deps.config, syncIntervalMs: 40, jobPollMs: 10 } },
      {},
      {
        sync: async (deps) => {
          syncs++;
          return syncScreens(deps);
        },
        runJob: async () => {
          jobsTried++;
          return false;
        },
      },
      notifier,
    );
    const running = loop.run();
    try {
      const deadline = Date.now() + 10_000;
      while (!(sending && syncs > 2 && jobsTried > 5) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 10));
      // L'envoi est toujours bloqué : ni parti, ni en échec, ni abandonné.
      expect(sending).toBe(true);
      expect(allLogs()).not.toMatch(/E-mail d'alerte/);
      expect(syncs).toBeGreaterThan(2);
      expect(jobsTried).toBeGreaterThan(5);
    } finally {
      loop.stop();
      // L'arrêt attend la fin de l'envoi en cours.
      release();
      await running;
    }
    expect((await b.handle.db.select().from(alerts).where(eq(alerts.type, "screen_offline"))).length).toBeGreaterThan(0);
  });
});
