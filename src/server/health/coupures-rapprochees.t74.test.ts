// T74 : un écran qui s'éteint PENDANT une série de coupures rapprochées finit
// par être dit « hors ligne », en un temps borné, sans jamais accuser un écran
// allumé. Simulation sur la règle pure, par pas de 10 secondes. Oracle : ce que
// l'écran et Xibo font VRAIMENT.
import { describe, expect, it } from "vitest";
import { computeScreenState, isScreenOnline } from "@/server/screens/status";
import { missedContactWindows, MISSED_WINDOWS, nextHeartbeat, type Heartbeat } from "./rules";

const MIN = 60_000;
/** Un pas = 10 secondes. */
const STEP = 10_000;
const perMinute = MIN / STEP;
const START = Date.parse("2026-10-24T22:30:00Z"); // passage à l'heure d'hiver dans la série
const at = (step: number) => new Date(START + step * STEP);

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

/** `muet` : Xibo refuse nos appels mais répond aux écrans ; `arret` : il ne répond à personne ; `worker` : nous sommes arrêtés ; `tout` : les deux derniers. */
type Mode = "sain" | "muet" | "arret" | "worker" | "tout";
interface Screen {
  /** Intervalle entre deux contacts, en pas, et décalage du premier. */
  every: number;
  phase: number;
  /** Éteint à partir de ce pas (jamais : Infinity). */
  diesAt: number;
}
interface Options {
  minutes: number;
  mode: (step: number) => Mode;
  screens: Screen[];
  threshold?: number;
  collect?: number;
  syncEvery?: number;
}

/**
 * Joue la série ; `look` reçoit l'état de chaque écran après chaque synchro
 * réussie, et `before`, l'état que donnait la règle d'avant T74.
 */
function simulate(options: Options, look: (screen: Screen, step: number, state: string, before: string) => void) {
  const threshold = options.threshold ?? 10;
  const syncEvery = options.syncEvery ?? perMinute;
  let heartbeat: Heartbeat | null = null;
  const contact = options.screens.map(() => 0);
  for (let step = 1; step <= options.minutes * perMinute; step++) {
    const mode = options.mode(step);
    if (mode !== "arret" && mode !== "tout") {
      options.screens.forEach((s, i) => {
        if (step < s.diesAt && step % s.every === s.phase % s.every) contact[i] = step;
      });
    }
    if (step % syncEvery !== 0 || mode === "worker" || mode === "tout") continue;
    heartbeat = nextHeartbeat(heartbeat, at(step), mode === "sain", syncEvery * STEP, threshold, options.collect);
    if (mode !== "sain") continue;
    options.screens.forEach((s, i) => {
      const lastSeenAt = at(contact[i]!);
      const online = isScreenOnline({ loggedIn: true, lastSeenAt }, at(step), threshold);
      const state = (hb: Heartbeat) =>
        computeScreenState({ online, mediaStatus: "up_to_date", lastSeenAt }, at(step), threshold, hb);
      look(s, step, state(heartbeat!), state({ ...heartbeat!, contactWindows: null }));
    });
  }
}

/** Coupure de `length` pas toutes les `gap` minutes, après 30 minutes calmes. */
const regular = (gap: number, length: number, mode: Mode, shift = 0) => (step: number): Mode =>
  step > 30 * perMinute && (step + shift) % (gap * perMinute) < length ? mode : "sain";

/** Tous les intervalles de contact de 1 min à `max` min, par 30 s, avec tous les décalages (par 10 s). */
function everyPhase(max: number): Screen[] {
  const screens: Screen[] = [];
  for (let every = perMinute; every <= max * perMinute; every += 3) {
    for (let phase = 0; phase < every; phase++) screens.push({ every, phase, diesAt: Infinity });
  }
  return screens;
}

// Une coupure qui commence et finit entre deux synchros ne se voit pas : si elle
// tombe sur un contact, le seuil de 10 min peut être dépassé, avec ou sans T74
// (limite de T65). On vérifie donc que T74 n'accuse personne DE PLUS.
describe("écran allumé : jamais accusé par les fenêtres de calme", () => {
  // Le pire cas : Xibo est vraiment arrêté, pile aux mêmes heures que les contacts de l'écran.
  it.each([2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12])("coupure d'1 min toutes les %i min, tous les intervalles (1 à 6 min) et tous les décalages", (gap) => {
    for (const mode of ["arret", "tout"] as const) {
      simulate({ minutes: 480, mode: regular(gap, perMinute, mode), screens: everyPhase(6) }, (s, step, state, before) => {
        if (state !== before) expect.fail(`accusé : contact toutes les ${s.every / perMinute} min, décalage ${s.phase}, pas ${step}, ${mode}`);
      });
    }
  });

  it("300 séries au hasard de 12 h, quatre pannes, contacts de 1 à 5 min", () => {
    let judged = 0;
    for (let seed = 1; seed <= 300; seed++) {
      const rnd = random(seed * 104_729);
      const modes: Mode[] = Array.from({ length: 10 * perMinute }, () => "sain");
      const calm = 2 + Math.floor(rnd() * 12);
      while (modes.length <= 720 * perMinute) {
        const good = Math.ceil(rnd() * calm * perMinute);
        for (let i = 0; i < good; i++) modes.push("sain");
        const mode = (["muet", "arret", "worker", "tout"] as const)[Math.floor(rnd() * 4)]!;
        // Arrêt commun du worker et de Xibo de moins de 5 min : invisible pour nous (limite de T65), 1 min au plus ici.
        const bad = Math.ceil(rnd() * (mode === "tout" ? 1 : 6) * perMinute);
        for (let i = 0; i < bad; i++) modes.push(mode);
      }
      const screens = Array.from({ length: 12 }, () => {
        const every = perMinute + Math.floor(rnd() * (4 * perMinute + 1));
        return { every, phase: Math.floor(rnd() * every), diesAt: Infinity };
      });
      simulate({ minutes: 720, mode: (s) => modes[s]!, screens, syncEvery: seed % 3 === 0 ? 2 * perMinute : perMinute }, (s, step, state, before) => {
        judged++;
        if (state !== before) expect.fail(`tirage ${seed}, pas ${step}, contact toutes les ${s.every} pas`);
      });
    }
    expect(judged).toBeGreaterThan(1_000_000);
  });

  it("additionner le temps joignable accuserait un écran allumé (pourquoi la règle ne le fait pas)", () => {
    // Contact toutes les 5 min, Xibo arrêté 1 min toutes les 5 min, à la même heure : 4 min joignables
    // sur 5, et pourtant l'écran ne peut jamais recontacter Xibo. Rien ne le distingue d'un écran éteint.
    const s: Screen = { every: 5 * perMinute, phase: 3, diesAt: Infinity };
    const states = new Set<string>();
    simulate({ minutes: 600, mode: regular(5, perMinute, "arret"), screens: [s] }, (_s, step, state) => {
      if (step > 60 * perMinute) states.add(state);
    });
    expect([...states]).toEqual(["unknown"]);
  });
});

describe("écran qui s'éteint pendant la série : « hors ligne » en un temps borné", () => {
  it.each([7, 8, 9, 10, 11, 12, 15])("coupure d'1 min toutes les %i min : en moins de quatre intervalles, et il le reste", (gap) => {
    const died = 100 * perMinute;
    for (const mode of ["muet", "arret", "worker"] as const) {
      for (let shift = 0; shift < gap * perMinute; shift += 5) {
        let first: number | null = null;
        simulate(
          { minutes: 400, mode: regular(gap, perMinute, mode, shift), screens: [{ every: perMinute, phase: 0, diesAt: died }] },
          (_s, step, state) => {
            if (state === "offline") first ??= step;
            else if (first !== null) expect.fail(`blanchi au pas ${step} (toutes les ${gap} min, ${mode}, décalage ${shift})`);
          },
        );
        expect(first, `${mode}, décalage ${shift}`).not.toBeNull();
        expect(first! - died).toBeGreaterThanOrEqual(10 * perMinute);
        expect(first! - died, `${mode}, décalage ${shift}`).toBeLessThanOrEqual(((MISSED_WINDOWS + 1) * gap + 1) * perMinute);
      }
    }
  });

  it("coupures toutes les 6 min ou moins : reste inconnu (limite écrite), jamais « en ligne »", () => {
    const died = 100 * perMinute;
    simulate(
      { minutes: 600, mode: regular(6, perMinute, "muet"), screens: [{ every: perMinute, phase: 0, diesAt: died }] },
      (_s, step, state) => {
        if (step > died + 11 * perMinute) expect(state).toBe("unknown");
      },
    );
  });
});

describe("réglages et horloge", () => {
  const play = (minutes: number, gap: number, options: { threshold?: number; collect?: number } = {}) => {
    let hb: Heartbeat | null = null;
    for (let m = 0; m <= minutes; m++) {
      hb = nextHeartbeat(hb, new Date(START + m * MIN), !(m > 30 && m % gap === 0), MIN, options.threshold, options.collect);
    }
    return hb!;
  };

  it("contacts plus espacés (SCREEN_COLLECT_INTERVAL_MIN) : il faut des périodes de calme plus longues", () => {
    const now = new Date(START + 301 * MIN);
    const dead = new Date(START + 100 * MIN);
    expect(missedContactWindows(play(301, 9), dead, now)).toBe(true);
    expect(missedContactWindows(play(301, 9, { collect: 8 }), dead, now)).toBe(false);
    // Seuil relevé à 30 min sans toucher à l'autre réglage : 15 min de calme exigées.
    expect(missedContactWindows(play(301, 12, { threshold: 30 }), dead, now)).toBe(false);
  });

  it("vu depuis le début de la troisième fenêtre : pas encore ; horloge revenue en arrière : ne prouve rien", () => {
    const hb = play(301, 8);
    const now = new Date(START + 301 * MIN);
    const oldest = hb.contactWindows![0]!;
    expect(hb.contactWindows).toHaveLength(MISSED_WINDOWS + 1);
    expect(missedContactWindows(hb, oldest, now)).toBe(false);
    expect(missedContactWindows(hb, new Date(oldest.getTime() - 1), now)).toBe(true);
    expect(missedContactWindows(hb, null, now)).toBe(true);
    const back = new Date(START - 24 * 60 * MIN);
    expect(missedContactWindows(hb, new Date(back.getTime() - MIN), back)).toBe(false);
    expect(nextHeartbeat(hb, back, true, MIN).contactWindows ?? null).toBeNull();
  });

  it("une nouvelle référence sûre repart de zéro ; un échec ne change pas les fenêtres", () => {
    const hb = play(301, 8);
    expect(nextHeartbeat(hb, new Date(START + 302 * MIN), false, MIN).contactWindows).toEqual(hb.contactWindows);
    let calm = hb;
    for (let m = 302; m <= 320; m++) calm = nextHeartbeat(calm, new Date(START + m * MIN), true, MIN);
    calm = nextHeartbeat(calm, new Date(START + 321 * MIN), false, MIN);
    calm = nextHeartbeat(calm, new Date(START + 322 * MIN), true, MIN);
    expect(calm.okBeforeInterruptionAt).toEqual(new Date(START + 320 * MIN));
    expect(calm.contactWindows ?? null).toBeNull();
  });
});
