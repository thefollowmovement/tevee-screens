// T44 : heure d'ouverture d'une alerte pendant l'heure d'octobre qui existe
// deux fois. « heure d'été » / « heure d'hiver » précisé dans l'e-mail, sur la
// page de l'équipe Tevee (FR et EN) et sur celle du commerçant, et seulement
// pendant cette heure-là. Instants fixes ; faux transport d'e-mail.
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { adminTemplate } from "@/i18n/admin";
import { interpolate, type Locale } from "@/i18n";
import { readAlertEmailConfig } from "@/server/alerts/email-config";
import { JOB_FAILED_ALERT } from "@/server/alerts/types";
import { loadAdminAlerts, loadClientAlerts } from "@/server/alerts/view";
import { createDataAccess } from "@/server/auth";
import { alerts } from "@/server/db/schema";
import { createAlertNotifier, type AlertMail } from "./notify";
import { closeSharedDatabase, createBench, type Bench } from "./test-utils";

let b: Bench;
beforeEach(async () => {
  b = await createBench();
});
afterEach(async () => {
  await b?.close();
});
afterAll(closeSharedDatabase);

const plain = (text: string) => text.replaceAll("\u00a0", " ");

async function insertAlert(createdAt: string, resolvedAt: string | null = null) {
  await b.handle.db.insert(alerts).values({
    clientId: b.ids.A,
    type: JOB_FAILED_ALERT,
    level: "warning",
    details: { jobType: "publish", screenId: b.ids.screen1 },
    message: "détail",
    createdAt: new Date(createdAt),
    resolved: resolvedAt !== null,
    resolvedAt: resolvedAt ? new Date(resolvedAt) : null,
  });
}

/** Ligne de la page de l'équipe Tevee, comme la section la compose. */
async function teamLine(locale: Locale): Promise<string> {
  const [a] = (await loadAdminAlerts(b.ctx.admin, { data: createDataAccess(b.handle.db), locale })).alerts;
  return plain(interpolate(adminTemplate(locale, a!.openedAtKey), { time: a!.openedAt }));
}

async function clientView(now: string, locale: Locale) {
  return loadClientAlerts(b.ctx.a, new Date(now), { data: createDataAccess(b.handle.db), emailConfigured: false, locale });
}

/** E-mail envoyé dans la minute (au-delà d'un certain âge, une alerte n'est plus envoyée). */
async function mailText(openedAt: string): Promise<string> {
  const sent: AlertMail[] = [];
  const config = readAlertEmailConfig({
    ALERT_SMTP_URL: "smtps://alertes%40example.com:mot-de-passe-factice@smtp.example.com:465",
    ALERT_EMAIL_TO: "equipe@example.com",
    ALERT_EMAIL_FROM: "tevee-screens@example.com",
  });
  const mailer = { send: async (mail: AlertMail) => void sent.push(mail) };
  expect((await createAlertNotifier({ config, mailer }).run({ ...b.deps, now: () => new Date(Date.parse(openedAt) + 60_000) })).sent).toBe(1);
  return sent[0]!.text;
}

const SUMMER = { fr: "heure d'été", en: "summer time" };
const WINTER = { fr: "heure d'hiver", en: "winter time" };

describe("T44 — heure d'ouverture d'une alerte", () => {
  it.each([
    ["2026-10-24T23:59:59.999Z", "25/10/2026 01:59", "Oct 25, 2026, 1:59 AM", null],
    ["2026-10-25T00:00:00.000Z", "25/10/2026 02:00", "Oct 25, 2026, 2:00 AM", SUMMER],
    ["2026-10-25T00:59:59.999Z", "25/10/2026 02:59", "Oct 25, 2026, 2:59 AM", SUMMER],
    ["2026-10-25T01:00:00.000Z", "25/10/2026 02:00", "Oct 25, 2026, 2:00 AM", WINTER],
    ["2026-10-25T01:59:59.000Z", "25/10/2026 02:59", "Oct 25, 2026, 2:59 AM", WINTER],
    ["2026-10-25T02:00:00.000Z", "25/10/2026 03:00", "Oct 25, 2026, 3:00 AM", null],
    ["2026-03-29T00:59:59.000Z", "29/03/2026 01:59", "Mar 29, 2026, 1:59 AM", null],
    ["2026-03-29T01:00:00.000Z", "29/03/2026 03:00", "Mar 29, 2026, 3:00 AM", null],
    ["2026-07-14T00:30:00.000Z", "14/07/2026 02:30", "Jul 14, 2026, 2:30 AM", null],
  ])("%s", async (iso, fr, en, season) => {
    await insertAlert(iso);
    const opened = `Ouverte le ${fr} (${season ? `${season.fr}, ` : ""}heure de Paris)`;
    expect(await teamLine("fr")).toBe(opened);
    expect(await teamLine("en")).toBe(`Opened ${en} (${season ? `${season.en}, ` : ""}Paris time)`);

    const [forClient] = (await clientView(iso, "fr")).open;
    expect(forClient).toMatchObject({ openedAt: season ? `${fr} (${season.fr})` : fr, openedAtIso: iso, resolvedAt: null });
    expect(plain((await clientView(iso, "en")).open[0]!.openedAt)).toBe(season ? `${en} (${season.en})` : en);

    expect((await mailText(iso)).split("\n")).toContain(`  ${opened}`);
  });

  it("commerçant : ouverte à 02:30 d'été, résolue à 02:30 d'hiver, une heure plus tard", async () => {
    await insertAlert("2026-10-25T00:30:00.000Z", "2026-10-25T01:30:00.000Z");
    expect((await clientView("2026-10-25T09:00:00Z", "fr")).recent[0]).toMatchObject({
      openedAt: "25/10/2026 02:30 (heure d'été)",
      openedAtIso: "2026-10-25T00:30:00.000Z",
      resolvedAt: "25/10/2026 02:30 (heure d'hiver)",
      resolvedAtIso: "2026-10-25T01:30:00.000Z",
    });
    const [en] = (await clientView("2026-10-25T09:00:00Z", "en")).recent;
    expect([en!.openedAt, en!.resolvedAt!].map(plain)).toEqual([
      "Oct 25, 2026, 2:30 AM (summer time)",
      "Oct 25, 2026, 2:30 AM (winter time)",
    ]);
    // Un autre client ne voit pas cette alerte.
    const other = await loadClientAlerts(b.ctx.b, new Date("2026-10-25T09:00:00Z"), { data: createDataAccess(b.handle.db), emailConfigured: false });
    expect([...other.open, ...other.recent]).toEqual([]);
  });
});
