// QA T102c1 : cas limites de l'espace insécable dans les alertes, les e-mails,
// la synchro, le verrou et le signe de vie du worker. E-mail d'alerte : suites
// d'espaces piégées (retours à la ligne, tabulation, U+2028, suites mélangées,
// insécables en début ou fin), objet sans rien d'injectable, identifiants SMTP
// masqués même quand le serveur les renvoie avec une insécable à la place d'une
// espace ordinaire. Anciennes alertes (espace ordinaire ou fine insécable) relues
// telles quelles, jamais renvoyées par e-mail, jamais vues par un autre client.
// Banc : PGlite + Xibo simulé ; adresses example.com seulement.
import { eq, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { readAlertEmailConfig } from "@/server/alerts/email-config";
import {
  alertOpenedAtText,
  alertTypeLabel,
  JOB_FAILED_ALERT,
  jobTypeLabel,
  SCREEN_WRITE_FAILED_ALERT,
  teamAlertMessage,
  XIBO_UNREACHABLE_ALERT,
} from "@/server/alerts/types";
import { loadAdminAlerts, loadClientAlerts } from "@/server/alerts/view";
import { createDataAccess, type DataAccess } from "@/server/auth";
import type { Database } from "@/server/db";
import { alerts, clients, serviceState } from "@/server/db/schema";
import type { XiboClient, XiboDisplay } from "@/server/xibo";
import { NBSP, NNBSP, spaceVariants } from "@/test-utils/espaces";
import { DEFAULT_WORKER_CONFIG } from "./config";
import type { Logger } from "./deps";
import { recordEmailFailure } from "./email-state";
import { recordHeartbeat } from "./heartbeat";
import { acquireWorkerLock } from "./lock";
import { createAlertNotifier, safeEmailError, type AlertMail, type AlertMailer } from "./notify";
import { syncScreens, WRITE_FAILURES_ALERT_THRESHOLD } from "./sync";
import { closeSharedDatabase, createBench, type Bench } from "./test-utils";

const MIN = 60_000;
/** Mot de passe SMTP avec des espaces ordinaires (écrit `%20` dans l'adresse). */
const SPACED_PASSWORD = "Mot de passe-qa102";
const SECRET_ENV = {
  ALERT_SMTP_URL: "smtps://alertes%40example.com:Mot%20de%20passe-qa102@smtp.example.com:465",
  ALERT_EMAIL_TO: "equipe@example.com",
  ALERT_EMAIL_FROM: "tevee@example.com",
};
const secretConfig = readAlertEmailConfig(SECRET_ENV);
const plainConfig = readAlertEmailConfig({});

/** Journal en mémoire (tests sans banc). */
function memoryLogger() {
  const lines: { level: string; message: string }[] = [];
  const logger: Logger = {
    info: (message) => lines.push({ level: "info", message }),
    warn: (message) => lines.push({ level: "warn", message }),
    error: (message) => lines.push({ level: "error", message }),
  };
  return { lines, logger };
}

/** Base factice dont toute lecture ou écriture lève `message`. */
function brokenDb(message: string): Database {
  const fail = () => {
    throw new Error(message);
  };
  return { select: fail, insert: fail, update: fail, transaction: fail } as unknown as Database;
}

describe("détail d'erreur SMTP (safeEmailError) : suites d'espaces", () => {
  it.each([
    ["retour chariot + saut de ligne", `a\r\nb`, "a b"],
    ["tabulation", `a\tb`, "a b"],
    ["U+2028 et U+2029", `a\u2028b\u2029c`, "a b c"],
    // Décision T102c1, tour 2 : le détail d'erreur SMTP ramène toute suite d'espaces,
    // insécables comprises, à une espace ordinaire (masquage des secrets sûr).
    ["insécable seule", `a${NBSP}: b`, "a : b"],
    ["fine insécable seule", `a${NNBSP}! b`, "a ! b"],
    ["plusieurs insécables de suite", `a${NBSP}${NBSP}${NBSP}: b`, "a : b"],
    ["fine insécable puis insécable : une espace ordinaire", `a${NNBSP}${NBSP}; b`, "a ; b"],
    ["insécable puis espace ordinaire", `a${NBSP} : b`, "a : b"],
    ["espace ordinaire puis insécable", `a ${NBSP}: b`, "a : b"],
    ["insécable puis retour à la ligne", `a${NBSP}\n: b`, "a : b"],
    ["espace fine ordinaire U+2009 (sécable)", `a\u2009: b`, "a : b"],
    ["espace idéographique U+3000", `a\u3000b`, "a b"],
  ])("%s", (_name, message, expected) => {
    expect(safeEmailError(new Error(message), plainConfig)).toBe(`Error: ${expected}`);
  });
});

describe("détail d'erreur SMTP : mot de passe renvoyé par le serveur, jamais en clair", () => {
  const leaks = (text: string) => ["passe-qa102", "Mot de", `Mot${NBSP}de`, `Mot${NNBSP}de`].filter((s) => text.includes(s));

  it("témoin : mot de passe tel quel, ou coupé par un retour à la ligne → masqué", () => {
    expect(safeEmailError(new Error(`auth ${SPACED_PASSWORD} refusée`), secretConfig)).toBe("Error: auth *** refusée");
    expect(safeEmailError(new Error("auth Mot de\n  passe-qa102 refusée"), secretConfig)).toBe("Error: auth *** refusée");
    expect(safeEmailError(new Error(`auth Mot${NBSP}\nde passe-qa102 refusée`), secretConfig)).toBe("Error: auth *** refusée");
  });

  it.each([
    ["insécable à la place de chaque espace", `Mot${NBSP}de${NBSP}passe-qa102`],
    ["fine insécable à la place de chaque espace", `Mot${NNBSP}de${NNBSP}passe-qa102`],
    ["une seule insécable, l'autre espace ordinaire", `Mot${NBSP}de passe-qa102`],
  ])("%s : masqué (comme avant T102c1, où toute espace devenait ordinaire)", (_name, echoed) => {
    const detail = safeEmailError(new Error(`auth ${echoed} refusée`), secretConfig);
    expect(leaks(detail)).toEqual([]);
    expect(detail).toBe("Error: auth *** refusée");
  });

  it("mot de passe qui contient lui-même une insécable, renvoyé avec deux insécables : masqué", () => {
    const config = readAlertEmailConfig({ ...SECRET_ENV, ALERT_SMTP_URL: "smtps://alertes%40example.com:Mot%C2%A0secret-qa102@smtp.example.com:465" });
    expect(safeEmailError(new Error(`auth Mot${NBSP}secret-qa102 refusée`), config)).toBe("Error: auth *** refusée");
    expect(safeEmailError(new Error(`auth Mot${NBSP}${NBSP}secret-qa102 refusée`), config)).toBe("Error: auth *** refusée");
  });

  it("état des e-mails impossible à écrire : ligne exacte, jamais le détail (ni le mot de passe) dans cette ligne", async () => {
    const { lines, logger } = memoryLogger();
    await recordEmailFailure({ db: brokenDb("base coupée"), logger }, new Date(), "Error: 535 auth *** refusée");
    expect(lines).toEqual([{ level: "error", message: `État des e-mails non enregistré${NBSP}: Error: base coupée` }]);
  });
});

describe("teamAlertMessage : anciennes alertes en base relues à l'identique", () => {
  const OLD_UNREACHABLE = "Xibo est injoignable : l'état des écrans n'est plus mis à jour. Détail : connexion refusée";
  const OLD_WRITE = "Écran Xibo 3 (« Caisse ») : mise à jour en base impossible pendant la synchro depuis 3 tours de suite, son état affiché n'est plus à jour. Dernière erreur : x";

  it.each(spaceVariants(OLD_UNREACHABLE).all.concat(spaceVariants(OLD_WRITE).all))("rendu tel quel : %s", (text) => {
    expect(teamAlertMessage(text)).toBe(text);
  });

  it("tâche en échec au nouveau format (libellé déjà lisible) : rendue telle quelle, quelle que soit l'espace", () => {
    for (const text of spaceVariants(`[tâche j1] Tâche « ${jobTypeLabel("publish")} » en échec${NBSP}: Xibo a répondu 500${NBSP}: x`).all) {
      expect(teamAlertMessage(text)).toBe(text);
    }
  });

  it("tâche en échec d'avant T42 : seul le début est réécrit, le reste (ancienne espace comprise) gardé à l'octet près", () => {
    for (const space of [" ", NBSP, NNBSP]) {
      const tail = `${space}: Xibo a répondu 500 : détail ; fin ?`;
      expect(teamAlertMessage(`[tâche j9] Tâche « sync_campaign » en échec${tail}`)).toBe(
        `[tâche j9] Tâche « ${jobTypeLabel("sync_campaign")} » en échec${tail}`,
      );
    }
  });

  it("début d'avant T42 suivi de deux espaces ou d'une autre sorte d'espace avant « : » : rien de réécrit", () => {
    for (const text of [
      `[tâche j1] Tâche « publish » en échec${NBSP}${NBSP}: x`,
      "[tâche j1] Tâche « publish » en échec  : x",
      "[tâche j1] Tâche « publish » en échec\u2009: x",
      `[tâche j1] Tâche « publish » en échec${NBSP}:x`,
    ]) {
      expect(teamAlertMessage(text)).toBe(text);
    }
  });
});

describe("journaux exacts sans base : verrou, signe de vie, état des e-mails", () => {
  it("verrou : la requête du verrou échoue (code, mot de passe dans le message) → texte exact, rien d'autre", async () => {
    let closed = 0;
    const result = await acquireWorkerLock(async () => ({
      query: async () => {
        throw Object.assign(new Error("password=secret-qa102 refusé"), { code: "ECONNRESET" });
      },
      close: async () => {
        closed++;
      },
    }));
    expect(result).toEqual({
      ok: false,
      message: `Impossible de vérifier qu'aucun autre worker ne tourne sur cette base (connexion à la base impossible, code ECONNRESET)${NBSP}: arrêt.`,
    });
    expect(closed).toBe(1);
  });

  it("signe de vie : base illisible puis écriture impossible → deux lignes exactes", async () => {
    const { lines, logger } = memoryLogger();
    await recordHeartbeat({ db: brokenDb("base coupée"), logger, now: () => new Date(), config: { ...DEFAULT_WORKER_CONFIG, storageDir: "inutilise" } }, true);
    expect(lines).toEqual([
      { level: "error", message: `Signe de vie illisible en base${NBSP}: Error: base coupée` },
      { level: "error", message: `Signe de vie non enregistré${NBSP}: Error: base coupée` },
    ]);
  });
});

describe("banc : e-mail, synchro et anciennes alertes", () => {
  let b: Bench;
  let data: DataAccess;
  let sent: AlertMail[] = [];
  beforeEach(async () => {
    b = await createBench();
    data = createDataAccess(b.handle.db);
    sent = [];
  }, 60_000);
  afterEach(async () => {
    await b.handle.db.execute(sql`DROP TRIGGER IF EXISTS t102c1_qa_echec_ecran ON screens`);
    await b?.close();
  }, 60_000);
  afterAll(closeSharedDatabase);

  const config = readAlertEmailConfig({
    ALERT_SMTP_URL: "smtp://127.0.0.1:2525",
    ALERT_EMAIL_TO: "equipe@example.com",
    ALERT_EMAIL_FROM: "tevee@example.com",
  });
  const mailer: AlertMailer = { send: async (mail: AlertMail) => void sent.push(mail) };
  const notifier = () => createAlertNotifier({ config, mailer, appUrl: "http://localhost:3000" });
  const clientView = async (ctx: Bench["ctx"]["a"]) =>
    JSON.stringify(await Promise.all((["fr", "en"] as const).map((locale) => loadClientAlerts(ctx, b.deps.now(), { data, locale }))));

  /** Alerte « tâche en échec » du client A, à envoyer tout de suite. */
  const insertJobAlert = (targetId: string, message: string, clientId: string = b.ids.A) =>
    b.handle.db
      .insert(alerts)
      .values({ clientId, type: JOB_FAILED_ALERT, level: "warning", targetType: "job", targetId, details: { jobId: targetId, jobType: "publish" }, message })
      .returning();

  it("objet : nom du client piégé (insécables en bord, \\r\\n, U+2028, U+2029, tabulation, ESC) → une ligne, rien d'injectable", async () => {
    const name = `${NBSP}${NBSP}Chez${NBSP}${NBSP}Lou${NBSP}!${NBSP}\r\nBcc: x@example.com\u2028To: y@example.com\u2029\tCc:\u001bz@example.com${NBSP}`;
    await b.handle.db.update(clients).set({ name }).where(eq(clients.id, b.ids.A));
    await insertJobAlert("tache-objet", "x");
    expect(await notifier().run(b.deps)).toEqual({ sent: 1 });
    const subject = sent[0]!.subject;
    expect(subject).toBe(
      `[Tevee Screens] ${alertTypeLabel(JOB_FAILED_ALERT)} — Chez${NBSP}Lou${NBSP}! Bcc: x@example.com To: y@example.com Cc: z@example.com`,
    );
    expect(subject).not.toMatch(/[\u0000-\u001f\u007f\u2028\u2029]/);
    // Une ligne de l'en-tête « Bcc: » ne peut jamais commencer : aucun saut de ligne dans tout le corps sauf les nôtres.
    expect(sent[0]!.text.split("\n").some((line) => /^\s*(Bcc|To|Cc):/.test(line))).toBe(false);
  });

  it("corps : insécables en début et fin retirées, suites d'insécables ramenées à une, suites mélangées → espace ordinaire", async () => {
    const message = `${NBSP}${NNBSP}Début${NBSP}${NBSP}: a${NBSP}\nb\tc\u2028d${NBSP}${NBSP}${NBSP}e${NNBSP}${NNBSP}!${NBSP}\r\n${NBSP}`;
    const [row] = await insertJobAlert("tache-corps", message);
    expect(await notifier().run(b.deps)).toEqual({ sent: 1 });
    expect(sent[0]!.text).toBe(
      `Une nouvelle alerte sur Tevee Screens${NBSP}:\n\n` +
        `• ${alertTypeLabel(JOB_FAILED_ALERT)} — Le Comptoir\n` +
        `  ${alertOpenedAtText(row!.createdAt)}\n` +
        `  Début${NBSP}: a b c d${NBSP}e${NNBSP}!\n\n` +
        `Voir les alertes${NBSP}: http://localhost:3000/admin\n`,
    );
  });

  it("deux alertes dans un e-mail : en-tête au pluriel avec l'insécable, chaque message aplati", async () => {
    await insertJobAlert("tache-1", `Un${NBSP}: a\r\nb`);
    await insertJobAlert("tache-2", `Deux${NBSP}? c`, b.ids.B);
    expect(await notifier().run(b.deps)).toEqual({ sent: 2 });
    expect(sent).toHaveLength(1);
    expect(sent[0]!.subject).toBe("[Tevee Screens] 2 nouvelles alertes");
    expect(sent[0]!.text.startsWith(`2 nouvelles alertes sur Tevee Screens${NBSP}:\n\n`)).toBe(true);
    expect(sent[0]!.text).toContain(`\n  Un${NBSP}: a b\n`);
    expect(sent[0]!.text).toContain(`\n  Deux${NBSP}? c\n`);
  });

  it("vrai envoi refusé : mot de passe renvoyé avec des insécables → masqué au journal et en base (page /admin)", async () => {
    const failing: AlertMailer = {
      send: async () => {
        throw new Error(`535 auth Mot${NBSP}de${NBSP}passe-qa102 refusée`);
      },
    };
    await insertJobAlert("tache-smtp", "x");
    const run = await createAlertNotifier({ config: secretConfig, mailer: failing }).run(b.deps);
    expect(run).toEqual({ sent: 0 });
    const errors = b.logs.filter((l) => l.level === "error").map((l) => l.message);
    expect(errors).toEqual([`E-mail d'alerte non envoyé (Error: 535 auth *** refusée)${NBSP}; nouvel essai dans 1 min.`]);
    const [state] = await b.handle.db.select().from(serviceState);
    expect(state!.emailLastError).toBe("Error: 535 auth *** refusée");
  });

  it("ancienne alerte « Xibo injoignable » à la fine insécable, pas encore envoyée : e-mail une fois, texte d'origine gardé ; rien pour les clients", async () => {
    const oldText = spaceVariants(`Xibo est injoignable${NBSP}: l'état des écrans n'est plus mis à jour. Détail${NBSP}: connexion refusée`).nnbsp;
    const createdAt = new Date(b.deps.now().getTime() - 30 * MIN);
    const [old] = await b.handle.db
      .insert(alerts)
      .values({ clientId: null, type: XIBO_UNREACHABLE_ALERT, level: "critical", adminOnly: true, message: oldText, createdAt })
      .returning();
    expect(await notifier().run(b.deps)).toEqual({ sent: 1 });
    expect(sent[0]!.text).toContain(`\n  ${oldText}\n`);
    expect(await notifier().run(b.deps)).toEqual({ sent: 0 });
    expect(sent).toHaveLength(1);
    expect((await loadAdminAlerts(b.ctx.admin, { data })).alerts.map((a) => a.message)).toEqual([oldText]);
    expect(await clientView(b.ctx.a)).not.toContain(old!.id);
    expect(await clientView(b.ctx.b)).not.toContain(old!.id);
  });

  it("ancienne alerte à l'espace ordinaire, pas encore envoyée : e-mail au texte d'origine (pas d'insécable ajoutée)", async () => {
    const oldText = "[tâche j-old] Tâche « publish » en échec : Xibo a répondu 500 : erreur ; fin";
    await insertJobAlert("j-old", oldText);
    expect(await notifier().run(b.deps)).toEqual({ sent: 1 });
    expect(sent[0]!.text).toContain(`\n  [tâche j-old] Tâche « ${jobTypeLabel("publish")} » en échec : Xibo a répondu 500 : erreur ; fin\n`);
    expect(sent[0]!.text).not.toContain(`en échec${NBSP}`);
  });

  /** Déclencheur PostgreSQL qui fait échouer toute écriture sur l'écran Xibo 3 (client A). */
  const breakScreen3 = async () => {
    await b.handle.db.execute(
      sql.raw(`
      CREATE OR REPLACE FUNCTION t102c1_qa_echec_ecran() RETURNS trigger AS $$
      BEGIN
        IF NEW.xibo_display_id = 3 THEN RAISE EXCEPTION 'panne simulée'; END IF;
        RETURN NEW;
      END $$ LANGUAGE plpgsql`),
    );
    await b.handle.db.execute(
      sql`CREATE TRIGGER t102c1_qa_echec_ecran BEFORE INSERT OR UPDATE ON screens FOR EACH ROW EXECUTE FUNCTION t102c1_qa_echec_ecran()`,
    );
  };

  it("écran non mis à jour : alerte et journal au texte exact (insécable avant « : »)", async () => {
    await breakScreen3();
    for (let i = 0; i < WRITE_FAILURES_ALERT_THRESHOLD; i++) expect(await syncScreens(b.deps)).toMatchObject({ ok: true });
    const list = await b.handle.db.select().from(alerts).where(eq(alerts.type, SCREEN_WRITE_FAILED_ALERT));
    expect(list).toHaveLength(1);
    const message = list[0]!.message;
    const prefix = `Écran Xibo 3 (« Caisse »)${NBSP}: mise à jour en base impossible pendant la synchro depuis 3 tours de suite, son état affiché n'est plus à jour. Dernière erreur${NBSP}: `;
    expect(message.startsWith(prefix)).toBe(true);
    expect(message.slice(prefix.length)).toContain("panne simulée");
    const warned = b.logs.filter((l) => l.level === "warn" && l.message.startsWith(`Écran Xibo 3${NBSP}: mise à jour impossible (`));
    expect(warned).toHaveLength(WRITE_FAILURES_ALERT_THRESHOLD);
    for (const l of warned) expect(l.message.endsWith("), les autres continuent.")).toBe(true);
    expect(b.logs.some((l) => /Écran Xibo 3 : /.test(l.message))).toBe(false);
  });

  it("écran non mis à jour, alerte déjà ouverte et envoyée avec l'ancien texte : une seule alerte, texte gardé, aucun e-mail ; rien pour A ni B", async () => {
    const oldText =
      "Écran Xibo 3 (« Caisse ») : mise à jour en base impossible pendant la synchro depuis 3 tours de suite, son état affiché n'est plus à jour. Dernière erreur : panne simulée";
    const notifiedAt = new Date(b.deps.now().getTime() - 5 * MIN);
    const [old] = await b.handle.db
      .insert(alerts)
      .values({
        clientId: b.ids.A,
        type: SCREEN_WRITE_FAILED_ALERT,
        level: "warning",
        adminOnly: true,
        targetType: "screen",
        targetId: b.ids.screen3,
        details: { screenId: b.ids.screen3, xiboDisplayId: 3, failures: 3 },
        message: oldText,
        notifiedAt,
        createdAt: notifiedAt,
      })
      .returning();
    await breakScreen3();
    for (let i = 0; i < WRITE_FAILURES_ALERT_THRESHOLD + 1; i++) expect(await syncScreens(b.deps)).toMatchObject({ ok: true });
    const list = await b.handle.db.select().from(alerts).where(eq(alerts.type, SCREEN_WRITE_FAILED_ALERT));
    expect(list.map((a) => [a.id, a.message, a.resolved, a.notifiedAt])).toEqual([[old!.id, oldText, false, notifiedAt]]);
    // D'autres alertes du banc (écran hors ligne…) peuvent partir : jamais celle-ci.
    await notifier().run(b.deps);
    expect(sent.filter((m) => m.text.includes("Écran Xibo 3") || m.text.includes(alertTypeLabel(SCREEN_WRITE_FAILED_ALERT)))).toEqual([]);
    const [after] = await b.handle.db.select().from(alerts).where(eq(alerts.id, old!.id));
    expect([after!.message, after!.notifiedAt]).toEqual([oldText, notifiedAt]);
    expect(await clientView(b.ctx.a)).not.toContain(old!.id);
    expect(await clientView(b.ctx.b)).not.toContain(old!.id);
    expect((await loadAdminAlerts(b.ctx.admin, { data })).alerts.map((a) => a.message)).toContain(oldText);
  });

  it("synchro : écran sans identifiant, valeurs illisibles, horloge déréglée → lignes exactes", async () => {
    const t = Math.floor(b.deps.now().getTime() / 1000);
    const trapped = { displayId: 1, display: "a", licensed: 1, loggedIn: 1, mediaInventoryStatus: 1 } as Record<string, unknown>;
    Object.defineProperty(trapped, "lastAccessed", {
      get() {
        throw new Error("valeur piégée");
      },
    });
    const xibo = {
      listDisplays: async () =>
        [
          { displayId: 0, display: "sans identifiant" },
          trapped,
          { displayId: 3, display: "b", licensed: 1, loggedIn: 1, mediaInventoryStatus: 1, lastAccessed: t + 3600 },
        ] as unknown as XiboDisplay[],
    } as unknown as XiboClient;
    expect(await syncScreens({ ...b.deps, xibo })).toMatchObject({ ok: true });
    const warns = b.logs.filter((l) => l.level === "warn").map((l) => l.message);
    expect(warns).toContain(`Écran ignoré${NBSP}: identifiant absent ou invalide dans la réponse de Xibo.`);
    expect(warns).toContain(`Écran Xibo 1${NBSP}: valeurs illisibles (Error: valeur piégée), état inconnu.`);
    expect(warns).toContain(
      `Horloge du CMS Xibo déréglée${NBSP}: 1 écran(s) ont un dernier contact de plus de 5 min dans le futur (affichés hors ligne).`,
    );
    // Aucune ligne du worker avec l'ancienne espace ordinaire avant « ; : ? ! » (hors détail technique).
    expect(b.logs.map((l) => l.message).filter((m) => /^[^(]*[a-zé)»] [;:?!]/.test(m))).toEqual([]);
  });
});
