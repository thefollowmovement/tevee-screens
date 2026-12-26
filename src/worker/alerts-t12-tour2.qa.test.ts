// T12 tour 2 — QA : nouveautés (réservation reprenable des e-mails, délai
// global d'envoi, délai de grâce après une panne de Xibo, e-mail « Xibo
// injoignable » après 10 min, migration 0006 sur une base existante).
// Faux transports uniquement, adresses example.com uniquement.
import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { and, eq, isNull, sql } from "drizzle-orm";
import { migrate as migratePglite } from "drizzle-orm/pglite/migrator";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { createDataAccess } from "@/server/auth";
import { readAlertEmailConfig } from "@/server/alerts/email-config";
import { SCREEN_OFFLINE_ALERT, XIBO_UNREACHABLE_ALERT } from "@/server/alerts/types";
import { loadClientAlerts } from "@/server/alerts/view";
import { alerts, clients, users } from "@/server/db/schema";
import { createDatabase } from "@/server/db/unsafe-system";
import type { WorkerDeps } from "./deps";
import { createAlertNotifier, type AlertMail, type AlertMailer } from "./notify";
import { syncScreens } from "./sync";
import { closeSharedDatabase, createBench, type Bench } from "./test-utils";

const ENV = {
  ALERT_SMTP_URL: "smtp://alertes%40example.com:factice-Pa55@smtp.example.com:587",
  ALERT_EMAIL_TO: "equipe@example.com",
  ALERT_EMAIL_FROM: "tevee-screens@example.com",
};
const MIN = 60_000;

class FakeMailer implements AlertMailer {
  sent: AlertMail[] = [];
  async send(mail: AlertMail) {
    this.sent.push(mail);
  }
}

let b: Bench;
let clock = 0;
beforeEach(async () => {
  b = await createBench();
  clock = 0;
});
afterEach(async () => {
  await b?.close();
});
afterAll(closeSharedDatabase);

const nowSeconds = () => Math.floor(Date.now() / 1000);
const all = async (type?: string) =>
  (await b.handle.db.select().from(alerts)).filter((a) => type === undefined || a.type === type);
const delay = (ms: number) => new Promise((r) => setTimeout(r, ms));
/** Avance l'horloge du worker. */
const advance = (ms: number) => {
  clock += ms;
  b.shift(clock);
};

/**
 * Dépendances où les écrans connectés de Xibo ont un dernier contact à l'heure
 * du worker (le Xibo simulé l'écrit à l'heure réelle, qui ne suit pas `shift`).
 */
function shiftedDeps(): WorkerDeps {
  const original = b.xibo.listDisplays.bind(b.xibo);
  return {
    ...b.deps,
    xibo: {
      ...b.xibo,
      listDisplays: async () => {
        const now = Math.floor(b.deps.now().getTime() / 1000);
        return (await original()).map((d) => (Number(d.loggedIn) === 1 ? { ...d, lastAccessed: now } : d));
      },
    },
  } as WorkerDeps;
}

describe("e-mail : envoi lent et reprise", () => {
  it("envoi qui aboutit APRÈS le délai global (entre 60 s et 5 min), puis passage suivant : un seul e-mail reçu", async () => {
    const delivered: AlertMail[] = [];
    // Serveur SMTP lent : l'e-mail part réellement, mais après le délai global (réduit ici à 100 ms).
    const slow: AlertMailer = {
      send: async (mail) => {
        await delay(300);
        delivered.push(mail);
      },
    };
    const notifier = createAlertNotifier({ config: readAlertEmailConfig(ENV), mailer: slow, sendTimeoutMs: 100 });
    const d = b.mock.state.displays.get(1)!;
    d.loggedIn = 0;
    d.lastAccessed = nowSeconds() - 3600;
    b.mock.state.displays.get(2)!.loggedIn = 1;
    await syncScreens(b.deps);
    expect(await notifier.run(b.deps)).toEqual({ sent: 0 }); // délai dépassé
    await delay(400); // l'envoi abandonné finit par partir
    expect(delivered).toHaveLength(1);
    advance(61_000); // fin du délai avant nouvel essai
    await notifier.run(b.deps);
    await delay(400);
    expect(delivered).toHaveLength(1);
  });

  it("worker arrêté pendant l'envoi, puis deux workers reprennent en même temps : un seul e-mail, noté envoyé", async () => {
    const crashed = createAlertNotifier({
      config: readAlertEmailConfig(ENV),
      mailer: { send: () => new Promise<void>(() => {}) },
      sendTimeoutMs: 3_600_000,
    });
    const d = b.mock.state.displays.get(1)!;
    d.loggedIn = 0;
    d.lastAccessed = nowSeconds() - 3600;
    b.mock.state.displays.get(2)!.loggedIn = 1;
    await syncScreens(b.deps);
    void crashed.run(b.deps);
    await delay(200);
    const data = createDataAccess(b.handle.db);
    // Pendant la réservation : pas encore « prévenue ».
    let view = await loadClientAlerts(b.ctx.a, b.deps.now(), { data, emailConfigured: true });
    expect(view.teamNotifiedScreenIds.has(b.ids.screen1)).toBe(false);

    // Avant 5 min : personne ne reprend.
    advance(4 * MIN);
    const early = new FakeMailer();
    await createAlertNotifier({ config: readAlertEmailConfig(ENV), mailer: early }).run(b.deps);
    expect(early.sent).toHaveLength(0);

    advance(2 * MIN);
    const m1 = new FakeMailer();
    const m2 = new FakeMailer();
    const n1 = createAlertNotifier({ config: readAlertEmailConfig(ENV), mailer: m1 });
    const n2 = createAlertNotifier({ config: readAlertEmailConfig(ENV), mailer: m2 });
    await Promise.all([n1.run(b.deps), n2.run(b.deps), n1.run(b.deps), n2.run(b.deps)]);
    expect(m1.sent.length + m2.sent.length).toBe(1);
    const [row] = await b.handle.db.select().from(alerts).where(eq(alerts.targetId, b.ids.screen1));
    expect(row!.notifiedAt).toBeInstanceOf(Date);
    view = await loadClientAlerts(b.ctx.a, b.deps.now(), { data, emailConfigured: true });
    expect(view.teamNotifiedScreenIds.has(b.ids.screen1)).toBe(true);
    // Rien ne repart ensuite.
    advance(10 * MIN);
    await Promise.all([n1.run(b.deps), n2.run(b.deps)]);
    expect(m1.sent.length + m2.sent.length).toBe(1);
  });
});

describe("délai de grâce après une panne de Xibo", () => {
  it("Xibo revient, retombe pendant le délai de grâce, revient : écran réellement débranché pendant la panne alerté seulement 10 min après le DERNIER retour ; les autres jamais", async () => {
    const deps = shiftedDeps();
    b.mock.state.displays.get(2)!.loggedIn = 1;
    expect((await syncScreens(deps)).ok).toBe(true);
    const fail = () => b.mock.control({ type: "http", path: "/api/display", status: 500 });
    const heal = () => b.mock.clearFaults();
    const sync = async () => syncScreens(deps);
    const offlineFor1 = async () => (await all(SCREEN_OFFLINE_ALERT)).filter((a) => a.targetId === b.ids.screen1);

    // Panne du CMS entier pendant 30 min.
    const start = Math.floor(b.deps.now().getTime() / 1000);
    fail();
    for (let i = 0; i < 30; i++) {
      advance(MIN);
      expect((await sync()).ok).toBe(false);
      if (i === 5) {
        // L'écran 1 est réellement débranché pendant la panne.
        const d = b.mock.state.displays.get(1)!;
        d.loggedIn = 0;
        d.lastAccessed = start + 5 * 60;
      }
    }
    // Retour du CMS : les autres lecteurs paraissent déconnectés depuis le début de la panne.
    for (const id of [2, 3]) {
      const d = b.mock.state.displays.get(id)!;
      d.loggedIn = 0;
      d.lastAccessed = start;
    }
    heal();
    advance(MIN);
    expect((await sync()).ok).toBe(true); // retour n° 1 (t = 31 min)
    expect(await all(SCREEN_OFFLINE_ALERT)).toHaveLength(0);
    // Les autres lecteurs se reconnectent 2 min plus tard.
    advance(2 * MIN);
    for (const id of [2, 3]) b.mock.state.displays.get(id)!.loggedIn = 1;
    await sync();
    expect(await all(SCREEN_OFFLINE_ALERT)).toHaveLength(0);
    // Nouvelle panne courte pendant le délai de grâce, puis retour n° 2 (t = 36 min).
    advance(MIN);
    fail();
    expect((await sync()).ok).toBe(false);
    advance(MIN);
    heal();
    expect((await sync()).ok).toBe(true);
    // 9 min après le retour n° 2 (mais 14 min après le n° 1) : toujours rien.
    advance(9 * MIN);
    await sync();
    expect(await offlineFor1()).toHaveLength(0);
    // 11 min après le retour n° 2 : l'écran débranché est enfin alerté, et lui seul.
    advance(2 * MIN);
    await sync();
    expect((await offlineFor1()).filter((a) => !a.resolved)).toHaveLength(1);
    expect(await all(SCREEN_OFFLINE_ALERT)).toHaveLength(1);
  }, 90_000);

  it("« Xibo injoignable » marquée comme traitée PENDANT la panne : l'écran débranché est quand même alerté après le délai de grâce", async () => {
    const deps = shiftedDeps();
    b.mock.state.displays.get(2)!.loggedIn = 1;
    await syncScreens(deps);
    b.mock.control({ type: "http", path: "/api/display", status: 500 });
    advance(MIN);
    await syncScreens(deps);
    const [unreachable] = (await all(XIBO_UNREACHABLE_ALERT)).filter((a) => !a.resolved);
    await createDataAccess(b.handle.db).alerts.markHandled(b.ctx.admin, unreachable!.id);
    const d = b.mock.state.displays.get(1)!;
    d.loggedIn = 0;
    d.lastAccessed = Math.floor(b.deps.now().getTime() / 1000);
    for (let i = 0; i < 20; i++) {
      advance(MIN);
      await syncScreens(deps);
    }
    b.mock.clearFaults();
    advance(MIN);
    await syncScreens(deps);
    advance(11 * MIN);
    await syncScreens(deps);
    expect((await all(SCREEN_OFFLINE_ALERT)).filter((a) => a.targetId === b.ids.screen1 && !a.resolved)).toHaveLength(1);
  }, 60_000);
});

describe("e-mail « Xibo injoignable » après 10 min", () => {
  /**
   * L'alerte « Xibo injoignable » est datée par la base (heure réelle) alors que
   * le worker du banc a une horloge décalée : on la recale sur l'heure du worker.
   */
  async function alignUnreachable() {
    await b.handle.db
      .update(alerts)
      .set({ createdAt: b.deps.now() })
      .where(and(eq(alerts.type, XIBO_UNREACHABLE_ALERT), eq(alerts.resolved, false), isNull(alerts.notifiedAt), isNull(alerts.notifyClaimedAt)));
  }

  it("pannes de 9 min qui clignotent : aucun e-mail ; panne de 11 min : un seul e-mail, même si elle dure 1 h", async () => {
    const deps = shiftedDeps();
    const mailer = new FakeMailer();
    const notifier = createAlertNotifier({ config: readAlertEmailConfig(ENV), mailer });
    b.mock.state.displays.get(2)!.loggedIn = 1;
    await syncScreens(deps);
    const outage = async (minutes: number) => {
      b.mock.control({ type: "http", path: "/api/display", status: 500 });
      let aligned = false;
      for (let i = 0; i < minutes; i++) {
        await syncScreens(deps);
        if (!aligned) {
          await alignUnreachable();
          aligned = true;
        }
        await notifier.run(b.deps);
        advance(MIN);
      }
      b.mock.clearFaults();
      await syncScreens(deps);
      await notifier.run(b.deps);
      advance(MIN);
    };
    for (let k = 0; k < 4; k++) await outage(9);
    expect(mailer.sent).toHaveLength(0);
    expect(await all(XIBO_UNREACHABLE_ALERT)).toHaveLength(4);
    await outage(60);
    const xiboMails = mailer.sent.filter((m) => m.text.includes("Xibo injoignable"));
    expect(xiboMails).toHaveLength(1);
    // Aucune fausse alerte d'écran après ces pannes.
    advance(11 * MIN);
    await syncScreens(deps);
    expect(await all(SCREEN_OFFLINE_ALERT)).toHaveLength(0);
  }, 120_000);
});

describe("migration 0006 sur une base existante", () => {
  it("base en 0005 avec des alertes d'avant T12 : migration sans erreur, alertes techniques réservées à l'équipe, client sans détail technique", async () => {
    const root = path.resolve(__dirname, "../../drizzle");
    const dir = await mkdtemp(path.join(tmpdir(), "tevee-migr-"));
    try {
      await cp(root, dir, { recursive: true });
      const journalPath = path.join(dir, "meta/_journal.json");
      const journal = JSON.parse(await readFile(journalPath, "utf8")) as { entries: { tag: string }[] };
      // Base « en 0005 » : la 0006 et toutes les suivantes (0007 de T08a…) retirées.
      journal.entries = journal.entries.filter((e) => e.tag < "0006");
      await writeFile(journalPath, JSON.stringify(journal));

      // Base vierge (T34) : la migration partielle doit partir de zéro.
      const handle = createDatabase("pglite:memory", { vierge: true });
      try {
        await migratePglite(handle.db as never, { migrationsFolder: dir });
        // Données « d'avant » (colonnes de la 0005 seulement).
        const [client] = await handle.db.insert(clients).values({ name: "Le Comptoir" }).returning();
        const clientId = client!.id;
        await handle.db.execute(
          sql.raw(`INSERT INTO alerts (id, client_id, type, level, message) VALUES
             (gen_random_uuid()::text, NULL, 'xibo_unreachable', 'critical', 'Xibo est injoignable : 500 sur /api/display'),
             (gen_random_uuid()::text, NULL, 'job_internal_error', 'critical', '[tâche x] erreur interne : TypeError at /srv/app'),
             (gen_random_uuid()::text, '${clientId}', 'job_internal_error', 'critical', 'détail technique Xibo'),
             (gen_random_uuid()::text, '${clientId}', 'autre', 'warning', 'message admin libre')`),
        );

        await handle.migrate(); // dossier réel : applique la 0006
        await handle.migrate(); // idempotent
        const rows = await handle.db.select().from(alerts);
        expect(rows).toHaveLength(4);
        const byType = (t: string) => rows.filter((r) => r.type === t);
        expect(byType("xibo_unreachable").every((r) => r.adminOnly)).toBe(true);
        expect(byType("job_internal_error").every((r) => r.adminOnly)).toBe(true);
        expect(rows.every((r) => r.notifiedAt === null && r.notifyClaimedAt === null)).toBe(true);

        // Le client ne voit ni les alertes techniques ni aucun `message`.
        const [user] = await handle.db
          .insert(users)
          .values({ email: "a@example.com", name: "A", role: "client", clientId })
          .returning();
        const data = createDataAccess(handle.db);
        const ctx = { userId: user!.id, role: "client" as const, clientId };
        const seen = await data.alerts.list(ctx);
        expect(seen.map((a) => a.type)).toEqual(["autre"]);
        expect(JSON.stringify(seen)).not.toMatch(/technique|Xibo|message admin libre/);
      } finally {
        await handle.close();
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }, 60_000);
});
