// QA T14m : messages d'alerte coupés sans casser un emoji, vérifiés sur la
// valeur RELUE de PGlite (jamais « � »), et synchro qui continue quand la
// fermeture de l'alerte « Xibo injoignable » échoue plusieurs tours de suite.
// Banc : PGlite + Xibo simulé (pannes injectées par `mock.control`).
import { asc, eq, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  JOB_FAILED_ALERT,
  SCREEN_MISSING_ALERT,
  SCREEN_OFFLINE_ALERT,
  SCREEN_WRITE_FAILED_ALERT,
  XIBO_UNREACHABLE_ALERT,
} from "@/server/alerts/types";
import { alerts, screens } from "@/server/db/schema";
import { openJobFailedAlert, refreshScreenAlerts } from "./alerts";
import type { WorkerDeps } from "./deps";
import { syncScreens } from "./sync";
import { closeSharedDatabase, createBench, type Bench } from "./test-utils";

const FLAG = "🇫🇷"; // 4 unités
const FAMILY = "👨‍👩‍👧‍👦"; // 11 unités
const HIGH = "\ud83d";
const LOW = "\udc4d";
const REPLACEMENT = "�";

let b: Bench;
beforeEach(async () => {
  b = await createBench();
});
afterEach(async () => {
  await b.handle.db.execute(sql`DROP TRIGGER IF EXISTS t14m_qa_ecran ON screens`);
  await b.handle.db.execute(sql`DROP TRIGGER IF EXISTS t14m_qa_alerte ON alerts`);
  await b?.close();
});
afterAll(closeSharedDatabase);

/** Relit les messages depuis PGlite (valeur réellement enregistrée). */
async function storedMessages(type: string): Promise<string[]> {
  const rows = await b.handle.db
    .select({ message: alerts.message })
    .from(alerts)
    .where(eq(alerts.type, type))
    .orderBy(asc(alerts.createdAt));
  return rows.map((r) => r.message);
}

function expectStoredClean(message: string, max = 1000) {
  expect(message).not.toContain(REPLACEMENT);
  expect(message.isWellFormed()).toBe(true);
  expect(message.length).toBeLessThanOrEqual(max);
}

describe("QA T14m — noms d'écran géants faits d'emojis (alerts.ts)", () => {
  it("« introuvable » : nom de 300 familles → 90 familles entières, message de 1000 unités exactement", async () => {
    await b.handle.db
      .update(screens)
      .set({ name: FAMILY.repeat(300), xiboMissingAt: new Date(Date.now() - 3_600_000) })
      .where(eq(screens.id, b.ids.screen1));
    await refreshScreenAlerts(b.deps, [b.ids.screen1]);
    const [message] = await storedMessages(SCREEN_MISSING_ALERT);
    expectStoredClean(message!);
    // « L'écran « » fait 10 unités : 10 + 90 × 11 = 1000.
    expect(message).toBe(`L'écran « ${FAMILY.repeat(90)}`);
    expect(message).toHaveLength(1000);
  });

  it("« ne répond plus » : nom de 400 drapeaux → 247 drapeaux entiers (998 unités)", async () => {
    await b.handle.db
      .update(screens)
      .set({ name: FLAG.repeat(400), online: false, lastSeenAt: new Date(Date.now() - 2 * 3_600_000) })
      .where(eq(screens.id, b.ids.screen1));
    await refreshScreenAlerts(b.deps, [b.ids.screen1]);
    const [message] = await storedMessages(SCREEN_OFFLINE_ALERT);
    expectStoredClean(message!);
    expect(message).toBe(`L'écran « ${FLAG.repeat(247)}`);
  });

  it("nom avec emoji mais message sous la limite : message complet, emoji intact en base", async () => {
    const lastSeen = new Date("2026-03-29T00:30:00Z"); // nuit du passage à l'heure d'été
    await b.handle.db
      .update(screens)
      .set({ name: `Vitrine ${FAMILY} ${FLAG}`, online: false, lastSeenAt: lastSeen })
      .where(eq(screens.id, b.ids.screen1));
    await refreshScreenAlerts(b.deps, [b.ids.screen1]);
    expect(await storedMessages(SCREEN_OFFLINE_ALERT)).toEqual([
      `L'écran « Vitrine ${FAMILY} ${FLAG} » (Xibo) ne répond plus depuis le 29/03/2026 01:30 (heure de Paris).`,
    ]);
  });
});

describe("QA T14m — moitiés d'emoji isolées jamais écrites « � » en base", () => {
  it("« tâche en échec » : détail technique plein de moitiés isolées → retirées, rien d'autre ne bouge", async () => {
    const jobId = "00000000-0000-4000-8000-0000000c0014";
    const technical = `${HIGH}Erreur ${LOW}Xibo ${FLAG} ${LOW}${HIGH} fin${HIGH}`;
    await openJobFailedAlert(b.deps, { id: jobId, type: "publish", clientId: b.ids.A, payload: {} }, technical);
    const [message] = await storedMessages(JOB_FAILED_ALERT);
    expectStoredClean(message!);
    expect(message).toBe(`[tâche ${jobId}] Tâche « Publication d'un écran » en échec\u00a0: Erreur Xibo ${FLAG}  fin`);
  });

  it("« tâche en échec » : 1000 unités bien formées + moitiés isolées → rien n'est coupé à tort", async () => {
    const jobId = "00000000-0000-4000-8000-0000000c0015";
    const prefix = `[tâche ${jobId}] Tâche « Publication d'un écran » en échec\u00a0: `;
    const body = `${"d".repeat(1000 - prefix.length - FLAG.length)}${FLAG}`;
    await openJobFailedAlert(
      b.deps,
      { id: jobId, type: "publish", clientId: b.ids.A, payload: {} },
      `${HIGH}${body.slice(0, 100)}${LOW}${body.slice(100)}${HIGH}`,
    );
    const [message] = await storedMessages(JOB_FAILED_ALERT);
    expectStoredClean(message!);
    expect(message).toBe(`${prefix}${body}`);
    expect(message).toHaveLength(1000);
  });

  it("bout en bout : Xibo simulé en panne 500 avec un message plein d'emojis (coupé à 500 par le client Xibo) → alerte bien formée", async () => {
    // Le client Xibo coupe le message de Xibo à 500 unités : ici au milieu d'un drapeau.
    const xiboMessage = `${"m".repeat(499)}${FLAG.repeat(50)}`;
    b.mock.control({
      type: "http",
      path: "/api/display",
      status: 500,
      contentType: "application/json",
      body: JSON.stringify({ error: { message: xiboMessage } }),
    });
    const res = await syncScreens(b.deps);
    expect(res).toMatchObject({ ok: false });
    const messages = await storedMessages(XIBO_UNREACHABLE_ALERT);
    expect(messages).toHaveLength(1);
    expectStoredClean(messages[0]!);
    expect(messages[0]).toContain("m".repeat(499));
    expect(messages[0]).not.toContain(FLAG); // le drapeau coupé n'a pas laissé de moitié
  });
});

describe("QA T14m — fermeture de « Xibo injoignable » en panne sur plusieurs tours", () => {
  const breakScreen3 = async () => {
    await b.handle.db.execute(
      sql.raw(`
      CREATE OR REPLACE FUNCTION t14m_qa_ecran() RETURNS trigger AS $$
      BEGIN
        IF NEW.xibo_display_id = 3 THEN RAISE EXCEPTION 'panne écran simulée'; END IF;
        RETURN NEW;
      END $$ LANGUAGE plpgsql`),
    );
    await b.handle.db.execute(
      sql`CREATE TRIGGER t14m_qa_ecran BEFORE UPDATE ON screens FOR EACH ROW EXECUTE FUNCTION t14m_qa_ecran()`,
    );
  };
  const repairScreen3 = () => b.handle.db.execute(sql`DROP TRIGGER IF EXISTS t14m_qa_ecran ON screens`);
  const breakUnreachableClosing = async () => {
    await b.handle.db.insert(alerts).values({
      clientId: null,
      type: XIBO_UNREACHABLE_ALERT,
      level: "critical",
      adminOnly: true,
      message: "Xibo est injoignable : QA",
    });
    await b.handle.db.execute(
      sql.raw(`
      CREATE OR REPLACE FUNCTION t14m_qa_alerte() RETURNS trigger AS $$
      BEGIN
        IF OLD.type = '${XIBO_UNREACHABLE_ALERT}' THEN RAISE EXCEPTION 'fermeture QA en panne'; END IF;
        RETURN NEW;
      END $$ LANGUAGE plpgsql`),
    );
    await b.handle.db.execute(
      sql`CREATE TRIGGER t14m_qa_alerte BEFORE UPDATE ON alerts FOR EACH ROW EXECUTE FUNCTION t14m_qa_alerte()`,
    );
  };
  const openWriteAlerts = async () =>
    (await b.handle.db.select().from(alerts).where(eq(alerts.type, SCREEN_WRITE_FAILED_ALERT))).filter((a) => !a.resolved);

  it("compteur d'échecs d'écriture remis à zéro par une écriture réussie, même quand la fermeture échoue à chaque tour", async () => {
    await breakUnreachableClosing();
    await breakScreen3();
    // 2 échecs, puis une réussite : le compteur repart de zéro.
    for (let i = 0; i < 2; i++) expect(await syncScreens(b.deps)).toMatchObject({ ok: true });
    await repairScreen3();
    expect(await syncScreens(b.deps)).toMatchObject({ ok: true });
    await breakScreen3();
    // 2 nouveaux échecs : 2 < 3, pas d'alerte (sinon le compteur n'aurait pas été remis à zéro).
    for (let i = 0; i < 2; i++) expect(await syncScreens(b.deps)).toMatchObject({ ok: true });
    expect(await openWriteAlerts()).toEqual([]);
    // 3e échec consécutif : alerte.
    expect(await syncScreens(b.deps)).toMatchObject({ ok: true });
    const open = await openWriteAlerts();
    expect(open.map((a) => a.targetId)).toEqual([b.ids.screen3]);
    expectStoredClean(open[0]!.message);
    // Une écriture réussie ferme l'alerte, toujours avec la fermeture de « Xibo injoignable » en panne.
    await repairScreen3();
    expect(await syncScreens(b.deps)).toMatchObject({ ok: true });
    expect(await openWriteAlerts()).toEqual([]);
    // 7 tours, 7 échecs de fermeture journalisés ; l'alerte « Xibo injoignable » reste ouverte.
    expect(b.logs.filter((l) => l.level === "error" && l.message.includes("« Xibo injoignable » non fermée"))).toHaveLength(7);
    const [unreachable] = await b.handle.db.select().from(alerts).where(eq(alerts.type, XIBO_UNREACHABLE_ALERT));
    expect(unreachable!.resolved).toBe(false);
    // Reprise : fermeture réparée → fermée au tour suivant, plus de journal d'erreur.
    await b.handle.db.execute(sql`DROP TRIGGER IF EXISTS t14m_qa_alerte ON alerts`);
    const before = b.logs.length;
    expect(await syncScreens(b.deps)).toMatchObject({ ok: true });
    const [after] = await b.handle.db.select().from(alerts).where(eq(alerts.type, XIBO_UNREACHABLE_ALERT));
    expect(after!.resolved).toBe(true);
    expect(b.logs.slice(before).filter((l) => l.level === "error")).toEqual([]);
  });

  it("panne qui lève autre chose qu'une Error (chaîne) : journalisée, le tour se termine et les écrans sont à jour", async () => {
    // Base enveloppée : la 1re mise à jour de la table des alertes d'un tour
    // (fermeture de « Xibo injoignable ») lève une chaîne, pas une Error.
    let armed = false;
    const realDb = b.deps.db;
    const db = new Proxy(realDb, {
      get(target, prop) {
        const value = Reflect.get(target, prop, target) as unknown;
        if (prop === "update") {
          return (table: unknown) => {
            if (armed && table === alerts) {
              armed = false;
              // Panne volontairement non standard (pas une Error).
              throw "chaîne de panne QA";
            }
            return realDb.update(table as typeof alerts);
          };
        }
        return typeof value === "function" ? (value as (...a: unknown[]) => unknown).bind(target) : value;
      },
    }) as WorkerDeps["db"];
    const deps = { ...b.deps, db };
    const d1 = b.mock.state.displays.get(1)!;
    d1.loggedIn = 0;
    d1.lastAccessed = Math.floor(Date.now() / 1000) - 3600;
    for (let i = 0; i < 2; i++) {
      armed = true;
      expect(await syncScreens(deps)).toMatchObject({ ok: true });
      expect(armed).toBe(false); // la panne a bien été déclenchée
    }
    const logged = b.logs.filter((l) => l.level === "error" && l.message.includes("« Xibo injoignable » non fermée"));
    expect(logged).toHaveLength(2);
    expect(logged[0]!.message).toContain("chaîne de panne QA");
    // Le reste du tour a tourné : écran 1 lu hors ligne, alerte « ne répond plus » ouverte une seule fois.
    const [s1] = await b.handle.db.select().from(screens).where(eq(screens.id, b.ids.screen1));
    expect(s1!.online).toBe(false);
    const offline = (await b.handle.db.select().from(alerts).where(eq(alerts.type, SCREEN_OFFLINE_ALERT))).filter(
      (a) => a.targetId === b.ids.screen1 && !a.resolved,
    );
    expect(offline).toHaveLength(1);
  });
});
