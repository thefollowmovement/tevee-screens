// QA T70 : coupures tirées au hasard, minute par minute, sur la règle pure (sans
// base). Quatre pannes : worker arrêté, Xibo sourd pour nous seulement, Xibo
// arrêté pour tout le monde, les deux ensemble. Oracle : ce que l'écran fait
// VRAIMENT, jamais la règle elle-même.
import { describe, expect, it } from "vitest";
import { computeScreenState, isScreenOnline } from "@/server/screens/status";
import { nextHeartbeat, screenStatesKnown, type Heartbeat } from "./rules";

const MIN = 60_000;
const START = Date.parse("2026-10-24T22:30:00Z"); // le passage à l'heure d'hiver tombe dans la série
const at = (minute: number) => new Date(START + minute * MIN);

/** Tirage reproductible (mulberry32). */
function random(seed: number) {
  let s = seed;
  return () => {
    s = (s + 0x6d2b79f5) | 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
}

type Mode = "sain" | "worker" | "api" | "xibo" | "tout";
interface Sim {
  mode: (minute: number) => Mode;
  /** L'écran est-il allumé à cette minute ? */
  power: Record<string, (minute: number) => boolean>;
  /** Un écran allumé contacte Xibo toutes les `contactEvery` minutes. */
  contactEvery: number;
  syncEvery: number;
  threshold: number;
  minutes: number;
}
interface View {
  minute: number;
  name: string;
  state: string;
  /** Même écran, même instant, sans la référence de T70 (règle de T65). */
  t65: string;
  known: boolean;
  synced: boolean;
  lastSeen: number | null;
}

function simulate(sim: Sim, look: (view: View) => void) {
  let heartbeat: Heartbeat | null = null;
  const names = Object.keys(sim.power);
  const contact: Record<string, number> = Object.fromEntries(names.map((n) => [n, sim.power[n]!(0) ? 0 : -120]));
  const row: Record<string, { online: boolean; lastSeen: number | null }> = Object.fromEntries(
    names.map((n) => [n, { online: false, lastSeen: null }]),
  );
  for (let minute = 1; minute <= sim.minutes; minute++) {
    const mode = sim.mode(minute);
    const xiboUp = mode !== "xibo" && mode !== "tout";
    names.forEach((n, i) => {
      if (xiboUp && sim.power[n]!(minute) && (minute + i) % sim.contactEvery === 0) contact[n] = minute;
    });
    const workerUp = mode !== "worker" && mode !== "tout";
    const synced = workerUp && minute % sim.syncEvery === 0;
    if (synced) {
      const ok = mode === "sain";
      heartbeat = nextHeartbeat(heartbeat, at(minute), ok, sim.syncEvery * MIN, sim.threshold);
      if (ok) {
        for (const n of names) {
          const lastSeen = contact[n]!;
          row[n] = { lastSeen, online: isScreenOnline({ loggedIn: true, lastSeenAt: at(lastSeen) }, at(minute), sim.threshold) };
        }
      }
    }
    if (!heartbeat?.lastSyncOkAt) continue;
    for (const n of names) {
      const r = row[n]!;
      // Page ouverte 30 s après la synchro.
      const now = new Date(at(minute).getTime() + 30_000);
      const screen = { online: r.online, mediaStatus: "up_to_date" as const, lastSeenAt: r.lastSeen === null ? null : at(r.lastSeen) };
      look({
        minute,
        name: n,
        state: computeScreenState(screen, now, sim.threshold, heartbeat),
        t65: computeScreenState(screen, now, sim.threshold, { ...heartbeat, okBeforeInterruptionAt: null }),
        known: screenStatesKnown(heartbeat, now),
        synced: synced && mode === "sain",
        lastSeen: r.lastSeen,
      });
    }
  }
}

/** Phases au hasard : durées courtes et longues, les quatre pannes. */
function randomModes(rnd: () => number, minutes: number, flaky: boolean): Mode[] {
  // Démarrage sans panne : sans aucune synchro réussie avant, il n'y a pas de référence (voir rules.t70.test.ts).
  const modes: Mode[] = ["sain", "sain", "sain"];
  while (modes.length <= minutes) {
    const broken = rnd() < 0.55;
    const mode: Mode = broken ? (["worker", "api", "xibo", "tout"] as const)[Math.floor(rnd() * 4)]! : "sain";
    const length = 1 + Math.floor(rnd() * (flaky ? 4 : broken ? 45 : 40));
    for (let i = 0; i < length; i++) modes.push(mode);
  }
  return modes;
}

const always = () => true;
const never = () => false;

describe("300 séries au hasard de 10 h", () => {
  it.each([
    ["pannes longues", false, 10, 1],
    ["coupures très rapprochées", true, 10, 1],
    ["synchro toutes les 2 min", false, 10, 2],
    ["seuil de 30 min, coupures rapprochées", true, 30, 2],
  ] as const)("%s : allumé jamais accusé, éteint jamais blanchi", (_name, flaky, threshold, syncEvery) => {
    let restored = 0;
    let duringGrace = 0;
    for (let seed = 1; seed <= 75; seed++) {
      const rnd = random(seed * 7919 + threshold + syncEvery);
      const minutes = 600;
      const modes = randomModes(rnd, minutes, flaky);
      const diesAt = 60 + Math.floor(rnd() * 400);
      const contactEvery = 1 + (seed % 4);
      const returnsAt = 60 + Math.floor(rnd() * 400);
      /** Écrans muets déjà annoncés « hors ligne » : dernier contact connu à ce moment. */
      const declared = new Map<string, number | null>();
      simulate(
        {
          mode: (m) => modes[m]!,
          power: { allumé: always, éteint: never, meurt: (m) => m < diesAt, revient: (m) => m >= returnsAt },
          contactEvery,
          syncEvery,
          threshold,
          minutes,
        },
        (v) => {
          const where = `tirage ${seed}, minute ${v.minute}, ${v.name}`;
          // T70 n'accuse jamais un écran allumé que T65 n'accusait pas. T65 peut se tromper si deux arrêts
          // de 5 min au plus, invisibles pour nous, tombent pile sur deux contacts espacés de 4 min.
          if (v.name === "allumé" && (contactEvery < 4 || v.t65 !== "offline")) expect(v.state, where).not.toBe("offline");
          if (v.name === "éteint") expect(v.state, where).toBe(v.known ? "offline" : "unknown");
          if (v.name === "meurt" && v.minute < diesAt && (contactEvery < 4 || v.t65 !== "offline")) expect(v.state, where).not.toBe("offline");
          if (v.name === "revient" && v.minute < returnsAt) expect(v.state, where).toBe(v.known ? "offline" : "unknown");
          // Revenu et revu : plus jamais « hors ligne ».
          if (v.name === "revient" && v.lastSeen !== null && v.lastSeen >= returnsAt && contactEvery < 4) expect(v.state, where).not.toBe("offline");
          // Dit « hors ligne » et pas revu depuis : il le reste, quelle que soit la suite de coupures.
          if (declared.has(v.name) && declared.get(v.name) === v.lastSeen && v.known) expect(v.state, where).toBe("offline");
          if (v.state === "offline") declared.set(v.name, v.lastSeen);
          // T70 ne change qu'une chose par rapport à T65 : « inconnu » devient « hors ligne ».
          if (v.state !== v.t65) {
            expect([v.t65, v.state], where).toEqual(["unknown", "offline"]);
            restored++;
          }
          if (v.known && v.state === "unknown") duringGrace++;
        },
      );
    }
    // Les tirages ont bien exercé les deux côtés de la règle.
    expect(restored).toBeGreaterThan(100);
    expect(duringGrace).toBeGreaterThan(100);
  });
});

describe("pannes régulières", () => {
  it.each(["api", "xibo", "worker", "tout"] as const)("une synchro sur deux perdue pendant 12 h (%s)", (mode) => {
    simulate(
      { mode: (m) => (m > 30 && m % 2 ? mode : "sain"), power: { allumé: always, éteint: never }, contactEvery: 2, syncEvery: 1, threshold: 10, minutes: 720 },
      (v) => {
        if (v.name === "éteint") expect(v.state, `minute ${v.minute}`).toBe("offline");
        else expect(v.state, `minute ${v.minute}`).not.toBe("offline");
      },
    );
  });

  it.each([3, 8, 10, 11, 12, 15])("écran qui s'éteint entre deux coupures espacées de %i min : signalé si le calme dépasse le délai", (gap) => {
    const diesAt = 100;
    let first: number | null = null;
    simulate(
      { mode: (m) => (m > 30 && m % gap === 0 ? "api" : "sain"), power: { meurt: (m) => m < diesAt }, contactEvery: 1, syncEvery: 1, threshold: 10, minutes: 1440 },
      (v) => {
        if (v.state === "offline") first ??= v.minute;
        else if (v.minute > diesAt + 11) expect(v.state).toBe("unknown"); // jamais « en ligne »
      },
    );
    if (gap > 12) expect(first! - diesAt).toBeLessThanOrEqual(2 * gap + 11);
    if (first !== null) expect(first).toBeGreaterThan(diesAt + 10);
  });

  // Défaut connu, NON BLOQUANT (limite écrite dans docs/decisions.md, déjà là en T65) :
  // Xibo rate UNE synchro toutes les 8 min, l'écran s'éteint pendant la série :
  // « inconnu » et sans alerte tant que la série dure, ici 24 h. Un raté d'une
  // minute relance les 10 min entières ; il suffirait d'ajouter la durée du raté.
  it.fails("une synchro ratée toutes les 8 min pendant 24 h : un écran éteint depuis plus de 2 h est signalé", () => {
    let state = "";
    simulate(
      { mode: (m) => (m > 30 && m % 8 === 0 ? "api" : "sain"), power: { meurt: (m) => m < 100 }, contactEvery: 1, syncEvery: 1, threshold: 10, minutes: 1440 },
      (v) => (state = v.minute <= 220 || state === "offline" ? v.state : state),
    );
    expect(state).toBe("offline");
  });
});
