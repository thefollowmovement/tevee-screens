// T65 : règle unique « worker et Xibo vont-ils bien ? », signe de vie à
// enregistrer, et état d'un écran qui en découle. Fonctions pures.
import { describe, expect, it } from "vitest";
import { computeScreenState } from "@/server/screens/status";
import {
  nextHeartbeat,
  screenStatesKnown,
  SERVICE_DOWN_AFTER_MS,
  serviceStatus,
  STATES_UNKNOWN_AFTER_MS,
  type Heartbeat,
} from "./rules";

const MIN = 60_000;
const NOW = new Date("2026-12-17T10:00:00Z");
const ago = (ms: number, now = NOW) => new Date(now.getTime() - ms);
const beat = (run: number, ok: number | null, resumed: number | null = null, now = NOW): Heartbeat => ({
  lastRunAt: ago(run, now),
  lastSyncOkAt: ok === null ? null : ago(ok, now),
  resumedAt: resumed === null ? null : ago(resumed, now),
});
const status = (hb: Heartbeat | null, now = NOW) => serviceStatus(hb, now, SERVICE_DOWN_AFTER_MS);

describe("état du service", () => {
  it("aucune ligne : jamais démarré", () => expect(status(null)).toEqual({ kind: "never_started" }));

  it("exactement 10 min : tout va bien ; une milliseconde de plus : worker silencieux", () => {
    expect(status(beat(10 * MIN, 10 * MIN))).toEqual({ kind: "ok" });
    expect(status(beat(10 * MIN + 1, 10 * MIN + 1))).toEqual({ kind: "worker_silent", since: ago(10 * MIN + 1) });
  });

  it("le worker passe mais Xibo ne répond plus : Xibo injoignable, depuis la dernière réussite", () => {
    expect(status(beat(MIN, 10 * MIN))).toEqual({ kind: "ok" });
    expect(status(beat(MIN, 10 * MIN + 1))).toEqual({ kind: "xibo_unreachable", since: ago(10 * MIN + 1) });
    expect(status(beat(MIN, null))).toEqual({ kind: "xibo_unreachable", since: null });
  });

  it("worker arrêté après une panne de Xibo : c'est le worker qu'il faut regarder d'abord", () => {
    expect(status(beat(20 * MIN, 50 * MIN))).toMatchObject({ kind: "worker_silent", since: ago(20 * MIN) });
  });

  it("date loin dans le futur (horloge déréglée) : ne prouve rien", () => {
    expect(status(beat(-5 * MIN, -5 * MIN)).kind).toBe("ok");
    expect(status(beat(-5 * MIN - 1, -5 * MIN - 1)).kind).toBe("worker_silent");
  });

  it("états des écrans : connus jusqu'à 5 min pile après la dernière synchro réussie ; connus sans aucune ligne", () => {
    expect(screenStatesKnown(null, NOW)).toBe(true);
    expect(screenStatesKnown(beat(STATES_UNKNOWN_AFTER_MS, STATES_UNKNOWN_AFTER_MS), NOW)).toBe(true);
    expect(screenStatesKnown(beat(MIN, STATES_UNKNOWN_AFTER_MS + 1), NOW)).toBe(false);
    expect(screenStatesKnown(beat(MIN, null), NOW)).toBe(false);
  });

  it.each([
    ["octobre (l'heure de 2 h existe deux fois)", "2026-10-25T01:04:00Z"],
    ["mars (l'heure de 2 h n'existe pas)", "2027-03-28T01:04:00Z"],
  ])("changement d'heure de %s : on compte des minutes réelles", (_label, iso) => {
    const now = new Date(iso);
    // 8 minutes réelles à cheval sur le changement : ni une heure de plus, ni une heure de moins.
    expect(status(beat(8 * MIN, 8 * MIN, null, now), now).kind).toBe("ok");
    expect(status(beat(11 * MIN, 11 * MIN, null, now), now).kind).toBe("worker_silent");
    expect(screenStatesKnown(beat(4 * MIN, 4 * MIN, null, now), now)).toBe(true);
    expect(screenStatesKnown(beat(6 * MIN, 6 * MIN, null, now), now)).toBe(false);
  });
});

describe("signe de vie à enregistrer", () => {
  it("première synchro : réussie, pas une reprise ; ratée, aucune réussite connue", () => {
    expect(nextHeartbeat(null, NOW, true)).toEqual({ lastRunAt: NOW, lastSyncOkAt: NOW, resumedAt: null });
    expect(nextHeartbeat(null, NOW, false)).toEqual({ lastRunAt: NOW, lastSyncOkAt: null, resumedAt: null });
  });

  it("synchro ratée : le passage avance, la dernière réussite reste", () => {
    expect(nextHeartbeat(beat(MIN, MIN), NOW, false)).toEqual({ lastRunAt: NOW, lastSyncOkAt: ago(MIN), resumedAt: null });
  });

  it("réussite après un échec, ou après plus de 5 min de silence : reprise ; sinon non", () => {
    expect(nextHeartbeat(beat(MIN, 2 * MIN), NOW, true).resumedAt).toEqual(NOW);
    expect(nextHeartbeat(beat(MIN, null), NOW, true).resumedAt).toEqual(NOW);
    expect(nextHeartbeat(beat(5 * MIN + 1, 5 * MIN + 1), NOW, true).resumedAt).toEqual(NOW);
    expect(nextHeartbeat(beat(5 * MIN, 5 * MIN), NOW, true).resumedAt).toBeNull();
    // Synchros volontairement espacées (toutes les 6 min) : pas une interruption ; 3 tours manqués, si.
    expect(nextHeartbeat(beat(6 * MIN, 6 * MIN), NOW, true, 6 * MIN).resumedAt).toBeNull();
    expect(nextHeartbeat(beat(19 * MIN, 19 * MIN), NOW, true, 6 * MIN).resumedAt).toEqual(NOW);
    // Une reprise passée est gardée.
    expect(nextHeartbeat(beat(MIN, MIN, 3 * MIN), NOW, true).resumedAt).toEqual(ago(3 * MIN));
  });
});

describe("état d'un écran", () => {
  const screen = (lastSeen: number, over = {}) => ({
    online: true,
    mediaStatus: "up_to_date" as const,
    lastSeenAt: ago(lastSeen),
    ...over,
  });

  it("sans signe de vie : règle d'avant", () => {
    expect(computeScreenState(screen(11 * MIN), NOW, 10, null)).toBe("offline");
    expect(computeScreenState(screen(9 * MIN), NOW, 10, null)).toBe("online");
  });

  it("worker ou Xibo muet depuis plus de 5 min : inconnu, même si l'écran paraît en ligne ; « introuvable » reste", () => {
    for (const hb of [beat(6 * MIN, 6 * MIN), beat(MIN, 6 * MIN), beat(MIN, null)]) {
      expect(computeScreenState(screen(7 * MIN), NOW, 10, hb)).toBe("unknown");
      expect(computeScreenState(screen(60 * MIN, { online: false }), NOW, 10, hb)).toBe("unknown");
      expect(computeScreenState(screen(MIN, { xiboMissingAt: NOW }), NOW, 10, hb)).toBe("missing");
    }
  });

  it("invariant : un écran en ligne à la dernière synchro n'est jamais dit hors ligne ensuite, quel que soit le seuil", () => {
    for (const threshold of [1, 2, 5, 10, 60]) {
      for (let silence = 0; silence <= 120; silence += 0.5) {
        for (const workerAlive of [true, false]) {
          // Vu par Xibo 30 s avant la dernière synchro réussie, puis plus aucune nouvelle.
          const hb = beat(workerAlive ? 0 : silence * MIN, silence * MIN);
          const state = computeScreenState(screen(silence * MIN + 30_000), NOW, threshold, hb);
          expect(state, `seuil ${threshold}, silence ${silence}`).toBe(silence <= 5 ? "online" : "unknown");
        }
      }
    }
  });

  it("vraiment hors ligne d'après une synchro récente : dit hors ligne", () => {
    expect(computeScreenState(screen(30 * MIN), NOW, 10, beat(MIN, MIN))).toBe("offline");
    expect(computeScreenState(screen(MIN, { online: false }), NOW, 10, beat(MIN, MIN))).toBe("offline");
  });

  it("retour après une panne : l'écran a le temps de recontacter Xibo avant d'être dit hors ligne", () => {
    const off = screen(60 * MIN, { online: false });
    expect(computeScreenState(off, NOW, 10, beat(0, 0, 0))).toBe("unknown");
    expect(computeScreenState(off, NOW, 10, beat(0, 0, 10 * MIN))).toBe("unknown");
    expect(computeScreenState(off, NOW, 10, beat(0, 0, 10 * MIN + 1))).toBe("offline");
    // Seuil très court : 5 minutes au moins.
    expect(computeScreenState(off, NOW, 1, beat(0, 0, 4 * MIN))).toBe("unknown");
    // Reprise datée loin dans le futur (horloge déréglée) : ignorée, sinon l'écran ne serait jamais signalé.
    expect(computeScreenState(off, NOW, 10, beat(0, 0, -5 * MIN))).toBe("unknown");
    expect(computeScreenState(off, NOW, 10, beat(0, 0, -60 * MIN))).toBe("offline");
    // Déjà revenu : en ligne tout de suite.
    expect(computeScreenState(screen(0), NOW, 10, beat(0, 0, 0))).toBe("online");
  });
});
