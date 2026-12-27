// QA T102c2 : cas limites de l'espace insécable dans les textes du worker.
// - alertes (sauvegardes, place disque, réconciliation) enregistrées avec
//   l'ancien texte, avec la fine insécable, avec un nom qui contient « : » :
//   ni deuxième alerte, ni e-mail, ni fermeture puis réouverture ;
// - une situation qui change vraiment : le texte est bien réécrit ;
// - journaux exacts de la boucle, du démarrage, des nettoyages et de la base.
import { readFileSync } from "node:fs";
import path from "node:path";
import { and, eq } from "drizzle-orm";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { readAlertEmailConfig } from "@/server/alerts/email-config";
import { BACKUP_LATE_ALERT, RECONCILE_DRIFT_ALERT, STORAGE_LOW_ALERT } from "@/server/alerts/types";
import { loadClientAlerts } from "@/server/alerts/view";
import { createDataAccess, type DataAccess } from "@/server/auth";
import { BackupError } from "@/server/db/backup/common";
import type { BackupsSeen } from "@/server/db/backup/latest";
import { databaseProblems } from "@/server/db/compatibility";
import { alerts, clients, screens } from "@/server/db/schema";
import { assignScreen } from "@/server/screens/assignment";
import { NBSP, NNBSP, spaceVariants, withSpaceBeforeSigns } from "@/test-utils/espaces";
import { checkBackups } from "./backup-check";
import { checkPostgresDatabase } from "./database-check";
import type { Logger, WorkerDeps } from "./deps";
import { cleanIncomingParts } from "./incoming-cleanup";
import { JOB_HANDLERS } from "./jobs/handlers";
import { runNextJob } from "./jobs/runner";
import { LOCK_LOST_MESSAGE, runWorkerProcess } from "./lifecycle";
import { createWorkerLoop, type WorkerLoop } from "./loop";
import { createAlertNotifier, type AlertMail } from "./notify";
import { cleanOrphanFiles } from "./orphan-files-cleanup";
import { reconcileScreens } from "./reconcile";
import { checkStorageSpace } from "./storage-space";
import { closeSharedDatabase, createBench, type Bench } from "./test-utils";

const GB = 1024 ** 3;
const MIN = 60_000;
const URL_PG = "postgres://qa:Mdp-Factice@localhost:5432/tevee";

function journal() {
  const lines: { level: "info" | "warn" | "error"; message: string }[] = [];
  const logger: Logger = {
    info: (message) => void lines.push({ level: "info", message }),
    warn: (message) => void lines.push({ level: "warn", message }),
    error: (message) => void lines.push({ level: "error", message }),
  };
  return { lines, logger };
}

const brokenClock = (): Date => {
  throw new Error("horloge en panne");
};

describe("QA T102c2 — alertes déjà ouvertes, autres écritures, vrais changements", () => {
  let b: Bench;
  let data: DataAccess;
  let sent: AlertMail[] = [];
  beforeEach(async () => {
    b = await createBench({ backupDir: "/sauvegardes-qa-t102c2", storageLimits: { lowFreeBytes: 5 * GB, reserveBytes: GB } });
    data = createDataAccess(b.handle.db);
    sent = [];
  }, 60_000);
  afterEach(async () => {
    await b?.close();
  }, 60_000);
  afterAll(closeSharedDatabase);

  const config = readAlertEmailConfig({
    ALERT_SMTP_URL: "smtp://127.0.0.1:2525",
    ALERT_EMAIL_TO: "equipe@example.com",
    ALERT_EMAIL_FROM: "tevee@example.com",
  });
  const notifier = () =>
    createAlertNotifier({ config, mailer: { send: async (mail: AlertMail) => void sent.push(mail) }, appUrl: "http://localhost:3000/" });
  const ofType = (type: string) => b.handle.db.select().from(alerts).where(eq(alerts.type, type)).orderBy(alerts.createdAt, alerts.id);
  const clientView = async (ctx: Bench["ctx"]["a"]) =>
    JSON.stringify(await Promise.all((["fr", "en"] as const).map((locale) => loadClientAlerts(ctx, b.deps.now(), { data, locale }))));
  /** Alerte notée comme déjà envoyée par e-mail, avec le texte donné. */
  async function store(id: string, message: string): Promise<Date> {
    const notifiedAt = new Date(b.deps.now().getTime() - MIN);
    await b.handle.db.update(alerts).set({ message, notifiedAt }).where(eq(alerts.id, id));
    return notifiedAt;
  }

  /** Banc de sauvegardes : alerte ouverte (27 h sans sauvegarde), renvoie de quoi repasser. */
  async function openBackupAlert() {
    let now = new Date();
    const deps = (): WorkerDeps => ({ ...b.deps, now: () => now });
    const seen = (lastAt: Date | null) => async (): Promise<BackupsSeen> => ({ lastAt, future: 0, unreadable: 0, running: false });
    await checkBackups(deps(), seen(now));
    now = new Date(now.getTime() + 27 * 60 * MIN);
    await checkBackups(deps(), seen(null));
    const [opened, ...others] = await ofType(BACKUP_LATE_ALERT);
    expect(others).toEqual([]);
    const later = async (read: () => Promise<BackupsSeen>) => {
      now = new Date(now.getTime() + 15 * MIN);
      await checkBackups(deps(), read);
    };
    return { opened: opened!, later, seen };
  }

  it.each([
    ["fine insécable", NNBSP],
    ["insécable (texte actuel)", NBSP],
    ["espace ordinaire (ancien texte)", " "],
  ] as const)("sauvegardes : alerte enregistrée avec %s, rien n'est réécrit ni renvoyé", async (_label, space) => {
    const { opened, later, seen } = await openBackupAlert();
    const stored = withSpaceBeforeSigns(opened.message, space);
    const notifiedAt = await store(opened.id, stored);
    const logsBefore = b.logs.length;
    await later(seen(null));
    await later(seen(null));
    const after = await ofType(BACKUP_LATE_ALERT);
    expect(after.map((a) => [a.id, a.message, a.resolved, a.notifiedAt])).toEqual([[opened.id, stored, false, notifiedAt]]);
    expect(b.logs.slice(logsBefore)).toEqual([]);
    expect(await notifier().run(b.deps)).toEqual({ sent: 0 });
    expect(sent).toEqual([]);
  });

  it("sauvegardes : la cause change vraiment (dossier illisible), le texte est réécrit, sans e-mail", async () => {
    const { opened, later } = await openBackupAlert();
    const old = spaceVariants(opened.message).ordinary;
    const notifiedAt = await store(opened.id, old);
    const logsBefore = b.logs.length;
    await later(async () => {
      throw new BackupError("disque des sauvegardes débranché");
    });
    const after = await ofType(BACKUP_LATE_ALERT);
    expect(after).toHaveLength(1);
    expect(after[0]!.id).toBe(opened.id);
    expect(after[0]!.resolved).toBe(false);
    expect(after[0]!.notifiedAt).toEqual(notifiedAt);
    expect(after[0]!.message).not.toBe(old);
    expect(after[0]!.message).toContain(`Le dossier des sauvegardes (BACKUP_DIR) ne peut pas être lu${NBSP}: `);
    expect(after[0]!.message).toContain("disque des sauvegardes débranché");
    const logged = b.logs.slice(logsBefore).map((l) => l.message);
    expect(logged).toContain(`Sauvegardes toujours en retard, cause changée${NBSP}: texte de l'alerte mis à jour.`);
    expect(logged.some((m) => m.startsWith(`Dossier des sauvegardes illisible${NBSP}: `))).toBe(true);
    expect(logged.join("\n")).not.toMatch(/ [;:?!]/);
    expect(await notifier().run(b.deps)).toEqual({ sent: 0 });
    // Repasser avec la même cause : plus rien à réécrire.
    const logsAfter = b.logs.length;
    await later(async () => {
      throw new BackupError("disque des sauvegardes débranché");
    });
    expect(b.logs.slice(logsAfter).map((l) => l.message)).not.toContain(
      `Sauvegardes toujours en retard, cause changée${NBSP}: texte de l'alerte mis à jour.`,
    );
  });

  it("place disque : alerte à la fine insécable gardée ; journaux exacts à l'ouverture, en critique et à la fermeture", async () => {
    await checkStorageSpace(b.deps, async () => 3 * GB);
    const [opened] = await ofType(STORAGE_LOW_ALERT);
    expect(b.logs.map((l) => l.message)).toContainEqual(expect.stringMatching(new RegExp(`^Place faible sur le disque${NBSP}: .+ libres, alerte ouverte\\.$`)));
    const stored = withSpaceBeforeSigns(opened!.message, NNBSP);
    const notifiedAt = await store(opened!.id, stored);
    await checkStorageSpace(b.deps, async () => 3 * GB);
    expect((await ofType(STORAGE_LOW_ALERT)).map((a) => [a.id, a.message, a.notifiedAt])).toEqual([[opened!.id, stored, notifiedAt]]);
    expect(await notifier().run(b.deps)).toEqual({ sent: 0 });
    // Vrai changement : sous la réserve, nouvelle alerte critique au texte nouveau.
    await checkStorageSpace(b.deps, async () => GB / 2);
    const all = await ofType(STORAGE_LOW_ALERT);
    expect(all).toHaveLength(2);
    expect(all[1]!.level).toBe("critical");
    expect(all[1]!.message).toContain(`${NBSP}: les envois de fichiers des commerçants sont refusés.`);
    expect(b.logs.map((l) => l.message)).toContainEqual(
      expect.stringMatching(new RegExp(`^Place faible sur le disque${NBSP}: .+ libres, alerte critique ouverte\\.$`)),
    );
    await checkStorageSpace(b.deps, async () => 50 * GB);
    expect(b.logs.at(-1)).toEqual({ level: "info", message: `La place est revenue sur le disque${NBSP}: alerte fermée.` });
    expect(b.logs.map((l) => l.message).join("\n")).not.toMatch(/ [;:?!]/);
    expect(await clientView(b.ctx.a)).not.toContain(opened!.id);
    expect(await clientView(b.ctx.b)).not.toContain(opened!.id);
  });

  it("place disque : mesure impossible, journal exact", async () => {
    await checkStorageSpace(b.deps, async () => {
      throw new Error("statfs refusé");
    });
    expect(b.logs).toHaveLength(1);
    expect(b.logs[0]!.level).toBe("warn");
    expect(b.logs[0]!.message.startsWith(`Place libre sur le disque impossible à mesurer${NBSP}: `)).toBe(true);
  });

  /** Écrans 1 (client A, nom donné) et 2 (client B) préparés, puis leurs layouts supprimés dans Xibo. */
  async function twoDrifts(nameA: string) {
    await b.handle.db.update(screens).set({ clientId: null });
    await assignScreen(b.ctx.admin, b.ids.screen1, b.ids.A, nameA, { data, storageDir: b.deps.config.storageDir });
    await assignScreen(b.ctx.admin, b.ids.screen2, b.ids.B, "Four", { data, storageDir: b.deps.config.storageDir });
    for (let i = 0; i < 80; i++) if (!(await runNextJob(b.deps, JOB_HANDLERS))) break;
    for (const id of [b.ids.screen1, b.ids.screen2]) {
      const [s] = await b.handle.db.select().from(screens).where(eq(screens.id, id));
      await b.xibo.deleteLayout(s!.xiboLayoutId!);
    }
    await reconcileScreens(b.deps);
    const open = await b.handle.db
      .select()
      .from(alerts)
      .where(and(eq(alerts.type, RECONCILE_DRIFT_ALERT), eq(alerts.resolved, false)))
      .orderBy(alerts.createdAt, alerts.id);
    const ofA = open.filter((a) => a.clientId === b.ids.A);
    const ofB = open.filter((a) => a.clientId === b.ids.B);
    expect(ofA.length).toBeGreaterThan(0);
    expect(ofB.length).toBeGreaterThan(0);
    return { ofA, ofB };
  }

  it("réconciliation : nom d'écran et de client avec « : », ancien texte puis fine insécable, rien réécrit ; B réécrit seulement s'il a vraiment changé", async () => {
    await b.handle.db.update(clients).set({ name: "Café : Le Comptoir" }).where(eq(clients.id, b.ids.A));
    const { ofA, ofB } = await twoDrifts("Caisse : entrée ?");
    for (const a of ofA) {
      expect(a.message.startsWith(`Écran « Caisse : entrée ? » (client « Café : Le Comptoir », écran Xibo n° `)).toBe(true);
      expect(a.message).toMatch(/\)\u00a0: /);
    }
    for (const space of [" ", NNBSP] as const) {
      const storedA: { id: string; message: string; notifiedAt: Date }[] = [];
      for (const a of ofA) {
        const message = withSpaceBeforeSigns(a.message, space);
        storedA.push({ id: a.id, message, notifiedAt: await store(a.id, message) });
      }
      // B : texte d'une autre situation (vrai changement) : il doit être réécrit.
      const storedB: { id: string; notifiedAt: Date }[] = [];
      for (const a of ofB) storedB.push({ id: a.id, notifiedAt: await store(a.id, `${spaceVariants(a.message).ordinary} (situation d'avant)`) });
      const viewB = await clientView(b.ctx.b);
      await reconcileScreens(b.deps);
      const all = await ofType(RECONCILE_DRIFT_ALERT);
      expect(all.filter((a) => a.clientId === b.ids.A).map((a) => [a.id, a.message, a.resolved, a.notifiedAt])).toEqual(
        storedA.map((s) => [s.id, s.message, false, s.notifiedAt]),
      );
      expect(all.filter((a) => a.clientId === b.ids.B).map((a) => [a.id, a.message, a.resolved, a.notifiedAt])).toEqual(
        ofB.map((a, i) => [a.id, a.message, false, storedB[i]!.notifiedAt]),
      );
      expect(all.every((a) => !a.resolved)).toBe(true);
      expect(await notifier().run(b.deps)).toEqual({ sent: 0 });
      expect(sent).toEqual([]);
      const viewA = await clientView(b.ctx.a);
      for (const a of ofB) expect(viewA).not.toContain(a.id);
      const afterB = await clientView(b.ctx.b);
      for (const a of ofA) expect(afterB).not.toContain(a.id);
      expect(afterB).toBe(viewB);
    }
  }, 60_000);

  it("réconciliation : nom qui contient déjà une insécable (écritures mêlées), pas d'e-mail ni de fermeture/réouverture", async () => {
    const { ofA } = await twoDrifts(`Caisse${NBSP}: entrée`);
    const stored: { id: string; message: string; notifiedAt: Date }[] = [];
    // Ancien texte : seule l'espace écrite par le worker était ordinaire.
    for (const a of ofA) {
      const old = a.message.replace(`)${NBSP}: `, ") : ");
      expect(old).not.toBe(a.message);
      stored.push({ id: a.id, message: old, notifiedAt: await store(a.id, old) });
    }
    await reconcileScreens(b.deps);
    const all = (await ofType(RECONCILE_DRIFT_ALERT)).filter((a) => a.clientId === b.ids.A);
    // Écritures mêlées : comparaison normalisée (T142), le texte n'est pas réécrit ; la même
    // alerte reste ouverte et rien n'est renvoyé.
    expect(all.map((a) => [a.id, a.message, a.resolved, a.notifiedAt])).toEqual(stored.map((s) => [s.id, s.message, false, s.notifiedAt]));
    expect(await notifier().run(b.deps)).toEqual({ sent: 0 });
    expect(sent).toEqual([]);
  }, 60_000);
});

describe("QA T102c2 — journaux exacts (boucle, démarrage, nettoyages, base)", () => {
  let b: Bench;
  beforeEach(async () => {
    b = await createBench();
  }, 60_000);
  afterEach(async () => {
    await b?.close();
  }, 60_000);
  afterAll(closeSharedDatabase);

  it("boucle : démarrage et synchro interrompue, insécable avant « : »", async () => {
    const loop: WorkerLoop = createWorkerLoop(b.deps, JOB_HANDLERS, {
      sync: async () => {
        loop.stop();
        throw new Error("Xibo en panne");
      },
      runJob: async () => false,
    });
    await loop.run();
    const messages = b.logs.map((l) => l.message);
    expect(messages[0]).toMatch(new RegExp(`^Démarrage${NBSP}: synchro toutes les \\d+ s, hors ligne après \\d+ min\\.$`));
    expect(b.logs).toContainEqual({ level: "error", message: expect.stringMatching(new RegExp(`^Synchro des écrans interrompue${NBSP}: .*Xibo en panne`)) });
    expect(messages.join("\n")).not.toMatch(/ [;:?!]/);
  });

  it("nettoyage des fichiers d'envoi et des orphelins en échec : texte exact", async () => {
    const deps = { ...b.deps, now: brokenClock };
    expect(await cleanIncomingParts(deps)).toEqual({ removed: 0, failed: 0 });
    expect(await cleanOrphanFiles(deps)).toEqual({ removed: 0, failed: 0 });
    expect(b.logs.map((l) => l.level)).toEqual(["error", "error"]);
    expect(b.logs[0]!.message).toMatch(new RegExp(`^Nettoyage des fichiers d'envoi impossible${NBSP}: .*horloge en panne`));
    expect(b.logs[1]!.message).toMatch(new RegExp(`^Nettoyage des fichiers orphelins impossible \\(aucun fichier supprimé\\)${NBSP}: .*horloge en panne`));
  });

  it("base : refus et avertissements, insécable seulement après « Attention » et « démarre pas »", async () => {
    const { lines, logger } = journal();
    const refusal = await checkPostgresDatabase(URL_PG, logger, async () => {
      throw Object.assign(new Error(`refus ${URL_PG}`), { code: "ECONNREFUSED" });
    });
    expect(refusal).toMatch(new RegExp(`^Le worker ne démarre pas${NBSP}: `));
    expect(refusal).not.toContain("Mdp-Factice");
    expect(
      await checkPostgresDatabase(URL_PG, logger, async () => ({
        status: "current",
        compatibility: { ok: true, problems: databaseProblems({ version: "120000", encoding: "UTF8", ctype: "fr_FR.UTF-8" }) },
      })),
    ).toBeNull();
    expect(lines).toEqual([
      { level: "warn", message: `Attention${NBSP}: PostgreSQL 12${NBSP}: la recherche de la médiathèque ne marchera pas, passez à PostgreSQL 13 ou plus.` },
    ]);
  });

  it("processus : verrou perdu et refus de la base journalisés au texte exact, code 1", async () => {
    const { lines, logger } = journal();
    let closed = 0;
    const code = await runWorkerProcess({
      logger,
      acquireLock: async (onLost) => {
        onLost();
        return { ok: true, lock: { release: async () => undefined } };
      },
      createLoop: async () => ({ run: async () => undefined, stop: () => undefined }),
      closeDatabase: async () => void closed++,
    });
    expect(code).toBe(1);
    expect(closed).toBe(1);
    expect(lines[0]).toEqual({
      level: "error",
      message: `Connexion du verrou « un seul worker » perdue (base redémarrée${NBSP}?)${NBSP}: arrêt après la tâche en cours, relancez le worker.`,
    });
    expect(lines[0]!.message).toBe(LOCK_LOST_MESSAGE);
    const other = journal();
    const refused = await runWorkerProcess({
      logger: other.logger,
      acquireLock: null,
      checkDatabase: async () => checkPostgresDatabase(URL_PG, other.logger, async () => Promise.reject(new Error("x"))),
      createLoop: async () => ({ run: async () => undefined, stop: () => undefined }),
      closeDatabase: async () => undefined,
    });
    expect(refused).toBe(1);
    expect(other.lines).toEqual([{ level: "error", message: expect.stringMatching(new RegExp(`^Le worker ne démarre pas${NBSP}: `)) }]);
  });

  it("index.ts : journaux de démarrage et d'arrêt écrits avec \\u00a0 (SIGTERM reçu, deuxième signal, PGlite, e-mail)", () => {
    const source = readFileSync(path.join(import.meta.dirname, "index.ts"), "utf8");
    for (const text of [
      String.raw`${"$"}{signal} reçu\u00a0: arrêt après la tâche en cours…`,
      String.raw`${"$"}{signal} reçu une deuxième fois\u00a0: arrêt immédiat.`,
      String.raw`"Base PGlite\u00a0: elle n'est pas partagée avec l'application`,
      String.raw`"Base PGlite\u00a0: nettoyage des fichiers orphelins du stockage désactivé`,
      String.raw`E-mail d'alerte activé\u00a0: envoi à `,
      String.raw`)\u00a0: les alertes restent visibles dans l'app, aucun e-mail n'est envoyé.`,
      String.raw`s'est arrêté sur une erreur\u00a0: ${"$"}{logNamedError(error)}`,
    ]) {
      expect(source).toContain(text);
    }
    expect(source).not.toMatch(/reçu :|Base PGlite :|activé :|erreur :/);
  });
});
