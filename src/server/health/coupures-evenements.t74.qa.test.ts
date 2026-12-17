// QA T74 : séries de coupures au hasard, simulation à événements (à la seconde),
// écrite sans reprendre celles du développeur. En plus : synchros qui durent,
// horloge de Xibo décalée, contacts irréguliers, signe de vie parfois pas écrit
// en base, worker relancé (mémoire perdue) au milieu de la série, coupures qui
// visent exprès l'heure du contact. Oracle : l'écran est-il vraiment allumé ?
import { describe, expect, it } from "vitest";
import { computeScreenState, isOfflineUncertain, isScreenOnline } from "@/server/screens/status";
import { nextHeartbeat, type Heartbeat } from "./rules";

const START = Date.parse("2026-03-28T22:00:00Z"); // la nuit du passage à l'heure d'été
const at = (s: number) => new Date(START + s * 1000);
const MIN = 60;

function rng(seed: number) {
  let a = seed >>> 0;
  return (lo: number, hi: number) => {
    a = (Math.imul(a, 1664525) + 1013904223) >>> 0;
    return lo + Math.floor(((a >>> 8) / 2 ** 24) * (hi - lo + 1));
  };
}

/** `nous` : Xibo refuse nos appels seulement ; `tous` : il ne répond à personne ; `worker` : nous sommes arrêtés (relancés à la fin). */
interface Outage { from: number; to: number; kind: "nous" | "tous" | "worker" }
interface World {
  seconds: number;
  outages: Outage[];
  /** Attente avant le contact suivant (s). */
  wait: () => number;
  diesAt?: number;
  skew?: number;
  syncLasts?: () => number;
  writeFails?: () => boolean;
  restart?: () => boolean;
  threshold?: number;
  collect?: number;
}
interface Seen { t: number; where: "page" | "alerte"; offline: boolean; before: boolean; state: string }

function play(w: World, look: (s: Seen) => void) {
  const threshold = w.threshold ?? 10;
  const down = (t: number, ...kinds: Outage["kind"][]) => w.outages.some((o) => kinds.includes(o.kind) && t >= o.from && t < o.to);
  // Contacts réussis de l'écran.
  const contacts: number[] = [];
  for (let t = 0; t < w.seconds && t < (w.diesAt ?? Infinity); t += w.wait()) if (!down(t, "tous")) contacts.push(t);
  const lastContact = (t: number) => contacts.findLast((c) => c <= t) ?? 0;

  let stored: Heartbeat | null = null; // ligne en base
  let memory: Heartbeat | null = null; // worker en marche
  let row: Date | null = null; // dernier contact en base
  let online = false; // « en ligne » en base, écrit par la synchro
  for (let t = 30; t < w.seconds; ) {
    const stop = w.outages.find((o) => o.kind === "worker" && t >= o.from && t < o.to);
    if (stop) {
      memory = null;
      t = stop.to;
      continue;
    }
    if (w.restart?.()) memory = null;
    const end = t + (w.syncLasts?.() ?? 0);
    const ok = !down(t, "nous", "tous");
    const previous: Heartbeat | null = memory && (!stored || memory.lastRunAt >= stored.lastRunAt) ? memory : stored;
    if (ok) {
      row = at(lastContact(t) + (w.skew ?? 0));
      const coming = nextHeartbeat(previous, at(t), true, MIN * 1000, threshold, w.collect);
      online = isScreenOnline({ loggedIn: true, lastSeenAt: row }, at(t), threshold);
      const offline = (hb: Heartbeat) => !online && !isOfflineUncertain(hb, row, at(t), threshold);
      look({ t, where: "alerte", offline: offline(coming), before: offline({ ...coming, contactWindows: null }), state: "" });
    }
    const next = nextHeartbeat(previous, at(end), ok, MIN * 1000, threshold, w.collect);
    memory = next;
    // Aller-retour par la base : dates relues, champ absent = nul.
    if (!w.writeFails?.()) stored = { ...next, contactWindows: next.contactWindows?.map((d) => new Date(d.getTime())) ?? null };
    if (stored && row) {
      for (const later of [0, 29, 58]) {
        const now = at(end + later);
        const state = (hb: Heartbeat) => computeScreenState({ online, mediaStatus: "up_to_date", lastSeenAt: row }, now, threshold, hb);
        const shown = state(stored);
        look({ t: end + later, where: "page", offline: shown === "offline", before: state({ ...stored, contactWindows: null }) === "offline", state: shown });
      }
    }
    t = end + MIN;
  }
}

/** Calme puis coupure, au hasard, à partir de la 40e minute. */
function series(r: ReturnType<typeof rng>, seconds: number, calm: [number, number], bad: [number, number], kinds: Outage["kind"][]): Outage[] {
  const out: Outage[] = [];
  for (let t = 40 * MIN; t < seconds; ) {
    const to = t + r(...bad);
    out.push({ from: t, to, kind: kinds[r(0, kinds.length - 1)]! });
    t = to + r(...calm);
  }
  return out;
}

describe("écran allumé", () => {
  it("1 500 séries de 10 h : jamais « hors ligne » à cause des fenêtres, ni page ni alerte", () => {
    let judged = 0;
    let uncertain = 0;
    const wrong: string[] = [];
    for (let seed = 1; seed <= 1500; seed++) {
      const r = rng(seed * 7919);
      const every = r(60, 300);
      const jitter = r(0, 20);
      play(
        {
          seconds: 600 * MIN,
          outages: series(r, 600 * MIN, [r(1, 4) * MIN, r(5, 16) * MIN], [60, r(61, 300)], ["nous", "tous", "worker"]),
          wait: () => every + r(0, jitter),
          skew: r(-60, 60),
          syncLasts: () => r(0, 25),
          writeFails: () => r(1, 40) === 1,
          restart: () => r(1, 60) === 1,
        },
        (s) => {
          judged++;
          if (s.state === "unknown") uncertain++;
          if (s.offline && !s.before) wrong.push(`tirage ${seed}, ${s.where}, seconde ${s.t}`);
        },
      );
    }
    expect(wrong).toEqual([]);
    expect(judged).toBeGreaterThan(1_000_000);
    expect(uncertain).toBeGreaterThan(1_000); // les séries gênent vraiment
  });

  it("coupures qui visent l'heure du contact, assez longues pour être vues : jamais accusé", () => {
    for (const every of [120, 180, 240, 270, 300, 310, 320]) {
      // Synchros toutes les 62 s : plus court, la coupure peut passer entre deux (limite écrite de T65).
      for (const length of [63, 90, 120]) {
        for (let skip = 1; skip <= 5; skip++) {
          for (let shift = 0; shift < length; shift += 7) {
            // L'écran ne réussit qu'un contact sur `skip` ; 1 = aucun.
            const outages: Outage[] = [];
            for (let k = Math.ceil((40 * MIN) / every); k * every < 400 * MIN; k++) {
              if (skip === 1 || k % skip !== 0) outages.push({ from: k * every - shift, to: k * every - shift + length, kind: "tous" });
            }
            play({ seconds: 400 * MIN, outages, wait: () => every, syncLasts: () => 2 }, (s) => {
              if (s.offline && !s.before) expect.fail(`contact ${every} s, coupure ${length} s, 1 sur ${skip}, décalage ${shift}, ${s.where}, seconde ${s.t}`);
            });
          }
        }
      }
    }
  });

  it.each([5, 15, 30, 60])("seuil « hors ligne » de %i min, contacts jusqu'à l'intervalle réglé (10 min) : jamais accusé par les fenêtres", (threshold) => {
    for (let seed = 1; seed <= 150; seed++) {
      const r = rng(seed * 31 + threshold);
      const every = r(60, 600);
      play(
        { seconds: 600 * MIN, outages: series(r, 600 * MIN, [4 * MIN, 25 * MIN], [60, 200], ["nous", "tous", "worker"]), wait: () => every, threshold, collect: 10, syncLasts: () => r(0, 10) },
        (s) => {
          if (s.offline && !s.before) expect.fail(`seuil ${threshold}, tirage ${seed}, ${s.where}, seconde ${s.t}`);
        },
      );
    }
  });
});

describe("écran éteint pendant la série", () => {
  it("600 séries (8 à 12 min de calme, worker relancé compris) : signalé en un temps borné, puis plus jamais blanchi", () => {
    let worst = 0;
    for (let seed = 1; seed <= 600; seed++) {
      const r = rng(seed * 104_723);
      const diesAt = r(60, 200) * MIN + r(0, 59);
      const every = r(60, 300);
      const outages = series(r, diesAt + 240 * MIN, [8 * MIN, 12 * MIN], [61, 180], ["nous", "tous", "worker"]);
      const first: Record<Seen["where"], number | null> = { page: null, alerte: null };
      play(
        {
          seconds: diesAt + 240 * MIN,
          outages,
          wait: () => every,
          diesAt,
          syncLasts: () => r(0, 10),
          restart: () => r(1, 30) === 1,
        },
        (s) => {
          if (s.t < diesAt + 10 * MIN) return;
          // La synchro suivante peut attendre la fin d'une coupure (3 min au plus).
          if (s.state === "online" && s.t > diesAt + 15 * MIN) expect.fail(`tirage ${seed} : dit en ligne ${s.t - diesAt} s après l'arrêt`);
          if (s.offline) first[s.where] ??= s.t;
          // « État inconnu » pendant une longue coupure est permis ; ici aucune ne dépasse 5 min.
          else if (first[s.where] !== null) expect.fail(`tirage ${seed}, ${s.where} : blanchi à ${s.t} (${s.state}, signalé à ${first[s.where]}, éteint à ${diesAt})`);
        },
      );
      for (const where of ["page", "alerte"] as const) {
        expect(first[where], `tirage ${seed}, ${where}`).not.toBeNull();
        worst = Math.max(worst, first[where]! - diesAt);
      }
    }
    console.log(`Écran éteint : signalé au pire en ${Math.round(worst / MIN)} min`);
    expect(worst).toBeLessThanOrEqual(60 * MIN);
  });

  it("écran rallumé puis éteint de nouveau : les fenêtres d'avant ne l'accusent pas trop tôt", () => {
    const r = rng(5);
    const outages = series(r, 600 * MIN, [8 * MIN, 9 * MIN], [61, 90], ["nous"]);
    // Éteint de 100 à 200 min, un seul contact à 200 min, puis plus rien.
    let t = 0;
    const wait = () => {
      const step = t < 100 * MIN ? 60 : t < 200 * MIN ? 200 * MIN - t : 10_000 * MIN;
      t += step;
      return step;
    };
    const states: [number, string][] = [];
    play({ seconds: 300 * MIN, outages, wait }, (s) => s.where === "page" && states.push([s.t, s.state]));
    const between = (a: number, b: number) => new Set(states.filter(([x]) => x >= a * MIN && x < b * MIN).map(([, s]) => s));
    expect([...between(170, 199)]).toEqual(["offline"]);
    expect(between(203, 210)).toEqual(new Set(["online"]));
    expect(between(203, 214).has("offline")).toBe(false);
    expect([...between(270, 300)]).toEqual(["offline"]);
  });
});
