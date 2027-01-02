// QA T16b3 : vues du planning en anglais (grille, liste téléphone, légende)
// rendues depuis le moteur réel, semaines des changements d'heure (29 mars et
// 25 octobre 2026), plages qui passent minuit, noms piégés. Heure de Paris.
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { buildPlanningCalendar, EXPRESS_COLOR_INDEX, planningWeekFrame, type PlanningSource } from "@/server/planning/week";
import type { PlanningWeek } from "@/server/planning/load";
import { Legend, WeekGrid, WeekList } from "./planning-view";

vi.mock("next/navigation", () => ({ usePathname: () => "/planning", useRouter: () => ({ refresh: () => undefined, push: () => undefined }) }));

const TRAP = "Café 🥐 « l'Été » \"$&\" {name} d’Anna";
const FRENCH = /\b(lundi|mardi|mercredi|jeudi|vendredi|samedi|dimanche|janv|févr|mars|avr|juil|août|sept|oct\.|nov\.|déc|minuit|Remplace|Dans la rotation|Diffusion express|Légende|Aujourd|Rien|Modifier|écrans?|Semaine)\b/;
const JARGON = /xibo|widget|playlist|layout|display ?group|\/api\/|\bhttp\b|\b[45]\d\d\b|\bjob\b|token/i;

function src(id: string, intervals: [string, string][], over: Partial<PlanningSource> = {}): PlanningSource {
  return {
    kind: "campaign",
    sourceId: id,
    name: id,
    mode: "replace",
    colorIndex: 0,
    intervals: intervals.map(([start, end]) => ({ start: new Date(start), end: new Date(end) })),
    screenNames: ["Vitrine"],
    otherScreenCount: 0,
    ...over,
  };
}

function week(now: Date, sources: PlanningSource[], locale: "en" | "fr"): PlanningWeek {
  const frame = planningWeekFrame(now, 0, locale);
  const calendar = buildPlanningCalendar(frame, sources, now, locale);
  const rest: Partial<typeof frame> = { ...frame };
  delete rest.start;
  delete rest.end;
  delete rest.sunday;
  return { ...(rest as Omit<typeof frame, "start" | "end" | "sunday">), ...calendar, screens: [], restaurants: [], activeScreenId: null, activeRestaurantId: null, incomplete: false, nowByScreen: {} };
}

function html(w: PlanningWeek, locale: "en" | "fr"): string {
  return renderToStaticMarkup(
    <>
      <WeekGrid week={w} locale={locale} />
      <WeekList week={w} locale={locale} editHref={() => "/campagnes/x/modifier"} />
      <Legend week={w} locale={locale} editHref={(_id, kind) => (kind === "campaign" ? "/campagnes/x/modifier" : null)} />
    </>,
  );
}

/** Texte visible (balises retirées, entités décodées), espaces insécables normalisés. */
function text(markup: string): string {
  return markup
    .replace(/<[^>]+>/g, " ")
    .replace(/&quot;/g, '"')
    .replace(/&#x27;|&#39;/g, "'")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/[  ]/g, " ")
    .replace(/\s+/g, " ");
}

describe("planning en anglais : semaine du 29 mars 2026 (heure qui n'existe pas)", () => {
  const now = new Date("2026-03-29T10:00:00Z"); // dimanche 29 mars, 12:00 à Paris (heure d'été)
  const sources = [
    // Samedi 22:00 → dimanche 03:30 (traverse minuit ET le saut 02:00 → 03:00).
    src(TRAP, [["2026-03-28T21:00:00Z", "2026-03-29T01:30:00Z"]], { mode: "rotation", screenNames: [TRAP, "Comptoir"], otherScreenCount: 1000 }),
    src("Express: Promo", [["2026-03-29T09:30:00Z", "2026-03-29T10:30:00Z"]], { kind: "express", mode: null, colorIndex: EXPRESS_COLOR_INDEX }),
  ];
  const w = week(now, sources, "en");
  const out = text(html(w, "en"));

  it("textes anglais, heures de Paris, minuit, aucun mot français ni de jargon", () => {
    expect(out).toContain("Sat, Mar 28");
    expect(out).toContain("Sun, Mar 29");
    expect(out).toContain("10:00 PM – midnight");
    expect(out).toContain("12:00 AM – 3:30 AM");
    // Aucune heure fantôme de 2 h à 3 h écrite pour ce bloc.
    expect(out).not.toMatch(/(^|[^1])2:\d\d AM/);
    expect(out).toContain("11:30 AM – 12:30 PM");
    expect(out).toMatch(/Now: 12:00 PM/);
    expect(out).toContain("+ 1,000 screens at other restaurants");
    // Le texte est vérifié sans les noms saisis (le nom piégé contient du français voulu).
    const withoutNames = out.split(TRAP).join(" ");
    expect(withoutNames).not.toMatch(FRENCH);
    expect(withoutNames).not.toMatch(JARGON);
  });

  it("nom piégé jamais modifié (grille, liste, légende)", () => {
    const occurrences = out.split(TRAP).length - 1;
    // Au moins : légende + liste (samedi, dimanche) + grille (samedi, dimanche).
    expect(occurrences).toBeGreaterThanOrEqual(5);
    expect(out).not.toContain("{name} ");
  });

  it("même positions dans les deux langues, français inchangé", () => {
    const fr = week(now, sources, "fr");
    expect(fr.days.map((d) => d.blocks.map((b) => [b.from, b.to]))).toEqual(w.days.map((d) => d.blocks.map((b) => [b.from, b.to])));
    const frOut = text(html(fr, "fr"));
    expect(frOut).toContain("22:00 – minuit");
    expect(frOut).toContain("00:00 – 03:30");
    expect(frOut).not.toMatch(/\b(Mon|Sun|Mar \d|midnight|screens?|Now)\b/);
  });
});

describe("planning en anglais : semaine du 25 octobre 2026 (heure qui existe deux fois)", () => {
  const now = new Date("2026-10-25T10:00:00Z"); // dimanche 25 octobre, 11:00 à Paris (heure d'hiver)
  const sources = [
    src("Nuit", [["2026-10-24T22:00:00Z", "2026-10-25T03:00:00Z"]]), // sam. minuit (été) → dim. 04:00 (hiver)
    src("Repetee", [["2026-10-25T00:30:00Z", "2026-10-25T01:30:00Z"]], { mode: "rotation" }), // 02:30 → 02:30
  ];
  const w = week(now, sources, "en");
  const out = text(html(w, "en"));

  it("blocs lisibles, durée murale nulle affichée sur une seule heure", () => {
    expect(w.title).toBe("Week of October 19, 2026");
    expect(out).toContain("12:00 AM – 4:00 AM");
    expect(out).toMatch(/2:30 AM · Repetee/);
    expect(out).not.toContain("2:30 AM – 2:30 AM");
    expect(out).toMatch(/Now: 11:00 AM/);
    expect(out).not.toMatch(FRENCH);
  });

  it("graduations anglaises courtes, plage élargie jusqu'à minuit : « 12 AM »", () => {
    const marks = [...html(w, "en").matchAll(/data-testid="graduation"[^>]*>([^<]+)</g)].map((m) => m[1]!.replace(/[  ]/g, " "));
    expect(marks[0]).toBe("12 AM");
    expect(marks).toContain("12 PM");
    expect(marks).toContain("8 AM");
    expect(marks.at(-1)).toBe("11 PM");
    expect(marks.every((m) => /^\d{1,2} (AM|PM)$/.test(m))).toBe(true);
  });
});

describe("planning en anglais : semaine vide", () => {
  it("message vide anglais, aucun français", () => {
    const w = week(new Date("2026-11-26T10:00:00Z"), [], "en");
    const out = text(html(w, "en"));
    expect(w.empty).toBe(true);
    expect(out).not.toMatch(FRENCH);
    expect(out).not.toMatch(JARGON);
  });
});
