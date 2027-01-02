// T09e (réponse 3 de Mehdi) : semaine de départ de l'aperçu.
// Semaine en cours dès que la campagne y a au moins un créneau (même passé) ;
// semaine du prochain créneau seulement si la semaine en cours n'en a aucun ;
// campagne terminée : dernière semaine de diffusion (T09d, inchangé).
import { describe, expect, it } from "vitest";
import { makeRule } from "@/test-utils/campaign-rules";
import type { CampaignTiming } from "./rule";
import { weekPreview, type WeekPreview } from "./week-preview";

function preview(rule: CampaignTiming, now: Date, offset = 0): WeekPreview {
  const p = weekPreview(rule, now, offset);
  if (!p) throw new Error("aperçu nul");
  return p;
}
const texts = (p: WeekPreview) => p.days.map((d) => d.text);

// Mercredi 25 novembre 2026, 11:00 à Paris.
const WED = new Date("2026-11-25T10:00:00Z");

describe("semaine de départ (T09e)", () => {
  it("créneau de la semaine déjà passé, prochain la semaine suivante : semaine en cours", () => {
    const rule = makeRule({ startDate: "2026-11-01", endDate: null, frequency: "weekdays", weekdays: [1], startTime: "18:00", endTime: "20:00" });
    const p = preview(rule, WED);
    expect(p.monday).toBe("2026-11-23");
    expect(p.current).toBe(true);
    expect(p.ended).toBe(false);
    expect(texts(p)[0]).toBe("lun. 23 nov.\u00a0: 18:00 – 20:00");
  });

  it("créneau à venir plus tard dans la semaine (pas en cours) : semaine en cours", () => {
    const rule = makeRule({ startDate: "2026-11-01", endDate: null, frequency: "weekdays", weekdays: [6], startTime: "18:00", endTime: "20:00" });
    const p = preview(rule, WED);
    expect(p.monday).toBe("2026-11-23");
    expect(p.current).toBe(true);
    expect(texts(p)[5]).toBe("sam. 28 nov.\u00a0: 18:00 – 20:00");
  });

  it("aucun créneau cette semaine (la campagne commence la semaine prochaine) : semaine du premier créneau", () => {
    const rule = makeRule({ startDate: "2026-12-02", endDate: "2026-12-31" });
    const p = preview(rule, WED);
    expect(p.monday).toBe("2026-11-30");
    expect(p.current).toBe(false);
    expect(texts(p)[2]).toBe("mer. 2 déc.\u00a0: 18:00 – 20:00");
  });

  it("aucun créneau cette semaine, début dans plusieurs semaines : semaine du premier créneau", () => {
    const rule = makeRule({ frequency: "once", startDate: "2027-01-15", endDate: "2027-01-15" });
    const p = preview(rule, WED);
    expect(p.monday).toBe("2027-01-11");
    expect(p.current).toBe(false);
  });

  it("une seule fois, plus tôt dans la semaine, déjà terminée : comportement T09d (sa dernière semaine, terminée)", () => {
    const rule = makeRule({ frequency: "once", startDate: "2026-11-23", endDate: "2026-11-23" });
    const p = preview(rule, WED);
    expect(p.ended).toBe(true);
    expect(p.monday).toBe("2026-11-23");
    expect(texts(p)[0]).toBe("lun. 23 nov.\u00a0: 18:00 – 20:00");
  });

  it("terminée depuis des semaines : sa dernière semaine (T09d)", () => {
    const rule = makeRule({ startDate: "2026-10-01", endDate: "2026-11-04" });
    const p = preview(rule, WED);
    expect(p.ended).toBe(true);
    expect(p.monday).toBe("2026-11-02");
    expect(p.current).toBe(false);
  });

  it("le décalage de semaine part de la semaine de départ", () => {
    const rule = makeRule({ startDate: "2026-11-01", endDate: null, frequency: "weekdays", weekdays: [1] });
    expect(preview(rule, WED, 1).monday).toBe("2026-11-30");
    expect(preview(rule, WED, -1).monday).toBe("2026-11-16");
  });
});

describe("semaine du changement d'heure d'octobre (25/10/2026, 03:00 → 02:00)", () => {
  // Dimanche 25 octobre 2026, 12:00 à Paris (heure d'hiver, UTC+1).
  const SUNDAY_NOON = new Date("2026-10-25T11:00:00Z");

  it("créneau de la nuit du changement déjà passé : semaine en cours, 01:00 – 04:00 (4 h réelles)", () => {
    const rule = makeRule({ startDate: "2026-10-01", endDate: null, frequency: "weekdays", weekdays: [7], startTime: "01:00", endTime: "04:00" });
    const p = preview(rule, SUNDAY_NOON);
    expect(p.monday).toBe("2026-10-19");
    expect(p.current).toBe(true);
    expect(p.ended).toBe(false);
    expect(texts(p)[6]).toBe("dim. 25 oct.\u00a0: 01:00 – 04:00");
    expect(p.days[6]!.segments).toEqual([{ from: 60, to: 240 }]);
    // Semaine suivante : dimanche 1er novembre, 3 h réelles.
    expect(texts(preview(rule, SUNDAY_NOON, 1))[6]).toBe("dim. 1er nov.\u00a0: 01:00 – 04:00");
  });

  it("créneau plus tôt dans la semaine (lundi 19, heure d'été) : semaine en cours", () => {
    const rule = makeRule({ startDate: "2026-10-01", endDate: null, frequency: "weekdays", weekdays: [1], startTime: "22:00", endTime: "24:00" });
    const p = preview(rule, SUNDAY_NOON);
    expect(p.monday).toBe("2026-10-19");
    expect(texts(p)[0]).toBe("lun. 19 oct.\u00a0: 22:00 – minuit");
  });

  it("aucun créneau dans la semaine du changement : semaine suivante", () => {
    const rule = makeRule({ startDate: "2026-10-26", endDate: null, frequency: "weekdays", weekdays: [1], startTime: "22:00", endTime: "24:00" });
    const p = preview(rule, SUNDAY_NOON);
    expect(p.monday).toBe("2026-10-26");
    expect(p.current).toBe(false);
    expect(texts(p)[0]).toBe("lun. 26 oct.\u00a0: 22:00 – minuit");
  });
});
