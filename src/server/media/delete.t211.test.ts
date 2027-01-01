// T211 : petites reprises de la suppression d'un média (T161).
// (1) Une diffusion express annulée qui bloque encore est dite « arrêtée, pas
//     encore retirée des écrans » ; « terminée » reste pour une diffusion
//     terminée, « en échec » pour une diffusion en échec. Un refus déjà
//     enregistré avec l'ancien libellé « (terminée, …) » reste lisible.
// (2) `data.media.delete` lit la ligne par la garde commune
//     (`findVisibleMedia`), sous verrou `FOR UPDATE` ; les autres lectures
//     restent sans verrou.
// (3) Le début du refus (`STILL_USED_PREFIX`) vient de `delete.ts`.
// (4) Le refus « encore dans les écrans » de `data.media.delete` : sans jargon,
//     en français et en anglais.
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { stateLabel } from "@/app/(client)/mediatheque/format";
import { en } from "@/i18n/en";
import { fr } from "@/i18n/fr";
import { localizedErrorMessage, NotFoundError, ValidationError, type MediaUsage } from "@/server/auth";
import type { Executor } from "@/server/auth/context";
import { findVisibleMedia, mediaRepository } from "@/server/auth/repositories/media";
import { createFixture, type Fixture } from "@/server/auth/test-fixtures";
import type { Database } from "@/server/db";
import { jobs, media } from "@/server/db/schema";
import { describeUsageIn, MEDIA_IN_USE_ENDING, MediaInUseError, mediaInUseText, STILL_USED_PREFIX } from "./delete";
import { clientMessageForJob, localizeMediaMessage, mediaStateById } from "./library";

/** Espaces insécables rendues ordinaires (comparaison lisible des dates formatées). */
const plain = (text: string) => text.replace(/[\u00a0\u202f]/g, " ");

const express = (status: string, startsAt = new Date("2026-11-27T17:00:00Z")): MediaUsage => ({
  kind: "express",
  id: "x",
  startsAt,
  endsAt: new Date(startsAt.getTime() + 3_600_000),
  status,
});

const NOT_YET_REMOVED_FR = "Ce média n'est pas encore retiré des écrans\u00a0: réessayez dans un instant.";
const NOT_YET_REMOVED_EN = "This file hasn't been removed from screens yet: try again in a moment.";

describe("T211 (1) : diffusion express qui bloque encore, libellé selon son état", () => {
  it("annulée : « arrêtée » ; terminée : « terminée » ; en échec : « en échec » (FR + EN, mot pour mot)", () => {
    const cases = [
      [
        "cancelled",
        "la diffusion express du 27 novembre 2026 à 18:00 (arrêtée, pas encore retirée des écrans)",
        "express broadcast of Nov 27, 2026, 6:00 PM (stopped, not yet removed from screens)",
      ],
      [
        "ended",
        "la diffusion express du 27 novembre 2026 à 18:00 (terminée, pas encore retirée des écrans)",
        "express broadcast of Nov 27, 2026, 6:00 PM (finished, not yet removed from screens)",
      ],
      [
        "failed",
        "la diffusion express du 27 novembre 2026 à 18:00 (en échec, pas encore retirée des écrans)",
        "express broadcast of Nov 27, 2026, 6:00 PM (failed, not yet removed from screens)",
      ],
    ] as const;
    for (const [status, frText, enText] of cases) {
      expect(plain(describeUsageIn("fr", express(status)))).toBe(frText);
      expect(plain(describeUsageIn("en", express(status)))).toBe(enText);
    }
    // En cours ou à venir : sans précision (inchangé).
    for (const status of ["pending", "active"]) {
      expect(plain(describeUsageIn("fr", express(status)))).toBe("la diffusion express du 27 novembre 2026 à 18:00");
      expect(plain(describeUsageIn("en", express(status)))).toBe("express broadcast of Nov 27, 2026, 6:00 PM");
    }
  });

  it("textes du dictionnaire, mot pour mot", () => {
    expect(fr["mediaPlace.expressCancelled"]).toBe(
      "la diffusion express du {date} (arrêtée, pas encore retirée des écrans)",
    );
    expect(en["mediaPlace.expressCancelled"]).toBe("express broadcast of {date} (stopped, not yet removed from screens)");
  });

  it("changements d'heure (Paris) : heure répétée d'octobre avec sa saison, nuit de mars sans précision", () => {
    // 25 octobre 2026 : 00:30 UTC = 02:30 heure d'été, 01:30 UTC = 02:30 heure d'hiver.
    expect(plain(describeUsageIn("fr", express("cancelled", new Date("2026-10-25T00:30:00Z"))))).toBe(
      "la diffusion express du 25 octobre 2026 à 02:30 (heure d'été) (arrêtée, pas encore retirée des écrans)",
    );
    expect(plain(describeUsageIn("fr", express("cancelled", new Date("2026-10-25T01:30:00Z"))))).toBe(
      "la diffusion express du 25 octobre 2026 à 02:30 (heure d'hiver) (arrêtée, pas encore retirée des écrans)",
    );
    // 29 mars 2026 : 01:30 UTC = 03:30 heure d'été (02:xx n'existe pas).
    expect(plain(describeUsageIn("fr", express("cancelled", new Date("2026-03-29T01:30:00Z"))))).toBe(
      "la diffusion express du 29 mars 2026 à 03:30 (arrêtée, pas encore retirée des écrans)",
    );
  });

  it("refus complet : début commun, un libellé par état, fin actuelle ; anglais par la traduction", () => {
    const error = new MediaInUseError([express("ended"), express("cancelled"), express("failed")]);
    expect(error.message.startsWith(STILL_USED_PREFIX)).toBe(true);
    expect(error.message.endsWith(MEDIA_IN_USE_ENDING)).toBe(true);
    expect(error.placesIn("fr").map(plain)).toEqual([
      "la diffusion express du 27 novembre 2026 à 18:00 (terminée, pas encore retirée des écrans)",
      "la diffusion express du 27 novembre 2026 à 18:00 (arrêtée, pas encore retirée des écrans)",
      "la diffusion express du 27 novembre 2026 à 18:00 (en échec, pas encore retirée des écrans)",
    ]);
    expect(localizeMediaMessage("en", error.message, "mediaError.deleteFailedGeneric")).toBe(en["mediaError.stillUsed"]);
    expect(clientMessageForJob({ type: "delete_media", error: error.message })).toBe(error.message);
  });
});

describe("T211 (3) : début du refus écrit une seule fois", () => {
  it("`STILL_USED_PREFIX` est le début de `mediaInUseText`, mot pour mot", () => {
    expect(STILL_USED_PREFIX).toBe("Ce média est encore utilisé\u00a0: ");
    const usage = { kind: "screen", id: "e1", name: "Vitrine" } as const;
    expect(mediaInUseText([usage])).toBe(`${STILL_USED_PREFIX}l'écran « Vitrine »${MEDIA_IN_USE_ENDING}`);
  });
});

describe("T211 (1) : ancien refus enregistré (« terminée » pour une diffusion annulée)", () => {
  /** Texte écrit par le worker avant T211 pour une diffusion annulée, mot pour mot. */
  const STORED = `Ce média est encore utilisé\u00a0: la diffusion express du 27 novembre 2026 à 18:00 (terminée, pas encore retirée des écrans)${MEDIA_IN_USE_ENDING}`;

  it("montré tel quel en français, par la traduction en anglais", () => {
    const shown = clientMessageForJob({ type: "delete_media", error: STORED });
    expect(shown).toBe(STORED);
    expect(localizeMediaMessage("fr", shown, "mediaError.deleteFailedGeneric")).toBe(STORED);
    expect(localizeMediaMessage("en", shown, "mediaError.deleteFailedGeneric")).toBe(en["mediaError.stillUsed"]);
  });

  describe("médiathèque (base PGlite)", () => {
    let f: Fixture;
    beforeEach(async () => {
      f = await createFixture();
    });
    afterEach(async () => {
      await f?.handle.close();
    });

    it("« Échec de la suppression » lisible en FR et en EN ; B ne lit rien", async () => {
      await f.handle.db.insert(jobs).values({
        type: "delete_media",
        clientId: f.ids.A,
        status: "failed",
        payload: { mediaId: f.ids.mediaA },
        error: STORED,
      });
      const { state } = await mediaStateById(f.ctx.a, f.ids.mediaA, { data: f.data });
      expect(state).toEqual({ kind: "delete_failed", message: STORED, technical: STORED, blocked: false });
      expect(stateLabel(state, "fr")).toBe(`Échec de la suppression\u00a0: ${STORED}`);
      expect(stateLabel(state, "en")).toBe(`Deletion failed: ${en["mediaError.stillUsed"]}`);
      await expect(mediaStateById(f.ctx.b, f.ids.mediaA, { data: f.data })).rejects.toBeInstanceOf(NotFoundError);
    });
  });
});

/**
 * Base qui note le texte SQL de chaque lecture de la table des médias faite
 * dans une transaction (`select`), sans rien changer au résultat.
 */
function recordingMediaReads(db: Database, seen: string[]): Database {
  const wrap = <T extends object>(query: T): T =>
    new Proxy(query, {
      get(target, prop) {
        const value = Reflect.get(target, prop, target) as unknown;
        if (typeof value !== "function") return value;
        if (prop === "then") {
          const text = (target as unknown as { toSQL: () => { sql: string } }).toSQL().sql;
          if (/from "media"/.test(text)) seen.push(text);
          return (value as (...a: unknown[]) => unknown).bind(target);
        }
        return (...args: unknown[]) => {
          const result = (value as (...a: unknown[]) => unknown).apply(target, args);
          return result && typeof result === "object" ? wrap(result) : result;
        };
      },
    });
  const recordingTx = (tx: Executor): Executor =>
    new Proxy(tx, {
      get(t, p) {
        const value = Reflect.get(t, p, t) as unknown;
        if (p !== "select" || typeof value !== "function") return typeof value === "function" ? value.bind(t) : value;
        return (...args: unknown[]) => wrap((value as (...a: unknown[]) => object).apply(t, args));
      },
    });
  return new Proxy(db, {
    get(target, prop) {
      if (prop !== "transaction") return Reflect.get(target, prop, target) as unknown;
      return (run: (tx: Executor) => Promise<unknown>) => target.transaction((tx) => run(recordingTx(tx)));
    },
  });
}

describe("T211 (2) et (4) : data.media.delete (base PGlite)", () => {
  let f: Fixture;
  beforeEach(async () => {
    f = await createFixture();
  });
  afterEach(async () => {
    await f?.handle.close();
  });

  async function newImage(clientId = f.ids.A) {
    const [row] = await f.handle.db
      .insert(media)
      .values({ clientId, name: "Affiche", type: "image", sizeBytes: 10, mimeType: "image/png" })
      .returning();
    return row!.id;
  }
  const exists = async (id: string) => (await f.handle.db.select({ id: media.id }).from(media).where(eq(media.id, id))).length === 1;

  it("la ligne est lue sous verrou FOR UPDATE, filtrée par client", async () => {
    const id = await newImage();
    const seen: string[] = [];
    await mediaRepository(recordingMediaReads(f.handle.db, seen)).delete(f.ctx.a, id);
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatch(/for update$/i);
    expect(seen[0]).toMatch(/"media"\."client_id"/);
    expect(await exists(id)).toBe(false);
  });

  it("findVisibleMedia : sans option, aucun verrou ; avec `lock: \"update\"`, FOR UPDATE", async () => {
    const id = await newImage();
    const seen: string[] = [];
    const db = recordingMediaReads(f.handle.db, seen);
    await db.transaction(async (tx) => {
      expect((await findVisibleMedia(tx, f.ctx.a, id)).id).toBe(id);
      expect((await findVisibleMedia(tx, f.ctx.a, id, { lock: "update" })).id).toBe(id);
    });
    expect(seen).toHaveLength(2);
    expect(seen[0]).not.toMatch(/for (update|share)/i);
    expect(seen[1]).toMatch(/for update$/i);
    // Même garde dans les deux cas : un autre client ne voit rien, verrou ou pas.
    await f.handle.db.transaction(async (tx) => {
      await expect(findVisibleMedia(tx, f.ctx.b, id)).rejects.toBeInstanceOf(NotFoundError);
      await expect(findVisibleMedia(tx, f.ctx.b, id, { lock: "update" })).rejects.toBeInstanceOf(NotFoundError);
    });
  });

  it("isolation : B ne supprime pas le média de A (« introuvable »), la ligne reste ; A supprime le sien", async () => {
    const id = await newImage();
    await expect(f.data.media.delete(f.ctx.b, id)).rejects.toBeInstanceOf(NotFoundError);
    expect(await exists(id)).toBe(true);
    await f.data.media.delete(f.ctx.a, id);
    expect(await exists(id)).toBe(false);
  });

  it("média encore dans la médiathèque des écrans (ou sa version longue) : refus sans jargon, FR + EN, ligne intacte", async () => {
    for (const patch of [{ xiboMediaId: 3_001 }, { loopXiboMediaId: 3_002 }]) {
      const id = await newImage();
      await f.handle.db.update(media).set(patch).where(eq(media.id, id));
      const error = await f.data.media.delete(f.ctx.a, id).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(ValidationError);
      expect((error as ValidationError).message).toBe(NOT_YET_REMOVED_FR);
      expect(localizedErrorMessage("fr", error as ValidationError)).toBe(NOT_YET_REMOVED_FR);
      expect(localizedErrorMessage("en", error as ValidationError)).toBe(NOT_YET_REMOVED_EN);
      expect(await exists(id)).toBe(true);
      // Un autre client : toujours « introuvable », jamais ce refus.
      await expect(f.data.media.delete(f.ctx.b, id)).rejects.toBeInstanceOf(NotFoundError);
    }
  });
});

describe("T211 : aucun texte visible du commerçant ne parle de Xibo", () => {
  it("libellés des endroits, refus de suppression, refus complet dans les deux langues", () => {
    const texts = [
      fr["mediaError.notYetRemoved"],
      en["mediaError.notYetRemoved"],
      fr["mediaError.stillUsed"],
      en["mediaError.stillUsed"],
      ...(Object.keys(fr) as (keyof typeof fr)[]).filter((k) => k.startsWith("mediaPlace.")).flatMap((k) => [fr[k], en[k]]),
      ...["pending", "active", "ended", "cancelled", "failed"].flatMap((status) => [
        describeUsageIn("fr", express(status)),
        describeUsageIn("en", express(status)),
        mediaInUseText([express(status)]),
      ]),
    ];
    expect(fr["mediaError.notYetRemoved"]).toBe(NOT_YET_REMOVED_FR);
    expect(en["mediaError.notYetRemoved"]).toBe(NOT_YET_REMOVED_EN);
    for (const text of texts) expect(text).not.toMatch(/xibo/i);
  });
});
