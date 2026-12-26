// QA T75a : disque des sauvegardes débranché, vidé, illisible, rebranché (vrais
// dossiers) ; worker relancé à toutes les cadences, minute par minute ; arrêt
// de plusieurs jours ; e-mail en panne ; texte de /admin en français et anglais.
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, renameSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { EtatSauvegarde } from "@/app/admin/etat-sauvegarde";
import type { Locale } from "@/i18n";
import { createDataAccess } from "@/server/auth";
import { backup } from "@/server/db/backup/backup";
import type { DatabaseInfo } from "@/server/db/backup/common";
import { alerts, serviceState } from "@/server/db/schema";
import { checkBackups } from "./backup-check";
import type { WorkerDeps } from "./deps";
import { createAlertNotifier, type AlertMail } from "./notify";
import { closeSharedDatabase, createBench, type Bench } from "./test-utils";

const MIN = 60_000;
const H = 60 * MIN;
const INFO: DatabaseInfo = { serverMajor: 16, sizeBytes: 1, objects: 9, lastMigration: 1, migrations: { status: "current" }, mediaFiles: [], otherFiles: [] };

let b: Bench;
let root: string;
let dir: string;
let now: Date;
beforeEach(async () => {
  root = mkdtempSync(path.join(tmpdir(), "tevee-t75a-qa-"));
  dir = path.join(root, "disque");
  mkdirSync(dir);
  mkdirSync(path.join(root, "stockage"));
  writeFileSync(path.join(root, "stockage/a.jpg"), "a");
  b = await createBench({ backupDir: dir });
  now = new Date();
});
afterEach(async () => {
  await b.close();
  rmSync(root, { recursive: true, force: true });
});
afterAll(closeSharedDatabase);

/** Un objet neuf par worker : rien en mémoire d'un démarrage à l'autre. */
const worker = (): WorkerDeps => ({ ...b.deps, now: () => now });
const start = (d = worker()) => checkBackups(d, undefined, undefined, true);
const check = (d = worker()) => checkBackups(d);
const save = (at: Date, folder = dir) =>
  backup({
    env: { DATABASE_URL: "postgres://u:p@hote.example.com/b", STORAGE_DIR: path.join(root, "stockage"), BACKUP_DIR: folder },
    now: () => at,
    inspect: async () => INFO,
    run: async (command) => ({ code: 0, stdout: `${command} (PostgreSQL) 16.4`, stderr: "" }),
  });
const later = (ms: number) => (now = new Date(now.getTime() + ms));
const unplug = () => (renameSync(dir, `${dir}-ailleurs`), mkdirSync(dir));
const plug = () => (rmSync(dir, { recursive: true, force: true }), renameSync(`${dir}-ailleurs`, dir));
/** Base et disque neufs, il y a `heures` : `alerts.created_at` vient de la vraie horloge, et un e-mail ne part que pour une alerte de moins de 24 h. */
async function reset(heures: number) {
  await b.handle.db.delete(alerts);
  await b.handle.db.delete(serviceState);
  rmSync(dir, { recursive: true, force: true });
  rmSync(`${dir}-ailleurs`, { recursive: true, force: true });
  mkdirSync(dir);
  now = new Date(Date.now() - heures * H);
}
const resolved = async () => (await b.handle.db.select().from(alerts).orderBy(alerts.createdAt, alerts.id)).map((a) => a.resolved);
const state = async () => (await b.handle.db.select().from(serviceState))[0]!;

/** Ce que l'équipe Tevee lit sur /admin. */
async function page(locale: Locale = "fr") {
  const html = renderToStaticMarkup(<EtatSauvegarde state={await state()} service={{ kind: "ok" } as never} now={now} locale={locale} />);
  return { etat: /data-etat="(\w+)"/.exec(html)![1], html, texte: html.replace(/<[^>]+>/g, " ").replace(/&#x27;/g, "'").replace(/[^\S\u00a0]+/g, " ").trim() };
}

function mails(send: () => Promise<void> = async () => {}) {
  const sent: AlertMail[] = [];
  const notifier = createAlertNotifier({
    config: { enabled: true, smtpUrl: "smtp://u:mdp-factice@smtp.example.com", to: ["equipe@example.com"], from: "t@example.com", server: "x" },
    mailer: { send: async (mail) => (await send(), void sent.push(mail)) },
  });
  return { sent, notifier };
}

describe("disque débranché", () => {
  it("vide, illisible, absent, reste d'une sauvegarde coupée : la date connue tient ; rebranché : normal, sans alerte", async () => {
    const last = now;
    await save(last);
    await start();
    unplug();
    later(H);
    await check();
    expect((await page()).etat).toBe("missing");
    rmSync(dir, { recursive: true });
    writeFileSync(dir, "un fichier à la place du dossier");
    await check();
    expect((await page()).etat).toBe("unreadable");
    rmSync(dir);
    await start();
    expect((await page()).etat).toBe("unreadable");
    mkdirSync(dir);
    mkdirSync(path.join(dir, `.en-cours-${randomUUID()}`));
    mkdirSync(path.join(dir, "lost+found")); // disque neuf formaté
    writeFileSync(path.join(dir, "sauvegarde-notes.txt"), "x");
    later(H);
    await check();
    expect((await page()).etat).toBe("missing");
    expect((await state()).backupLastAt).toEqual(last);
    plug();
    later(H);
    await check();
    expect(await page()).toMatchObject({ etat: "ok" });
    expect((await page()).html).not.toContain('role="alert"');
    expect(await resolved()).toEqual([]);
  });

  it("débranché plus de 26 h : alerte ; rebranché avec une sauvegarde récente faite ailleurs : fermée ; avec une vieille seulement : pas fermée", async () => {
    const last = now;
    await save(last);
    await start();
    unplug();
    later(26 * H + 1);
    await check();
    expect(await resolved()).toEqual([false]);
    plug();
    await check();
    expect(await resolved()).toEqual([false]);
    expect((await page()).etat).toBe("late");
    expect((await page()).texte).not.toMatch(/disque débranché/);
    unplug();
    await check();
    expect(await resolved()).toEqual([false]);
    await save(now, `${dir}-ailleurs`);
    plug();
    await check();
    expect(await resolved()).toEqual([true]);
    expect((await page()).etat).toBe("ok");
  });

  it("alerte « Marquée comme traitée », disque toujours absent : /admin avertit encore, aucune deuxième alerte même après des redémarrages", async () => {
    await save(now);
    await start();
    unplug();
    later(27 * H);
    await check();
    const [alert] = await b.handle.db.select().from(alerts);
    await createDataAccess(b.handle.db).alerts.markHandled(b.ctx.admin, alert!.id);
    for (let i = 0; i < 6; i++) {
      later(16 * MIN);
      await start();
      expect((await page()).etat).toBe("late");
    }
    expect(await resolved()).toEqual([true]);
    plug();
    await save(now);
    await start();
    expect((await page()).etat).toBe("ok");
    unplug();
    later(27 * H);
    await check();
    expect(await resolved()).toEqual([true, false]);
  });

  it("seulement une sauvegarde datée dans le futur dans le dossier : jamais « tout va bien », la date connue compte toujours", async () => {
    const last = now;
    await save(last);
    await start();
    unplug();
    await save(new Date(now.getTime() + 400 * 24 * H));
    later(H);
    await check();
    expect((await state()).backupLastAt).toEqual(last);
    expect(["ok", "none"]).not.toContain((await page()).etat);
    later(26 * H);
    await check();
    expect(await resolved()).toEqual([false]);
  });

  it("BACKUP_DIR vers un dossier neuf, jamais de sauvegarde dedans : averti tout de suite, puis alerte 26 h après l'ancienne", async () => {
    const last = now;
    await save(last);
    await start();
    later(2 * H);
    const neuf = path.join(root, "neuf");
    mkdirSync(neuf);
    const d = { ...worker(), config: { ...b.deps.config, backupDir: neuf } };
    await start(d);
    for (; now.getTime() - last.getTime() <= 26 * H; later(2 * H)) {
      await check(d);
      expect((await page()).etat).toBe("missing");
      expect((await page()).html).toContain('role="alert"');
    }
    await check(d);
    expect(await resolved()).toEqual([false]);
    await save(now, neuf);
    await check(d);
    expect(await resolved()).toEqual([true]);
  });
});

describe("redémarrages", () => {
  /** Minute par minute, un worker relancé toutes les `period` minutes ; rend l'âge (min) au moment de l'alerte. */
  async function openedAt(last: Date, period: number): Promise<number | null> {
    let d = worker();
    for (let minute = 0; minute < 180; minute++, later(MIN)) {
      const up = minute % period;
      if (up === 0) await start((d = worker()));
      else if (up % 15 === 0) await check(d);
      else continue;
      const { etat } = await page();
      // /admin n'attend pas, et ne dit jamais « on ne sait pas » pendant l'attente.
      expect(etat).toBe(now.getTime() - last.getTime() > 26 * H ? "late" : "ok");
      if ((await resolved()).length > 0) return (now.getTime() - last.getTime()) / MIN;
    }
    return null;
  }

  it("toutes les 1 à 60 min, depuis avant le retard : jamais avant 26 h, toujours une heure après au plus tard", async () => {
    const depart = now;
    for (const period of [1, 4, 5, 7, 8, 14, 15, 16, 29, 31, 60]) {
      await reset(0);
      now = new Date(depart.getTime());
      const last = new Date(now.getTime() - 25.5 * H);
      await save(last);
      const age = await openedAt(last, period);
      expect(age, `relancé toutes les ${period} min`).not.toBeNull();
      expect(age!, `relancé toutes les ${period} min`).toBeGreaterThan(26 * 60);
      expect(age!, `relancé toutes les ${period} min`).toBeLessThanOrEqual(26 * 60 + 60);
    }
  }, 60_000);

  it("disque qui clignote (vide, illisible, plein) à chaque redémarrage : l'alerte n'est pas repoussée sans fin", async () => {
    await save(new Date(now.getTime() - 25 * H));
    await start();
    later(2 * H);
    const debut = now;
    for (let i = 0; (await resolved()).length === 0; i++, later(5 * MIN)) {
      expect(now.getTime() - debut.getTime()).toBeLessThan(40 * MIN);
      if (i % 3 === 0) unplug();
      if (i % 3 === 1) rmSync(dir, { recursive: true });
      if (i % 3 === 2) plug();
      await start();
      expect(["late", "unreadable"]).toContain((await page()).etat);
    }
    expect(now.getTime() - debut.getTime()).toBeGreaterThanOrEqual(15 * MIN);
  });

  it("éteint trois jours, sauvegarde rattrapée en 5 min ou en 40 min : aucun e-mail ; jamais rattrapée : un seul", async () => {
    for (const duree of [5, 40, null]) {
      await reset(72);
      await save(now);
      await check();
      later(72 * H);
      const { sent, notifier } = mails();
      const d = worker();
      const allumee = now;
      const encours = path.join(dir, `.en-cours-${randomUUID()}`);
      if (duree) {
        mkdirSync(encours);
        utimesSync(encours, now, now); // T38 : le disque garde la vraie date, même avec TEST_AVANCE_JOURS.
      }
      for (let minute = 0; minute <= 120; minute++, later(MIN)) {
        if (minute === duree) {
          rmSync(encours, { recursive: true });
          await save(allumee);
        }
        if (minute % 15 === 0) await (minute === 0 ? start(d) : check(d));
        if (minute % 5 === 0) await notifier.run(d);
      }
      expect(sent.map((m) => m.subject), `rattrapage : ${duree}`).toEqual(duree ? [] : ["[Tevee Screens] Pas de sauvegarde récente"]);
      expect((await page()).etat).toBe(duree ? "ok" : "late");
    }
  });

  it("jamais de sauvegarde depuis l'installation, worker relancé toutes les 10 min : alerte aussi", async () => {
    await start();
    expect((await page()).etat).toBe("none");
    later(26 * H - 5 * MIN);
    let tours = 0;
    for (; (await resolved()).length === 0 && tours < 10; tours++, later(10 * MIN)) await start();
    expect(await resolved()).toEqual([false]);
    expect(tours).toBeLessThanOrEqual(4);
    expect((await page()).texte).not.toMatch(/disque débranché/);
  });

  it("e-mail en panne quand l'alerte s'ouvre : envoyé une fois au retour, avec le conseil du disque ; rien si elle s'est fermée entre-temps", async () => {
    let panne = true;
    const { sent, notifier } = mails(async () => {
      if (panne) throw new Error("ECONNREFUSED");
    });
    await reset(27);
    await save(now);
    await start();
    unplug();
    later(27 * H);
    await start();
    await notifier.run(worker());
    expect(await resolved()).toEqual([]);
    later(15 * MIN);
    await check();
    await notifier.run(worker()).catch(() => undefined);
    expect(sent).toHaveLength(0);
    panne = false;
    later(2 * H);
    await start(); // un démarrage ne perd pas l'alerte pas encore envoyée
    await notifier.run(worker());
    await notifier.run(worker());
    expect(sent).toHaveLength(1);
    expect(sent[0]!.text).toMatch(/ne contient plus cette sauvegarde\u00a0: vérifiez d'abord que le disque/);

    await reset(27);
    await save(now);
    await check();
    panne = true;
    later(27 * H);
    await check();
    await notifier.run(worker()).catch(() => undefined);
    await save(now);
    await check();
    panne = false;
    later(2 * H);
    await notifier.run(worker());
    expect(sent).toHaveLength(1);
    expect(await resolved()).toEqual([true]);
  });
});

it("nuits de changement d'heure, disque débranché et worker relancé : 26 h réelles, heure affichée sans ambiguïté en français et en anglais", async () => {
  for (const [debut, saison, season] of [
    ["2027-10-31T00:30:00Z", /02:30 \(heure d'été, heure de Paris\)/, /2:30\sAM \(summer time, Paris time\)/],
    ["2027-10-31T01:30:00Z", /02:30 \(heure d'hiver, heure de Paris\)/, /2:30\sAM \(winter time, Paris time\)/],
    ["2027-03-28T01:30:00Z", /28\/03\/2027 03:30 \( ?heure de Paris\)/, /3:30\sAM \( ?Paris time\)/],
  ] as const) {
    await b.handle.db.delete(alerts);
    await b.handle.db.delete(serviceState);
    rmSync(dir, { recursive: true, force: true });
    mkdirSync(dir);
    now = new Date(debut);
    await save(now);
    await start();
    unplug();
    later(26 * H);
    await check();
    expect((await page()).etat).toBe("missing");
    expect((await page()).texte).toMatch(saison);
    expect((await page("en")).texte).toMatch(season);
    later(MIN);
    await start();
    expect((await page()).etat).toBe("late");
    expect(await resolved()).toEqual([]);
    later(15 * MIN);
    await start();
    expect(await resolved()).toEqual([false]);
    plug();
  }
});

it("/admin dans les deux langues : chaque état « dossier vide » a son titre, sa date, sa cause et son conseil, sans texte dans l'autre langue", async () => {
  await save(now);
  await start();
  unplug();
  later(H);
  await check();
  const fr = (await page("fr")).texte;
  const en = (await page("en")).texte;
  expect(fr).toMatch(/^Attention\u00a0: il n'y a aucune sauvegarde.*Dernière sauvegarde connue.*disque débranché\u00a0\?.*lancer une sauvegarde/);
  expect(en).toMatch(/^Warning: there is no backup.*Last known backup.*unplugged\?.*start a backup/);
  expect(en.replace(/“Sauvegarde automatique”/g, "")).not.toMatch(/sauvegarde|disque|heure|[éèàê]/i);
  later(26 * H);
  await check();
  expect((await page("fr")).texte).toMatch(/^Attention\u00a0: pas de sauvegarde depuis plus de 26 heures.*disque débranché\u00a0\?/);
  expect((await page("en")).texte).toMatch(/^Warning: no backup for more than 26 hours.*unplugged\?/);
  expect(fr + en).not.toMatch(/admin\.|\{\w+\}/);
});
