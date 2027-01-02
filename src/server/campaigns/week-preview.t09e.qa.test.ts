// QA T09e (réponse 3 de Mehdi) : semaine de départ de l'aperçu, cas limites.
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

describe("QA T09e — semaine en cours avec un créneau déjà passé", () => {
  const mondayOnly = makeRule({ startDate: "2026-11-01", endDate: null, frequency: "weekdays", weekdays: [1], startTime: "12:00", endTime: "14:00" });

  it("dimanche 29/11 à 22:00, seul créneau le lundi 23 (passé) : semaine en cours", () => {
    const p = preview(mondayOnly, new Date("2026-11-29T21:00:00Z"));
    expect(p.monday).toBe("2026-11-23");
    expect(p.current).toBe(true);
    expect(p.ended).toBe(false);
    expect(texts(p)[0]).toBe("lun. 23 nov.\u00a0: 12:00 – 14:00");
  });

  it("dimanche 29/11 à 23:59:59 : toujours la semaine en cours", () => {
    const p = preview(mondayOnly, new Date("2026-11-29T22:59:59Z"));
    expect(p.monday).toBe("2026-11-23");
  });

  it("lundi 30/11 à 00:00 pile : nouvelle semaine (créneau du jour pas encore passé)", () => {
    const p = preview(mondayOnly, new Date("2026-11-29T23:00:00Z"));
    expect(p.monday).toBe("2026-11-30");
    expect(p.current).toBe(true);
  });

  it("campagne « une seule fois » le lundi, dimanche soir : terminée → sa semaine, mention terminée (T09d)", () => {
    const once = makeRule({ frequency: "once", startDate: "2026-11-23", endDate: "2026-11-23", startTime: "12:00", endTime: "14:00" });
    const p = preview(once, new Date("2026-11-29T21:00:00Z"));
    expect(p.monday).toBe("2026-11-23");
    expect(p.ended).toBe(true);
  });

  it("créneau lundi passé, fin de campagne le lundi suivant : semaine en cours, la suivante accessible par +1", () => {
    const rule = makeRule({ startDate: "2026-11-01", endDate: "2026-11-30", frequency: "weekdays", weekdays: [1], startTime: "12:00", endTime: "14:00" });
    const p = preview(rule, new Date("2026-11-29T21:00:00Z"));
    expect(p.monday).toBe("2026-11-23");
    expect(texts(preview(rule, new Date("2026-11-29T21:00:00Z"), 1))[0]).toBe("lun. 30 nov.\u00a0: 12:00 – 14:00");
  });
});

describe("QA T09e — campagne qui commence la semaine prochaine", () => {
  it("dimanche soir, début lundi prochain : semaine du lundi prochain", () => {
    const rule = makeRule({ startDate: "2026-11-30", endDate: "2026-12-31", frequency: "daily", startTime: "09:00", endTime: "10:00" });
    const p = preview(rule, new Date("2026-11-29T21:00:00Z"));
    expect(p.monday).toBe("2026-11-30");
    expect(p.current).toBe(false);
    expect(texts(p)[0]).toBe("lun. 30 nov.\u00a0: 09:00 – 10:00");
  });

  it("mercredi, début dimanche de la même semaine : semaine en cours", () => {
    const rule = makeRule({ startDate: "2026-11-29", endDate: "2026-12-31", frequency: "daily", startTime: "09:00", endTime: "10:00" });
    const p = preview(rule, new Date("2026-11-25T10:00:00Z"));
    expect(p.monday).toBe("2026-11-23");
    expect(texts(p)[6]).toBe("dim. 29 nov.\u00a0: 09:00 – 10:00");
  });
});

describe("QA T09e — semaine du changement d'heure de mars 2027 (dim. 28/03, 02:00 → 03:00)", () => {
  it("dimanche 28/03 20:00 (été), seul créneau lundi 22 (hiver) passé : semaine en cours", () => {
    const rule = makeRule({ startDate: "2027-03-01", endDate: null, frequency: "weekdays", weekdays: [1], startTime: "18:00", endTime: "20:00" });
    const p = preview(rule, new Date("2027-03-28T18:00:00Z"));
    expect(p.monday).toBe("2027-03-22");
    expect(p.current).toBe(true);
    expect(texts(p)[0]).toBe("lun. 22 mars\u00a0: 18:00 – 20:00");
  });

  it("dimanche 28/03 12:00, créneau 01:00 – 04:00 la nuit du changement, passé : semaine en cours", () => {
    const rule = makeRule({ startDate: "2027-03-01", endDate: null, frequency: "weekdays", weekdays: [7], startTime: "01:00", endTime: "04:00" });
    const p = preview(rule, new Date("2027-03-28T10:00:00Z"));
    expect(p.monday).toBe("2027-03-22");
    expect(p.current).toBe(true);
    expect(texts(p)[6]).toBe("dim. 28 mars\u00a0: 01:00 – 04:00");
  });

  it("dimanche 28/03 23:30 (été), créneau lundi 22 passé, la semaine suivante est en heure d'été : toujours semaine en cours", () => {
    const rule = makeRule({ startDate: "2027-03-01", endDate: null, frequency: "weekdays", weekdays: [1], startTime: "00:00", endTime: "01:00" });
    const p = preview(rule, new Date("2027-03-28T21:30:00Z"));
    expect(p.monday).toBe("2027-03-22");
  });

  it("lundi 29/03 00:30 (été) : semaine du 29", () => {
    const rule = makeRule({ startDate: "2027-03-01", endDate: null, frequency: "weekdays", weekdays: [1], startTime: "00:00", endTime: "01:00" });
    const p = preview(rule, new Date("2027-03-28T22:30:00Z"));
    expect(p.monday).toBe("2027-03-29");
    expect(p.current).toBe(true);
  });

  it("aucun créneau dans la semaine du changement (début 29/03) : semaine du 29", () => {
    const rule = makeRule({ startDate: "2027-03-29", endDate: null, frequency: "daily", startTime: "09:00", endTime: "10:00" });
    const p = preview(rule, new Date("2027-03-28T10:00:00Z"));
    expect(p.monday).toBe("2027-03-29");
    expect(p.current).toBe(false);
  });
});
