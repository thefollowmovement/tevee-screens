// QA T40 tour 2 : média utilisé par une campagne TERMINÉE. Le conseil affiché
// (« retirez-le des campagnes, même terminées ») doit pouvoir être suivi, et
// tous les textes déjà enregistrés en base doivent rester reconnus.
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { translate } from "@/i18n";
import { NotFoundError, type Job } from "@/server/auth";
import { createFixture, type Fixture } from "@/server/auth/test-fixtures";
import { createCampaign, updateCampaign, type CampaignFormInput } from "@/server/campaigns/service";
import { campaignMedia, campaigns, campaignXiboEvents, expressBroadcasts, jobs, media, screenItems, screens } from "@/server/db/schema";
import { findClientJargon } from "@/test-utils/jargon";
import { deleteMedia, describeUsageIn, MediaInUseError, mediaInUseText } from "./delete";
import type { MediaServiceDeps } from "./import";
import { clientMessageForJob, localizeMediaMessage } from "./library";

const BEFORE = new Date("2026-06-20T09:00:00Z");
const AFTER = new Date("2026-12-15T09:00:00Z");

describe("campagne terminée", () => {
  let f: Fixture;
  let deps: MediaServiceDeps;
  let otherMediaId: string;
  beforeEach(async () => {
    f = await createFixture();
    const { db } = f.handle;
    deps = { data: f.data } as MediaServiceDeps;
    // Seules les campagnes créées par le test utilisent les médias.
    await db.delete(campaignXiboEvents);
    await db.delete(campaignMedia);
    await db.delete(expressBroadcasts);
    await db.delete(screenItems);
    await db.delete(jobs);
    await db.update(media).set({ xiboMediaId: 9001 }).where(eq(media.id, f.ids.mediaA));
    await db.update(screens).set({ xiboPlaylistId: 301 }).where(eq(screens.id, f.ids.screenA));
    await db.insert(jobs).values({ clientId: f.ids.A, type: "prepare_screen", status: "succeeded", createdByRole: "admin", payload: { screenId: f.ids.screenA } });
    const [other] = await db
      .insert(media)
      .values({ clientId: f.ids.A, name: "Remplaçant.png", type: "image", sizeBytes: 10, mimeType: "image/png", xiboMediaId: 9003 })
      .returning();
    otherMediaId = other!.id;
  });
  afterEach(() => f.handle.close());

  const form = (patch: Partial<CampaignFormInput> = {}): CampaignFormInput => ({
    name: "Fête de la musique",
    frequency: "once",
    allDay: true,
    startDate: "2026-06-21",
    endDate: "2026-06-22",
    mode: "replace",
    mediaIds: [f.ids.mediaA],
    screenIds: [f.ids.screenA],
    ...patch,
  });

  it("le conseil marche : modifier la campagne terminée (autre image, mêmes dates passées) libère le média", async () => {
    const ctx = f.ctx.a;
    const result = await createCampaign(ctx, form(), { data: f.data, now: BEFORE });
    const [campaign] = await f.handle.db.select().from(campaigns).where(eq(campaigns.name, "Fête de la musique"));
    expect(result).toBeTruthy();

    const refusal = await deleteMedia(ctx, f.ids.mediaA, deps).catch((e: unknown) => e);
    expect(refusal).toBeInstanceOf(MediaInUseError);
    expect((refusal as MediaInUseError).placesIn("fr")).toEqual(["la campagne « Fête de la musique »"]);
    expect((refusal as MediaInUseError).placesIn("en")).toEqual(["campaign “Fête de la musique”"]);

    await updateCampaign(ctx, campaign!.id, form({ mediaIds: [otherMediaId] }), { data: f.data, now: AFTER });
    expect((await deleteMedia(ctx, f.ids.mediaA, deps)).type).toBe("delete_media");
    // Le remplaçant, lui, est maintenant retenu par la campagne terminée.
    await expect(deleteMedia(ctx, otherMediaId, deps)).rejects.toBeInstanceOf(MediaInUseError);
  });

  it("un autre client : « introuvable », sans apprendre le nom de la campagne terminée ; rien ne change", async () => {
    await createCampaign(f.ctx.a, form(), { data: f.data, now: BEFORE });
    const refusal = await deleteMedia(f.ctx.b, f.ids.mediaA, deps).catch((e: unknown) => e);
    expect(refusal).toBeInstanceOf(NotFoundError);
    expect(String(refusal)).not.toMatch(/Fête|campagne/);
    const [row] = await f.handle.db.select().from(media).where(eq(media.id, f.ids.mediaA));
    expect(row!.deletingAt).toBeNull();
  });
});

describe("textes du refus enregistrés en base", () => {
  const job = (error: string) => ({ type: "delete_media", error }) as Pick<Job, "type" | "error">;
  const stillUsed = translate("en", "mediaError.stillUsed");
  /**
   * Fins de phrase écrites par les versions successives du worker, en toutes lettres (avant T39, T39, T40, T112).
   * T112 : décision de Mehdi du 2026-12-25 (fin ajoutée ; les anciennes restent reconnues).
   */
  const ENDS = [
    ". Retirez-le d'abord de ces endroits.",
    ". Retirez-le d'abord des écrans et des campagnes ; s'il a servi à une diffusion express, même terminée, il ne peut pas être supprimé.",
    ". Retirez-le d'abord des écrans et des campagnes, même terminées\u00a0; s'il a servi à une diffusion express, même terminée, il ne peut pas être supprimé.",
    ". Retirez-le d'abord des écrans et des campagnes, même terminées\u00a0; s'il sert à une diffusion express, attendez qu'elle soit terminée et retirée des écrans.",
  ];
  const PLACES = [
    "l'écran « Vitrine »",
    "la campagne « Retirez-le d'abord. »",
    "la campagne « Xibo indique que ce média est encore utilisé »",
    // Libellé écrit avant T112, tel qu'il est en base.
    "l'écran « Salle », la campagne « Été 2020 », la diffusion express du 25 octobre 2026 à 02:30 (terminée)",
    // T112 : décision de Mehdi du 2026-12-25 (libellé actuel, ajouté ; l'ancien reste testé ci-dessus).
    "l'écran « Salle », la campagne « Été 2020 », la diffusion express du 25 octobre 2026 à 02:30 (terminée, pas encore retirée des écrans)",
  ];
  it.each(ENDS)("fin « %s » : lue en français (fin actuelle si elle disait « ne peut pas être supprimé »), traduite en anglais", (end) => {
    for (const place of PLACES) {
      const start = `Ce média est encore utilisé${end === ENDS[2] || end === ENDS[3] ? "\u00a0" : " "}: ${place}`;
      const text = `${start}${end}`;
      // T161 : les fins de T39 et T40 (« … il ne peut pas être supprimé », faux depuis T112) sont montrées avec la fin actuelle.
      const expected = end === ENDS[1] || end === ENDS[2] ? `${start}${ENDS[3]}` : text;
      for (const stored of [text, `  ${text}\n`]) {
        const shown = clientMessageForJob(job(stored));
        expect(shown).toBe(expected);
        expect(localizeMediaMessage("fr", shown, "mediaError.deleteFailedGeneric")).toBe(expected);
        expect(localizeMediaMessage("en", shown, "mediaError.deleteFailedGeneric")).toBe(stillUsed);
      }
    }
  });

  it("la dernière fin écrite ici est bien celle du code actuel", () => {
    const usage = { kind: "campaign", id: "c1", name: "Été 2020" } as const;
    expect(mediaInUseText([usage])).toBe(`Ce média est encore utilisé\u00a0: ${describeUsageIn("fr", usage)}${ENDS[3]}`);
  });

  it("confirmation, refus immédiat et refus tardif disent la même règle, sans jargon ni conseil impossible", () => {
    for (const key of ["mediaActions.confirmText", "mediaActions.inUse", "mediaError.stillUsed"] as const) {
      const [fr, en] = [translate("fr", key), translate("en", key)];
      // T112 : décision de Mehdi du 2026-12-25. « même terminé(e) » une fois, pour la campagne ;
      // la diffusion express ne bloque que tant qu'elle n'est pas terminée et retirée des écrans.
      expect(fr.match(/même terminées?/g), key).toHaveLength(1);
      expect(en.match(/even (a )?finished/g), key).toHaveLength(1);
      expect(fr, key).toMatch(/diffusion express.*terminée et retirée des écrans/);
      // T161 : une seule forme en anglais, « removed from screens » (comme le libellé des endroits).
      expect(en, key).toMatch(/express broadcast.*finished and been removed from screens\./);
      expect(fr, key).not.toMatch(/ne peut pas être supprimé/);
      expect(en, key).not.toMatch(/can't be deleted\./);
      for (const text of [fr, en]) expect(findClientJargon(text), key).toBeNull();
      // On ne conseille jamais de retirer le média d'une diffusion express.
      expect(fr, key).not.toMatch(/retirez-le[^.]*diffusion/i);
      expect(en, key).not.toMatch(/remove it[^.]*broadcast/i);
    }
  });
});
