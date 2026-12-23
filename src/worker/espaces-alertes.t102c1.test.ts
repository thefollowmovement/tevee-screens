// T102c1 : textes français des alertes, des e-mails, de la synchro, du verrou
// et du signe de vie du worker écrits avec l'espace insécable avant « ; : ? ! »,
// comme T100b, T102a et T102b. L'e-mail d'alerte garde l'insécable (décision
// T102c1, docs/decisions.md). Une alerte déjà ouverte avec l'ancien texte
// (espace ordinaire) ne renvoie pas d'e-mail ; le commerçant voit le même texte.
import { readFileSync } from "node:fs";
import path from "node:path";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { readAlertEmailConfig } from "@/server/alerts/email-config";
import {
  alertOpenedAtText,
  alertTypeLabel,
  JOB_FAILED_ALERT,
  jobTypeLabel,
  teamAlertMessage,
  XIBO_UNREACHABLE_ALERT,
} from "@/server/alerts/types";
import { loadAdminAlerts, loadClientAlerts } from "@/server/alerts/view";
import { createDataAccess, type DataAccess } from "@/server/auth";
import { alerts, clients, jobs, serviceHeartbeat } from "@/server/db/schema";
import { XiboUnavailableError, type XiboClient } from "@/server/xibo";
import { NBSP, NNBSP, spaceVariants } from "@/test-utils/espaces";
import { openJobFailedAlert } from "./alerts";
import { createEmailTester } from "./email-test";
import { JOB_HANDLERS } from "./jobs/handlers";
import { runNextJob } from "./jobs/runner";
import { acquireWorkerLock, LOCK_REFUSED_MESSAGE } from "./lock";
import { createAlertNotifier, safeEmailError, type AlertMail } from "./notify";
import { syncScreens } from "./sync";
import { closeSharedDatabase, createBench, type Bench } from "./test-utils";

/** Textes exacts écrits par le worker (insécable avant « : » et « ; »). */
const LOCK_REFUSED = `Un autre worker tourne déjà sur cette base${NBSP}: arrêt.`;
const LOCK_FAILED = `Impossible de vérifier qu'aucun autre worker ne tourne sur cette base (connexion à la base impossible, code ECONNREFUSED)${NBSP}: arrêt.`;
const XIBO_UNREACHABLE = (detail: string) =>
  `Xibo est injoignable${NBSP}: l'état des écrans n'est plus mis à jour. Détail${NBSP}: ${detail}`;
const SYNC_FAILED_START = `Synchro des écrans impossible, rien n'est modifié${NBSP}; nouvel essai au prochain tour. `;
const JOB_FAILED = (id: string, type: string, detail: string, internal = false) =>
  `[tâche ${id}] Tâche « ${jobTypeLabel(type)} » en échec${internal ? " sur une erreur interne de l'application" : ""}${NBSP}: ${detail}`;
/** Refus d'une tâche d'envoi sans média (src/worker/jobs/media.ts, T102b). */
const MEDIA_JOB_INVALID = `Tâche invalide${NBSP}: média non précisé.`;

const WORKER_FILES = ["alerts.ts", "notify.ts", "email-test.ts", "email-state.ts", "log-text.ts", "heartbeat.ts", "lock.ts", "sync.ts"];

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
    ["alerts.ts", 150],
    ["notify.ts", 80],
    ["email-test.ts", 30],
    ["email-state.ts", 8],
    ["log-text.ts", 50],
    ["heartbeat.ts", 8],
    ["lock.ts", 8],
    ["sync.ts", 60],
  ];

  it("les 8 fichiers du ticket sont tous balayés", () => {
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

  it("les textes changés par T102c1 sont bien écrits avec \\u00a0 (pas un fichier vidé)", () => {
    expect(read("alerts.ts")).toContain('" sur une erreur interne de l\'application" : ""}\\u00a0: ${technical}`');
    expect(read("alerts.ts")).toContain("Impossible d'enregistrer l'alerte de la tâche ${job.id}\\u00a0: ");
    expect(read("lock.ts")).toContain(String.raw`"Un autre worker tourne déjà sur cette base\u00a0: arrêt."`);
    expect(read("sync.ts")).toContain(String.raw`Xibo est injoignable\u00a0: l'état des écrans n'est plus mis à jour. Détail\u00a0: `);
    expect(read("notify.ts")).toContain(String.raw`sur Tevee Screens\u00a0:\n\n`);
    expect(read("notify.ts")).toContain(String.raw`)\u00a0; nouvel essai dans `);
    expect(read("email-test.ts")).toContain(String.raw`"E-mail d'essai non envoyé\u00a0: arrêt du worker\u00a0; la demande reste en attente."`);
    expect(read("email-state.ts")).toContain(String.raw`État des e-mails non enregistré\u00a0: `);
    expect(read("heartbeat.ts")).toContain(String.raw`Signe de vie non enregistré\u00a0: `);
  });

  it("le balayage voit bien un texte écrit avec l'espace ordinaire (et ignore code et commentaires)", () => {
    const parts = literalParts(
      'const a = x ? "oui" : "non"; // commentaire : rien\nconst b = `Tâche ${id} : ${y ? "a : b" : "c"}`; /* bloc ; */',
    );
    expect(parts).toEqual(["oui", "non", "Tâche ", " : ", "a : b", "c", ""]);
  });

  it("chaîne non fermée (guillemet isolé, gabarit ou ${…} ouverts) : échec clair, jamais de boucle sans fin", () => {
    expect(() => literalParts('const a = "texte : sans fin;')).toThrow(/chaîne non fermée/);
    expect(() => literalParts("const r = /it's/;")).toThrow(/chaîne non fermée/);
    expect(() => literalParts("const b = `Tâche : ${id")).toThrow(/chaîne non fermée/);
    expect(() => literalParts('const c = "fin\\')).toThrow(/chaîne non fermée/);
  });
});

describe("textes exacts sans base : verrou, ancienne alerte relue, e-mail", () => {
  it("verrou refusé ou impossible à vérifier : message exact, insécable avant « : »", async () => {
    expect(LOCK_REFUSED_MESSAGE).toBe(LOCK_REFUSED);
    const refused = await acquireWorkerLock(async () => ({ query: async () => [{ locked: false }], close: async () => {} }));
    expect(refused).toEqual({ ok: false, message: LOCK_REFUSED });
    const failed = await acquireWorkerLock(async () => {
      throw Object.assign(new Error("connexion refusée"), { code: "ECONNREFUSED" });
    });
    expect(failed).toEqual({ ok: false, message: LOCK_FAILED });
  });

  it("alerte « tâche en échec » d'avant T42 : début réécrit à l'affichage quelle que soit l'espace avant « : », gardée telle quelle", () => {
    for (const space of [" ", NBSP, NNBSP]) {
      for (const [internal, shown] of [
        ["", ""],
        [" sur une erreur interne du worker", " sur une erreur interne de l'application"],
      ]) {
        const detail = `Xibo a répondu 500${NBSP}: x`;
        expect(teamAlertMessage(`[tâche j1] Tâche « publish » en échec${internal}${space}: ${detail}`)).toBe(
          `[tâche j1] Tâche « Publication d'un écran » en échec${shown}${space}: ${detail}`,
        );
      }
    }
    // Sans « : » après le début : rien n'est réécrit (texte inconnu, rendu tel quel).
    for (const text of ["[tâche j1] Tâche « publish » en échec", "[tâche j1] Tâche « publish » en échec\t: x"]) {
      expect(teamAlertMessage(text)).toBe(text);
    }
  });

  // Décision T102c1, tour 2 : le détail d'erreur SMTP ne garde pas l'insécable (masquage des secrets sûr).
  it("détail d'erreur SMTP au journal : toute suite d'espaces, insécables comprises, devient une espace ordinaire", () => {
    const config = readAlertEmailConfig({});
    expect(safeEmailError(new Error(`Refus${NBSP}: boîte pleine${NNBSP}!`), config)).toBe("Error: Refus : boîte pleine !");
    expect(safeEmailError(new Error(`a${NBSP}${NBSP}b\r\n\tc ${NBSP} d\u2028e`), config)).toBe("Error: a b c d e");
  });

  it("mot de passe SMTP à espace ordinaire renvoyé avec U+00A0 puis avec U+202F : masqué dans les deux cas", () => {
    const config = readAlertEmailConfig({
      ALERT_SMTP_URL: "smtps://alertes%40example.com:mot%20de%20passe-t102c1@smtp.example.com:465",
      ALERT_EMAIL_TO: "equipe@example.com",
      ALERT_EMAIL_FROM: "tevee@example.com",
    });
    for (const space of [NBSP, NNBSP]) {
      const detail = safeEmailError(new Error(`535 auth mot${space}de${space}passe-t102c1 refusée`), config);
      expect(detail).toBe("Error: 535 auth *** refusée");
      expect(detail).not.toContain("passe-t102c1");
    }
  });
});

describe("le vrai worker écrit le nouveau texte ; alerte déjà ouverte avec l'ancien : aucun e-mail", () => {
  let b: Bench;
  let data: DataAccess;
  let sent: AlertMail[] = [];
  beforeEach(async () => {
    b = await createBench({ jobRetryBaseMs: 0 });
    data = createDataAccess(b.handle.db);
    sent = [];
  }, 60_000);
  afterEach(async () => {
    await b?.close();
  }, 60_000);
  afterAll(closeSharedDatabase);

  const MIN = 60_000;
  const config = readAlertEmailConfig({
    ALERT_SMTP_URL: "smtp://127.0.0.1:2525",
    ALERT_EMAIL_TO: "equipe@example.com",
    ALERT_EMAIL_FROM: "tevee@example.com",
  });
  const mailer = { send: async (mail: AlertMail) => void sent.push(mail) };
  const notifier = () => createAlertNotifier({ config, mailer, appUrl: "http://localhost:3000/" });
  const downXibo = (message: string) =>
    new Proxy(b.xibo, {
      get(target, key) {
        if (key === "listDisplays") {
          return async () => {
            throw new XiboUnavailableError(message);
          };
        }
        return Reflect.get(target, key) as unknown;
      },
    }) as XiboClient;

  async function pendingUpload() {
    const [row] = await b.handle.db.insert(jobs).values({ clientId: b.ids.A, type: "upload_media", status: "pending", payload: {} }).returning();
    return row!;
  }
  /** Ce que voit le client (page des alertes), en français et en anglais. */
  const clientView = async (ctx: Bench["ctx"]["a"]) =>
    JSON.stringify(
      await Promise.all((["fr", "en"] as const).map((locale) => loadClientAlerts(ctx, b.deps.now(), { data, locale }))),
    );

  it("tâche en échec : message exact (insécable dans le préfixe et le détail) ; e-mail au texte exact, insécable gardée", async () => {
    const row = await pendingUpload();
    expect(await runNextJob(b.deps, JOB_HANDLERS)).toBe(true);
    const [alert, ...others] = await b.handle.db.select().from(alerts);
    expect(others).toEqual([]);
    expect(alert!.message).toBe(JOB_FAILED(row.id, "upload_media", MEDIA_JOB_INVALID));
    expect((await loadAdminAlerts(b.ctx.admin, { data })).alerts.map((a) => a.message)).toEqual([alert!.message]);
    expect(await notifier().run(b.deps)).toEqual({ sent: 1 });
    expect(sent).toHaveLength(1);
    expect(sent[0]!.subject).toBe(`[Tevee Screens] ${alertTypeLabel(JOB_FAILED_ALERT)} — Le Comptoir`);
    expect(sent[0]!.text).toBe(
      `Une nouvelle alerte sur Tevee Screens${NBSP}:\n\n` +
        `• ${alertTypeLabel(JOB_FAILED_ALERT)} — Le Comptoir\n` +
        `  ${alertOpenedAtText(alert!.createdAt)}\n` +
        `  ${JOB_FAILED(row.id, "upload_media", MEDIA_JOB_INVALID)}\n\n` +
        `Voir les alertes${NBSP}: http://localhost:3000/admin\n`,
    );
  });

  it("erreur interne : préfixe « … de l'application » suivi de l'insécable", async () => {
    const job = { id: "tache-interne", type: "publish" as const, clientId: b.ids.A, payload: {} };
    await openJobFailedAlert(b.deps, job, "TypeError: x", { internal: true });
    const [alert] = await b.handle.db.select().from(alerts);
    expect(alert!.message).toBe(JOB_FAILED("tache-interne", "publish", "TypeError: x", true));
  });

  it("e-mail : retours à la ligne, tabulations, U+2028 et suites mélangées → une espace ordinaire ; insécables seules gardées ; rien d'injectable dans l'objet", async () => {
    await b.handle.db.update(clients).set({ name: `Chez Lou${NBSP}!\r\nBcc: x@example.com` }).where(eq(clients.id, b.ids.A));
    await b.handle.db.insert(alerts).values({
      clientId: b.ids.A,
      type: JOB_FAILED_ALERT,
      level: "warning",
      targetType: "job",
      targetId: "tache-piege",
      details: { jobId: "tache-piege", jobType: "publish" },
      message: `Détail${NBSP}: a\n\tb ${NBSP} c\u2028d${NBSP}${NBSP}e${NNBSP}!`,
    });
    expect(await notifier().run(b.deps)).toEqual({ sent: 1 });
    expect(sent[0]!.subject).toBe(`[Tevee Screens] ${alertTypeLabel(JOB_FAILED_ALERT)} — Chez Lou${NBSP}! Bcc: x@example.com`);
    expect(sent[0]!.subject).not.toMatch(/[\r\n\u2028\u2029]/);
    expect(sent[0]!.text).toContain(`\n  Détail${NBSP}: a b c d${NBSP}e${NNBSP}!\n`);
    expect(sent[0]!.text).toContain(`• ${alertTypeLabel(JOB_FAILED_ALERT)} — Chez Lou${NBSP}! Bcc: x@example.com\n`);
  });

  it("tâche en échec, alerte déjà ouverte avec l'ancien texte : une seule alerte, texte inchangé, aucun e-mail ; même vue pour A, rien pour B", async () => {
    const row = await pendingUpload();
    const oldText = spaceVariants(JOB_FAILED(row.id, "upload_media", MEDIA_JOB_INVALID)).ordinary;
    expect(oldText).toBe(`[tâche ${row.id}] Tâche « Envoi d'un média » en échec : Tâche invalide : média non précisé.`);
    const notifiedAt = new Date(b.deps.now().getTime() - MIN);
    const [old] = await b.handle.db
      .insert(alerts)
      .values({
        clientId: b.ids.A,
        type: JOB_FAILED_ALERT,
        level: "warning",
        targetType: "job",
        targetId: row.id,
        details: { jobId: row.id, jobType: "upload_media" },
        message: oldText,
        notifiedAt,
        createdAt: notifiedAt,
      })
      .returning();
    const before = await clientView(b.ctx.a);
    expect(await runNextJob(b.deps, JOB_HANDLERS)).toBe(true);
    expect((await b.handle.db.select().from(jobs).where(eq(jobs.id, row.id)))[0]!.error).toBe(MEDIA_JOB_INVALID);
    const open = await b.handle.db.select().from(alerts);
    expect(open.map((a) => [a.id, a.message, a.resolved, a.notifiedAt])).toEqual([[old!.id, oldText, false, notifiedAt]]);
    expect(await notifier().run(b.deps)).toEqual({ sent: 0 });
    expect(sent).toEqual([]);
    // Commerçant : même texte (fr et en) avec l'ancien et le nouveau message ; jamais le détail technique.
    expect(before).toContain(old!.id);
    expect(before).not.toMatch(/invalide|précisé/i);
    await b.handle.db.update(alerts).set({ message: JOB_FAILED(row.id, "upload_media", MEDIA_JOB_INVALID) }).where(eq(alerts.id, old!.id));
    expect(await clientView(b.ctx.a)).toBe(before);
    expect(await clientView(b.ctx.b)).not.toContain(old!.id);
    expect(await data.alerts.jobAlertEmailed(b.ctx.a, row.id)).toBe(true);
    expect(await data.alerts.jobAlertEmailed(b.ctx.b, row.id)).toBe(false);
  });

  it("Xibo injoignable : message exact et journal exact ; e-mail après 10 min, une seule fois", async () => {
    const result = await syncScreens({ ...b.deps, xibo: downXibo("connexion refusée") });
    expect(result).toMatchObject({ ok: false });
    const [alert, ...others] = await b.handle.db.select().from(alerts);
    expect(others).toEqual([]);
    expect(alert!.type).toBe(XIBO_UNREACHABLE_ALERT);
    expect(alert!.message).toBe(XIBO_UNREACHABLE("connexion refusée"));
    expect(b.logs.filter((l) => l.level === "error").map((l) => l.message)).toEqual([
      `${SYNC_FAILED_START}XiboUnavailableError: connexion refusée`,
    ]);
    // Retour de Xibo : alerte fermée, ligne exacte.
    expect(await syncScreens(b.deps)).toMatchObject({ ok: true });
    expect(b.logs.map((l) => l.message)).toContain(`Xibo répond de nouveau${NBSP}: alerte « Xibo injoignable » résolue.`);
  });

  it("Xibo injoignable, alerte déjà ouverte et envoyée avec l'ancien texte : une seule alerte, texte inchangé, aucun e-mail ; rien pour les clients", async () => {
    const oldText = spaceVariants(XIBO_UNREACHABLE("connexion refusée")).ordinary;
    expect(oldText).toBe("Xibo est injoignable : l'état des écrans n'est plus mis à jour. Détail : connexion refusée");
    const createdAt = new Date(b.deps.now().getTime() - 30 * MIN);
    const notifiedAt = new Date(b.deps.now().getTime() - 15 * MIN);
    const [old] = await b.handle.db
      .insert(alerts)
      .values({ clientId: null, type: XIBO_UNREACHABLE_ALERT, level: "critical", adminOnly: true, message: oldText, notifiedAt, createdAt })
      .returning();
    expect(await syncScreens({ ...b.deps, xibo: downXibo("connexion refusée") })).toMatchObject({ ok: false });
    const open = await b.handle.db.select().from(alerts);
    expect(open.map((a) => [a.id, a.message, a.resolved, a.notifiedAt])).toEqual([[old!.id, oldText, false, notifiedAt]]);
    expect(await notifier().run(b.deps)).toEqual({ sent: 0 });
    expect(sent).toEqual([]);
    expect(await clientView(b.ctx.a)).not.toContain(old!.id);
    expect(await clientView(b.ctx.b)).not.toContain(old!.id);
    // L'équipe Tevee la voit, texte d'origine.
    expect((await loadAdminAlerts(b.ctx.admin, { data })).alerts.map((a) => a.message)).toEqual([oldText]);
  });

  it("e-mail d'essai : arrêt pendant l'envoi → ligne exacte, demande gardée ; puis envoi avec le lien après l'insécable", async () => {
    await b.handle.db.insert(serviceHeartbeat).values({ id: 1, lastRunAt: b.deps.now(), lastSyncOkAt: b.deps.now() });
    // Worker arrêté pendant un envoi qui ne finit pas : rien ne part, la demande reste en attente.
    const stopping = createEmailTester({ config, mailer: { send: () => new Promise<void>(() => {}) } });
    await stopping.run(b.deps); // réglage enregistré, aucune demande encore
    expect(await data.serviceState.requestEmailTest(b.ctx.admin, b.deps.now())).toBeNull();
    const running = stopping.run(b.deps);
    await new Promise((r) => setTimeout(r, 50));
    await stopping.drain(b.deps, 10);
    await running;
    expect(b.logs.map((l) => l.message)).toContain(`E-mail d'essai non envoyé${NBSP}: arrêt du worker${NBSP}; la demande reste en attente.`);
    expect(sent).toEqual([]);
    const tester = createEmailTester({ config, mailer, appUrl: "http://localhost:3000/" });
    await tester.run(b.deps);
    expect(sent).toHaveLength(1);
    expect(sent[0]!.text.endsWith(`\n\nPage d'administration${NBSP}: http://localhost:3000/admin\n`)).toBe(true);
  });
});
