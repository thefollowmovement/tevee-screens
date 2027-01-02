// T161 : reprises de T112 sur les textes du média.
// (1) Un refus « Ce média est encore utilisé : … » enregistré avant T112 (fin
//     « … il ne peut pas être supprimé », fausse depuis la décision de Mehdi du
//     2026-12-25) s'affiche avec la fin actuelle, en français comme en anglais.
// (3) Une diffusion express « en échec » qui bloque encore est dite « en échec,
//     pas encore retirée des écrans », plus « terminée ».
// (4) Anglais : une seule forme, « removed from screens ».
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { stateLabel } from "@/app/(client)/mediatheque/format";
import { translate } from "@/i18n";
import { en } from "@/i18n/en";
import { fr } from "@/i18n/fr";
import { NotFoundError } from "@/server/auth";
import { createFixture, type Fixture } from "@/server/auth/test-fixtures";
import { jobs } from "@/server/db/schema";
import { describeUsageIn, MEDIA_IN_USE_ENDING, mediaInUseText } from "./delete";
import { clientMessageForJob, localizeMediaMessage, mediaStateById } from "./library";

/** Espaces insécables rendues ordinaires (comparaison lisible des dates formatées). */
const plain = (text: string) => text.replace(/[\u00a0\u202f]/g, " ");

/** Fin écrite par le worker entre T40 et T112, mot pour mot (avec l'espace insécable de T100b). */
const T40_END =
  ". Retirez-le d'abord des écrans et des campagnes, même terminées\u00a0; s'il a servi à une diffusion express, même terminée, il ne peut pas être supprimé.";
/** Fin écrite entre T39 et T40, mot pour mot (espaces ordinaires d'avant T100b). */
const T39_END =
  ". Retirez-le d'abord des écrans et des campagnes ; s'il a servi à une diffusion express, même terminée, il ne peut pas être supprimé.";
/** Fin actuelle, en toutes lettres. */
const NOW_END =
  ". Retirez-le d'abord des écrans et des campagnes, même terminées\u00a0; s'il sert à une diffusion express, attendez qu'elle soit terminée et retirée des écrans.";

const PLACES = [
  "l'écran « Vitrine »",
  // Libellé d'une diffusion écrit avant T112, tel qu'il est en base.
  "l'écran « Salle », la campagne « Été 2020 », la diffusion express du 25 octobre 2026 à 02:30 (terminée)",
  // Nom saisi qui ressemble à la fin d'un refus : seule la vraie fin change.
  "la campagne « il ne peut pas être supprimé. »",
];

const job = (error: string | null) => ({ type: "delete_media" as const, error });

describe("T161 (1) : ancien refus enregistré en base", () => {
  it("la fin actuelle écrite ici est bien celle du code", () => {
    expect(MEDIA_IN_USE_ENDING).toBe(NOW_END);
    const usage = { kind: "screen", id: "e1", name: "Vitrine" } as const;
    expect(mediaInUseText([usage])).toBe(`Ce média est encore utilisé\u00a0: l'écran « Vitrine »${NOW_END}`);
  });

  it.each([
    ["T40 → T112, espace insécable", "\u00a0", T40_END],
    ["T40 → T112, espaces ordinaires (avant T100b)", " ", T40_END.replace(/\u00a0/g, " ")],
    ["T39 → T40", " ", T39_END],
  ])("%s : même début et mêmes endroits, fin actuelle en français ; texte actuel en anglais", (_name, space, end) => {
    for (const places of PLACES) {
      const start = `Ce média est encore utilisé${space}: ${places}`;
      for (const stored of [`${start}${end}`, `  ${start}${end}\n`]) {
        const shown = clientMessageForJob(job(stored));
        expect(shown).toBe(`${start}${NOW_END}`);
        expect(shown).not.toMatch(/ne peut pas être supprimé\.$/);
        expect(localizeMediaMessage("fr", shown, "mediaError.deleteFailedGeneric")).toBe(`${start}${NOW_END}`);
        expect(localizeMediaMessage("en", shown, "mediaError.deleteFailedGeneric")).toBe(en["mediaError.stillUsed"]);
      }
    }
  });

  it("textes voisins inchangés : fin actuelle, fin d'avant T39 (toujours vraie), fin inconnue", () => {
    for (const end of [NOW_END, ". Retirez-le d'abord de ces endroits.", "."]) {
      const text = `Ce média est encore utilisé\u00a0: l'écran « Vitrine »${end}`;
      expect(clientMessageForJob(job(text))).toBe(text);
    }
    // Ancienne fin sans le début reconnu : pas un refus lisible, message générique.
    expect(clientMessageForJob(job(`Autre chose${T40_END}`))).toBe(translate("fr", "mediaError.deleteFailedGeneric"));
  });

  describe("tâche de suppression enregistrée avec l'ancien texte (base PGlite)", () => {
    let f: Fixture;
    beforeEach(async () => {
      f = await createFixture();
    });
    afterEach(async () => {
      await f?.handle.close();
    });

    it("médiathèque : « Échec de la suppression » avec le texte actuel en français, la traduction en anglais ; B ne lit rien", async () => {
      const stored = `Ce média est encore utilisé\u00a0: l'écran « Vitrine »${T40_END}`;
      await f.handle.db.insert(jobs).values({
        type: "delete_media",
        clientId: f.ids.A,
        status: "failed",
        payload: { mediaId: f.ids.mediaA },
        error: stored,
      });
      const { state } = await mediaStateById(f.ctx.a, f.ids.mediaA, { data: f.data });
      expect(state).toEqual({
        kind: "delete_failed",
        message: `Ce média est encore utilisé\u00a0: l'écran « Vitrine »${NOW_END}`,
        technical: stored,
        blocked: false,
      });
      expect(stateLabel(state, "fr")).toBe(`Échec de la suppression\u00a0: Ce média est encore utilisé\u00a0: l'écran « Vitrine »${NOW_END}`);
      expect(stateLabel(state, "en")).toBe(`Deletion failed: ${en["mediaError.stillUsed"]}`);
      await expect(mediaStateById(f.ctx.b, f.ids.mediaA, { data: f.data })).rejects.toBeInstanceOf(NotFoundError);
    });
  });
});

describe("T161 (3) : diffusion express en échec qui bloque encore", () => {
  // 25 octobre 2026, 00:30 UTC = 02:30 heure d'été à Paris (heure répétée du changement d'heure).
  const usage = (status: string, startsAt = new Date("2026-11-27T17:00:00Z")) =>
    ({ kind: "express", id: "x", startsAt, endsAt: new Date(startsAt.getTime() + 3_600_000), status }) as const;

  it("libellés exacts : en échec, terminée, annulée, en cours, à venir", () => {
    expect(plain(describeUsageIn("fr", usage("failed")))).toBe(
      "la diffusion express du 27 novembre 2026 à 18:00 (en échec, pas encore retirée des écrans)",
    );
    expect(plain(describeUsageIn("en", usage("failed")))).toBe(
      "express broadcast of Nov 27, 2026, 6:00 PM (failed, not yet removed from screens)",
    );
    expect(plain(describeUsageIn("fr", usage("ended")))).toBe(
      "la diffusion express du 27 novembre 2026 à 18:00 (terminée, pas encore retirée des écrans)",
    );
    expect(plain(describeUsageIn("en", usage("ended")))).toBe(
      "express broadcast of Nov 27, 2026, 6:00 PM (finished, not yet removed from screens)",
    );
    // T211 : annulée → « arrêtée » / “stopped”.
    expect(plain(describeUsageIn("fr", usage("cancelled")))).toBe(
      "la diffusion express du 27 novembre 2026 à 18:00 (arrêtée, pas encore retirée des écrans)",
    );
    expect(plain(describeUsageIn("en", usage("cancelled")))).toBe(
      "express broadcast of Nov 27, 2026, 6:00 PM (stopped, not yet removed from screens)",
    );
    for (const status of ["pending", "active"]) {
      expect(plain(describeUsageIn("fr", usage(status)))).toBe("la diffusion express du 27 novembre 2026 à 18:00");
      expect(plain(describeUsageIn("en", usage(status)))).toBe("express broadcast of Nov 27, 2026, 6:00 PM");
    }
  });

  it("heure répétée d'octobre : saison dite avant « en échec »", () => {
    const summer = usage("failed", new Date("2026-10-25T00:30:00Z"));
    const winter = usage("failed", new Date("2026-10-25T01:30:00Z"));
    expect(plain(describeUsageIn("fr", summer))).toBe(
      "la diffusion express du 25 octobre 2026 à 02:30 (heure d'été) (en échec, pas encore retirée des écrans)",
    );
    expect(plain(describeUsageIn("fr", winter))).toBe(
      "la diffusion express du 25 octobre 2026 à 02:30 (heure d'hiver) (en échec, pas encore retirée des écrans)",
    );
    expect(plain(describeUsageIn("en", summer))).toBe(
      "express broadcast of Oct 25, 2026, 2:30 AM (summer time) (failed, not yet removed from screens)",
    );
  });

  it("refus complet en français avec une diffusion en échec", () => {
    expect(plain(mediaInUseText([usage("failed")]))).toBe(
      plain(`Ce média est encore utilisé\u00a0: la diffusion express du 27 novembre 2026 à 18:00 (en échec, pas encore retirée des écrans)${NOW_END}`),
    );
  });
});

describe("T161 (4) : anglais, une seule forme « removed from screens »", () => {
  const keys = (Object.keys(en) as (keyof typeof en)[]).filter(
    (key) => key.startsWith("mediaPlace.") || ["mediaActions.confirmText", "mediaActions.inUse", "mediaError.stillUsed"].includes(key),
  );

  it("libellés des endroits et phrases du refus", () => {
    // T211 : + `mediaPlace.expressCancelled`.
    expect(keys.length).toBe(9);
    for (const key of keys) expect(en[key], key).not.toMatch(/removed from the screens/);
    for (const key of ["mediaPlace.expressEnded", "mediaPlace.expressFailed", "mediaPlace.expressCancelled", "mediaActions.confirmText", "mediaActions.inUse", "mediaError.stillUsed"] as const) {
      expect(en[key], key).toMatch(/removed from screens\b/);
    }
  });

  it("le français garde « retirée des écrans » partout", () => {
    for (const key of ["mediaPlace.expressEnded", "mediaPlace.expressFailed", "mediaPlace.expressCancelled", "mediaActions.confirmText", "mediaActions.inUse", "mediaError.stillUsed"] as const) {
      expect(fr[key], key).toMatch(/retirée des écrans/);
    }
  });
});
