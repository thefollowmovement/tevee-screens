// T12 — QA : cas limites des alertes du worker et de l'e-mail à l'équipe Tevee,
// contre le Xibo simulé. Faux transports uniquement (aucun envoi réel),
// adresses example.com uniquement.
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { createDataAccess, type DataAccess } from "@/server/auth";
import { loadClientAlerts } from "@/server/alerts/view";
import { readAlertEmailConfig } from "@/server/alerts/email-config";
import {
  JOB_FAILED_ALERT,
  SCREEN_MISSING_ALERT,
  SCREEN_OFFLINE_ALERT,
  XIBO_UNREACHABLE_ALERT,
} from "@/server/alerts/types";
import { alerts, clients, screens } from "@/server/db/schema";
import { refreshScreenAlerts } from "./alerts";
import { runNextJob, type JobHandlers } from "./jobs/runner";
import { createWorkerLoop } from "./loop";
import { createAlertNotifier, type AlertMail, type AlertMailer } from "./notify";
import { syncScreens } from "./sync";
import { closeSharedDatabase, createBench, type Bench } from "./test-utils";

const ENV = {
  ALERT_SMTP_URL: "smtp://alertes%40example.com:factice-Pa55@smtp.example.com:587",
  ALERT_EMAIL_TO: "equipe@example.com",
  ALERT_EMAIL_FROM: "tevee-screens@example.com",
};

class FakeMailer implements AlertMailer {
  sent: AlertMail[] = [];
  async send(mail: AlertMail) {
    this.sent.push(mail);
  }
}

let b: Bench;
let data: DataAccess;
beforeEach(async () => {
  b = await createBench();
  data = createDataAccess(b.handle.db);
});
afterEach(async () => {
  await b?.close();
});
afterAll(closeSharedDatabase);

const nowSeconds = () => Math.floor(Date.now() / 1000);
const all = async (type?: string) =>
  (await b.handle.db.select().from(alerts)).filter((a) => type === undefined || a.type === type);
const openOf = async (type: string) => (await all(type)).filter((a) => !a.resolved);

describe("écran qui clignote", () => {
  it("en ligne / hors ligne à chaque synchro (coupures courtes) : aucune alerte, aucun e-mail", async () => {
    const mailer = new FakeMailer();
    const notifier = createAlertNotifier({ config: readAlertEmailConfig(ENV), mailer });
    // L'écran 2 (client B) est hors ligne depuis 3 h dans le jeu de départ : on le remet en ligne.
    b.mock.state.displays.get(2)!.loggedIn = 1;
    for (let i = 0; i < 12; i++) {
      // Xibo le voit tantôt connecté (contact rafraîchi), tantôt déconnecté (dernier contact = la lecture précédente).
      b.mock.state.displays.get(1)!.loggedIn = i % 2;
      expect((await syncScreens(b.deps)).ok).toBe(true);
      await notifier.run(b.deps);
    }
    expect(await all(SCREEN_OFFLINE_ALERT)).toHaveLength(0);
    expect(mailer.sent).toHaveLength(0);
  });

  it("connexion qui saute (loggedIn 0/1) pendant une même coupure longue : une seule alerte, un seul e-mail", async () => {
    const mailer = new FakeMailer();
    const notifier = createAlertNotifier({ config: readAlertEmailConfig(ENV), mailer });
    const frozen = nowSeconds() - 3600;
    // Xibo renvoie la même coupure (dernier contact figé) avec un loggedIn instable.
    const original = b.xibo.listDisplays.bind(b.xibo);
    let flip = 0;
    const deps = {
      ...b.deps,
      xibo: {
        ...b.xibo,
        listDisplays: async () =>
          (await original()).map((d) =>
            d.displayId === 1 ? { ...d, loggedIn: flip++ % 2, lastAccessed: frozen } : d,
          ),
      },
    } as typeof b.deps;
    for (let i = 0; i < 10; i++) {
      await syncScreens(deps);
      await notifier.run(b.deps);
    }
    const list = (await all(SCREEN_OFFLINE_ALERT)).filter((a) => a.targetId === b.ids.screen1);
    expect(list).toHaveLength(1);
    // Un seul e-mail pour cet écran (l'écran 2 de B a le sien dans le même envoi).
    const mentions = mailer.sent.filter((m) => m.text.includes("Vitrine"));
    expect(mentions).toHaveLength(1);
  });
});

describe("panne de Xibo pendant 30 min", () => {
  /** 30 synchros en panne (500 puis délai dépassé), sans rien changer en base. */
  async function outage() {
    b.mock.control({ type: "http", path: "/api/display", status: 500, times: 15 });
    for (let i = 0; i < 15; i++) expect((await syncScreens(b.deps)).ok).toBe(false);
    // Délai dépassé (le client du banc coupe à 1 s).
    b.mock.control({ type: "http", path: "/api/display", delayMs: 1500, times: 15 });
    for (let i = 0; i < 15; i++) expect((await syncScreens(b.deps)).ok).toBe(false);
  }

  it("API seule en panne (les écrans continuent de contacter le CMS) : aucune alerte « hors ligne », aucun e-mail", async () => {
    const mailer = new FakeMailer();
    const notifier = createAlertNotifier({ config: readAlertEmailConfig(ENV), mailer });
    b.mock.state.displays.get(2)!.loggedIn = 1;
    await syncScreens(b.deps);
    await outage();
    await notifier.run(b.deps);
    expect(await all(SCREEN_OFFLINE_ALERT)).toHaveLength(0);
    // Une seule alerte « Xibo injoignable », réservée à l'équipe, jamais envoyée par e-mail.
    const unreachable = await all(XIBO_UNREACHABLE_ALERT);
    expect(unreachable).toHaveLength(1);
    expect(unreachable[0]!.adminOnly).toBe(true);
    expect(mailer.sent).toHaveLength(0);
    // Retour de Xibo : alerte « injoignable » résolue, toujours aucune alerte d'écran.
    b.mock.control({ type: "http", path: "/api/display", status: 200, times: 0 });
    expect((await syncScreens(b.deps)).ok).toBe(true);
    expect(await openOf(XIBO_UNREACHABLE_ALERT)).toHaveLength(0);
    expect(await all(SCREEN_OFFLINE_ALERT)).toHaveLength(0);
  }, 90_000);

  it("CMS entier en panne : à la reprise, les écrans n'ont pas pu se signaler depuis 30 min ; pas d'alerte « hors ligne » sur la première lecture", async () => {
    const mailer = new FakeMailer();
    const notifier = createAlertNotifier({ config: readAlertEmailConfig(ENV), mailer });
    b.mock.state.displays.get(2)!.loggedIn = 1;
    await syncScreens(b.deps);
    expect(await all(SCREEN_OFFLINE_ALERT)).toHaveLength(0);
    await outage();
    // Pendant la panne du CMS, les lecteurs n'ont pas pu le contacter : à la reprise, Xibo
    // les montre déconnectés avec un dernier contact d'il y a 30 min (ils se reconnectent
    // à leur prochain passage, quelques minutes plus tard). Les écrans, eux, ont continué
    // d'afficher leur contenu : une alerte « ne répond plus » serait fausse.
    for (const id of [1, 2, 3]) {
      const d = b.mock.state.displays.get(id)!;
      d.loggedIn = 0;
      d.lastAccessed = nowSeconds() - 30 * 60;
    }
    expect((await syncScreens(b.deps)).ok).toBe(true);
    await notifier.run(b.deps);
    expect((await all(SCREEN_OFFLINE_ALERT)).map((a) => a.targetId)).toEqual([]);
    expect(mailer.sent).toHaveLength(0);
  }, 90_000);
});

describe("horloge du CMS déréglée", () => {
  it("CMS en avance d'une heure (dernier contact dans le futur) : aucune alerte, même déconnecté", async () => {
    const d = b.mock.state.displays.get(1)!;
    d.loggedIn = 0;
    d.lastAccessed = nowSeconds() + 3600;
    for (let i = 0; i < 3; i++) await syncScreens(b.deps);
    expect((await all(SCREEN_OFFLINE_ALERT)).filter((a) => a.targetId === b.ids.screen1)).toHaveLength(0);
  });

  it("CMS en retard de 2 min (sous le seuil) : un écran connecté n'est pas en alerte", async () => {
    const original = b.xibo.listDisplays.bind(b.xibo);
    const deps = {
      ...b.deps,
      xibo: {
        ...b.xibo,
        listDisplays: async () =>
          (await original()).map((d) => (d.loggedIn === 1 ? { ...d, lastAccessed: nowSeconds() - 120 } : d)),
      },
    } as typeof b.deps;
    for (let i = 0; i < 3; i++) await syncScreens(deps);
    expect((await all(SCREEN_OFFLINE_ALERT)).filter((a) => a.targetId !== b.ids.screen2)).toHaveLength(0);
  });
});

describe("changements d'heure (Europe/Paris)", () => {
  it("29 mars 2026 : 01:55 → 03:04 à l'horloge murale = 9 min réelles : pas d'alerte ; 11 min réelles : alerte", async () => {
    const d = b.mock.state.displays.get(1)!;
    d.loggedIn = 0;
    d.lastAccessed = Date.parse("2026-03-29T00:55:00Z") / 1000; // 01:55 heure d'hiver
    const at = (iso: string) => ({ ...b.deps, now: () => new Date(iso) });
    await syncScreens(at("2026-03-29T01:04:00Z")); // 03:04 heure d'été
    expect((await all(SCREEN_OFFLINE_ALERT)).filter((a) => a.targetId === b.ids.screen1)).toHaveLength(0);
    await syncScreens(at("2026-03-29T01:06:00Z"));
    expect((await openOf(SCREEN_OFFLINE_ALERT)).filter((a) => a.targetId === b.ids.screen1)).toHaveLength(1);
  });

  it("25 octobre 2026 : 02:30 (été) → 02:35 (hiver) = 65 min réelles : alerte ; 02:30 (hiver) → 02:35 (hiver) : pas d'alerte", async () => {
    const d = b.mock.state.displays.get(1)!;
    d.loggedIn = 0;
    const at = (iso: string) => ({ ...b.deps, now: () => new Date(iso) });
    d.lastAccessed = Date.parse("2026-10-25T01:30:00Z") / 1000; // 02:30 heure d'hiver (2e passage)
    await syncScreens(at("2026-10-25T01:35:00Z"));
    expect((await all(SCREEN_OFFLINE_ALERT)).filter((a) => a.targetId === b.ids.screen1)).toHaveLength(0);
    d.lastAccessed = Date.parse("2026-10-25T00:30:00Z") / 1000; // 02:30 heure d'été (1er passage)
    await syncScreens(at("2026-10-25T01:35:00Z"));
    expect((await openOf(SCREEN_OFFLINE_ALERT)).filter((a) => a.targetId === b.ids.screen1)).toHaveLength(1);
  });
});

describe("écran supprimé puis recréé dans Xibo, écran réattribué", () => {
  it("supprimé puis recréé (nouvel identifiant Xibo) : alerte « introuvable » réservée et sans e-mail ; le nouvel écran, non attribué, n'a pas d'alerte", async () => {
    const mailer = new FakeMailer();
    const notifier = createAlertNotifier({ config: readAlertEmailConfig(ENV), mailer });
    b.mock.state.displays.get(2)!.loggedIn = 1;
    await syncScreens(b.deps);
    const saved = b.mock.state.displays.get(1)!;
    b.mock.state.displays.delete(1);
    b.mock.state.displays.set(77, { ...saved, displayId: 77, loggedIn: 0, lastAccessed: nowSeconds() - 3600 });
    for (let i = 0; i < 4; i++) await syncScreens(b.deps);
    await notifier.run(b.deps);
    const missing = await openOf(SCREEN_MISSING_ALERT);
    expect(missing).toHaveLength(1);
    expect(missing[0]).toMatchObject({ targetId: b.ids.screen1, adminOnly: true });
    const recreated = (await b.handle.db.select().from(screens).where(eq(screens.xiboDisplayId, 77)))[0]!;
    expect(recreated.clientId).toBeNull();
    expect((await all()).filter((a) => a.targetId === recreated.id)).toHaveLength(0);
    expect(mailer.sent).toHaveLength(0);
    // Le client A ne voit rien de technique.
    const view = await loadClientAlerts(b.ctx.a, new Date(), { data, emailConfigured: true });
    expect(view.open).toHaveLength(0);
  });

  it("réattribué à B pendant une alerte ouverte (avant la synchro suivante) : ni A ni B ne voient l'alerte de A ; après la synchro, B a la sienne", async () => {
    const mailer = new FakeMailer();
    const notifier = createAlertNotifier({ config: readAlertEmailConfig(ENV), mailer });
    const d = b.mock.state.displays.get(1)!;
    d.loggedIn = 0;
    d.lastAccessed = nowSeconds() - 3600;
    await syncScreens(b.deps);
    await notifier.run(b.deps);
    await b.handle.db.update(screens).set({ clientId: b.ids.B }).where(eq(screens.id, b.ids.screen1));
    const viewA = await loadClientAlerts(b.ctx.a, new Date(), { data, emailConfigured: true });
    const viewB = await loadClientAlerts(b.ctx.b, new Date(), { data, emailConfigured: true });
    expect(viewA.open.map((a) => a.screenId)).not.toContain(b.ids.screen1);
    expect(viewA.teamNotifiedScreenIds.has(b.ids.screen1)).toBe(false);
    // B ne voit pas l'alerte de A (seulement celle de son propre écran 2).
    const aAlert = (await openOf(SCREEN_OFFLINE_ALERT)).find((a) => a.targetId === b.ids.screen1)!;
    expect(viewB.open.map((a) => a.id)).not.toContain(aAlert.id);
    expect(viewB.teamNotifiedScreenIds.has(b.ids.screen1)).toBe(false);

    await syncScreens(b.deps);
    const forScreen = (await all(SCREEN_OFFLINE_ALERT)).filter((a) => a.targetId === b.ids.screen1);
    expect(forScreen.filter((a) => !a.resolved).map((a) => a.clientId)).toEqual([b.ids.B]);
    await notifier.run(b.deps);
    // Nouvel e-mail pour B (le nom du client B y figure).
    expect(mailer.sent.at(-1)!.text).toContain("Boulangerie Martin");
  });
});

describe("50 écrans hors ligne en même temps, deux workers", () => {
  it("50 alertes, jamais de doublon, un seul e-mail regroupé, même avec deux synchros et deux notificateurs simultanés", async () => {
    // 48 écrans de plus chez A, tous hors ligne depuis 1 h ; + l'écran 1 coupé + l'écran 2 (B) = 50.
    const template = b.mock.state.displays.get(2)!;
    const rows = Array.from({ length: 48 }, (_, i) => ({
      clientId: b.ids.A,
      name: `Écran ${i + 10}`,
      xiboDisplayId: 100 + i,
    }));
    await b.handle.db.insert(screens).values(rows);
    for (const r of rows) {
      b.mock.state.displays.set(r.xiboDisplayId, {
        ...template,
        displayId: r.xiboDisplayId,
        display: r.name,
        loggedIn: 0,
        lastAccessed: nowSeconds() - 3600,
      });
    }
    const d1 = b.mock.state.displays.get(1)!;
    d1.loggedIn = 0;
    d1.lastAccessed = nowSeconds() - 3600;

    const m1 = new FakeMailer();
    const m2 = new FakeMailer();
    const n1 = createAlertNotifier({ config: readAlertEmailConfig(ENV), mailer: m1 });
    const n2 = createAlertNotifier({ config: readAlertEmailConfig(ENV), mailer: m2 });
    for (let round = 0; round < 3; round++) {
      await Promise.all([syncScreens(b.deps), syncScreens(b.deps)]);
      await Promise.all([n1.run(b.deps), n2.run(b.deps)]);
    }
    const list = await all(SCREEN_OFFLINE_ALERT);
    expect(list).toHaveLength(50);
    expect(new Set(list.map((a) => a.targetId)).size).toBe(50);
    const mails = [...m1.sent, ...m2.sent];
    expect(mails).toHaveLength(1);
    expect(mails[0]!.subject).toBe("[Tevee Screens] 50 nouvelles alertes");
    expect(mails[0]!.text.match(/^• /gm)).toHaveLength(50);
  });

  it("deux boucles de worker complètes en parallèle (synchro + tâches + e-mail) : pas de doublon d'alerte ni d'e-mail", async () => {
    const d1 = b.mock.state.displays.get(1)!;
    d1.loggedIn = 0;
    d1.lastAccessed = nowSeconds() - 3600;
    await data.jobs.create(b.ctx.a, { type: "publish", payload: { screenId: b.ids.screen1 } });
    const failing: JobHandlers = { publish: { run: async () => ({ status: "failed", message: "Xibo 500" }) } };
    const mailers = [new FakeMailer(), new FakeMailer()];
    const loops = mailers.map((mailer) =>
      createWorkerLoop(
        { ...b.deps, config: { ...b.deps.config, syncIntervalMs: 30, jobPollMs: 5 } },
        failing,
        undefined,
        createAlertNotifier({ config: readAlertEmailConfig(ENV), mailer }),
      ),
    );
    const running = loops.map((l) => l.run());
    const mailedAlerts = () => mailers.flatMap((m) => m.sent).flatMap((m) => m.text.match(/^• /gm) ?? []).length;
    const deadline = Date.now() + 10_000;
    while (mailedAlerts() < 3 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 10));
    // Les 3 alertes sont parties : les boucles tournent encore, rien ne doit repartir.
    await new Promise((r) => setTimeout(r, 1200));
    loops.forEach((l) => l.stop());
    await Promise.all(running);
    expect((await all(SCREEN_OFFLINE_ALERT)).filter((a) => a.targetId === b.ids.screen1)).toHaveLength(1);
    expect(await all(JOB_FAILED_ALERT)).toHaveLength(1);
    const mails = mailers.flatMap((m) => m.sent);
    const perAlert = new Map<string, number>();
    for (const m of mails) {
      for (const line of m.text.split("\n").filter((l) => l.startsWith("• "))) {
        perAlert.set(line, (perAlert.get(line) ?? 0) + 1);
      }
    }
    // 3 alertes (écran 1, écran 2 de B, tâche) envoyées une fois chacune.
    expect([...perAlert.values()].reduce((a, n) => a + n, 0)).toBe(3);
  });
});

describe("« L'équipe Tevee est prévenue. » : seulement si l'e-mail est vraiment parti", () => {
  it("SMTP qui ne répond pas encore : l'alerte n'est pas annoncée comme envoyée tant que l'envoi n'a pas abouti", async () => {
    let release!: () => void;
    const hanging: AlertMailer = {
      send: () =>
        new Promise<void>((resolve) => {
          release = resolve;
        }),
    };
    const notifier = createAlertNotifier({ config: readAlertEmailConfig(ENV), mailer: hanging });
    const d = b.mock.state.displays.get(1)!;
    d.loggedIn = 0;
    d.lastAccessed = nowSeconds() - 3600;
    await syncScreens(b.deps);
    const pending = notifier.run(b.deps);
    // Laisse la réservation en base se faire ; l'envoi SMTP est toujours en cours.
    await new Promise((r) => setTimeout(r, 200));
    const view = await loadClientAlerts(b.ctx.a, new Date(), { data, emailConfigured: true });
    const shownAsNotified = view.teamNotifiedScreenIds.has(b.ids.screen1);
    release();
    await pending;
    expect(shownAsNotified).toBe(false);
  });

  it("worker arrêté brutalement pendant l'envoi : l'alerte finit par partir avec le worker suivant (elle n'est pas perdue)", async () => {
    const neverEnding: AlertMailer = { send: () => new Promise<void>(() => {}) };
    const crashed = createAlertNotifier({ config: readAlertEmailConfig(ENV), mailer: neverEnding });
    const d = b.mock.state.displays.get(1)!;
    d.loggedIn = 0;
    d.lastAccessed = nowSeconds() - 3600;
    await syncScreens(b.deps);
    void crashed.run(b.deps); // le processus « meurt » ici : l'envoi n'aboutira jamais
    await new Promise((r) => setTimeout(r, 200));
    // Nouveau worker, un quart d'heure plus tard.
    b.shift(15 * 60_000);
    const mailer = new FakeMailer();
    const next = createAlertNotifier({ config: readAlertEmailConfig(ENV), mailer });
    await next.run(b.deps);
    expect(mailer.sent.map((m) => m.text).join("\n")).toContain("Vitrine");
  });
});

describe("tâche en échec : messages piégés", () => {
  it("erreur de tâche avec retours à la ligne, Bcc et HTML : le commerçant ne voit qu'un texte de la liste fermée ; l'e-mail l'aplatit", async () => {
    const trap = "Xibo 500\r\nBcc: espion@example.com\r\n\r\n<script>alert(1)</script> display group 42 / layout 7";
    await data.jobs.create(b.ctx.a, { type: "publish", payload: { screenId: b.ids.screen1 } });
    await runNextJob(b.deps, { publish: { run: async () => ({ status: "failed", message: trap }) } });
    const view = await loadClientAlerts(b.ctx.a, new Date(), { data, emailConfigured: true });
    const texts = view.open.map((a) => a.text).join("\n");
    expect(texts).toContain("La publication sur l'écran « Vitrine » n'a pas abouti.");
    expect(texts).not.toMatch(/xibo|bcc|script|display group|layout|500/i);

    const mailer = new FakeMailer();
    await createAlertNotifier({ config: readAlertEmailConfig(ENV), mailer }).run(b.deps);
    const mail = mailer.sent[0]!;
    expect(mail.to).toEqual(["equipe@example.com"]);
    expect(mail.subject).not.toMatch(/[\r\n]/);
    // Le détail est sur une seule ligne du corps (pas d'en-tête injectable).
    expect(mail.text).not.toMatch(/^Bcc:/m);
  });

  it("client au nom piégé (retours à la ligne, Bcc, HTML) : sujet sur une seule ligne, aucun destinataire ajouté", async () => {
    await b.handle.db
      .update(clients)
      .set({ name: "Le Comptoir\r\nBcc: espion@example.com\n<b>gras</b> X-Test: 1" })
      .where(eq(clients.id, b.ids.A));
    const d = b.mock.state.displays.get(1)!;
    d.loggedIn = 0;
    d.lastAccessed = nowSeconds() - 3600;
    b.mock.state.displays.get(2)!.loggedIn = 1;
    await syncScreens(b.deps);
    const mailer = new FakeMailer();
    await createAlertNotifier({ config: readAlertEmailConfig(ENV), mailer }).run(b.deps);
    expect(mailer.sent).toHaveLength(1);
    const mail = mailer.sent[0]!;
    expect(mail.to).toEqual(["equipe@example.com"]);
    expect(mail.subject).not.toMatch(/[\r\n]/);

    // Message réellement construit par nodemailer (transport en mémoire, rien ne sort).
    const nodemailer = (await import("nodemailer")).default;
    const transport = nodemailer.createTransport({ streamTransport: true, buffer: true, newline: "unix" });
    const info = (await transport.sendMail({ from: mail.from, to: mail.to, subject: mail.subject, text: mail.text })) as {
      envelope: { to: string[] };
      message: Buffer;
    };
    expect(info.envelope.to).toEqual(["equipe@example.com"]);
    const raw = info.message.toString("utf8");
    const headers = raw.split("\n\n")[0]!;
    expect(headers).not.toMatch(/^bcc:/im);
    expect(headers).not.toMatch(/^x-test:/im);
    expect(headers).toMatch(/^Content-Type: text\/plain/im);
    expect(raw).not.toMatch(/^Content-Type: text\/html/im);
    // NB (constat non bloquant) : dans le CORPS, le nom du client n'est pas aplati comme
    // le détail technique : « Bcc: espion@example.com » y apparaît sur sa propre ligne
    // (texte brut, sans effet sur les destinataires).
  });
});

describe("refreshScreenAlerts : identifiants piégés", () => {
  it("identifiants inconnus ou bizarres : rien d'ouvert, aucune erreur", async () => {
    const r = await refreshScreenAlerts(b.deps, ["inconnu", "'; DROP TABLE alerts; --", "%", "x".repeat(500)]);
    expect(r).toEqual({ opened: 0, resolved: 0 });
    expect(await all()).toHaveLength(0);
  });
});
