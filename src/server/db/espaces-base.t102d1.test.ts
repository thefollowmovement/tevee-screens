// T102d1 : textes français de la base (src/server/db) et des scripts
// d'exploitation (npm run backup, restore, db:migrate, db:seed) écrits avec
// l'espace insécable avant « ; : ? ! », comme T100b et T102a à T102c2. Ces
// textes ne sont vus que par l'équipe Tevee (journal, terminal, /admin, alerte
// « sauvegardes en retard »). Une alerte déjà ouverte avec l'ancien texte
// (espace ordinaire) n'est ni réécrite ni renvoyée par e-mail.
import { readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { readAlertEmailConfig } from "@/server/alerts/email-config";
import { BACKUP_LATE_ALERT } from "@/server/alerts/types";
import { loadAdminAlerts } from "@/server/alerts/view";
import { createDataAccess, type DataAccess } from "@/server/auth";
import { NBSP, spaceVariants } from "@/test-utils/espaces";
import { checkBackups } from "@/worker/backup-check";
import { checkPostgresDatabase } from "@/worker/database-check";
import type { Logger, WorkerDeps } from "@/worker/deps";
import { createAlertNotifier, type AlertMail } from "@/worker/notify";
import { closeSharedDatabase, createBench, type Bench } from "@/worker/test-utils";
import { describeBackupError } from "./backup/common";
import { readBackups, type BackupsSeen } from "./backup/latest";
import { databaseProblemMessage, databaseProblems } from "./compatibility";
import { checkDatabaseUrl, checkPersistentDatabaseUrl } from "./database-url";
import { compatibilityLogLines, describeDatabaseError, NEWER_DATABASE_MESSAGE } from "./migration-state";
import { alerts } from "./schema";

const ROOT = path.resolve(import.meta.dirname, "../../..");

/**
 * Fichiers du ticket, avec le nombre minimal de morceaux de texte lus (le
 * balayage voit bien le fichier). `errors-without-data.ts` n'y est pas : il est
 * passé à l'insécable avec src/server/auth (T102d2, voir le test plus bas et
 * src/server/auth/espaces-comptes.t102d2.test.ts).
 */
const FILES: [string, number][] = [
  ["src/server/db/backup/backup.ts", 60],
  ["src/server/db/backup/common.ts", 150],
  ["src/server/db/backup/latest.ts", 8],
  ["src/server/db/backup/restore.ts", 60],
  ["src/server/db/compatibility.ts", 60],
  ["src/server/db/database-url.ts", 50],
  ["src/server/db/migrate-database.ts", 20],
  ["src/server/db/migration-state.ts", 60],
  ["src/server/db/seed.ts", 60],
  ["src/server/db/schema.ts", 400],
  ["scripts/backup.ts", 35],
  ["scripts/restore.ts", 30],
  ["scripts/db-migrate.ts", 12],
  ["scripts/seed.ts", 5],
];

/**
 * Exceptions justifiées : morceaux qui gardent leurs espaces ordinaires.
 * - SQL (common.ts) : opérateur PostgreSQL `!~`, pas du français.
 * - migration-state.ts : « (@ : / # % ?) » est la liste des caractères à
 *   éviter dans le mot de passe, pas une ponctuation : chaque caractère reste
 *   entouré d'espaces ordinaires (deux phrases la citent).
 */
const EXCEPTIONS: Record<string, string[]> = {
  "src/server/db/backup/common.ts": ["n.nspname !~"],
  "src/server/db/migration-state.ts": ["(@ : / # % ?)"],
};

/**
 * Morceaux de texte (hors `${…}`) des chaînes du source, commentaires et
 * expressions régulières exclus (comme T102a à T102c2 ; restore.ts contient
 * une expression régulière avec une apostrophe). Une chaîne qui n'est pas
 * fermée fait échouer clairement le balayage.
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
      // Expression régulière : « / » après un signe qui ne peut pas finir une valeur.
      if (c === "/" && /(^|[(,=:[!&|?{};])\s*$/.test(source.slice(Math.max(0, i - 40), i))) {
        let j = i + 1;
        let inClass = false;
        while (j < source.length && source[j] !== "\n") {
          if (source[j] === "\\") {
            j += 2;
            continue;
          }
          if (source[j] === "[") inClass = true;
          else if (source[j] === "]") inClass = false;
          else if (source[j] === "/" && !inClass) break;
          j += 1;
        }
        i = j + 1;
        continue;
      }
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

const read = (file: string) => readFileSync(path.join(ROOT, file), "utf8");
const BAD_SPACE = /[ \u202f](?=[;:?!])|\\u202f(?=[;:?!])/;

describe("sources du périmètre : insécable écrite \\u00a0 avant « ; : ? ! »", () => {
  it("le balayage lit les chaînes, ignore commentaires et expressions régulières", () => {
    expect(literalParts("const a = /[\\\\']/g; // « x : y »\nconst b = `v ${f('c : d')} e`;")).toEqual(["v ", "c : d", " e"]);
  });

  it.each(FILES)("%s : aucune espace ordinaire ni fine avant « ; : ? ! » dans les textes", (file, minParts) => {
    const source = read(file);
    // Jamais de caractère invisible brut dans le source : la forme échappée seulement.
    expect(source).not.toMatch(/[\u00a0\u202f\u200b]/);
    const parts = literalParts(source);
    expect(parts.length).toBeGreaterThan(minParts);
    const kept = EXCEPTIONS[file] ?? [];
    const bad = parts.map((p) => kept.reduce((text, exception) => text.split(exception).join(""), p)).filter((p) => BAD_SPACE.test(p));
    expect(bad).toEqual([]);
  });

  it("chaque exception existe encore (sinon la retirer de la liste)", () => {
    for (const [file, kept] of Object.entries(EXCEPTIONS)) {
      for (const exception of kept) expect(literalParts(read(file)).some((p) => p.includes(exception)), `${file} : ${exception}`).toBe(true);
    }
  });

  it("les textes changés sont bien écrits avec \\u00a0 (pas un fichier vidé)", () => {
    expect(read("scripts/backup.ts")).toContain(String.raw`Attention\u00a0: ${"$"}{missingMedia} média`);
    expect(read("scripts/restore.ts")).toContain(String.raw`À faire maintenant, avant de démarrer\u00a0: npm run db:migrate`);
    expect(read("scripts/db-migrate.ts")).toContain(String.raw`console.error("Échec\u00a0:", `);
    expect(read("src/server/db/backup/restore.ts")).toContain(String.raw`commande interrompue\u00a0: la base est restée vide`);
    expect(read("src/server/db/compatibility.ts")).toContain(String.raw`(${"$"}{NEW_DB_HINT}\u00a0; ${"$"}{FR_LOCALE_HINT})`);
  });

  it("errors-without-data.ts : « … impossible\\u00a0: CODE. », passé avec src/server/auth en une fois (T102d2)", () => {
    // Le même texte « <action> impossible : <code> » est écrit par
    // src/server/auth (safeFailure, utilisé par actionFailure), et des tests
    // de pages le reconnaissent avec une seule expression pour les deux : il a
    // changé avec eux, en une fois (T102d2).
    expect(read("src/server/db/errors-without-data.ts")).toContain("failure.message = `${start}\\u00a0: ${code ?? safeErrorLabel(failure)}.`;");
  });
});

describe("messages principaux au texte exact", () => {
  it("compatibilité de la base : une seule sorte d'espace, l'insécable", () => {
    expect(databaseProblemMessage({ kind: "version", version: "12" })).toBe(
      `PostgreSQL 12${NBSP}: la recherche de la médiathèque ne marchera pas, passez à PostgreSQL 13 ou plus.`,
    );
    expect(databaseProblemMessage({ kind: "version", version: null })).toBe(
      `version de PostgreSQL illisible${NBSP}: vérifiez qu'il s'agit de PostgreSQL 13 ou plus (« SHOW server_version; »), sinon la recherche de la médiathèque ne marchera pas.`,
    );
    expect(databaseProblemMessage({ kind: "uppercase", setting: "C" })).toBe(
      `base avec LC_CTYPE « C »${NBSP}: la recherche de la médiathèque ne reconnaît pas les majuscules accentuées (« CRÈME » ne trouve pas « Crème »). ` +
        "Créez une base avec « createdb --template=template0 --encoding=UTF8 --lc-ctype=C.UTF-8 <nom_de_la_nouvelle_base> » " +
        `(remplacez <nom_de_la_nouvelle_base> par le nom de la base à créer${NBSP}; fr_FR.UTF-8 convient aussi à la place de C.UTF-8, si le serveur la connaît), ` +
        "puis restaurez-y une sauvegarde (guide d'installation, « Revenir en arrière »).",
    );
    const error = Object.assign(new Error("panne"), { code: "ECONNREFUSED" });
    expect(compatibilityLogLines({ ok: false, error })).toEqual([
      `impossible de vérifier que la base convient à la recherche de la médiathèque${NBSP}: la base de données ne répond pas (code ECONNREFUSED). ` +
        "Vérifiez que PostgreSQL est démarré et que l'hôte et le port de DATABASE_URL sont justes.",
    ]);
  });

  it("base plus récente, adresse mal écrite : insécable, sauf dans la liste de caractères « (@ : / # % ?) »", () => {
    expect(NEWER_DATABASE_MESSAGE).toBe(
      `La base de données est plus récente que cette version de l'application (retour à une ancienne version${NBSP}?). ` +
        `Certaines pages peuvent mal fonctionner${NBSP}: réinstallez la version récente, ou restaurez la sauvegarde faite avant la mise à jour.`,
    );
    expect(describeDatabaseError(new URIError("x"))).toBe(
      `DATABASE_URL est mal écrite. Un mot de passe avec des caractères spéciaux (@ : / # % ?) la rend illisible${NBSP}: utilisez seulement des lettres et des chiffres.`,
    );
  });

  it("adresse de la base refusée : texte exact", () => {
    expect(() => checkDatabaseUrl("mysql://x", "development")).toThrow(/^DATABASE_URL n'est pas une adresse de base acceptée/);
    let message = "";
    try {
      checkDatabaseUrl("mysql://x", "development");
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).toMatch(
      new RegExp(`${NBSP}: elle doit commencer par postgres://, postgresql:// ou pglite: \\(en minuscules${NBSP}; par exemple pglite:\\./\\.pglite/dev en local\\)\\.$`),
    );
    expect(() => checkPersistentDatabaseUrl("", "development")).toThrow(
      `DATABASE_URL manquant${NBSP}: aucune base n'est indiquée. Dans le fichier .env.local, réglez DATABASE_URL sur l'adresse de la base PostgreSQL ` +
        "(postgres://utilisateur:motdepasse@hote:5432/base), ou en local sur un dossier (pglite:./.pglite/dev).",
    );
  });

  it("sauvegardes : textes exacts (dossier lu par le worker, disque plein)", async () => {
    await expect(readBackups("sauvegardes", new Date())).rejects.toThrow(
      `BACKUP_DIR doit être un chemin complet, qui commence par « / »${NBSP}: sauvegardes`,
    );
    const parent = await mkdtemp(path.join(os.tmpdir(), "t102d1-"));
    try {
      const missing = path.join(parent, "absent");
      await expect(readBackups(missing, new Date())).rejects.toThrow(`ce dossier n'existe pas${NBSP}: ${missing}`);
    } finally {
      await rm(parent, { recursive: true, force: true });
    }
    expect(describeBackupError(Object.assign(new Error("x"), { code: "ENOSPC" }))).toBe(
      "il n'y a plus assez de place sur le disque. Supprimez de gros fichiers inutiles ou agrandissez le disque, puis recommencez. " +
        `Supprimer d'anciennes sauvegardes libère souvent peu de place${NBSP}: elles partagent leurs fichiers inchangés.`,
    );
    expect(describeBackupError(Object.assign(new Error("x"), { code: "EROFS", path: "/srv/tevee" }))).toBe(
      `le disque est en lecture seule${NBSP}: /srv/tevee.`,
    );
  });

  it("journal du worker : « Attention\\u00a0: » suivi d'un texte de la base n'a plus qu'une sorte d'espace", async () => {
    const lines: string[] = [];
    const logger: Logger = { info: (m) => void lines.push(m), warn: (m) => void lines.push(m), error: (m) => void lines.push(m) };
    const error = Object.assign(new Error("panne"), { code: "ECONNRESET" });
    for (const compatibility of [
      { ok: true as const, problems: databaseProblems({ version: "120000", encoding: "SQL_ASCII", ctype: "C" }) },
      { ok: false as const, error },
    ]) {
      expect(await checkPostgresDatabase("postgres://u:p@localhost:5432/tevee", logger, async () => ({ status: "newer", compatibility }))).toBeNull();
    }
    expect(lines).toHaveLength(6);
    expect(lines[0]).toBe(NEWER_DATABASE_MESSAGE);
    expect(lines[1]).toBe(`Attention${NBSP}: PostgreSQL 12${NBSP}: la recherche de la médiathèque ne marchera pas, passez à PostgreSQL 13 ou plus.`);
    expect(lines[5]).toMatch(new RegExp(`^Attention${NBSP}: impossible de vérifier que la base convient à la recherche de la médiathèque${NBSP}: la base de données ne répond pas`));
    for (const line of lines) {
      expect(line).toMatch(/\u00a0[:;?!]/);
      expect(line).not.toMatch(/[ \u202f][;:?!]/);
    }
  });
});

describe("alerte « sauvegardes en retard » déjà ouverte avec l'ancien texte du dossier illisible", () => {
  const MIN = 60_000;
  // Dossier absolu qui n'existe pas : la vraie lecture (latest.ts) répond « ce dossier n'existe pas : … ».
  const DIR = "/sauvegardes-t102d1-absent";
  let b: Bench;
  let data: DataAccess;
  let sent: AlertMail[] = [];
  beforeEach(async () => {
    b = await createBench({ backupDir: DIR });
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
  const ofType = () => b.handle.db.select().from(alerts).where(eq(alerts.type, BACKUP_LATE_ALERT));

  it("texte nouveau à l'ouverture ; ancien texte gardé, pas réécrit, pas d'e-mail", async () => {
    let now = new Date();
    // Un seul objet : le worker retient par lui la dernière erreur notée au journal.
    const worker: WorkerDeps = { ...b.deps, now: () => now };
    const deps = () => worker;
    const seen = (lastAt: Date) => async (): Promise<BackupsSeen> => ({ lastAt, future: 0, unreadable: 0, running: false });
    await checkBackups(deps(), seen(now));
    now = new Date(now.getTime() + 27 * 60 * MIN);
    await checkBackups(deps(), readBackups);
    const [opened, ...others] = await ofType();
    expect(others).toEqual([]);
    expect(opened!.message).toContain(`Le dossier des sauvegardes (BACKUP_DIR) ne peut pas être lu${NBSP}: ce dossier n'existe pas${NBSP}: ${DIR}.`);
    expect(opened!.message).not.toMatch(/[ \u202f][;:?!]/);

    // Comme en base avant T102c2/T102d1 : espace ordinaire partout, e-mail déjà envoyé.
    const old = spaceVariants(opened!.message).ordinary;
    const notifiedAt = new Date(now.getTime() - MIN);
    await b.handle.db.update(alerts).set({ message: old, notifiedAt }).where(eq(alerts.id, opened!.id));
    const logsBefore = b.logs.length;
    now = new Date(now.getTime() + 15 * MIN);
    await checkBackups(deps(), readBackups);
    const after = await ofType();
    expect(after.map((a) => [a.id, a.message, a.resolved, a.notifiedAt])).toEqual([[opened!.id, old, false, notifiedAt]]);
    expect(b.logs.slice(logsBefore).map((l) => l.message)).toEqual([]);
    expect(await notifier().run(b.deps)).toEqual({ sent: 0 });
    expect(sent).toEqual([]);
    expect((await loadAdminAlerts(b.ctx.admin, { data })).alerts.map((a) => a.message)).toEqual([old]);
  });
});
