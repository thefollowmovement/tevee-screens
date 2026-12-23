// T79a (points 4 et 5) : (4) sauvegardes datées dans le futur ET sauvegardes
// illisibles dans le même dossier : /admin ne dit plus « toutes » ; (5) alerte
// de retard déjà ouverte quand la cause change (disque débranché → horloge, et
// l'inverse) : son texte est réécrit, sans deuxième alerte ni deuxième e-mail.
// Lecture du dossier simulée (comme T71/T75a), vrai rendu de /admin. Aucune date fixe.
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { EtatSauvegarde } from "@/app/admin/etat-sauvegarde";
import type { Locale } from "@/i18n";
import { adminEn } from "@/i18n/admin/en";
import { adminFr } from "@/i18n/admin/fr";
import type { BackupsSeen } from "@/server/db/backup/latest";
import { alerts, serviceState } from "@/server/db/schema";
import { backupState } from "@/server/health/backup-state";
import { checkBackups } from "./backup-check";
import type { WorkerDeps } from "./deps";
import { createAlertNotifier, type AlertMail } from "./notify";
import { closeSharedDatabase, createBench, type Bench } from "./test-utils";

const MIN = 60_000;
const H = 60 * MIN;
let b: Bench;
let now: Date;
beforeEach(async () => {
  b = await createBench({ backupDir: "/sauvegardes-t79a" });
  now = new Date();
});
afterEach(() => b.close());
afterAll(closeSharedDatabase);

const deps = (): WorkerDeps => ({ ...b.deps, now: () => now });
const seen = (lastAt: Date | null, more: Partial<BackupsSeen> = {}) => async (): Promise<BackupsSeen> => ({ lastAt, future: 0, unreadable: 0, running: false, ...more });
const check = (lastAt: Date | null, more?: Partial<BackupsSeen>) => checkBackups(deps(), seen(lastAt, more));
const later = (ms: number) => (now = new Date(now.getTime() + ms));
const rows = () => b.handle.db.select().from(alerts).orderBy(alerts.createdAt, alerts.id);
const state = async () => (await b.handle.db.select().from(serviceState))[0]!;
const shown = async () => backupState(await state(), { kind: "ok" }, now);
async function page(locale: Locale = "fr") {
  const html = renderToStaticMarkup(<EtatSauvegarde state={await state()} service={{ kind: "ok" } as never} now={now} locale={locale} />);
  return html.replace(/<[^>]+>/g, " ").replace(/&#x27;/g, "'").replace(/&quot;/g, '"').replace(/\s+/g, " ").trim();
}
const squash = (text: string) => text.replace(/\s+/g, " ");

describe("point 4 : sauvegardes datées dans le futur, et aussi des illisibles", () => {
  it("seulement datées dans le futur : « Toutes celles du dossier » (comme T77a)", async () => {
    await check(null, { future: 2 });
    expect(await state()).toMatchObject({ backupStatus: "future" });
    expect(await shown()).toEqual({ kind: "clock", lastAt: null });
    const fr = await page();
    expect(fr).toContain(squash(adminFr["admin.backup.clock"]));
    expect(fr).not.toContain(squash(adminFr["admin.backup.clockSome"]));
  });

  it("datées dans le futur et illisibles : plus « toutes », les illisibles sont dites ; en anglais aussi", async () => {
    await check(null, { future: 2, unreadable: 1 });
    expect(await state()).toMatchObject({ backupStatus: "future_unreadable" });
    expect(await shown()).toEqual({ kind: "clock", lastAt: null, unreadableToo: true });
    const fr = await page();
    expect(fr).toContain("Celles du dossier qui sont lisibles sont datées dans le futur");
    expect(fr).toContain("aussi des sauvegardes illisibles");
    expect(fr).not.toMatch(/Toutes celles/);
    expect(fr).toContain(squash(adminFr["admin.backup.clockHelp"]));
    const en = await page("en");
    expect(en).toContain(squash(adminEn["admin.backup.clockSome"]));
    expect(en).not.toMatch(/All backups in the folder/);
  });

  it("même chose une fois en retard (plus de 26 h) ; une bonne sauvegarde remet tout en ordre", async () => {
    const last = now;
    await check(last);
    later(27 * H);
    await check(null, { future: 1, unreadable: 3 });
    expect(await shown()).toEqual({ kind: "late", lastAt: last, missing: false, clock: true, unreadableToo: true });
    const fr = await page();
    expect(fr).toContain("Celles du dossier qui sont lisibles sont datées dans le futur");
    expect(fr).not.toMatch(/Toutes celles|disque débranché/);
    await check(now, { unreadable: 3 });
    expect(await shown()).toEqual({ kind: "ok", lastAt: now });
  });
});

describe("point 5 : cause du retard qui change, alerte réécrite", () => {
  function mails() {
    const sent: AlertMail[] = [];
    const notifier = createAlertNotifier({
      config: { enabled: true, smtpUrl: "smtp://u:mdp-factice@smtp.example.com", to: ["equipe@example.com"], from: "t@example.com", server: "x" },
      mailer: { send: async (mail) => void sent.push(mail) },
    });
    return { sent, notifier };
  }
  const DISK = /vérifiez d'abord que le disque des sauvegardes est branché/;
  const CLOCK = /Sauvegardes datées dans le futur, ignorées\u00a0: 1\. Vérifiez l'heure du serveur/;

  it("disque débranché, puis horloge : une seule alerte, texte nouveau, pas de deuxième e-mail ; puis l'inverse", async () => {
    const { sent, notifier } = mails();
    // L'e-mail ne part que pour une alerte récente (date de création en base, l'heure réelle) : on part du passé.
    now = new Date(Date.now() - 28 * H);
    const last = now;
    await check(last);
    later(20 * H);
    await check(null); // dossier vide : disque débranché ?
    later(7 * H);
    await check(null);
    const [opened] = await rows();
    expect(opened!.message).toMatch(DISK);
    await notifier.run(deps());
    expect(sent).toHaveLength(1);
    const notifiedAt = (await rows())[0]!.notifiedAt;
    expect(notifiedAt).not.toBeNull();

    // Disque rebranché, mais la seule sauvegarde est datée dans le futur : l'horloge.
    later(15 * MIN);
    await check(null, { future: 1 });
    const after = await rows();
    expect(after).toHaveLength(1);
    expect(after[0]!.id).toBe(opened!.id);
    expect(after[0]!.resolved).toBe(false);
    expect(after[0]!.episode).toBe(opened!.episode);
    expect(after[0]!.message).toMatch(CLOCK);
    expect(after[0]!.message).not.toMatch(DISK);
    expect(after[0]!.message).toContain("Dernière sauvegarde connue\u00a0:");
    expect(after[0]!.details).toMatchObject({ future: 1, unreadable: 0 });
    expect(after[0]!.notifiedAt).toEqual(notifiedAt);
    await notifier.run(deps());
    expect(sent).toHaveLength(1);
    // Même constat 15 min plus tard : rien ne bouge.
    later(15 * MIN);
    await check(null, { future: 1 });
    expect(await rows()).toEqual(after);

    // L'inverse : la sauvegarde datée dans le futur disparaît, le dossier est vide.
    later(15 * MIN);
    await check(null);
    const back = await rows();
    expect(back).toHaveLength(1);
    expect(back[0]!.message).toMatch(DISK);
    expect(back[0]!.message).not.toMatch(CLOCK);
    await notifier.run(deps());
    expect(sent).toHaveLength(1);

    // Une bonne sauvegarde ferme l'alerte, comme avant.
    await check(now);
    expect((await rows()).map((a) => a.resolved)).toEqual([true]);
  });

  it("alerte « marquée comme traitée » (fermée) : jamais réécrite ni rouverte pour ce retard", async () => {
    const last = now;
    await check(last);
    later(27 * H);
    await check(null);
    const [opened] = await rows();
    await b.handle.db.update(alerts).set({ resolved: true, resolvedAt: now });
    later(15 * MIN);
    await check(null, { future: 1 });
    const all = await rows();
    expect(all).toHaveLength(1);
    expect(all[0]!.message).toBe(opened!.message);
  });
});
