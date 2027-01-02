// T70 : après une interruption, un écran déjà « hors ligne » avant elle et pas
// revu depuis le reste ; les autres gardent leur délai (T65). Fonctions pures.
import { describe, expect, it } from "vitest";
import { computeScreenState } from "@/server/screens/status";
import { isResuming, nextHeartbeat, wasOfflineBeforeInterruption, type Heartbeat } from "./rules";

const MIN = 60_000;
const START = new Date("2026-12-17T10:00:00Z");
const clock = (start: Date) => (minute: number) => new Date(start.getTime() + minute * MIN);
const at = clock(START);

/** Signe de vie après une suite de synchros (minute, réussie ?). */
function play(turns: readonly (readonly [number, boolean])[], options: { when?: typeof at; threshold?: number } = {}): Heartbeat {
  const when = options.when ?? at;
  let heartbeat: Heartbeat | null = null;
  for (const [minute, ok] of turns) heartbeat = nextHeartbeat(heartbeat, when(minute), ok, MIN, options.threshold);
  return heartbeat!;
}
const ok = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => [from + i, true] as const);
const ko = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => [from + i, false] as const);
/** État d'un écran dit « connecté » ou non par Xibo, vu pour la dernière fois à la minute `seen`. */
const state = (hb: Heartbeat, minute: number, seen: number | null, options: { when?: typeof at; threshold?: number; online?: boolean } = {}) =>
  computeScreenState(
    { online: options.online ?? false, mediaStatus: "up_to_date", lastSeenAt: seen === null ? null : (options.when ?? at)(seen) },
    (options.when ?? at)(minute),
    options.threshold,
    hb,
  );

describe("une coupure", () => {
  // Synchros de 0 à 30, Xibo en panne de 31 à 59, de retour à 60.
  const back = play([...ok(0, 30), ...ko(31, 59), [60, true]]);

  it("référence : la dernière synchro réussie AVANT la coupure", () => {
    expect(back).toEqual({ lastRunAt: at(60), lastSyncOkAt: at(60), resumedAt: at(60), okBeforeInterruptionAt: at(30) });
  });

  it.each([
    ["éteint depuis longtemps", -120, "offline"],
    ["éteint depuis un peu plus que le seuil", 19.99, "offline"],
    ["pile au seuil : encore en ligne à la dernière synchro", 20, "unknown"],
    ["vu juste avant la coupure", 30, "unknown"],
    ["vu pendant la coupure (Xibo répondait aux écrans, pas à nous)", 45, "unknown"],
    ["jamais vu", null, "offline"],
  ] as const)("%s", (_name, seen, expected) => {
    expect(state(back, 60, seen)).toBe(expected);
  });

  it("écran revenu : en ligne tout de suite, même s'il était éteint avant", () => {
    expect(state(back, 60, 59.9, { online: true })).toBe("online");
  });

  it("pendant la coupure : d'abord le dernier état connu, puis inconnu, même pour un écran déjà éteint", () => {
    const cut = play([...ok(0, 30), ...ko(31, 40)]);
    expect(state(cut, 35, -120)).toBe("offline");
    expect(state(cut, 36, -120)).toBe("unknown");
  });

  it("délai de reprise fini : tout écran muet est hors ligne", () => {
    const after = play([...ok(0, 30), ...ko(31, 59), ...ok(60, 71)]);
    expect(state(after, 71, 30)).toBe("offline");
    expect(isResuming(after, at(71))).toBe(false);
  });

  it("worker arrêté (aucun passage noté) : même résultat", () => {
    const stopped = play([...ok(0, 30), [60, true]]);
    expect(stopped.okBeforeInterruptionAt).toEqual(at(30));
    expect(state(stopped, 60, 10)).toBe("offline");
    expect(state(stopped, 60, 25)).toBe("unknown");
  });

  it("la date de la page ne compte pas : la même réponse 4 minutes plus tard", () => {
    for (const minute of [60, 64]) {
      expect(state(back, minute, 21)).toBe("unknown");
      expect(state(back, minute, 19)).toBe("offline");
    }
  });
});

describe("plusieurs coupures", () => {
  it("nouvelle coupure pendant la reprise : la référence reste celle d'avant la PREMIÈRE", () => {
    const hb = play([...ok(0, 30), ...ko(31, 59), ...ok(60, 63), [64, false], [65, true]]);
    expect(hb).toMatchObject({ resumedAt: at(65), okBeforeInterruptionAt: at(30) });
    // Allumé à la minute 30, pas encore revu : jamais « hors ligne » à cause de nous.
    expect(state(hb, 65, 30)).toBe("unknown");
    expect(state(hb, 65, 5)).toBe("offline");
  });

  it("nouvelle coupure après une reprise terminée : la référence avance", () => {
    const hb = play([...ok(0, 30), ...ko(31, 59), ...ok(60, 80), [81, false], [82, true]]);
    expect(hb.okBeforeInterruptionAt).toEqual(at(80));
    expect(state(hb, 82, 30)).toBe("offline");
    expect(state(hb, 82, 75)).toBe("unknown");
  });

  it("Xibo rate une synchro sur deux pendant 2 h : éteint avant → hors ligne à chaque tour ; allumé avant → jamais", () => {
    const turns: (readonly [number, boolean])[] = [...ok(0, 30)];
    for (let minute = 31; minute <= 150; minute++) {
      turns.push([minute, minute % 2 === 0]);
      const hb = play(turns);
      expect(state(hb, minute, 15), `minute ${minute}`).toBe("offline");
      if (minute >= 41) expect(state(hb, minute, 30), `minute ${minute}`).toBe("unknown");
      expect(state(hb, minute, minute - 1, { online: true }), `minute ${minute}`).toBe("online");
    }
  });

  it("coupures pendant que Xibo n'avait encore jamais répondu : aucune référence, personne n'est accusé", () => {
    const hb = play([[0, false], [1, true], [2, false], [3, true]]);
    expect(hb.okBeforeInterruptionAt ?? null).toBeNull();
    expect(state(hb, 3, -120)).toBe("unknown");
  });
});

describe("réglages et données inhabituelles", () => {
  it("seuil plus long (30 min) : une synchro faite pendant ce délai ne sert pas de référence", () => {
    const turns = [...ok(0, 60), ...ko(61, 99), ...ok(100, 120), [121, false], [122, true]] as const;
    const hb = play(turns, { threshold: 30 });
    expect(hb.okBeforeInterruptionAt).toEqual(at(60));
    expect(state(hb, 122, 40, { threshold: 30 })).toBe("unknown");
    expect(state(hb, 122, 20, { threshold: 30 })).toBe("offline");
    // Avec le seuil de 10 min, la reprise était finie à la minute 120.
    expect(play(turns).okBeforeInterruptionAt).toEqual(at(120));
  });

  it("ligne écrite avant T70 (pas de référence) : comme avant, état inconnu pendant la reprise", () => {
    const old: Heartbeat = { lastRunAt: at(60), lastSyncOkAt: at(60), resumedAt: at(60) };
    expect(state(old, 60, -120)).toBe("unknown");
    expect(state({ ...old, okBeforeInterruptionAt: null }, 60, -120)).toBe("unknown");
  });

  it("référence dans le futur (horloge corrigée) : ni enregistrée, ni crue", () => {
    const ahead: Heartbeat = { lastRunAt: at(61), lastSyncOkAt: at(60), resumedAt: null };
    expect(nextHeartbeat(ahead, at(0), true, MIN).okBeforeInterruptionAt ?? null).toBeNull();
    const hb: Heartbeat = { lastRunAt: at(0), lastSyncOkAt: at(0), resumedAt: at(0), okBeforeInterruptionAt: at(60) };
    expect(wasOfflineBeforeInterruption(hb, at(-5), at(0))).toBe(false);
  });

  it.each([
    ["printemps (2 h → 3 h)", new Date("2026-03-29T00:30:00Z")],
    ["automne (3 h → 2 h)", new Date("2026-10-25T00:30:00Z")],
  ])("changement d'heure pendant la coupure, %s : mêmes réponses", (_name, start) => {
    const when = clock(start);
    const hb = play([...ok(0, 20), ...ko(21, 49), [50, true]], { when });
    expect(hb.okBeforeInterruptionAt).toEqual(when(20));
    expect(state(hb, 50, 9, { when })).toBe("offline");
    expect(state(hb, 50, 11, { when })).toBe("unknown");
  });
});
