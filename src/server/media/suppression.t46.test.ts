// T46 : refus de suppression d'un média utilisé par une diffusion express.
// L'heure d'octobre qui existe deux fois est précisée (été ou hiver), et elle
// seule ; le texte enregistré par le worker reste reconnu par la page.
import { describe, expect, it } from "vitest";
import { translate, type Locale } from "@/i18n";
import { formatDateTime } from "@/i18n/format";
import type { Job, MediaUsage } from "@/server/auth";
import { describeUsage, describeUsageIn, MediaInUseError, mediaInUseText } from "./delete";
import { clientMessageForJob, localizeMediaMessage } from "./library";

const HOUR = 3_600_000;
const plain = (text: string) => text.replace(/[\u00a0\u202f]/g, " ");
const express = (startsAt: Date | string, status = "ended"): MediaUsage =>
  ({ kind: "express", id: "e", startsAt: new Date(startsAt), endsAt: new Date(new Date(startsAt).getTime() + HOUR), status }) as MediaUsage;

/**
 * Texte d'avant T46, recalculé ici sans passer par le code testé.
 * T112 : décision de Mehdi du 2026-12-25 — libellé « (terminée, pas encore retirée des écrans) » au lieu de « (terminée) ».
 */
const oldFrench = new Intl.DateTimeFormat("fr-FR", {
  timeZone: "Europe/Paris", day: "numeric", month: "long", year: "numeric", hour: "2-digit", minute: "2-digit",
});
const before = (locale: Locale, date: Date) =>
  locale === "fr"
    ? `la diffusion express du ${oldFrench.format(date)} (terminée, pas encore retirée des écrans)`
    : `express broadcast of ${formatDateTime("en", date)} (finished, not yet removed from the screens)`;

describe("T46 — heure répétée d'octobre dans le refus de suppression", () => {
  it.each([
    ["2026-10-25T00:00:00Z", "25 octobre 2026 à 02:00 (heure d'été)", "Oct 25, 2026, 2:00 AM (summer time)"],
    ["2026-10-25T00:59:59.999Z", "25 octobre 2026 à 02:59 (heure d'été)", "Oct 25, 2026, 2:59 AM (summer time)"],
    ["2026-10-25T01:00:00Z", "25 octobre 2026 à 02:00 (heure d'hiver)", "Oct 25, 2026, 2:00 AM (winter time)"],
    ["2026-10-25T01:59:59.999Z", "25 octobre 2026 à 02:59 (heure d'hiver)", "Oct 25, 2026, 2:59 AM (winter time)"],
    // Juste avant et juste après : rien.
    ["2026-10-24T23:59:59.999Z", "25 octobre 2026 à 01:59", "Oct 25, 2026, 1:59 AM"],
    ["2026-10-25T02:00:00Z", "25 octobre 2026 à 03:00", "Oct 25, 2026, 3:00 AM"],
    // Passage à l'heure d'été (mars) : aucune heure répétée.
    ["2027-03-28T00:59:00Z", "28 mars 2027 à 01:59", "Mar 28, 2027, 1:59 AM"],
    ["2027-03-28T01:00:00Z", "28 mars 2027 à 03:00", "Mar 28, 2027, 3:00 AM"],
  ])("%s", (startsAt, fr, en) => {
    expect(plain(describeUsage(express(startsAt, "active")))).toBe(`la diffusion express du ${fr}`);
    expect(plain(describeUsage(express(startsAt)))).toBe(`la diffusion express du ${fr} (terminée, pas encore retirée des écrans)`);
    expect(plain(describeUsageIn("en", express(startsAt, "active")))).toBe(`express broadcast of ${en}`);
    expect(plain(describeUsageIn("en", express(startsAt)))).toBe(`express broadcast of ${en} (finished, not yet removed from the screens)`);
  });

  it("toutes les heures d'une année : seules les deux heures répétées changent, le reste est identique octet pour octet", () => {
    for (const locale of ["fr", "en"] as const) {
      const changed: string[] = [];
      for (let t = Date.UTC(2026, 0, 1, 0, 30); t < Date.UTC(2027, 0, 1); t += HOUR) {
        const date = new Date(t);
        if (describeUsageIn(locale, express(date)) !== before(locale, date)) changed.push(date.toISOString());
      }
      expect(changed, locale).toEqual(["2026-10-25T00:30:00.000Z", "2026-10-25T01:30:00.000Z"]);
    }
  });

  it.each(["2026-10-25T00:30:00Z", "2026-10-25T01:30:00Z"])("refus enregistré par le worker (%s) : reconnu par la page, dans les deux langues", (startsAt) => {
    const usage = [{ kind: "screen", id: "s", name: "Vitrine" } as MediaUsage, express(startsAt)];
    const stored = mediaInUseText(usage);
    expect(stored).toContain(startsAt.includes("T00") ? "02:30 (heure d'été) (terminée, pas encore retirée des écrans). Retirez-le" : "02:30 (heure d'hiver) (terminée, pas encore retirée des écrans). Retirez-le");
    expect(new MediaInUseError(usage).message).toBe(stored);
    const shown = clientMessageForJob({ type: "delete_media", error: stored } as Pick<Job, "type" | "error">);
    expect(shown).toBe(stored);
    expect(localizeMediaMessage("fr", shown, "mediaError.deleteFailedGeneric")).toBe(stored);
    expect(localizeMediaMessage("en", shown, "mediaError.deleteFailedGeneric")).toBe(translate("en", "mediaError.stillUsed"));
  });
});
