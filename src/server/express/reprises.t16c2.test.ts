// T16c2 : reprises non bloquantes de T16b2 / T16b3 (formulations anglaises,
// nombres en français, refus par code dans `replacementsFor`).
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { fr } from "@/i18n/fr";
import { formatNumber } from "@/i18n/format";
import { NotFoundError, localizedErrorMessage } from "@/server/auth/errors";
import { createFixture, type Fixture } from "@/server/auth/test-fixtures";
import { describeCampaign } from "@/server/campaigns/describe";
import type { CampaignTiming } from "@/server/campaigns/rule";
import { MediaInUseError } from "@/server/media";
import {
  otherScreensLabel,
  screensLine,
} from "@/server/restaurants/shared-labels";
import { screensCountText } from "@/i18n/counts";

const plain = (text: string | null) =>
  (text ?? "").replace(/[\u00a0\u202f]/g, " ");

function rule(overrides: Partial<CampaignTiming> = {}): CampaignTiming {
  return {
    frequency: "daily",
    weekdays: [],
    allDay: false,
    startTime: "18:00",
    endTime: "20:00",
    startDate: "2026-12-01",
    endDate: "2026-12-31",
    mode: "replace",
    ...overrides,
  };
}
const fromCount = (text: string) => text.match(/\bfrom\b/g)?.length ?? 0;

describe("T16c2 : « En clair » en anglais ne répète pas « from »", () => {
  it("tous les jours / certains jours avec heures et dates de fin : un seul « from »", () => {
    const daily = plain(describeCampaign(rule(), { locale: "en" }));
    expect(daily).toBe(
      "Every day from 6:00 PM to 8:00 PM, Tuesday, December 1, 2026 through Thursday, December 31, 2026, instead of your usual content.",
    );
    expect(fromCount(daily)).toBe(1);
    const weekdays = plain(
      describeCampaign(
        rule({ frequency: "weekdays", weekdays: [1, 2, 3, 4, 5] }),
        { locale: "en" },
      ),
    );
    expect(fromCount(weekdays)).toBe(1);
    // Autour du changement d'heure de mars (heure de Paris, murale).
    const march = plain(
      describeCampaign(
        rule({
          startTime: "01:00",
          endTime: "04:00",
          startDate: "2026-03-28",
          endDate: "2026-03-30",
        }),
        { locale: "en" },
      ),
    );
    expect(march).toContain(
      "Every day from 1:00 AM to 4:00 AM, Saturday, March 28, 2026 through Monday, March 30, 2026",
    );
    expect(fromCount(march)).toBe(1);
  });

  it("toute la journée : « from » reste devant la date (il n'y a pas d'heures)", () => {
    const allDay = plain(
      describeCampaign(rule({ allDay: true }), { locale: "en" }),
    );
    expect(allDay).toContain(
      "all day, from Tuesday, December 1, 2026 through Thursday, December 31, 2026",
    );
    expect(fromCount(allDay)).toBe(1);
  });

  it("le français est inchangé", () => {
    expect(describeCampaign(rule())).toBe(
      describeCampaign(rule(), { locale: "fr" }),
    );
    expect(describeCampaign(rule())).toMatch(
      /^Tous les jours de 18:00 à 20:00, du /,
    );
  });
});

describe("T16c2 : endroits d'un média encore utilisé — même forme en anglais (sans article)", () => {
  it("écran, campagne, diffusion express : « Screen … », « Campaign … », « Express broadcast of … » une fois mis en majuscule", () => {
    const error = new MediaInUseError([
      { kind: "screen", id: "s", name: "Screen 1" },
      { kind: "campaign", id: "c", name: "Campaign 1" },
      {
        kind: "express",
        id: "e",
        startsAt: new Date("2026-10-25T01:30:00Z"),
        endsAt: new Date("2026-10-25T02:30:00Z"),
        status: "active",
      },
      {
        kind: "express",
        id: "f",
        startsAt: new Date("2026-11-27T17:00:00Z"),
        endsAt: new Date("2026-11-27T18:00:00Z"),
        status: "ended",
      },
    ]);
    const places = error
      .placesIn("en")
      .map((p) => plain(p.charAt(0).toUpperCase() + p.slice(1)));
    expect(places).toEqual([
      "Screen “Screen 1”",
      "Campaign “Campaign 1”",
      // 25 octobre 2026, 02:30 heure d'hiver à Paris (heure répétée du changement d'heure).
      "Express broadcast of Oct 25, 2026, 2:30 AM (winter time)",
      // T112 : décision de Mehdi du 2026-12-25 (une diffusion finie qui bloque n'est pas encore retirée des écrans).
      "Express broadcast of Nov 27, 2026, 6:00 PM (finished, not yet removed from the screens)",
    ]);
    for (const place of places) expect(place).not.toMatch(/^(The|A|An) /);
    // Français inchangé (articles du français).
    expect(error.placesIn("fr")[0]).toBe("l'écran « Screen 1 »");
    expect(error.placesIn("fr")[2]).toMatch(
      /^la diffusion express du 25 octobre 2026/,
    );
  });
});

describe("T16c2 : « + N écrans d'autres restaurants » formaté comme le récapitulatif", () => {
  it("1 000 : même écriture du nombre que « 1 000 écrans » dans les deux langues", () => {
    const thousandFr = formatNumber("fr", 1000);
    expect(otherScreensLabel(1000)).toBe(
      `+ ${thousandFr} écrans d'autres restaurants`,
    );
    expect(screensCountText(1000, 2, true)).toContain(`${thousandFr} écrans`);
    expect(plain(otherScreensLabel(1000))).toBe(
      "+ 1 000 écrans d'autres restaurants",
    );
    expect(plain(screensLine([], 1000))).toBe(
      "1 000 écrans d'autres restaurants",
    );
    expect(otherScreensLabel(1000, "en")).toBe(
      "+ 1,000 screens at other restaurants",
    );
    // Petits nombres inchangés.
    expect(otherScreensLabel(1)).toBe(
      fr["sharedScreens.others.one"].replace("{count}", "1"),
    );
    expect(otherScreensLabel(3)).toBe("+ 3 écrans d'autres restaurants");
    expect(otherScreensLabel(0)).toBeNull();
  });
});

describe("T16c2 : identifiant d'écran mal formé dans « remplacerait » : « introuvable » avec un code traduit", () => {
  let f: Fixture;
  beforeEach(async () => {
    f = await createFixture();
  });
  afterEach(async () => {
    await f.handle.close();
  });

  for (const bad of [
    "",
    "x\u0000y",
    "a".repeat(200),
    42 as unknown as string,
  ]) {
    it(`identifiant ${JSON.stringify(bad).slice(0, 20)} → NotFoundError (convention de la garde), traduit en anglais`, async () => {
      const error = await f.data.expressBroadcasts
        .replacementsFor(f.ctx.a, [bad], new Date())
        .catch((e: unknown) => e);
      expect(error).toBeInstanceOf(NotFoundError);
      const notFound = error as NotFoundError;
      expect(notFound.what).toBe("écran");
      expect(notFound.message).toBe("Écran introuvable.");
      expect(notFound.messageRef).toEqual({ key: "error.screenNotFound" });
      expect(localizedErrorMessage("en", notFound)).toBe("Screen not found.");
      expect(localizedErrorMessage("fr", notFound)).toBe(
        fr["error.screenNotFound"],
      );
      expect(fr["error.screenNotFound"]).toBe(notFound.message);
    });
  }

  it("identifiants valides : toujours acceptés ; un autre client ne voit jamais les diffusions de A", async () => {
    expect(
      Array.isArray(
        await f.data.expressBroadcasts.replacementsFor(
          f.ctx.a,
          [f.ids.screenA],
          new Date(),
        ),
      ),
    ).toBe(true);
    const fromB = await f.data.expressBroadcasts
      .replacementsFor(f.ctx.b, [f.ids.screenA], new Date())
      .catch((e: unknown) => e);
    if (Array.isArray(fromB))
      expect(
        fromB.map((r: { broadcastId: string }) => r.broadcastId),
      ).not.toContain(f.ids.expressA);
    else expect(fromB).toBeInstanceOf(Error);
  });
});
