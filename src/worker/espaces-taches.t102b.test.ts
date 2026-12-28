// T102b : textes français des tâches du worker (campagnes, médias, version
// longue des vidéos, diffusion express, contenu plein écran) écrits avec
// l'espace insécable avant « ; : ? ! », comme T100b et T102a. Les textes déjà
// en base (espace ordinaire) donnent le même message au commerçant ; une
// alerte déjà ouverte avec l'ancien texte ne renvoie pas d'e-mail.
import { readFileSync } from "node:fs";
import path from "node:path";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { readAlertEmailConfig } from "@/server/alerts/email-config";
import { JOB_FAILED_ALERT, jobTypeLabel } from "@/server/alerts/types";
import { createDataAccess, type DataAccess } from "@/server/auth";
import { campaignSyncFailureMessage } from "@/server/campaigns/sync-messages";
import { alerts, jobs } from "@/server/db/schema";
import { expressSyncFailureMessage } from "@/server/express/rules";
import { clientMessageForJob, DELETE_FAILED_GENERIC, localizeMediaMessage, UPLOAD_FAILED_GENERIC } from "@/server/media/library";
import { NBSP, spaceVariants } from "@/test-utils/espaces";
import { JOB_HANDLERS } from "./jobs/handlers";
import { runNextJob } from "./jobs/runner";
import { createAlertNotifier } from "./notify";
import { closeSharedDatabase, createBench, type Bench } from "./test-utils";

/** Textes de refus écrits en base par le worker (tâche au contenu invalide). */
const MEDIA_JOB_INVALID = `Tâche invalide${NBSP}: média non précisé.`;
const CAMPAIGN_JOB_INVALID = `Mise à jour invalide${NBSP}: campagne non précisée.`;
const EXPRESS_JOB_INVALID = `Diffusion express invalide${NBSP}: diffusion non précisée.`;

// Morceaux de texte (hors `${…}`) des chaînes du source, commentaires exclus (comme T102a).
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

describe("sources du périmètre : insécable écrite \\u00a0 avant « ; : ? ! »", () => {
  // Nombre minimal de morceaux de texte lus : le balayage voit bien le fichier.
  const FILES: [string, number][] = [
    ["campaign.ts", 100],
    ["media.ts", 100],
    ["video-loop.ts", 50],
    ["express.ts", 100],
    ["fullscreen-content.ts", 30],
    ["client-active.ts", 0],
    ["published-list.ts", 5],
    ["queues.ts", 5],
  ];

  it.each(FILES)("%s : aucune espace ordinaire ni fine avant « ; : ? ! » dans les textes", (file, minParts) => {
    const source = readFileSync(path.join(import.meta.dirname, "jobs", file), "utf8");
    // Jamais de caractère invisible brut dans le source : la forme échappée seulement.
    expect(source).not.toMatch(/[\u00a0\u202f\u200b]/);
    const parts = literalParts(source, file);
    expect(parts.length).toBeGreaterThan(minParts);
    expect(parts.filter((p) => /[ \u202f](?=[;:?!])|\\u202f(?=[;:?!])/.test(p))).toEqual([]);
  });

  it("les textes changés par T102b sont bien écrits avec \\u00a0 (pas un fichier vidé)", () => {
    const read = (file: string) => readFileSync(path.join(import.meta.dirname, "jobs", file), "utf8");
    expect(read("media.ts")).toContain(String.raw`"Tâche invalide\u00a0: média non précisé."`);
    expect(read("campaign.ts")).toContain(String.raw`"Mise à jour invalide\u00a0: campagne non précisée."`);
    expect(read("express.ts")).toContain(String.raw`"Diffusion express invalide\u00a0: diffusion non précisée."`);
    expect(read("video-loop.ts")).toContain(String.raw`)\u00a0; fichier d'origine publié.`);
    expect(read("fullscreen-content.ts")).toContain(String.raw`\u00a0; ils ne sont pas retirés.`);
  });

  it("le balayage voit bien un texte écrit avec l'espace ordinaire (et ignore code et commentaires)", () => {
    const parts = literalParts(
      'const a = x ? "oui" : "non"; // commentaire : rien\nconst b = `Tâche ${id} : ${y ? "a : b" : "c"}`; /* bloc ; */',
    );
    expect(parts).toEqual(["oui", "non", "Tâche ", " : ", "a : b", "c", ""]);
  });

  it("les 8 fichiers du ticket sont tous balayés (liste inchangée)", () => {
    expect(FILES).toHaveLength(8);
    expect(new Set(FILES.map(([file]) => file)).size).toBe(8);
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
  const UPLOAD_ERRORS = [
    MEDIA_JOB_INVALID,
    `Média invalide${NBSP}: format inconnu.`,
    `Copie en double du média dans Xibo (12) non supprimée${NBSP}: nouvel essai prévu (Xibo ne répond pas).`,
  ];
  const DELETE_ERRORS = [
    `Xibo n'a pas supprimé le média${NBSP}: il est toujours dans la médiathèque des écrans (Xibo en erreur, code 503).`,
    `Xibo ne répond pas. On ne sait pas encore si Xibo a déjà supprimé le média${NBSP}: il reste « en cours de suppression ».`,
    `Ce média vient d'être ajouté à un écran, une campagne ou une diffusion${NBSP}: il n'a pas été supprimé de la base, mais il n'est plus dans la médiathèque des écrans. L'équipe Tevee doit vérifier.`,
  ];

  it.each(UPLOAD_ERRORS)("envoi de média en échec « %s » : message générique, quelle que soit l'espace", (text) => {
    for (const error of spaceVariants(text).all) {
      expect(clientMessageForJob({ type: "upload_media", error }), JSON.stringify(error)).toBe(UPLOAD_FAILED_GENERIC);
      expect(localizeMediaMessage("en", error)).toBe(localizeMediaMessage("en", UPLOAD_FAILED_GENERIC));
    }
  });

  it.each(DELETE_ERRORS)("suppression de média en échec « %s » : message générique, quelle que soit l'espace", (text) => {
    for (const error of spaceVariants(text).all) {
      expect(clientMessageForJob({ type: "delete_media", error }), JSON.stringify(error)).toBe(DELETE_FAILED_GENERIC);
      expect(localizeMediaMessage("en", error, "mediaError.deleteFailedGeneric")).toBe(
        localizeMediaMessage("en", DELETE_FAILED_GENERIC, "mediaError.deleteFailedGeneric"),
      );
    }
  });

  it("campagne et diffusion express refusées : message générique, en français et en anglais, quelle que soit l'espace", () => {
    for (const error of spaceVariants(CAMPAIGN_JOB_INVALID).all) {
      expect(campaignSyncFailureMessage(error)).toBe(campaignSyncFailureMessage(null));
      expect(campaignSyncFailureMessage(error, "en")).toBe(campaignSyncFailureMessage(null, "en"));
    }
    for (const error of spaceVariants(EXPRESS_JOB_INVALID).all) {
      expect(expressSyncFailureMessage(error)).toBe(expressSyncFailureMessage(null));
      expect(expressSyncFailureMessage(error, undefined, "en")).toBe(expressSyncFailureMessage(null, undefined, "en"));
    }
    // Le message générique ne contient jamais le texte de la tâche.
    expect(campaignSyncFailureMessage(CAMPAIGN_JOB_INVALID)).not.toContain("invalide");
    expect(expressSyncFailureMessage(EXPRESS_JOB_INVALID)).not.toContain("invalide");
  });
});

describe("le vrai worker écrit le nouveau texte ; alerte déjà ouverte avec l'ancien : aucun e-mail", () => {
  let b: Bench;
  let data: DataAccess;
  beforeEach(async () => {
    b = await createBench({ jobRetryBaseMs: 0 });
    data = createDataAccess(b.handle.db);
  }, 60_000);
  afterEach(async () => {
    await b?.close();
  }, 60_000);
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

  const CASES = [
    ["upload_media", MEDIA_JOB_INVALID],
    ["sync_campaign", CAMPAIGN_JOB_INVALID],
    ["sync_express", EXPRESS_JOB_INVALID],
  ] as const;

  async function pendingJob(type: (typeof CASES)[number][0]) {
    const [row] = await b.handle.db.insert(jobs).values({ clientId: b.ids.A, type, status: "pending", payload: {} }).returning();
    return row!;
  }
  const jobRow = async (id: string) => (await b.handle.db.select().from(jobs).where(eq(jobs.id, id)))[0]!;

  it.each(CASES)("%s au contenu invalide : refus au texte exact (insécable), alerte ouverte, e-mail envoyé", async (type, expected) => {
    sent = 0;
    const row = await pendingJob(type);
    expect(await runNextJob(b.deps, JOB_HANDLERS)).toBe(true);
    const done = await jobRow(row.id);
    expect(done.status).toBe("failed");
    expect(done.error).toBe(expected);
    const [alert] = await b.handle.db.select().from(alerts).where(eq(alerts.targetId, row.id));
    expect(alert!.type).toBe(JOB_FAILED_ALERT);
    expect(alert!.message).toBe(`[tâche ${row.id}] Tâche « ${jobTypeLabel(type)} » en échec${NBSP}: ${expected}`);
    expect(await notifier().run(b.deps)).toEqual({ sent: 1 });
    expect(sent).toBe(1);
  });

  it.each(CASES)("%s : alerte déjà ouverte avec l'ancien texte → tâche relancée en échec, une seule alerte, texte inchangé, aucun e-mail", async (type, expected) => {
    sent = 0;
    const row = await pendingJob(type);
    const oldText = `[tâche ${row.id}] Tâche « ${jobTypeLabel(type)} » en échec : ${spaceVariants(expected).ordinary}`;
    const notifiedAt = new Date(b.deps.now().getTime() - MIN);
    await b.handle.db.insert(alerts).values({
      clientId: b.ids.A,
      type: JOB_FAILED_ALERT,
      level: "warning",
      targetType: "job",
      targetId: row.id,
      details: { jobId: row.id, jobType: type },
      message: oldText,
      notifiedAt,
      createdAt: notifiedAt,
    });
    expect(await runNextJob(b.deps, JOB_HANDLERS)).toBe(true);
    expect((await jobRow(row.id)).error).toBe(expected);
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
    expect(await b.handle.db.select().from(alerts)).toHaveLength(1);
  });
});
