// T16b1 : période d'affichage en anglais, heure de Paris, autour des changements d'heure.
import { describe, expect, it } from "vitest";
import { formatPeriod, parseParisInput } from "./period";

const ensp = (s: string) => s.replace(/ | /g, " ");

describe("formatPeriod en anglais : heure répétée d'octobre (summer / winter time)", () => {
  it("02:30 du 25 octobre 2026 vue deux fois : précisée en anglais, français inchangé", () => {
    const summer = new Date("2026-10-25T00:30:00Z"); // 02:30 heure d'été
    const winter = new Date("2026-10-25T01:30:00Z"); // 02:30 heure d'hiver
    expect(ensp(formatPeriod(summer, winter, "en"))).toBe(
      "From Oct 25, 2026, 2:30 AM (summer time) to Oct 25, 2026, 2:30 AM (winter time)",
    );
    expect(formatPeriod(summer, winter)).toBe(
      "Du 25/10/2026 02:30 (heure d'été) au 25/10/2026 02:30 (heure d'hiver)",
    );
    expect(
      ensp(formatPeriod(null, new Date("2026-10-25T02:00:00Z"), "en")),
    ).toBe("Until Oct 25, 2026, 3:00 AM");
    expect(formatPeriod(null, null, "en")).toBe("All the time");
  });

  it("heure sautée de mars : message anglais avec l'heure au format anglais, français inchangé", () => {
    const en = parseParisInput("2026-03-29T02:30", "début", "en");
    expect(en.ok).toBe(false);
    if (!en.ok)
      expect(ensp(en.message)).toContain(
        "03/29/2026 at 2:30 AM doesn't exist in Paris",
      );
    const fr = parseParisInput("2026-03-29T02:30", "début");
    expect(fr.ok).toBe(false);
    if (!fr.ok)
      expect(fr.message).toContain(
        "Le 29/03/2026 à 02:30 n'existe pas à Paris",
      );
  });
});
