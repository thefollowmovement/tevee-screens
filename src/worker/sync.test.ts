// Synchro des états des écrans contre le Xibo simulé.
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { createDataAccess } from "@/server/auth";
import { alerts, screens } from "@/server/db/schema";
import { computeScreenState } from "@/server/screens/status";
import { createXiboClient } from "@/server/xibo";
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
const activeXiboAlerts = async () =>
  (await b.handle.db.select().from(alerts).where(eq(alerts.type, XIBO_UNREACHABLE_ALERT))).filter((a) => !a.resolved);

describe("synchro des états", () => {
  it("écran en ligne, hors ligne, en téléchargement : bons états en base", async () => {
    const result = await syncScreens(b.deps);
    expect(result).toMatchObject({ ok: true, updated: 3, created: 0 });
    const rows = await allScreens();
    expect(rows.get(1)).toMatchObject({ online: true, mediaStatus: "up_to_date" });
    expect(rows.get(2)).toMatchObject({ online: false, mediaStatus: "out_of_date" });
    expect(rows.get(3)).toMatchObject({ online: true, mediaStatus: "downloading" });
    expect(rows.get(1)!.lastSeenAt).toBeInstanceOf(Date);
    expect(await stateOf(1)).toBe("online");
    expect(await stateOf(2)).toBe("offline");
    expect(await stateOf(3)).toBe("downloading");
  });

  it("un écran qui se déconnecte passe hors ligne (loggedIn = 0)", async () => {
    await syncScreens(b.deps);
    b.mock.control({ type: "displayOffline", displayId: 1 });
    await syncScreens(b.deps);
    expect(await stateOf(1)).toBe("offline");
    b.mock.control({ type: "displayOnline", displayId: 1 });
    await syncScreens(b.deps);
    expect(await stateOf(1)).toBe("online");
  });

  it("seuil : connecté mais sans contact depuis plus de 10 min = hors ligne", async () => {
    // Le mock rafraîchit le dernier contact des écrans connectés ; on avance l'horloge du worker.
    b.shift(10 * 60_000 - 5_000);
    await syncScreens(b.deps);
    expect((await allScreens()).get(1)!.online).toBe(true);
    b.shift(10 * 60_000 + 5_000);
    await syncScreens(b.deps);
    expect((await allScreens()).get(1)!.online).toBe(false);
    expect(await stateOf(1)).toBe("offline");
  });

  it("seuil au changement d'heure : contact à 02:55 (été), lecture à 02:05 (hiver) = en ligne", async () => {
    // Le dernier contact vient de Xibo (horodatage Unix) : le calcul est en temps réel.
    const lastAccessed = Date.parse("2026-10-25T00:55:00Z") / 1000;
    const d = b.mock.state.displays.get(2)!;
    d.lastAccessed = lastAccessed;
    // Le mock rafraîchit le contact des écrans connectés : on prend l'écran 2
    // (loggedIn = 0, contact non rafraîchi) pour contrôler la valeur stockée,
    // puis on vérifie le calcul du seuil sur cette valeur, de part et d'autre de 10 min.
    await syncScreens({ ...b.deps, now: () => new Date("2026-10-25T01:05:00Z") });
    const row = (await allScreens()).get(2)!;
    expect(row.lastSeenAt).toEqual(new Date(lastAccessed * 1000));
    expect(
      computeScreenState({ ...row, online: true }, new Date("2026-10-25T01:05:00Z"), 10),
    ).not.toBe("offline");
    expect(computeScreenState({ ...row, online: true }, new Date("2026-10-25T01:05:01Z"), 10)).toBe("offline");
  });

  it("un écran Xibo autorisé inconnu est ajouté comme non attribué ; non autorisé : ignoré", async () => {
    const base = { ...b.mock.state.displays.get(1)! };
    b.mock.state.displays.set(7, { ...base, displayId: 7, display: "Nouvel écran vitrine", displayGroupId: 7 });
    b.mock.state.displays.set(8, { ...base, displayId: 8, display: "Pas autorisé", displayGroupId: 8, authorised: 0 });
    const result = await syncScreens(b.deps);
    expect(result).toMatchObject({ ok: true, created: 1 });
    const rows = await allScreens();
    expect(rows.get(7)).toMatchObject({ clientId: null, name: "Nouvel écran vitrine", online: true });
    expect(rows.has(8)).toBe(false);
    // Visible de l'admin global seulement, pas des clients.
    const data = createDataAccess(b.handle.db);
    const unassigned = await data.screens.list(b.ctx.admin, { unassignedOnly: true });
    expect(unassigned.map((s) => s.xiboDisplayId)).toEqual([7]);
    expect((await data.screens.list(b.ctx.a)).map((s) => s.xiboDisplayId).sort()).toEqual([1, 3]);
    // Deuxième synchro : pas de doublon.
    expect(await syncScreens(b.deps)).toMatchObject({ created: 0 });
  });

  it("un écran disparu de Xibo n'est déclaré introuvable qu'après 3 lectures consécutives", async () => {
    await syncScreens(b.deps);
    const saved = b.mock.state.displays.get(3)!;
    b.mock.state.displays.delete(3);

    await syncScreens(b.deps);
    let row = (await allScreens()).get(3)!;
    expect(row).toMatchObject({ xiboMissingReads: 1, xiboMissingAt: null, online: true });
    await syncScreens(b.deps);
    row = (await allScreens()).get(3)!;
    expect(row).toMatchObject({ xiboMissingReads: 2, xiboMissingAt: null });
    expect(await stateOf(3)).toBe("downloading");

    await syncScreens(b.deps);
    row = (await allScreens()).get(3)!;
    expect(row.xiboMissingReads).toBe(3);
    expect(row.xiboMissingAt).toBeInstanceOf(Date);
    expect(row.online).toBe(false);
    expect(await stateOf(3)).toBe("missing");

    // Il revient : compteur remis à zéro.
    b.mock.state.displays.set(3, saved);
    await syncScreens(b.deps);
    row = (await allScreens()).get(3)!;
    expect(row).toMatchObject({ xiboMissingReads: 0, xiboMissingAt: null });
    expect(await stateOf(3)).toBe("downloading");
  });

  it("une lecture manquante isolée ne compte pas si l'écran revient au tour suivant", async () => {
    const saved = b.mock.state.displays.get(1)!;
    b.mock.state.displays.delete(1);
    await syncScreens(b.deps);
    await syncScreens(b.deps);
    b.mock.state.displays.set(1, saved);
    await syncScreens(b.deps);
    b.mock.state.displays.delete(1);
    await syncScreens(b.deps);
    expect((await allScreens()).get(1)).toMatchObject({ xiboMissingReads: 1, xiboMissingAt: null });
  });
});

describe("Xibo en panne", () => {
  const snapshot = async () =>
    (await b.handle.db.select().from(screens)).map((s) => ({ ...s })).sort((x, y) => x.xiboDisplayId - y.xiboDisplayId);

  const pannes: [string, () => void][] = [
    ["erreur 500", () => b.mock.control({ type: "http", path: "/api/display", status: 500 })],
    ["délai dépassé", () => b.mock.control({ type: "http", path: "/api/display", delayMs: 1500 })],
    ["connexion coupée", () => b.mock.control({ type: "http", path: "/api/display", network: true })],
    ["token refusé (401 persistant)", () => b.mock.control({ type: "http", path: "/api/display", status: 401 })],
    ["page HTML à la place du JSON", () => b.mock.control({ type: "http", path: "/api/display", body: "<html>maintenance</html>" })],
  ];

  for (const [nom, panne] of pannes) {
    it(`${nom} : rien n'est modifié, une seule alerte, résolue au retour de Xibo`, async () => {
      await syncScreens(b.deps);
      b.mock.state.displays.delete(3); // même un écran absent ne doit pas être compté pendant la panne
      const before = await snapshot();
      panne();

      for (let i = 0; i < 3; i++) {
        expect(await syncScreens(b.deps)).toMatchObject({ ok: false });
      }
      expect(await snapshot()).toEqual(before);
      const active = await activeXiboAlerts();
      expect(active).toHaveLength(1);
      expect(active[0]).toMatchObject({ clientId: null, level: "critical" });
      expect(active[0]!.message).toMatch(/^Xibo est injoignable/);
      expect(active[0]!.message).not.toContain("exemple"); // pas d'identifiant
      expect(active[0]!.message).not.toContain(MOCK_XIBO_CLIENT_SECRET); // pas de secret
      expect(b.logs.some((l) => l.level === "error" && /rien n'est modifié/.test(l.message))).toBe(true);

      b.mock.clearFaults();
      expect(await syncScreens(b.deps)).toMatchObject({ ok: true });
      expect(await activeXiboAlerts()).toHaveLength(0);
      const resolved = await b.handle.db.select().from(alerts).where(eq(alerts.type, XIBO_UNREACHABLE_ALERT));
      expect(resolved).toHaveLength(1);
      expect(resolved[0]).toMatchObject({ resolved: true });
      expect(resolved[0]!.resolvedAt).toBeInstanceOf(Date);
    });
  }

  it("token expiré : renouvelé automatiquement, la synchro réussit sans alerte", async () => {
    await syncScreens(b.deps);
    b.mock.control({ type: "expireTokens" });
    expect(await syncScreens(b.deps)).toMatchObject({ ok: true, updated: 3 });
    expect(await activeXiboAlerts()).toHaveLength(0);
  });

  it("identifiants refusés : rien n'est modifié, alerte sans le secret", async () => {
    await syncScreens(b.deps);
    const before = await snapshot();
    const mauvais = createXiboClient({
      url: b.mock.url,
      clientId: "exemple",
      clientSecret: "secret-errone-tres-reconnaissable",
      retries: 0,
      timeoutMs: 1000,
    });
    expect(await syncScreens({ ...b.deps, xibo: mauvais })).toMatchObject({ ok: false });
    expect(await snapshot()).toEqual(before);
    const [alert] = await activeXiboAlerts();
    expect(alert!.message).not.toContain("secret-errone-tres-reconnaissable");
    expect(b.logs.map((l) => l.message).join("\n")).not.toContain("secret-errone-tres-reconnaissable");
  });

  it("deux synchros en échec en parallèle ne créent pas deux alertes", async () => {
    b.mock.control({ type: "http", path: "/api/display", status: 500 });
    await Promise.all([syncScreens(b.deps), syncScreens(b.deps), syncScreens(b.deps)]);
    expect(await activeXiboAlerts()).toHaveLength(1);
  });
});
