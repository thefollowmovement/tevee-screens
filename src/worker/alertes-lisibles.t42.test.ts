// T42 : alertes « tâche en échec » sans nom interne de tâche (page de l'équipe
// Tevee et e-mail), y compris celles enregistrées avant T42 avec l'ancien
// texte, dont le dédoublonnage et la fermeture ne dépendent pas du message.
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { ADMIN_DICTIONARIES } from "@/i18n/admin";
import { readAlertEmailConfig } from "@/server/alerts/email-config";
import { JOB_FAILED_ALERT, jobTypeLabel, teamAlertMessage } from "@/server/alerts/types";
import { loadAdminAlerts } from "@/server/alerts/view";
import { createDataAccess, type Job } from "@/server/auth";
import { alerts, JOB_TYPES, type JobType } from "@/server/db/schema";
import { findProgrammingJargon } from "@/test-utils/jargon";
import { openJobFailedAlert, resolveJobAlerts } from "./alerts";
import { createAlertNotifier, type AlertMail } from "./notify";
import { closeSharedDatabase, createBench, type Bench } from "./test-utils";

const INTERNAL_NAME = new RegExp(`\\b(?:${JOB_TYPES.join("|")})\\b`);
const TECHNICAL = "Xibo a répondu 500 sur POST /api/library (publish)";

let b: Bench;
beforeEach(async () => {
  b = await createBench();
});
afterEach(async () => {
  await b?.close();
});
afterAll(closeSharedDatabase);

const job = (type: JobType, id = `job-${type}`): Pick<Job, "id" | "type" | "clientId" | "payload"> => ({
  id,
  type,
  clientId: b.ids.A,
  payload: { screenId: b.ids.screen1 },
});
const former = (type: string, id: string) => `[tâche ${id}] Tâche « ${type} » en échec : ${TECHNICAL}`;

/** Alerte telle qu'enregistrée avant T42. */
async function insertFormer(type: JobType, id = `job-${type}`) {
  await b.handle.db.insert(alerts).values({
    clientId: b.ids.A,
    type: JOB_FAILED_ALERT,
    level: "warning",
    targetType: "job",
    targetId: id,
    details: { jobId: id, jobType: type, screenId: b.ids.screen1 },
    message: former(type, id),
  });
}

const adminPage = (locale: "fr" | "en" = "fr") =>
  loadAdminAlerts(b.ctx.admin, { data: createDataAccess(b.handle.db), locale, type: JOB_FAILED_ALERT });

async function sendMail(): Promise<AlertMail> {
  const sent: AlertMail[] = [];
  const config = readAlertEmailConfig({
    ALERT_SMTP_URL: "smtps://alertes%40example.com:mot-de-passe-factice@smtp.example.com:465",
    ALERT_EMAIL_TO: "equipe@example.com",
    ALERT_EMAIL_FROM: "tevee-screens@example.com",
  });
  const mailer = { send: async (mail: AlertMail) => void sent.push(mail) };
  expect((await createAlertNotifier({ config, mailer }).run(b.deps)).sent).toBeGreaterThan(0);
  return sent[0]!;
}

describe("T42 — nom de chaque type de tâche", () => {
  it("chaque type a un nom court, propre à lui, sans jargon, dans les deux langues", () => {
    for (const locale of Object.keys(ADMIN_DICTIONARIES) as (keyof typeof ADMIN_DICTIONARIES)[]) {
      const labels = JOB_TYPES.map((type) => jobTypeLabel(type, locale));
      expect(new Set([...labels, jobTypeLabel("autre", locale)]).size).toBe(JOB_TYPES.length + 1);
      for (const label of labels) {
        expect(label.length, label).toBeLessThanOrEqual(45);
        expect(label).not.toMatch(INTERNAL_NAME);
        expect(findProgrammingJargon(label), label).toBeNull();
      }
    }
    expect(jobTypeLabel("publish")).toBe("Publication d'un écran");
    expect(jobTypeLabel("publish", "en")).toBe("Publishing to a screen");
  });

  it("valeur inattendue dans les détails : « Type inconnu », jamais la valeur brute", () => {
    for (const type of ["toString", "unknown", "<b>x</b>", "", 42, null, undefined]) {
      expect(jobTypeLabel(type)).toBe("Type inconnu");
      expect(jobTypeLabel(type, "en")).toBe("Unknown type");
    }
  });
});

describe("T42 — alerte « tâche en échec »", () => {
  it.each(JOB_TYPES)("%s : ni la page de l'équipe Tevee ni l'e-mail ne montrent le nom interne ; détail technique intact", async (type) => {
    await openJobFailedAlert(b.deps, job(type), TECHNICAL, { internal: true });
    const rows = await b.handle.db.select().from(alerts).where(eq(alerts.type, JOB_FAILED_ALERT));
    if (type === "screenshot") {
      expect(rows).toEqual([]); // Une capture n'ouvre pas d'alerte (T12).
      return;
    }
    const message = `[tâche job-${type}] Tâche « ${jobTypeLabel(type)} » en échec sur une erreur interne de l'application\u00a0: ${TECHNICAL}`;
    expect(rows.map((r) => r.message)).toEqual([message]);
    for (const locale of ["fr", "en"] as const) {
      const [shown] = (await adminPage(locale)).alerts;
      expect(shown!.message).toBe(message);
      const target = shown!.target!.replace(`job-${type}`, "");
      expect(target).toContain(jobTypeLabel(type, locale));
      expect(`${shown!.typeLabel} ${target}`).not.toMatch(INTERNAL_NAME);
    }
    const mail = await sendMail();
    expect(mail.text).toContain(message);
    expect(mail.subject).not.toMatch(INTERNAL_NAME);
  });
});

describe("T42 — alertes enregistrées avant, avec l'ancien texte", () => {
  it("nom interne remplacé à l'affichage seulement au début ; texte en base inchangé", async () => {
    await insertFormer("upload_media");
    const expected = `[tâche job-upload_media] Tâche « Envoi d'un média » en échec : ${TECHNICAL}`;
    expect((await adminPage()).alerts.map((a) => a.message)).toEqual([expected]);
    expect((await sendMail()).text).toContain(`  ${expected}\n`);
    expect((await b.handle.db.select().from(alerts))[0]!.message).toBe(former("upload_media", "job-upload_media"));
  });

  it("erreur interne : « du worker » remplacé au début, jamais dans le détail technique", () => {
    const detail = "panne sur une erreur interne du worker : x";
    expect(teamAlertMessage(`[tâche x] Tâche « publish » en échec sur une erreur interne du worker : ${detail}`)).toBe(
      `[tâche x] Tâche « Publication d'un écran » en échec sur une erreur interne de l'application : ${detail}`,
    );
    expect(teamAlertMessage(`[tâche x] Tâche « publish » en échec : ${detail}`)).toBe(
      `[tâche x] Tâche « Publication d'un écran » en échec : ${detail}`,
    );
  });

  it("autres messages rendus tels quels", () => {
    for (const message of [
      former("type_retire", "x"),
      former("toString", "x"),
      "[tâche x] erreur interne : Tâche « publish » en échec",
      "L'écran « publish » (Xibo) ne répond plus.",
      `[tâche x] Tâche « Publication d'un écran » en échec : Tâche « publish » en échec`,
    ]) {
      expect(teamAlertMessage(message)).toBe(message);
    }
  });

  it("nouvel échec de la même tâche : pas de doublon ; réussite d'une tâche du même type : alertes ancienne et nouvelle fermées", async () => {
    await insertFormer("publish", "ancienne");
    await insertFormer("sync_campaign", "autre-type");
    await openJobFailedAlert(b.deps, job("publish", "ancienne"), TECHNICAL);
    await openJobFailedAlert(b.deps, job("publish", "nouvelle"), TECHNICAL);
    const rows = () => b.handle.db.select().from(alerts).where(eq(alerts.type, JOB_FAILED_ALERT));
    expect((await rows()).map((r) => r.targetId).sort()).toEqual(["ancienne", "autre-type", "nouvelle"]);

    await resolveJobAlerts(b.deps, job("publish", "reussie"));
    expect((await rows()).filter((r) => r.resolved).map((r) => r.targetId).sort()).toEqual(["ancienne", "nouvelle"]);
  });
});
