// T102c2 : textes français de la boucle, de la réconciliation, des sauvegardes,
// de la place disque et du démarrage du worker écrits avec l'espace insécable
// avant « ; : ? ! », comme T100b, T102a, T102b et T102c1. Une alerte déjà ouverte
// avec l'ancien texte (espace ordinaire) n'est ni réécrite, ni fermée puis
// rouverte, ni renvoyée par e-mail ; le commerçant voit le même texte.
import { readFileSync } from "node:fs";
import path from "node:path";
import { and, eq } from "drizzle-orm";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { readAlertEmailConfig } from "@/server/alerts/email-config";
import { BACKUP_LATE_ALERT, RECONCILE_DRIFT_ALERT, STORAGE_LOW_ALERT } from "@/server/alerts/types";
import { loadAdminAlerts, loadClientAlerts } from "@/server/alerts/view";
import { createDataAccess, type DataAccess } from "@/server/auth";
import type { BackupsSeen } from "@/server/db/backup/latest";
import { alerts, screens } from "@/server/db/schema";
import { assignScreen } from "@/server/screens/assignment";
import { NBSP, spaceVariants } from "@/test-utils/espaces";
import { checkBackups } from "./backup-check";
import type { WorkerDeps } from "./deps";
import { JOB_HANDLERS } from "./jobs/handlers";
import { runNextJob } from "./jobs/runner";
import { LOCK_LOST_MESSAGE } from "./lifecycle";
import { createAlertNotifier, type AlertMail } from "./notify";
import { reconcileScreens } from "./reconcile";
import { checkStorageSpace } from "./storage-space";
import { closeSharedDatabase, createBench, type Bench } from "./test-utils";

/** Textes exacts écrits par le worker (insécable avant « : », « ; » et « ? »). */
const LOCK_LOST = `Connexion du verrou « un seul worker » perdue (base redémarrée${NBSP}?)${NBSP}: arrêt après la tâche en cours, relancez le worker.`;
const BACKUP_OPENED = `Pas de sauvegarde complète depuis plus de 26 h${NBSP}: alerte ouverte.`;
const STORAGE_CLOSED = `La place est revenue sur le disque${NBSP}: alerte fermée.`;

const WORKER_FILES = [
  "loop.ts",
  "reconcile.ts",
  "reconcile-compare.ts",
  "backup-check.ts",
  "storage-space.ts",
  "index.ts",
  "lifecycle.ts",
  "orphan-files-cleanup.ts",
  "incoming-cleanup.ts",
  "database-check.ts",
];

/**
 * Morceaux de texte (hors `${…}`) des chaînes du source, commentaires exclus
 * (comme T102a et T102b). Une chaîne qui n'est pas fermée fait échouer
 * clairement le balayage (au lieu de boucler sans fin).
 */
function literalParts(source: string): string[] {
  const parts: string[] = [];
  const unclosed = (at: number): never => {
    throw new Error(`chaîne non fermée (position ${at})`);
  };
  const scan = (start: number, inExpression: boolean): number => {
    let i = start;
    let depth = 0;
    while (i < source.length) {
      if (source.startsWith("//", i)) {
        const end = source.indexOf("\n", i);
        i = end < 0 ? source.length : end;
        continue;
      }
      if (source.startsWith("/*", i)) {
        const end = source.indexOf("*/", i);
        i = end < 0 ? source.length : end + 2;
        continue;
      }
      const c = source[i]!;
      if (inExpression && c === "{") depth += 1;
      if (inExpression && c === "}") {
        if (depth === 0) return i + 1;
        depth -= 1;
      }
      if (c === '"' || c === "'") {
        let j = i + 1;
        while (j < source.length && source[j] !== c) j += source[j] === "\\" ? 2 : 1;
        if (j >= source.length) unclosed(i);
        parts.push(source.slice(i + 1, j));
        i = j + 1;
        continue;
      }
      if (c === "`") {
        let j = i + 1;
        let from = j;
        for (;;) {
          if (j >= source.length) unclosed(i);
          if (source[j] === "\\") {
            j += 2;
          } else if (source.startsWith("${", j)) {
            parts.push(source.slice(from, j));
            j = scan(j + 2, true);
            from = j;
          } else if (source[j] === "`") {
            parts.push(source.slice(from, j));
            break;
          } else {
            j += 1;
          }
        }
        i = j + 1;
        continue;
      }
      i += 1;
    }
    if (inExpression) unclosed(start);
    return i;
  };
  scan(0, false);
  return parts;
}

const read = (file: string) => readFileSync(path.join(import.meta.dirname, file), "utf8");

describe("sources du périmètre : insécable écrite \\u00a0 avant « ; : ? ! »", () => {
  // Nombre minimal de morceaux de texte lus : le balayage voit bien le fichier.
  const FILES: [string, number][] = [
    ["loop.ts", 40],
    ["reconcile.ts", 60],
    ["reconcile-compare.ts", 60],
    ["backup-check.ts", 30],
    ["storage-space.ts", 15],
    ["index.ts", 15],
    ["lifecycle.ts", 3],
    ["orphan-files-cleanup.ts", 15],
    ["incoming-cleanup.ts", 5],
    ["database-check.ts", 3],
  ];

  it("les 10 fichiers du ticket sont tous balayés", () => {
    expect(FILES.map(([file]) => file)).toEqual(WORKER_FILES);
  });

  it.each(FILES)("%s : aucune espace ordinaire ni fine avant « ; : ? ! » dans les textes", (file, minParts) => {
    const source = read(file);
    // Jamais de caractère invisible brut dans le source : la forme échappée seulement.
    expect(source).not.toMatch(/[\u00a0\u202f\u200b]/);
    const parts = literalParts(source);
    expect(parts.length).toBeGreaterThan(minParts);
    expect(parts.filter((p) => /[ \u202f](?=[;:?!])|\\u202f(?=[;:?!])/.test(p))).toEqual([]);
  });

  it("les textes changés par T102c2 sont bien écrits avec \\u00a0 (pas un fichier vidé)", () => {
    expect(read("index.ts")).toContain(String.raw`${"$"}{signal} reçu\u00a0: arrêt après la tâche en cours…`);
    expect(read("loop.ts")).toContain(String.raw`E-mail d'alerte\u00a0: erreur inattendue (`);
    expect(read("reconcile-compare.ts")).toContain(String.raw`message: ${"`"}${"$"}{head}\u00a0: ${"$"}{message}${"`"}`);
    expect(read("backup-check.ts")).toContain(String.raw`Dernière sauvegarde connue\u00a0: `);
    expect(read("storage-space.ts")).toContain(String.raw`À faire\u00a0: agrandir le disque`);
    expect(read("database-check.ts")).toContain(String.raw`Le worker ne démarre pas\u00a0: `);
    // Comparaisons tolérantes : l'ancien texte en base n'est pas réécrit.
    for (const file of ["backup-check.ts", "reconcile.ts"]) {
      // T142 : comparaison normalisée en SQL (écritures mêlées comprises).
      expect(read(file)).toContain("differsFromText(alerts.message, message)");
      expect(read(file)).not.toContain("ne(alerts.message");
    }
  });

  it("verrou perdu : message exact (insécable avant « ? » et « : »)", () => {
    expect(LOCK_LOST_MESSAGE).toBe(LOCK_LOST);
  });
});

describe("alerte déjà ouverte avec l'ancien texte : une seule alerte, texte d'origine, aucun e-mail", () => {
  const GB = 1024 ** 3;
  const MIN = 60_000;
  let b: Bench;
  let data: DataAccess;
  let sent: AlertMail[] = [];
  beforeEach(async () => {
    b = await createBench({ backupDir: "/sauvegardes-t102c2", storageLimits: { lowFreeBytes: 5 * GB, reserveBytes: GB } });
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
  const clientView = async (ctx: Bench["ctx"]["a"]) =>
    JSON.stringify(await Promise.all((["fr", "en"] as const).map((locale) => loadClientAlerts(ctx, b.deps.now(), { data, locale }))));
  const ofType = (type: string) => b.handle.db.select().from(alerts).where(eq(alerts.type, type)).orderBy(alerts.createdAt, alerts.id);

  /**
   * L'alerte ouverte par le vrai worker est remise à l'ancien texte (espace
   * ordinaire, comme en base avant T102c2) et notée comme déjà envoyée.
   */
  async function makeOld(id: string, message: string) {
    const old = spaceVariants(message).ordinary;
    expect(old).not.toBe(message);
    expect(old).not.toContain(NBSP);
    const notifiedAt = new Date(b.deps.now().getTime() - MIN);
    await b.handle.db.update(alerts).set({ message: old, notifiedAt }).where(eq(alerts.id, id));
    return { old, notifiedAt };
  }

  it("sauvegardes en retard : texte nouveau à l'ouverture ; ancien texte gardé, pas réécrit, pas d'e-mail ; rien pour les clients", async () => {
    let now = new Date();
    const deps = (): WorkerDeps => ({ ...b.deps, now: () => now });
    const seen = (lastAt: Date | null) => async (): Promise<BackupsSeen> => ({ lastAt, future: 0, unreadable: 0, running: false });
    const last = now;
    await checkBackups(deps(), seen(last));
    now = new Date(now.getTime() + 27 * 60 * MIN);
    await checkBackups(deps(), seen(null));
    const [opened, ...others] = await ofType(BACKUP_LATE_ALERT);
    expect(others).toEqual([]);
    expect(opened!.message).toContain(`Dernière sauvegarde connue${NBSP}: `);
    expect(opened!.message).toContain(`À faire sur le serveur${NBSP}: lire le journal`);
    expect(b.logs.map((l) => l.message)).toContain(BACKUP_OPENED);
    const { old, notifiedAt } = await makeOld(opened!.id, opened!.message);
    const logsBefore = b.logs.length;
    now = new Date(now.getTime() + 15 * MIN);
    await checkBackups(deps(), seen(null));
    const after = await ofType(BACKUP_LATE_ALERT);
    expect(after.map((a) => [a.id, a.message, a.resolved, a.notifiedAt])).toEqual([[opened!.id, old, false, notifiedAt]]);
    // Ni « texte de l'alerte mis à jour », ni « alerte fermée », ni « alerte ouverte ».
    expect(b.logs.slice(logsBefore).map((l) => l.message)).toEqual([]);
    expect(await notifier().run(b.deps)).toEqual({ sent: 0 });
    expect(sent).toEqual([]);
    expect(await clientView(b.ctx.a)).not.toContain(opened!.id);
    expect(await clientView(b.ctx.b)).not.toContain(opened!.id);
    expect((await loadAdminAlerts(b.ctx.admin, { data })).alerts.map((a) => a.message)).toEqual([old]);
  });

  it("place faible sur le disque : ancien texte gardé, pas d'e-mail, pas de nouvelle alerte ; fermeture au texte exact", async () => {
    await checkStorageSpace(b.deps, async () => 3 * GB);
    const [opened, ...others] = await ofType(STORAGE_LOW_ALERT);
    expect(others).toEqual([]);
    expect(opened!.message).toContain(`À faire${NBSP}: agrandir le disque`);
    const { old, notifiedAt } = await makeOld(opened!.id, opened!.message);
    await checkStorageSpace(b.deps, async () => 3 * GB);
    const after = await ofType(STORAGE_LOW_ALERT);
    expect(after.map((a) => [a.id, a.message, a.resolved, a.notifiedAt])).toEqual([[opened!.id, old, false, notifiedAt]]);
    expect(await notifier().run(b.deps)).toEqual({ sent: 0 });
    expect(sent).toEqual([]);
    expect(await clientView(b.ctx.a)).not.toContain(opened!.id);
    expect(await clientView(b.ctx.b)).not.toContain(opened!.id);
    await checkStorageSpace(b.deps, async () => 50 * GB);
    expect(b.logs.map((l) => l.message)).toContain(STORAGE_CLOSED);
  });

  it("écart de réconciliation : ancien texte gardé (pas réécrit, pas fermé puis rouvert), pas d'e-mail ; même vue pour A, rien pour B", async () => {
    await b.handle.db.update(screens).set({ clientId: null });
    await assignScreen(b.ctx.admin, b.ids.screen1, b.ids.A, "Vitrine", { data, storageDir: b.deps.config.storageDir });
    for (let i = 0; i < 40; i++) if (!(await runNextJob(b.deps, JOB_HANDLERS))) break;
    const [s] = await b.handle.db.select().from(screens).where(eq(screens.id, b.ids.screen1));
    await b.xibo.deleteLayout(s!.xiboLayoutId!);
    await reconcileScreens(b.deps);
    const open = () =>
      b.handle.db
        .select()
        .from(alerts)
        .where(and(eq(alerts.type, RECONCILE_DRIFT_ALERT), eq(alerts.resolved, false)))
        .orderBy(alerts.createdAt, alerts.id);
    const first = await open();
    expect(first.length).toBeGreaterThan(0);
    for (const a of first) expect(a.message).toMatch(/^Écran « Vitrine » \(client « Le Comptoir », écran Xibo n° \d+\)\u00a0: /);
    const olds: { old: string; notifiedAt: Date }[] = [];
    for (const a of first) olds.push(await makeOld(a.id, a.message));
    const before = await clientView(b.ctx.a);
    await reconcileScreens(b.deps);
    const all = await ofType(RECONCILE_DRIFT_ALERT);
    expect(all.map((a) => [a.id, a.message, a.resolved, a.notifiedAt])).toEqual(
      first.map((a, i) => [a.id, olds[i]!.old, false, olds[i]!.notifiedAt]),
    );
    expect(await notifier().run(b.deps)).toEqual({ sent: 0 });
    expect(sent).toEqual([]);
    // Commerçant : même vue (fr et en) avec l'ancien et le nouveau texte.
    for (const a of first) await b.handle.db.update(alerts).set({ message: a.message }).where(eq(alerts.id, a.id));
    expect(await clientView(b.ctx.a)).toBe(before);
    const ofB = await clientView(b.ctx.b);
    for (const a of first) expect(ofB).not.toContain(a.id);
  });
});
