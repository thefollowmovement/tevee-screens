// Tests QA (T05a) : cas limites de la synchro des états des écrans.
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { createDataAccess } from "@/server/auth";
import { alerts, screens } from "@/server/db/schema";
import { computeScreenState } from "@/server/screens/status";
import { createXiboClient, type XiboClient, type XiboDisplay } from "@/server/xibo";
import { syncScreens, XIBO_UNREACHABLE_ALERT } from "./sync";
import { MOCK_XIBO_CLIENT_SECRET } from "../../mock-xibo/defaults";
import { closeSharedDatabase, createBench, type Bench } from "./test-utils";

let b: Bench;
beforeEach(async () => {
  b = await createBench();
});
afterEach(async () => {
  await b?.close();
});
afterAll(closeSharedDatabase);

const allScreens = async () => {
  const rows = await b.handle.db.select().from(screens);
  return new Map(rows.map((r) => [r.xiboDisplayId, r]));
};
const stateOf = async (displayId: number) => {
  const s = (await allScreens()).get(displayId)!;
  return computeScreenState(s, b.deps.now(), b.deps.config.offlineAfterMinutes);
};
const snapshot = async () =>
  (await b.handle.db.select().from(screens)).map((s) => ({ ...s })).sort((x, y) => x.xiboDisplayId - y.xiboDisplayId);
const activeXiboAlerts = async () =>
  (await b.handle.db.select().from(alerts).where(eq(alerts.type, XIBO_UNREACHABLE_ALERT))).filter((a) => !a.resolved);

/** Client Xibo factice dont la liste des écrans est fournie par le test (valeurs bizarres). */
function fakeXibo(list: () => unknown[]): XiboClient {
  return { listDisplays: async () => list() as XiboDisplay[] } as unknown as XiboClient;
}
const nowSec = () => Math.floor(Date.now() / 1000);
const display = (displayId: number, extra: Record<string, unknown> = {}) => ({
  displayId,
  display: `Écran ${displayId}`,
  licensed: 1,
  loggedIn: 1,
  lastAccessed: nowSec() - 10,
  mediaInventoryStatus: 1,
  ...extra,
});

describe("QA T05a — valeurs bizarres renvoyées par Xibo", () => {
  it("lastAccessed absent, nul, en texte libre : hors ligne, sans planter la synchro", async () => {
    const xibo = fakeXibo(() => [
      display(1, { lastAccessed: undefined }),
      display(2, { lastAccessed: null }),
      display(3, { lastAccessed: "n'importe quoi" }),
    ]);
    expect(await syncScreens({ ...b.deps, xibo })).toMatchObject({ ok: true, updated: 3 });
    for (const id of [1, 2, 3]) {
      expect((await allScreens()).get(id)).toMatchObject({ online: false, lastSeenAt: null });
      expect(await stateOf(id)).toBe("offline");
    }
  });

  it("lastAccessed en texte « AAAA-MM-JJ HH:MM:SS » récent : en ligne", async () => {
    const paris = new Intl.DateTimeFormat("sv-SE", {
      timeZone: "Europe/Paris",
      dateStyle: "short",
      timeStyle: "medium",
    }).format(new Date(Date.now() - 60_000));
    const xibo = fakeXibo(() => [display(1, { lastAccessed: paris })]);
    await syncScreens({ ...b.deps, xibo });
    expect(await stateOf(1)).toBe("online");
  });

  it("loggedIn en texte : « 1 » = connecté, « 0 » / « oui » = non connecté", async () => {
    const xibo = fakeXibo(() => [
      display(1, { loggedIn: "1" }),
      display(2, { loggedIn: "0" }),
      display(3, { loggedIn: "oui" }),
    ]);
    await syncScreens({ ...b.deps, xibo });
    const rows = await allScreens();
    expect(rows.get(1)!.online).toBe(true);
    expect(rows.get(2)!.online).toBe(false);
    expect(rows.get(3)!.online).toBe(false);
  });

  it("mediaInventoryStatus inconnu : jamais « à jour », affiché « téléchargement »", async () => {
    const xibo = fakeXibo(() => [display(1, { mediaInventoryStatus: 7 }), display(3, { mediaInventoryStatus: "x" })]);
    await syncScreens({ ...b.deps, xibo });
    expect((await allScreens()).get(1)!.mediaStatus).toBeNull();
    expect(await stateOf(1)).toBe("downloading");
    expect(await stateOf(3)).toBe("downloading");
  });

  it("lastAccessed hors limites sur UN écran : les autres écrans sont quand même mis à jour", async () => {
    await syncScreens(b.deps);
    b.mock.control({ type: "displayOffline", displayId: 1 });
    const real = b.xibo;
    const xibo = {
      listDisplays: async () => {
        const list = await real.listDisplays();
        return list.map((d) => (d.displayId === 3 ? { ...d, lastAccessed: 1e13 } : d));
      },
    } as unknown as XiboClient;
    const result = await syncScreens({ ...b.deps, xibo }).catch((e: unknown) => ({ ok: "exception", e }));
    expect(result).toMatchObject({ ok: true });
    expect((await allScreens()).get(1)!.online).toBe(false);
  });

  it("dernier contact dans le futur (horloge du CMS déréglée) : l'écran ne reste pas « en ligne » indéfiniment", async () => {
    const inOneDay = nowSec() + 24 * 3600;
    const xibo = fakeXibo(() => [display(1, { lastAccessed: inOneDay })]);
    await syncScreens({ ...b.deps, xibo });
    // Le worker s'arrête : une heure plus tard, la page recalcule l'état.
    b.shift(3_600_000);
    expect(await stateOf(1)).toBe("offline");
  });
});

describe("QA T05a — écrans qui disparaissent", () => {
  it("disparaît 2 fois, revient, puis disparaît 2 fois : jamais « introuvable », compteur remis à zéro", async () => {
    await syncScreens(b.deps);
    const saved = b.mock.state.displays.get(1)!;
    b.mock.state.displays.delete(1);
    await syncScreens(b.deps);
    await syncScreens(b.deps);
    expect((await allScreens()).get(1)!.xiboMissingReads).toBe(2);
    b.mock.state.displays.set(1, saved);
    await syncScreens(b.deps);
    expect((await allScreens()).get(1)).toMatchObject({ xiboMissingReads: 0, xiboMissingAt: null });
    b.mock.state.displays.delete(1);
    await syncScreens(b.deps);
    await syncScreens(b.deps);
    expect((await allScreens()).get(1)).toMatchObject({ xiboMissingReads: 2, xiboMissingAt: null });
    expect(await stateOf(1)).not.toBe("missing");
  });

  it("disparaît 3 fois : introuvable ; l'écran reste attribué à son client ; la date ne bouge plus ensuite", async () => {
    await syncScreens(b.deps);
    b.mock.state.displays.delete(1);
    for (let i = 0; i < 3; i++) await syncScreens(b.deps);
    const first = (await allScreens()).get(1)!;
    expect(first.xiboMissingAt).toBeInstanceOf(Date);
    expect(first.clientId).toBe(b.ids.A);
    expect(await stateOf(1)).toBe("missing");
    // Le client voit toujours son écran (état « introuvable »), pas celui d'un autre.
    const data = createDataAccess(b.handle.db);
    expect((await data.screens.list(b.ctx.a)).map((s) => s.xiboDisplayId).sort()).toEqual([1, 3]);
    expect((await data.screens.list(b.ctx.b)).map((s) => s.xiboDisplayId)).toEqual([2]);

    b.shift(5 * 60_000);
    const result = await syncScreens(b.deps);
    expect(result).toMatchObject({ ok: true, newlyMissing: 0 });
    const later = (await allScreens()).get(1)!;
    expect(later.xiboMissingAt!.getTime()).toBe(first.xiboMissingAt!.getTime());
    expect(later.xiboMissingReads).toBe(4);
  });

  it("liste Xibo vide (tous les écrans absents) : rien d'« introuvable » avant 3 lectures", async () => {
    await syncScreens(b.deps);
    b.mock.state.displays.clear();
    await syncScreens(b.deps);
    await syncScreens(b.deps);
    for (const id of [1, 2, 3]) expect(await stateOf(id)).not.toBe("missing");
  });
});

describe("QA T05a — nouveaux écrans", () => {
  it("écran non autorisé (licensed = 0, ou « 0 ») : pas ajouté ; ajouté dès qu'il est autorisé", async () => {
    const list = [display(10, { licensed: 0 }), display(11, { licensed: "0" }), display(12, { licensed: undefined })];
    const xibo = fakeXibo(() => list);
    expect(await syncScreens({ ...b.deps, xibo })).toMatchObject({ created: 0 });
    list[0] = display(10, { licensed: 1 });
    expect(await syncScreens({ ...b.deps, xibo })).toMatchObject({ created: 1 });
    const row = (await allScreens()).get(10)!;
    expect(row.clientId).toBeNull();
  });

  it("deux écrans Xibo avec le même nom : deux lignes distinctes, non attribuées", async () => {
    const xibo = fakeXibo(() => [display(20, { display: "Vitrine" }), display(21, { display: "Vitrine" })]);
    expect(await syncScreens({ ...b.deps, xibo })).toMatchObject({ ok: true, created: 2 });
    const rows = await allScreens();
    expect(rows.get(20)).toMatchObject({ name: "Vitrine", clientId: null });
    expect(rows.get(21)).toMatchObject({ name: "Vitrine", clientId: null });
    // Aucun client ne les voit.
    const data = createDataAccess(b.handle.db);
    expect((await data.screens.list(b.ctx.a)).map((s) => s.xiboDisplayId).sort()).toEqual([1, 3]);
  });

  it("nom vide, très long ou avec balises : nom de remplacement / tronqué, stocké tel quel (pas interprété)", async () => {
    const xibo = fakeXibo(() => [
      display(30, { display: "   " }),
      display(31, { display: "x".repeat(5000) }),
      display(32, { display: "<script>alert(1)</script>" }),
    ]);
    await syncScreens({ ...b.deps, xibo });
    const rows = await allScreens();
    expect(rows.get(30)!.name).toBe("Écran Xibo 30");
    expect(rows.get(31)!.name.length).toBeLessThanOrEqual(200);
    expect(rows.get(32)!.name).toBe("<script>alert(1)</script>");
  });

  it("identifiants invalides (texte, négatif, décimal, doublon) : ignorés sans planter", async () => {
    const xibo = fakeXibo(() => [
      { displayId: "40", display: "texte", licensed: 1 },
      { displayId: -1, licensed: 1 },
      { displayId: 1.5, licensed: 1 },
      null,
      "chaîne",
      display(41),
      display(41, { display: "doublon" }),
    ]);
    expect(await syncScreens({ ...b.deps, xibo })).toMatchObject({ ok: true, created: 1 });
  });
});

describe("QA T05a — pannes", () => {
  it("Xibo alterne panne et succès : jamais plus d'une alerte active, résolue à chaque retour", async () => {
    await syncScreens(b.deps);
    for (let cycle = 0; cycle < 3; cycle++) {
      b.mock.control({ type: "http", path: "/api/display", status: 500, times: 2 });
      expect(await syncScreens(b.deps)).toMatchObject({ ok: false });
      expect(await syncScreens(b.deps)).toMatchObject({ ok: false });
      expect(await activeXiboAlerts()).toHaveLength(1);
      expect(await syncScreens(b.deps)).toMatchObject({ ok: true });
      expect(await activeXiboAlerts()).toHaveLength(0);
    }
    // Une alerte par panne (3 pannes), chacune résolue.
    const all = await b.handle.db.select().from(alerts).where(eq(alerts.type, XIBO_UNREACHABLE_ALERT));
    expect(all).toHaveLength(3);
    expect(all.every((a) => a.resolved)).toBe(true);
  });

  it("une page en échec au milieu de la pagination : aucun écran modifié, aucun compteur « absent » incrémenté", async () => {
    // Pagination d'un écran par page ; on ajoute des écrans pour avoir plusieurs pages.
    const xibo = createXiboClient({ url: b.mock.url, clientId: "exemple", clientSecret: MOCK_XIBO_CLIENT_SECRET, retries: 0, timeoutMs: 1000, pageSize: 1 });
    const deps = { ...b.deps, xibo };
    expect(await syncScreens(deps)).toMatchObject({ ok: true, updated: 3 });
    b.mock.control({ type: "displayOffline", displayId: 1 });
    b.mock.control({ type: "displayOnline", displayId: 2 });
    const before = await snapshot();

    // Page 1 OK, page 2 en panne : si on gardait la page 1, l'écran 1 passerait hors
    // ligne et les écrans 2 et 3 seraient comptés « absents ».
    b.mock.control({ type: "http", path: "/api/display", status: 500, skip: 1, times: 1 });
    expect(await syncScreens(deps)).toMatchObject({ ok: false });
    expect(await snapshot()).toEqual(before);
    expect(await activeXiboAlerts()).toHaveLength(1);

    // Panne sur la dernière page.
    b.mock.control({ type: "http", path: "/api/display", network: true, skip: 2, times: 1 });
    expect(await syncScreens(deps)).toMatchObject({ ok: false });
    expect(await snapshot()).toEqual(before);

    // Retour à la normale : tout est appliqué d'un coup.
    expect(await syncScreens(deps)).toMatchObject({ ok: true, updated: 3 });
    const rows = await allScreens();
    expect(rows.get(1)!.online).toBe(false);
    expect(rows.get(2)!.online).toBe(true);
    expect(await activeXiboAlerts()).toHaveLength(0);
  });

  // Tour 2 (décision du Chef, point 7) : une valeur qui ferait échouer l'écriture d'UN
  // écran n'empêche plus la mise à jour des autres (avant : tout ou rien).
  it("valeur qui ferait échouer l'écriture d'un écran : écran ignoré, les autres sont mis à jour", async () => {
    await syncScreens(b.deps);
    b.mock.control({ type: "displayOffline", displayId: 1 });
    b.mock.control({ type: "displayOffline", displayId: 3 });
    // Identifiant énorme pour la colonne integer.
    const real = b.xibo;
    const xibo = {
      listDisplays: async () => [...(await real.listDisplays()), display(2 ** 40)],
    } as unknown as XiboClient;
    expect(await syncScreens({ ...b.deps, xibo })).toMatchObject({ ok: true, created: 0 });
    const rows = await snapshot();
    expect(rows.map((r) => r.xiboDisplayId)).toEqual([1, 2, 3]);
    expect(rows.find((r) => r.xiboDisplayId === 1)!.online).toBe(false);
    expect(rows.find((r) => r.xiboDisplayId === 3)!.online).toBe(false);
  });
});
