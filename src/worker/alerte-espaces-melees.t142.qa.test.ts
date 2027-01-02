// QA T142 : cas limites de la comparaison « même texte à la sorte d'espace
// près » des alertes ouvertes (backup-check.ts, reconcile.ts).
// - La condition est évaluée PAR LA BASE (PGlite) : mêmes réponses que la
//   règle de `sameText` (src/i18n/spaces.ts), texte passé en paramètre.
// - Textes à plusieurs signes et plusieurs mélanges, espaces mêlées hors
//   ponctuation, caractères spéciaux SQL (% _ ' \ ; --), apostrophe typographique
//   (mêmes premiers octets UTF-8 que l'espace fine insécable), texte très long.
// - Alerte résolue, autre épisode de retard : jamais réécrites.
// - Réconciliation : nom d'écran à l'insécable et aux caractères spéciaux,
//   parcours worker → page des alertes, isolation entre clients, Xibo en panne.
// Aucune date fixe : les heures partent de maintenant.
import os from "node:os";
import path from "node:path";
import { and, eq, inArray, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { sameText } from "@/i18n/spaces";
import { readAlertEmailConfig } from "@/server/alerts/email-config";
import { BACKUP_LATE_ALERT, RECONCILE_DRIFT_ALERT } from "@/server/alerts/types";
import { loadAdminAlerts, loadClientAlerts } from "@/server/alerts/view";
import { createDataAccess, type DataAccess } from "@/server/auth";
import { BackupError } from "@/server/db/backup/common";
import { readBackups, type BackupsSeen } from "@/server/db/backup/latest";
import { differsFromText } from "@/server/db/same-text";
import { alerts, screens, serviceState } from "@/server/db/schema";
import { assignScreen } from "@/server/screens/assignment";
import { NBSP, NNBSP } from "@/test-utils/espaces";
import { checkBackups } from "./backup-check";
import type { WorkerDeps } from "./deps";
import { JOB_HANDLERS } from "./jobs/handlers";
import { runNextJob } from "./jobs/runner";
import { createAlertNotifier, type AlertMail } from "./notify";
import { reconcileScreens } from "./reconcile";
import { closeSharedDatabase, createBench, type Bench } from "./test-utils";

const MIN = 60_000;
const QA_TYPE = "qa_t142";
const CHANGED = `Sauvegardes toujours en retard, cause changée${NBSP}: texte de l'alerte mis à jour.`;
const ANY_SPACE = /[ \u00a0\u202f]/g;
/** Espace fine (U+2009) : PAS une des trois espaces confondues, un texte qui en contient reste différent. */
const THIN = "\u2009";

/**
 * Le texte où CHAQUE espace (ordinaire, insécable, fine insécable, partout)
 * prend tour à tour les sortes données. Vérifie que le résultat mêle bien au
 * moins deux sortes quand on en donne deux (sinon le test ne vérifierait rien).
 */
function mixAll(text: string, kinds: readonly string[]): string {
  let i = 0;
  const out = text.replace(ANY_SPACE, () => kinds[i++ % kinds.length]!);
  if (kinds.length >= 2) expect(new Set(out.match(ANY_SPACE) ?? []).size, out).toBeGreaterThanOrEqual(2);
  return out;
}

const MIXES = [
  ["insécable, ordinaire, fine insécable", [NBSP, " ", NNBSP]],
  ["fine insécable, insécable", [NNBSP, NBSP]],
  ["ordinaire, ordinaire, insécable", [" ", " ", NBSP]],
] as const;

describe("QA T142 — comparaison faite par la base", () => {
  let b: Bench;
  beforeEach(async () => {
    b = await createBench();
  }, 60_000);
  afterEach(async () => {
    await b?.close();
  }, 60_000);
  afterAll(closeSharedDatabase);

  const REF = `Écran « Caisse 50%_l’été »${NBSP}: introuvable ; vérifier C:\\Xibo\\x ? oui ! '); DROP TABLE alerts; --`;
  const CANDIDATES: [string, string][] = [
    ["identique", REF],
    ["tout ordinaire", REF.replace(ANY_SPACE, " ")],
    ["tout fine insécable", REF.replace(ANY_SPACE, NNBSP)],
    ["mêlé partout", mixAll(REF, [NBSP, " ", NNBSP])],
    ["mêlé autrement", mixAll(REF, [NNBSP, NBSP, " ", " "])],
    ["espace fine U+2009 avant « : »", REF.replace(`${NBSP}:`, `${THIN}:`)],
    ["tabulation au lieu d'une espace", REF.replace(" Caisse", "\tCaisse")],
    ["deux espaces au lieu d'une", REF.replace(" Caisse", "  Caisse")],
    ["espace en plus à la fin", `${REF} `],
    ["espace en moins avant « : »", REF.replace(`${NBSP}:`, ":")],
    ["% remplacé par _", REF.replace("%", "_")],
    ["_ remplacé par %", REF.replace("_", "%")],
    ["apostrophe droite au lieu de typographique", REF.replace("’", "'")],
    ["barre oblique inverse en moins", REF.replace("\\", "")],
    ["majuscule changée", REF.replace("Caisse", "caisse")],
    ["texte vide", ""],
    ["seulement des espaces", `${NBSP} ${NNBSP}`],
  ];

  it("chaque texte en base : la base répond exactement comme la règle sameText, signe par signe", async () => {
    const rows = await b.handle.db
      .insert(alerts)
      .values(CANDIDATES.map(([label, message]) => ({ type: QA_TYPE, message, details: { label } })))
      .returning({ id: alerts.id, message: alerts.message, details: alerts.details });
    // Le texte est bien arrivé en base tel quel (aucune espace changée à l'écriture).
    expect(rows.map((r) => r.message)).toEqual(CANDIDATES.map(([, m]) => m));
    const differs = await b.handle.db
      .select({ id: alerts.id })
      .from(alerts)
      .where(and(eq(alerts.type, QA_TYPE), differsFromText(alerts.message, REF)));
    const got = new Set(differs.map((r) => r.id));
    const verdicts = rows.map((r) => [r.details.label, got.has(r.id)]);
    expect(verdicts).toEqual(rows.map((r) => [r.details.label, !sameText(r.message, REF)]));
    // Et les verdicts attendus, écrits en clair : seules les sortes d'espace sont confondues.
    expect(Object.fromEntries(verdicts as [string, boolean][])).toEqual({
      identique: false,
      "tout ordinaire": false,
      "tout fine insécable": false,
      "mêlé partout": false,
      "mêlé autrement": false,
      "espace fine U+2009 avant « : »": true,
      "tabulation au lieu d'une espace": true,
      "deux espaces au lieu d'une": true,
      "espace en plus à la fin": true,
      "espace en moins avant « : »": true,
      "% remplacé par _": true,
      "_ remplacé par %": true,
      "apostrophe droite au lieu de typographique": true,
      "barre oblique inverse en moins": true,
      "majuscule changée": true,
      "texte vide": true,
      "seulement des espaces": true,
    });
    // La table existe toujours (le texte n'a jamais été collé dans la requête).
    expect((await b.handle.db.select({ n: sql<number>`count(*)::int` }).from(alerts).where(eq(alerts.type, QA_TYPE)))[0]!.n).toBe(
      CANDIDATES.length,
    );
  });

  it("le texte cherché en écriture mêlée : la base le normalise aussi (comparaison symétrique)", async () => {
    const [row] = await b.handle.db.insert(alerts).values({ type: QA_TYPE, message: REF.replace(ANY_SPACE, " ") }).returning();
    for (const [, kinds] of MIXES) {
      const wanted = mixAll(REF, kinds);
      const found = await b.handle.db
        .select({ id: alerts.id })
        .from(alerts)
        .where(and(eq(alerts.id, row!.id), differsFromText(alerts.message, wanted)));
      expect(found, wanted).toEqual([]);
    }
  });

  it("caractères multi-octets voisins (’ … – € emoji, accents combinants) : ni abîmés ni confondus", async () => {
    // ’ (E2 80 99), … (E2 80 A6), – (E2 80 93) partagent leurs deux premiers octets avec U+202F (E2 80 AF).
    const ref = `l’écran… « Café – 5 € 🍕 »${NBSP}: e\u0301te\u0301${NNBSP}?`;
    const [same, other] = await b.handle.db
      .insert(alerts)
      .values([
        { type: QA_TYPE, message: mixAll(ref, [" ", NNBSP, NBSP]) },
        { type: QA_TYPE, message: ref.replace("’", "'").replace(ANY_SPACE, " ") },
      ])
      .returning({ id: alerts.id });
    const differs = await b.handle.db
      .select({ id: alerts.id, normalized: sql<string>`translate(${alerts.message}, ${`${NBSP}${NNBSP}`}::text, '  ')` })
      .from(alerts)
      .where(and(eq(alerts.type, QA_TYPE), differsFromText(alerts.message, ref)));
    expect(differs.map((r) => r.id)).toEqual([other!.id]);
    // La forme normalisée garde chaque caractère voisin intact (même longueur, même texte hors espaces).
    expect(differs[0]!.normalized).toBe(ref.replace("’", "'").replace(ANY_SPACE, " "));
    expect(same).toBeDefined();
  });

  it("texte très long (plus de 20 000 caractères, centaines de signes mêlés) : reconnu ; un seul caractère changé au bout : différent", async () => {
    const long = Array.from({ length: 800 }, (_, i) => `étape ${i}${NBSP}: vérifiée${NBSP}; suite${NBSP}?`).join(" ");
    expect(long.length).toBeGreaterThan(20_000);
    const [row] = await b.handle.db.insert(alerts).values({ type: QA_TYPE, message: mixAll(long, [" ", NBSP, NNBSP, " "]) }).returning();
    const check = async (text: string) =>
      (await b.handle.db.select({ id: alerts.id }).from(alerts).where(and(eq(alerts.id, row!.id), differsFromText(alerts.message, text)))).length;
    expect(await check(long)).toBe(0);
    expect(await check(`${long.slice(0, -1)}!`)).toBe(1);
  });

  it("requête produite : translate(...) en SQL, textes en paramètres (rien de collé, aucun caractère invisible dans le SQL)", () => {
    const query = b.handle.db.select({ id: alerts.id }).from(alerts).where(differsFromText(alerts.message, REF)).toSQL();
    expect(query.sql).toMatch(/translate\("alerts"\."message", \$\d+::text, \$\d+::text\) <> \$\d+::text/);
    expect(query.sql).not.toContain("DROP TABLE");
    expect(query.sql).not.toMatch(/[\u00a0\u202f]/);
    expect(query.params).toEqual([`${NBSP}${NNBSP}`, "  ", REF.replace(/[\u00a0\u202f]/g, " ")]);
  });
});

describe("QA T142 — sauvegardes en retard (backup-check.ts)", () => {
  let b: Bench;
  let data: DataAccess;
  let sent: AlertMail[] = [];
  beforeEach(async () => {
    b = await createBench({ backupDir: "/sauvegardes-qa-t142" });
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
  const ofType = () => b.handle.db.select().from(alerts).where(eq(alerts.type, BACKUP_LATE_ALERT)).orderBy(alerts.createdAt, alerts.id);
  const changedLogs = (from: number) => b.logs.slice(from).filter((l) => l.message === CHANGED).length;
  async function store(id: string, set: Partial<typeof alerts.$inferInsert>): Promise<Date> {
    const notifiedAt = new Date(b.deps.now().getTime() - MIN);
    await b.handle.db.update(alerts).set({ notifiedAt, ...set }).where(eq(alerts.id, id));
    return notifiedAt;
  }
  const failing = (cause: string) => async (): Promise<BackupsSeen> => {
    throw new BackupError(cause);
  };

  /** Alerte ouverte (27 h sans sauvegarde), dossier illisible pour la cause donnée. */
  type Read = (folder: string, now: Date) => Promise<BackupsSeen>;
  async function openWith(read: Read, backupDir?: string) {
    let now = new Date();
    const deps = (): WorkerDeps => ({ ...b.deps, now: () => now, config: { ...b.deps.config, ...(backupDir && { backupDir }) } });
    const seen = async (): Promise<BackupsSeen> => ({ lastAt: now, future: 0, unreadable: 0, running: false });
    await checkBackups(deps(), seen);
    now = new Date(now.getTime() + 27 * 60 * MIN);
    await checkBackups(deps(), read);
    const [opened, ...others] = await ofType();
    expect(others).toEqual([]);
    const later = async (next: Read) => {
      now = new Date(now.getTime() + 15 * MIN);
      await checkBackups(deps(), next);
    };
    return { opened: opened!, later };
  }

  const MANY_SIGNS = "disque débranché : dossier absent ; réessai ? non ! montage : /mnt/sauv ; état ? inconnu !";

  it.each(MIXES)("cause à huit signes, ancien texte mêlé partout (%s) : ni réécrit, ni journal, ni e-mail, sur trois contrôles", async (_l, kinds) => {
    const { opened, later } = await openWith(failing(MANY_SIGNS));
    const old = mixAll(opened.message, kinds);
    expect(old).not.toBe(opened.message);
    const notifiedAt = await store(opened.id, { message: old });
    const logsBefore = b.logs.length;
    for (let i = 0; i < 3; i++) await later(failing(MANY_SIGNS));
    expect((await ofType()).map((a) => [a.id, a.message, a.resolved, a.notifiedAt])).toEqual([[opened.id, old, false, notifiedAt]]);
    expect(changedLogs(logsBefore)).toBe(0);
    expect(await notify()).toEqual({ sent: 0 });
    expect(sent).toEqual([]);
  });

  const SQL_CAUSE = `disque 100% plein ; dossier « sauv_2026 » : accès C:\\Sauvegardes\\x ? refusé ! '); DROP TABLE alerts; -- "fin"`;

  it("cause aux caractères spéciaux SQL (% _ ' \\ ; --) : texte mêlé gardé ; % devenu _ : vraie nouvelle cause, réécrite une fois, sans e-mail", async () => {
    const { opened, later } = await openWith(failing(SQL_CAUSE));
    expect(opened.message).toContain(SQL_CAUSE);
    const old = mixAll(opened.message, [NNBSP, " ", NBSP]);
    const notifiedAt = await store(opened.id, { message: old });
    let logsBefore = b.logs.length;
    await later(failing(SQL_CAUSE));
    expect((await ofType()).map((a) => [a.id, a.message])).toEqual([[opened.id, old]]);
    expect(changedLogs(logsBefore)).toBe(0);
    // Un seul caractère change, % → _ (joker de LIKE l'un comme l'autre) : ce n'est PAS le même texte.
    const other = SQL_CAUSE.replace("%", "_");
    logsBefore = b.logs.length;
    await later(failing(other));
    await later(failing(other));
    const [row, ...rest] = await ofType();
    expect(rest).toEqual([]);
    expect([row!.id, row!.resolved, row!.notifiedAt]).toEqual([opened.id, false, notifiedAt]);
    expect(row!.message).toContain(other);
    expect(row!.message).not.toContain("100%");
    expect(changedLogs(logsBefore)).toBe(1);
    expect(await notify()).toEqual({ sent: 0 });
    expect(sent).toEqual([]);
  });

  it("cause très longue (plus de 10 000 caractères, signes mêlés partout) : gardée ; dernier caractère changé : réécrite une fois", async () => {
    const cause = Array.from({ length: 400 }, (_, i) => `étape ${i} : vérifiée ; suite ?`).join(" ");
    const { opened, later } = await openWith(failing(cause));
    expect(opened.message.length).toBeGreaterThan(10_000);
    const old = mixAll(opened.message, [" ", NBSP, NNBSP]);
    const notifiedAt = await store(opened.id, { message: old });
    let logsBefore = b.logs.length;
    await later(failing(cause));
    expect((await ofType()).map((a) => [a.id, a.message, a.notifiedAt])).toEqual([[opened.id, old, notifiedAt]]);
    expect(changedLogs(logsBefore)).toBe(0);
    const other = `${cause.slice(0, -1)}!`;
    logsBefore = b.logs.length;
    await later(failing(other));
    const [row] = await ofType();
    expect(row!.message).toContain(other);
    expect(row!.notifiedAt).toEqual(notifiedAt);
    expect(changedLogs(logsBefore)).toBe(1);
    expect(await notify()).toEqual({ sent: 0 });
  });

  it("dossier BACKUP_DIR au nom à l'insécable et aux % _ ' (vraie lecture) : ancien texte tout ordinaire ou mêlé, jamais réécrit", async () => {
    const dir = path.join(os.tmpdir(), `qa-t142-absent${NBSP}: 50%_l'été ; x ?`);
    const real = readBackups;
    const { opened, later } = await openWith(real, dir);
    const [current] = await ofType();
    expect(current!.id).toBe(opened.id);
    expect(current!.message).toContain(dir);
    for (const kinds of [[" "], [NBSP, " ", NNBSP], [NNBSP]] as const) {
      const old = mixAll(current!.message, kinds);
      const notifiedAt = await store(opened.id, { message: old });
      const logsBefore = b.logs.length;
      await later(real);
      expect((await ofType()).map((a) => [a.id, a.message, a.notifiedAt])).toEqual([[opened.id, old, notifiedAt]]);
      expect(changedLogs(logsBefore)).toBe(0);
    }
    expect(await notify()).toEqual({ sent: 0 });
  });

  it("alerte déjà résolue (marquée traitée), texte différent : jamais réécrite, pas de deuxième alerte, pas d'e-mail", async () => {
    const { opened, later } = await openWith(failing(MANY_SIGNS));
    const resolvedAt = new Date(b.deps.now().getTime() - MIN);
    const old = `${mixAll(opened.message, [NBSP, " "])} (situation d'avant)`;
    const notifiedAt = await store(opened.id, { message: old, resolved: true, resolvedAt, handledByUserId: b.ids.admin });
    const logsBefore = b.logs.length;
    await later(failing("droits refusés sur le dossier"));
    await later(failing(MANY_SIGNS));
    expect((await ofType()).map((a) => [a.id, a.message, a.resolved, a.resolvedAt, a.notifiedAt])).toEqual([
      [opened.id, old, true, resolvedAt, notifiedAt],
    ]);
    expect(changedLogs(logsBefore)).toBe(0);
    expect(await notify()).toEqual({ sent: 0 });
    expect(sent).toEqual([]);
  });

  it("alerte ouverte d'un autre épisode de retard, texte différent : jamais réécrite (l'épisode compte toujours)", async () => {
    const { opened, later } = await openWith(failing(MANY_SIGNS));
    const otherEpisode = new Date(new Date(opened.episode!).getTime() - 60 * 60 * MIN).toISOString();
    const old = "Ancienne alerte d'un autre retard : texte d'avant ; à garder ?";
    const notifiedAt = await store(opened.id, { message: old, episode: otherEpisode });
    const logsBefore = b.logs.length;
    await later(failing("droits refusés sur le dossier"));
    expect((await ofType()).map((a) => [a.id, a.message, a.episode, a.notifiedAt])).toEqual([[opened.id, old, otherEpisode, notifiedAt]]);
    expect(changedLogs(logsBefore)).toBe(0);
    // Et l'état du service garde bien SON épisode (celui de l'alerte d'origine).
    const [state] = await b.handle.db.select().from(serviceState);
    expect(state!.backupLateSince!.toISOString()).toBe(opened.episode);
  });

  it("parcours : worker → page des alertes de l'équipe (ancien texte mêlé affiché tel quel), rien côté commerçants", async () => {
    const { opened, later } = await openWith(failing(MANY_SIGNS));
    const old = mixAll(opened.message, [NBSP, " ", NNBSP]);
    await store(opened.id, { message: old });
    await later(failing(MANY_SIGNS));
    const page = await loadAdminAlerts(b.ctx.admin, { data });
    expect(page.alerts.filter((a) => a.type === BACKUP_LATE_ALERT).map((a) => [a.id, a.message])).toEqual([[opened.id, old]]);
    expect(page.totalOpen).toBe(1);
    for (const ctx of [b.ctx.a, b.ctx.b]) {
      const view = await loadClientAlerts(ctx, b.deps.now(), { data, emailConfigured: true });
      expect(JSON.stringify(view)).not.toContain(opened.id);
      await expect(loadAdminAlerts(ctx, { data })).rejects.toThrow();
    }
  });
});

describe("QA T142 — écart avec Xibo (reconcile.ts)", () => {
  let b: Bench;
  let data: DataAccess;
  let sent: AlertMail[] = [];
  beforeEach(async () => {
    b = await createBench();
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
  const drifts = () =>
    b.handle.db.select().from(alerts).where(eq(alerts.type, RECONCILE_DRIFT_ALERT)).orderBy(alerts.createdAt, alerts.id);
  const snapshot = async (ids: string[]) =>
    (await b.handle.db.select().from(alerts).where(inArray(alerts.id, ids)).orderBy(alerts.id)).map((a) => [
      a.id,
      a.clientId,
      a.message,
      a.resolved,
      a.notifiedAt,
    ]);
  async function store(id: string, set: Partial<typeof alerts.$inferInsert>) {
    await b.handle.db
      .update(alerts)
      .set({ notifiedAt: new Date(b.deps.now().getTime() - MIN), ...set })
      .where(eq(alerts.id, id));
  }

  /** Écrans 1 (client A) et 2 (client B) au nom donné, préparés puis leurs layouts supprimés dans Xibo. */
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
    const open = (await drifts()).filter((a) => !a.resolved);
    const ofA = open.filter((a) => a.clientId === b.ids.A);
    const ofB = open.filter((a) => a.clientId === b.ids.B);
    expect(ofA.length).toBeGreaterThan(0);
    expect(ofB.length).toBe(ofA.length);
    return { ofA, ofB };
  }

  const SPECIAL_NAME = `Caisse 50%_l'été \\ n°1${NBSP}: entrée ; sortie ?`;

  it("nom d'écran à l'insécable et aux % _ ' \\ : texte mêlé partout gardé ; parcours jusqu'à la page des alertes ; rien chez les commerçants", async () => {
    const { ofA, ofB } = await twoDrifts(SPECIAL_NAME);
    for (const a of ofA) expect(a.message).toContain(SPECIAL_NAME);
    const storedA = ofA.map((a, i) => ({ id: a.id, message: mixAll(a.message, MIXES[i % MIXES.length]![1]) }));
    for (const s of storedA) await store(s.id, { message: s.message });
    const before = await snapshot([...ofA, ...ofB].map((a) => a.id));
    const logsBefore = b.logs.length;
    await reconcileScreens(b.deps);
    await reconcileScreens(b.deps);
    expect(await snapshot([...ofA, ...ofB].map((a) => a.id))).toEqual(before);
    expect((await drifts()).length).toBe(ofA.length + ofB.length);
    expect(b.logs.slice(logsBefore).filter((l) => l.level === "error")).toEqual([]);
    // Page des alertes de l'équipe : l'ancien texte, tel qu'il était en base.
    const page = await loadAdminAlerts(b.ctx.admin, { data });
    const shown = new Map(page.alerts.map((a) => [a.id, a.message]));
    for (const s of storedA) expect(shown.get(s.id)).toBe(s.message);
    expect(page.openByClient.get(b.ids.A)).toBe(ofA.length);
    // Côté commerçants : alerte réservée à l'équipe, invisible (ni A, ni B).
    for (const ctx of [b.ctx.a, b.ctx.b]) {
      const view = JSON.stringify(await loadClientAlerts(ctx, b.deps.now(), { data, emailConfigured: true }));
      for (const a of [...ofA, ...ofB]) expect(view).not.toContain(a.id);
    }
    expect(await notify()).toEqual({ sent: 0 });
    expect(sent).toEqual([]);
  }, 60_000);

  it("isolation : alerte passée à un autre client PENDANT la lecture de Xibo, texte différent : la vérification de l'écran de A ne la réécrit pas", async () => {
    const { ofA, ofB } = await twoDrifts("Caisse : entrée ?");
    const moved = ofA[0]!;
    const foreign = `Texte de B${NBSP}: situation d'avant ; à garder ?`;
    const others = ofA.slice(1).map((a) => ({ id: a.id, message: mixAll(a.message, [NBSP, " "]) }));
    for (const o of others) await store(o.id, { message: o.message });
    // Xibo lent sur la première requête : le temps, pour la base, de rattacher l'alerte à B (même cible).
    b.mock.control({ type: "http", path: "/api/*", delayMs: 400, times: 1 });
    const run = reconcileScreens(b.deps, { screenIds: [b.ids.screen1] });
    await new Promise((resolve) => setTimeout(resolve, 150));
    await store(moved.id, { clientId: b.ids.B, message: foreign });
    const before = await snapshot([...ofA, ...ofB].map((a) => a.id));
    const result = await run;
    b.mock.clearFaults();
    expect(result.checked).toBe(1);
    expect(await snapshot([...ofA, ...ofB].map((a) => a.id))).toEqual(before);
    const [row] = await b.handle.db.select().from(alerts).where(eq(alerts.id, moved.id));
    expect([row!.clientId, row!.message, row!.resolved]).toEqual([b.ids.B, foreign, false]);
    // A ne voit rien de l'alerte de B (garde centralisée).
    await expect(data.alerts.get(b.ctx.a, moved.id)).rejects.toThrow();
  }, 60_000);

  it("alerte d'un écran repris par un autre client, texte différent : fermée comme avant, jamais réécrite", async () => {
    const { ofA } = await twoDrifts("Caisse : entrée ?");
    const moved = ofA[0]!;
    const foreign = `Texte de B${NBSP}: situation d'avant ; à garder ?`;
    await store(moved.id, { clientId: b.ids.B, message: foreign });
    await reconcileScreens(b.deps);
    const [row] = await b.handle.db.select().from(alerts).where(eq(alerts.id, moved.id));
    expect([row!.clientId, row!.message, row!.resolved]).toEqual([b.ids.B, foreign, true]);
  }, 60_000);

  it("Xibo en panne (500) : aucune réécriture ; Xibo revenu : la vraie nouvelle cause est réécrite chez A seulement, sans e-mail", async () => {
    const { ofA, ofB } = await twoDrifts("Caisse : entrée ?");
    const outdated = ofA.map((a) => ({ id: a.id, message: `${mixAll(a.message, [" ", NBSP])} (situation d'avant)` }));
    for (const o of outdated) await store(o.id, { message: o.message });
    const keptB = ofB.map((a) => ({ id: a.id, message: mixAll(a.message, [NNBSP, " "]) }));
    for (const k of keptB) await store(k.id, { message: k.message });
    const before = await snapshot([...ofA, ...ofB].map((a) => a.id));
    b.mock.control({ type: "http", path: "/api/*", status: 500, times: 1000 });
    await reconcileScreens(b.deps);
    b.mock.clearFaults();
    expect(await snapshot([...ofA, ...ofB].map((a) => a.id))).toEqual(before);
    await reconcileScreens(b.deps);
    const after = await drifts();
    const byId = new Map(after.map((a) => [a.id, a]));
    for (const a of ofA) {
      const row = byId.get(a.id)!;
      expect([row.message, row.resolved, row.clientId]).toEqual([a.message, false, b.ids.A]);
    }
    for (const k of keptB) expect(byId.get(k.id)!.message).toBe(k.message);
    expect(after.length).toBe(ofA.length + ofB.length);
    expect(await notify()).toEqual({ sent: 0 });
    expect(sent).toEqual([]);
  }, 60_000);
});
