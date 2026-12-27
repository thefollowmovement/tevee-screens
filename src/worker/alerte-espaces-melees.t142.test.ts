// T142 : une alerte déjà ouverte dont l'ancien texte en base MÊLE les sortes
// d'espace (insécable avant un « : », ordinaire avant un autre) est reconnue
// comme identique au texte calculé aujourd'hui : pas de réécriture, pas de
// ligne « cause changée ». Vaut pour les deux alertes qui réécrivent leur
// texte : « sauvegardes en retard » (backup-check.ts) et écart avec Xibo
// (reconcile.ts). Un vrai changement de cause réécrit toujours, sans e-mail.
// Aucune date fixe : les heures partent de maintenant.
import { and, eq } from "drizzle-orm";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { readAlertEmailConfig } from "@/server/alerts/email-config";
import { BACKUP_LATE_ALERT, RECONCILE_DRIFT_ALERT } from "@/server/alerts/types";
import { createDataAccess, type DataAccess } from "@/server/auth";
import { BackupError } from "@/server/db/backup/common";
import type { BackupsSeen } from "@/server/db/backup/latest";
import { alerts, screens } from "@/server/db/schema";
import { assignScreen } from "@/server/screens/assignment";
import { NBSP, NNBSP, withSpaceBeforeSigns } from "@/test-utils/espaces";
import { checkBackups } from "./backup-check";
import type { WorkerDeps } from "./deps";
import { JOB_HANDLERS } from "./jobs/handlers";
import { runNextJob } from "./jobs/runner";
import { createAlertNotifier, type AlertMail } from "./notify";
import { reconcileScreens } from "./reconcile";
import { closeSharedDatabase, createBench, type Bench } from "./test-utils";

const MIN = 60_000;
const CHANGED = `Sauvegardes toujours en retard, cause changée${NBSP}: texte de l'alerte mis à jour.`;
const BEFORE_SIGN = /[ \u00a0\u202f](?=[;:?!])/g;

/** Nombre d'espaces (de toute sorte) placées avant « ; : ? ! ». */
const signCount = (text: string) => [...text.matchAll(BEFORE_SIGN)].length;

/** Le texte où les espaces avant « ; : ? ! » prennent tour à tour les sortes données (écriture mêlée). */
function mixed(text: string, spaces: readonly string[]): string {
  let i = 0;
  const out = text.replace(BEFORE_SIGN, () => spaces[i++ % spaces.length]!);
  // Le test ne vérifie rien si le texte n'a pas au moins deux signes de sortes différentes.
  expect(signCount(text), text).toBeGreaterThanOrEqual(2);
  expect(new Set([...out.matchAll(BEFORE_SIGN)].map((m) => m[0])).size, out).toBeGreaterThanOrEqual(2);
  return out;
}

const MIXES = [
  ["insécable puis ordinaire", [NBSP, " "]],
  ["ordinaire puis insécable", [" ", NBSP]],
  ["fine insécable puis ordinaire", [NNBSP, " "]],
  ["insécable puis fine insécable", [NBSP, NNBSP]],
] as const;

const SIMPLE = [
  ["ordinaire", " "],
  ["insécable", NBSP],
  ["fine insécable", NNBSP],
] as const;

describe("T142 — alerte ouverte au texte ancien aux espaces mêlées", () => {
  let b: Bench;
  let data: DataAccess;
  let sent: AlertMail[] = [];
  beforeEach(async () => {
    b = await createBench({ backupDir: "/sauvegardes-t142" });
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
  const notify = () =>
    createAlertNotifier({ config, mailer: { send: async (mail: AlertMail) => void sent.push(mail) }, appUrl: "http://localhost:3000/" }).run(
      b.deps,
    );
  const ofType = (type: string) => b.handle.db.select().from(alerts).where(eq(alerts.type, type)).orderBy(alerts.createdAt, alerts.id);
  /** Alerte notée comme déjà envoyée par e-mail, avec le texte donné. */
  async function store(id: string, message: string): Promise<Date> {
    const notifiedAt = new Date(b.deps.now().getTime() - MIN);
    await b.handle.db.update(alerts).set({ message, notifiedAt }).where(eq(alerts.id, id));
    return notifiedAt;
  }

  describe("sauvegardes en retard (backup-check.ts)", () => {
    /** Alerte ouverte (27 h sans sauvegarde, puis une cause qui a au moins deux « : »). */
    async function openBackupAlert() {
      let now = new Date();
      const deps = (): WorkerDeps => ({ ...b.deps, now: () => now });
      const seen = (lastAt: Date | null) => async (): Promise<BackupsSeen> => ({ lastAt, future: 0, unreadable: 0, running: false });
      const unplugged = async (): Promise<BackupsSeen> => {
        throw new BackupError("disque débranché : dossier introuvable");
      };
      await checkBackups(deps(), seen(now));
      now = new Date(now.getTime() + 27 * 60 * MIN);
      await checkBackups(deps(), unplugged);
      const [opened, ...others] = await ofType(BACKUP_LATE_ALERT);
      expect(others).toEqual([]);
      const later = async (read: () => Promise<BackupsSeen>) => {
        now = new Date(now.getTime() + 15 * MIN);
        await checkBackups(deps(), read);
      };
      return { opened: opened!, later, unplugged };
    }

    it.each(MIXES)("ancien texte mêlé (%s) : ni réécrit, ni « cause changée », ni e-mail", async (_label, spaces) => {
      const { opened, later, unplugged } = await openBackupAlert();
      const old = mixed(opened.message, spaces);
      expect(old).not.toBe(opened.message);
      const notifiedAt = await store(opened.id, old);
      const logsBefore = b.logs.length;
      await later(unplugged);
      await later(unplugged);
      const after = await ofType(BACKUP_LATE_ALERT);
      expect(after.map((a) => [a.id, a.message, a.resolved, a.notifiedAt])).toEqual([[opened.id, old, false, notifiedAt]]);
      expect(b.logs.slice(logsBefore).map((l) => l.message)).not.toContain(CHANGED);
      expect(await notify()).toEqual({ sent: 0 });
      expect(sent).toEqual([]);
    });

    it.each(SIMPLE)("écriture simple (espace %s partout) : toujours reconnue", async (_label, space) => {
      const { opened, later, unplugged } = await openBackupAlert();
      const old = withSpaceBeforeSigns(opened.message, space);
      const notifiedAt = await store(opened.id, old);
      const logsBefore = b.logs.length;
      await later(unplugged);
      const after = await ofType(BACKUP_LATE_ALERT);
      expect(after.map((a) => [a.id, a.message, a.notifiedAt])).toEqual([[opened.id, old, notifiedAt]]);
      expect(b.logs.slice(logsBefore).map((l) => l.message)).not.toContain(CHANGED);
    });

    it("témoin : vraie nouvelle cause (texte mêlé en base) → réécrit une fois, sans e-mail", async () => {
      const { opened, later } = await openBackupAlert();
      const old = mixed(opened.message, [NBSP, " "]);
      const notifiedAt = await store(opened.id, old);
      const logsBefore = b.logs.length;
      const otherCause = async (): Promise<BackupsSeen> => {
        throw new BackupError("droits refusés sur le dossier");
      };
      await later(otherCause);
      const [row, ...others] = await ofType(BACKUP_LATE_ALERT);
      expect(others).toEqual([]);
      expect([row!.id, row!.resolved, row!.notifiedAt]).toEqual([opened.id, false, notifiedAt]);
      expect(row!.message).not.toBe(old);
      expect(row!.message).toContain("droits refusés sur le dossier");
      expect(b.logs.slice(logsBefore).map((l) => l.message).filter((m) => m === CHANGED)).toHaveLength(1);
      // Même cause au tour suivant : plus rien à réécrire.
      const logsAfter = b.logs.length;
      await later(otherCause);
      expect(b.logs.slice(logsAfter).map((l) => l.message)).not.toContain(CHANGED);
      expect(await notify()).toEqual({ sent: 0 });
      expect(sent).toEqual([]);
    });
  });

  describe("écart avec Xibo (reconcile.ts)", () => {
    /** Écrans 1 (client A) et 2 (client B), mêmes noms, préparés puis leurs layouts supprimés dans Xibo : une alerte d'écart chacun. */
    async function twoDrifts(name: string) {
      await b.handle.db.update(screens).set({ clientId: null });
      await assignScreen(b.ctx.admin, b.ids.screen1, b.ids.A, name, { data, storageDir: b.deps.config.storageDir });
      await assignScreen(b.ctx.admin, b.ids.screen2, b.ids.B, name, { data, storageDir: b.deps.config.storageDir });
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
      expect(ofB.length).toBe(ofA.length);
      return { ofA, ofB };
    }
    const byClient = async (clientId: string) =>
      (await ofType(RECONCILE_DRIFT_ALERT)).filter((a) => a.clientId === clientId).map((a) => [a.id, a.message, a.resolved, a.notifiedAt]);

    it("nom d'écran à l'insécable, cadre du worker à l'ancienne espace ordinaire : ni réécrit, ni e-mail", async () => {
      const { ofA } = await twoDrifts(`Caisse${NBSP}: entrée`);
      const stored: { id: string; message: string; notifiedAt: Date }[] = [];
      for (const a of ofA) {
        expect(a.message).toContain(`Caisse${NBSP}: entrée`);
        const old = a.message.replace(`)${NBSP}: `, ") : ");
        expect(old).not.toBe(a.message);
        stored.push({ id: a.id, message: old, notifiedAt: await store(a.id, old) });
      }
      await reconcileScreens(b.deps);
      await reconcileScreens(b.deps);
      expect(await byClient(b.ids.A)).toEqual(stored.map((s) => [s.id, s.message, false, s.notifiedAt]));
      expect(await notify()).toEqual({ sent: 0 });
      expect(sent).toEqual([]);
    }, 60_000);

    it.each(MIXES)("ancien texte mêlé (%s) : ni réécrit, ni e-mail", async (_label, spaces) => {
      const { ofA } = await twoDrifts("Caisse : entrée ?");
      const stored: { id: string; message: string; notifiedAt: Date }[] = [];
      for (const a of ofA) {
        const old = mixed(a.message, spaces);
        stored.push({ id: a.id, message: old, notifiedAt: await store(a.id, old) });
      }
      await reconcileScreens(b.deps);
      expect(await byClient(b.ids.A)).toEqual(stored.map((s) => [s.id, s.message, false, s.notifiedAt]));
      expect(await notify()).toEqual({ sent: 0 });
    }, 60_000);

    it.each(SIMPLE)("écriture simple (espace %s partout) : toujours reconnue", async (_label, space) => {
      const { ofA } = await twoDrifts("Caisse : entrée ?");
      const stored: { id: string; message: string; notifiedAt: Date }[] = [];
      for (const a of ofA) {
        const old = withSpaceBeforeSigns(a.message, space);
        stored.push({ id: a.id, message: old, notifiedAt: await store(a.id, old) });
      }
      await reconcileScreens(b.deps);
      expect(await byClient(b.ids.A)).toEqual(stored.map((s) => [s.id, s.message, false, s.notifiedAt]));
    }, 60_000);

    it("deux clients, même alerte : A au texte mêlé gardé, B à la vraie nouvelle cause réécrit, chacun seulement le sien", async () => {
      const { ofA, ofB } = await twoDrifts("Caisse : entrée ?");
      const storedA: { id: string; message: string; notifiedAt: Date }[] = [];
      for (const a of ofA) {
        const old = mixed(a.message, [NBSP, " "]);
        storedA.push({ id: a.id, message: old, notifiedAt: await store(a.id, old) });
      }
      // B : même texte que A en base, plus une situation d'avant (vrai changement).
      const storedB: { id: string; notifiedAt: Date }[] = [];
      for (const a of ofB) storedB.push({ id: a.id, notifiedAt: await store(a.id, `${mixed(a.message, [NBSP, " "])} (situation d'avant)`) });
      await reconcileScreens(b.deps);
      expect(await byClient(b.ids.A)).toEqual(storedA.map((s) => [s.id, s.message, false, s.notifiedAt]));
      expect(await byClient(b.ids.B)).toEqual(ofB.map((a, i) => [a.id, a.message, false, storedB[i]!.notifiedAt]));
      // Et l'inverse : la vraie nouvelle cause chez A ne touche pas l'alerte mêlée de B.
      const reStoredB: { id: string; message: string; notifiedAt: Date }[] = [];
      for (const a of ofB) {
        const old = mixed(a.message, [" ", NBSP]);
        reStoredB.push({ id: a.id, message: old, notifiedAt: await store(a.id, old) });
      }
      for (const a of ofA) await store(a.id, `${a.message} (situation d'avant)`);
      await reconcileScreens(b.deps);
      expect((await byClient(b.ids.A)).map(([id, message]) => [id, message])).toEqual(ofA.map((a) => [a.id, a.message]));
      expect(await byClient(b.ids.B)).toEqual(reStoredB.map((s) => [s.id, s.message, false, s.notifiedAt]));
      expect(await notify()).toEqual({ sent: 0 });
      expect(sent).toEqual([]);
    }, 60_000);
  });
});
