// T102a : textes français des tâches du worker (runner, publication,
// préparation d'écran, garde d'écran, capture, médias Xibo, réconciliation)
// écrits avec l'espace insécable avant « ; : ? ! », comme T100b. Les textes
// déjà en base (espace ordinaire) restent reconnus ; une alerte déjà ouverte
// avec l'ancien texte ne renvoie pas d'e-mail ; le commerçant voit la même
// chose qu'avant.
import { readFileSync } from "node:fs";
import path from "node:path";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { normalizeSpaces } from "@/i18n/spaces";
import { readAlertEmailConfig } from "@/server/alerts/email-config";
import { JOB_FAILED_ALERT } from "@/server/alerts/types";
import { createDataAccess, type DataAccess } from "@/server/auth";
import { alerts, jobs } from "@/server/db/schema";
import { clientMessageForJob, UPLOAD_FAILED_GENERIC } from "@/server/media/library";
import { publicationState } from "@/server/publish/state";
import { NBSP, spaceVariants } from "@/test-utils/espaces";
import { openJobFailedAlert } from "./alerts";
import { createAlertNotifier } from "./notify";
import { DISPLAY_GONE, EVENTS_WITHOUT_GROUPS, PREPARATION_BLOCKED, PREPARE_SCREEN_ALERT, SUSPEND_BLOCKED } from "./jobs/prepare-screen";
import {
  PUBLISH_DOWNLOADING,
  PUBLISH_OFFLINE,
  PUBLISH_PREPARING_VIDEO,
  PUBLISH_REQUESTED_AGAIN,
} from "./jobs/publish";
import { INTERNAL_ERROR_FINAL, INTERNAL_ERROR_RETRY, INTERRUPTED_TOO_OFTEN } from "./jobs/runner";
import { raiseAdminAlert } from "./jobs/screen-guard";
import { closeSharedDatabase, createBench, type Bench } from "./test-utils";

describe("textes exacts (espace insécable écrite \\u00a0)", () => {
  it("messages des tâches exportés", () => {
    expect(INTERRUPTED_TOO_OFTEN).toBe(`La tâche a été interrompue plusieurs fois${NBSP}; vérifier dans Xibo avant de la relancer.`);
    expect(INTERNAL_ERROR_RETRY).toBe(`Erreur interne${NBSP}; nouvel essai prévu.`);
    expect(INTERNAL_ERROR_FINAL).toBe(`Erreur interne${NBSP}: l'équipe Tevee a été alertée.`);
    expect(PUBLISH_OFFLINE).toBe(`L'écran est hors ligne${NBSP}: la publication reprendra toute seule dès qu'il se reconnecte.`);
    expect(PUBLISH_DOWNLOADING).toBe(`L'écran télécharge le contenu${NBSP}: la publication continue.`);
    expect(PUBLISH_PREPARING_VIDEO).toBe(`La vidéo de l'écran est en préparation${NBSP}: la publication continue.`);
    expect(PUBLISH_REQUESTED_AGAIN).toBe(`Nouvelle publication demandée${NBSP}: reprise avec le contenu le plus récent.`);
    expect(PREPARATION_BLOCKED).toBe(`Préparation de l'écran bloquée${NBSP}: l'équipe Tevee doit intervenir.`);
    expect(EVENTS_WITHOUT_GROUPS).toBe(`Réponse Xibo sans groupes d'écrans${NBSP}: nettoyage impossible, vérifier à la main.`);
    expect(DISPLAY_GONE).toBe(`L'écran n'existe plus dans Xibo${NBSP}: préparation impossible.`);
    expect(SUSPEND_BLOCKED).toBe(`Arrêt de la diffusion de l'écran bloqué${NBSP}: l'équipe Tevee doit intervenir.`);
  });

  // Morceaux de texte (hors `${…}`) des chaînes du source, commentaires exclus.
  // Une chaîne non fermée (guillemet isolé, par exemple dans une expression
  // régulière) fait échouer clairement le balayage au lieu de boucler sans fin.
  function literalParts(source: string, file = "source"): string[] {
    const parts: string[] = [];
    const unclosed = (at: number): never => {
      throw new Error(`chaîne non fermée dans ${file} (position ${at})`);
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

  const FILES = [
    "runner.ts",
    "publish.ts",
    "prepare-screen.ts",
    "screen-guard.ts",
    "handlers.ts",
    "schedule-check.ts",
    "screenshot.ts",
    "media-ready.ts",
    "reconcile.ts",
  ];

  it.each(FILES)("%s : aucune espace ordinaire ni fine avant « ; : ? ! » dans les textes, insécable écrite \\u00a0", (file) => {
    const source = readFileSync(path.join(import.meta.dirname, "jobs", file), "utf8");
    // Jamais de caractère invisible brut dans le source : la forme échappée seulement.
    expect(source).not.toMatch(/[\u00a0\u202f\u200b]/);
    const parts = literalParts(source, file);
    expect(parts.length).toBeGreaterThan(5);
    expect(parts.filter((p) => /[ \u202f](?=[;:?!])|\\u202f(?=[;:?!])/.test(p))).toEqual([]);
  });

  it("le balayage voit bien un texte écrit avec l'espace ordinaire (et ignore code et commentaires)", () => {
    const parts = literalParts(
      'const a = x ? "oui" : "non"; // commentaire : rien\nconst b = `Tâche ${id} : ${y ? "a : b" : "c"}`; /* bloc ; */',
    );
    expect(parts).toEqual(["oui", "non", "Tâche ", " : ", "a : b", "c", ""]);
  });

  it("les 9 fichiers du ticket sont tous balayés (liste inchangée)", () => {
    expect(FILES).toHaveLength(9);
    expect(new Set(FILES).size).toBe(9);
  });

  it("chaîne non fermée (guillemet isolé, gabarit ou ${…} ouverts) : échec clair (fichier, position) en moins d'une seconde, jamais de boucle sans fin", () => {
    const started = performance.now();
    expect(() => literalParts('const a = "texte : sans fin;', "faux.ts")).toThrow("chaîne non fermée dans faux.ts (position 10)");
    expect(() => literalParts("const r = /it's/;", "regex.ts")).toThrow("chaîne non fermée dans regex.ts (position 13)");
    expect(() => literalParts("const t = `Tâche : sans fin", "gabarit.ts")).toThrow("chaîne non fermée dans gabarit.ts (position 10)");
    expect(() => literalParts("const b = `Tâche : ${id", "gabarit.ts")).toThrow(/^chaîne non fermée dans gabarit\.ts \(position \d+\)$/);
    expect(() => literalParts('const c = "fin\\')).toThrow("chaîne non fermée dans source (position 10)");
    expect(performance.now() - started).toBeLessThan(1000);
  }, 1000);
});

describe("anciens textes déjà en base : même message pour le commerçant", () => {
  const job = (error: string) => ({
    id: "tache-t102a",
    status: "pending" as const,
    steps: [],
    createdAt: new Date("2026-10-25T00:30:00Z"),
    finishedAt: null,
    startedAt: new Date("2026-10-25T00:30:00Z"),
    error,
  });

  it("publication relancée après une erreur interne : « en cours », avec l'un ou l'autre texte", () => {
    const states = spaceVariants(INTERNAL_ERROR_RETRY).all.map((error) => publicationState(job(error)));
    for (const state of states) expect(state).toEqual(states[1]);
    expect(states[0]!.messageRef).toEqual({ key: "publication.inProgress" });
  });

  it("publication en échec sur une erreur interne : même message, sans le texte de la tâche", () => {
    for (const error of [...spaceVariants(INTERNAL_ERROR_FINAL).all, ...spaceVariants(INTERRUPTED_TOO_OFTEN).all]) {
      const state = publicationState({ ...job(error), status: "failed", finishedAt: new Date("2026-10-25T01:30:00Z") });
      expect(state.messageRef, JSON.stringify(error)).toEqual({ key: "publication.failedNoEmail.sent" });
      expect(normalizeSpaces(state.message)).not.toContain("Erreur interne");
    }
  });

  it("envoi de média en échec : message générique avec l'un ou l'autre texte", () => {
    for (const error of [...spaceVariants(INTERNAL_ERROR_FINAL).all, ...spaceVariants(INTERRUPTED_TOO_OFTEN).all]) {
      expect(clientMessageForJob({ type: "upload_media", error }), JSON.stringify(error)).toBe(UPLOAD_FAILED_GENERIC);
    }
  });
});

describe("alerte déjà ouverte avec l'ancien texte (espace ordinaire)", () => {
  let b: Bench;
  let data: DataAccess;
  beforeEach(async () => {
    b = await createBench();
    data = createDataAccess(b.handle.db);
  });
  afterEach(() => b.close());
  afterAll(closeSharedDatabase);

  const MIN = 60_000;
  let sent = 0;
  const notifier = () =>
    createAlertNotifier({
      config: readAlertEmailConfig({
        ALERT_SMTP_URL: "smtp://127.0.0.1:2525",
        ALERT_EMAIL_TO: "equipe@example.com",
        ALERT_EMAIL_FROM: "tevee@example.com",
      }),
      mailer: {
        send: async () => {
          sent += 1;
        },
      },
    });
  async function failedJob(clientId: string | null, type: "publish" | "prepare_screen" = "publish") {
    const [row] = await b.handle.db
      .insert(jobs)
      .values({ clientId, type, status: "failed", payload: { screenId: b.ids.screen1 }, error: INTERNAL_ERROR_FINAL, createdAt: b.deps.now() })
      .returning();
    return row!;
  }

  it("tâche en échec : même tâche de nouveau en échec → aucune nouvelle alerte, texte inchangé, aucun e-mail", async () => {
    sent = 0;
    const row = await failedJob(b.ids.A);
    const oldText = `[tâche ${row.id}] Tâche « Publication » en échec sur une erreur interne de l'application : Erreur interne : l'équipe Tevee a été alertée.`;
    const notifiedAt = new Date(b.deps.now().getTime() - MIN);
    await b.handle.db.insert(alerts).values({
      clientId: b.ids.A,
      type: JOB_FAILED_ALERT,
      level: "critical",
      targetType: "job",
      targetId: row.id,
      details: { jobId: row.id, jobType: "publish", internal: true },
      message: oldText,
      notifiedAt,
      createdAt: notifiedAt,
    });
    await openJobFailedAlert(b.deps, row, INTERNAL_ERROR_FINAL, { internal: true });
    const open = await b.handle.db.select().from(alerts).where(eq(alerts.targetId, row.id));
    expect(open).toHaveLength(1);
    expect(open[0]!.message).toBe(oldText);
    expect(open[0]!.resolved).toBe(false);
    expect(open[0]!.notifiedAt).toEqual(notifiedAt);
    expect(await notifier().run(b.deps)).toEqual({ sent: 0 });
    expect(sent).toBe(0);
    // Chez le bon client seulement : « prévenue » pour A, rien pour B.
    expect(await data.alerts.jobAlertEmailed(b.ctx.a, row.id)).toBe(true);
    expect(await data.alerts.jobAlertEmailed(b.ctx.b, row.id)).toBe(false);

    // Témoin : une autre tâche sans alerte en ouvre une, et l'e-mail part (texte actuel, insécable).
    const other = await failedJob(b.ids.A);
    await openJobFailedAlert(b.deps, other, INTERNAL_ERROR_FINAL, { internal: true });
    const [fresh] = await b.handle.db.select().from(alerts).where(eq(alerts.targetId, other.id));
    expect(fresh!.message.endsWith(`: ${INTERNAL_ERROR_FINAL}`)).toBe(true);
    expect(await notifier().run(b.deps)).toEqual({ sent: 1 });
    expect(sent).toBe(1);
    expect(await b.handle.db.select().from(alerts)).toHaveLength(2);
  });

  it("alerte de l'équipe Tevee (préparation bloquée) : rejouée avec le nouveau texte → pas de seconde alerte, texte inchangé", async () => {
    const row = await failedJob(null, "prepare_screen");
    const detail = (space: string) => `Écran « Vitrine » (écran Xibo n° 1)${space}: ${EVENTS_WITHOUT_GROUPS.replace(NBSP, space)}`;
    const oldText = `[tâche ${row.id}] ${detail(" ")}`;
    await b.handle.db.insert(alerts).values({ clientId: null, type: PREPARE_SCREEN_ALERT, level: "critical", message: oldText });
    const run = { job: row, deps: b.deps };
    await raiseAdminAlert(run, PREPARE_SCREEN_ALERT, detail(NBSP));
    const all = await b.handle.db.select().from(alerts).where(eq(alerts.type, PREPARE_SCREEN_ALERT));
    expect(all.map((a) => a.message)).toEqual([oldText]);
    // Une autre tâche : nouvelle alerte, au texte actuel.
    const other = await failedJob(null, "prepare_screen");
    await raiseAdminAlert({ job: other, deps: b.deps }, PREPARE_SCREEN_ALERT, detail(NBSP));
    const after = await b.handle.db.select().from(alerts).where(eq(alerts.type, PREPARE_SCREEN_ALERT));
    expect(after.map((a) => a.message).sort()).toEqual([oldText, `[tâche ${other.id}] ${detail(NBSP)}`].sort());
  });
});
