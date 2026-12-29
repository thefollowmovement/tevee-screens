// QA T46 : supprimer un média utilisé par une diffusion express programmée
// pendant l'heure d'octobre qui existe deux fois. Parcours entier : appui sur
// « Supprimer » (refus dans la page), puis refus tardif du worker contre le
// Xibo simulé, relu par la page en français et en anglais ; ce que voient un
// autre client et un gérant limité ; anciens refus déjà enregistrés en base.
import { eq } from "drizzle-orm";
import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { translate, type Locale } from "@/i18n";
import type { AccessContext, Media } from "@/server/auth";
import { createDataAccess } from "@/server/auth";
import { expressBroadcasts, expressBroadcastScreens, jobs, media as mediaTable } from "@/server/db/schema";
import { importMedia } from "@/server/media";
import { MAGIC } from "@/server/media/test-samples";
import { NO_MEDIA_TOOLS } from "@/server/media/tools";
import { findClientJargon } from "@/test-utils/jargon";
import { createDeleteMediaHandler, createUploadMediaHandler } from "./jobs/media";
import { runNextJob } from "./jobs/runner";
import { closeSharedDatabase, createBench, type Bench } from "./test-utils";

const state = vi.hoisted(() => ({ handle: undefined as unknown, session: null as unknown }));
vi.mock("next/headers", () => ({
  headers: async () => new Headers(),
  cookies: async () => ({ get: () => undefined, set: () => undefined, delete: () => undefined }),
}));
vi.mock("next/navigation", () => ({
  redirect: (url: string) => {
    throw new Error(`redirect ${url}`);
  },
  notFound: () => {
    throw new Error("404");
  },
  usePathname: () => "/mediatheque",
  useRouter: () => ({ refresh: () => undefined, push: () => undefined }),
}));
vi.mock("next/cache", () => ({ revalidatePath: () => undefined }));
vi.mock("@/server/db/unsafe-system", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/server/db/unsafe-system")>()),
  getSystemDatabase: () => state.handle,
}));
// Seule la lecture du cookie est remplacée : la garde, elle, est la vraie.
vi.mock("@/server/auth/next", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/server/auth/next")>()),
  getCurrentSession: async () => state.session,
  requireClientSpace: async () => state.session,
}));

const SUMMER = "2026-10-25T00:30:00Z";
const WINTER = "2026-10-25T01:30:00Z";
const AFTER = "2026-10-25T02:30:00Z"; // 03:30, heure d'hiver, sans ambiguïté
const HOUR = 3_600_000;
// T112 : décision de Mehdi du 2026-12-25 (fin actuelle) ; la fin de T40 reste reconnue (OLD_T40_END).
const FR_END =
  ". Retirez-le d'abord des écrans et des campagnes, même terminées\u00a0; s'il sert à une diffusion express, attendez qu'elle soit terminée et retirée des écrans.";
const OLD_T40_END =
  ". Retirez-le d'abord des écrans et des campagnes, même terminées\u00a0; s'il a servi à une diffusion express, même terminée, il ne peut pas être supprimé.";
const plain = (s: string) => s.replace(/[\u00a0\u202f]/g, " ");

let b: Bench;
beforeEach(async () => {
  b = await createBench();
  state.handle = b.handle;
  vi.stubEnv("STORAGE_DIR", b.deps.config.storageDir);
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await b?.close();
});
afterAll(closeSharedDatabase);

function as(who: "a" | "b", locale: Locale, extra: Partial<AccessContext> = {}) {
  const clientId = who === "a" ? b.ids.A : b.ids.B;
  state.session = {
    sessionId: "s",
    user: { id: b.ctx[who].userId, email: `${who}@example.com`, name: who, role: "client", locale },
    ctx: { ...b.ctx[who], ...extra },
    client: { id: clientId, name: who },
    actingAs: false,
  };
  return clientId;
}

const run = async (max = 6) => {
  const handlers = {
    upload_media: createUploadMediaHandler({ tools: async () => NO_MEDIA_TOOLS }),
    delete_media: createDeleteMediaHandler(),
  };
  for (let i = 0; i < max && (await runNextJob(b.deps, handlers)); i++);
};

async function uploaded(who: "a" | "b" = "a", fileName = "Affiche.png"): Promise<Media> {
  const deps = { data: createDataAccess(b.handle.db), storageDir: b.deps.config.storageDir, tools: async () => NO_MEDIA_TOOLS };
  const { media } = await importMedia(b.ctx[who], { fileName, buffer: MAGIC.png() }, deps);
  await run();
  const row = await mediaRow(media.id);
  expect(row!.xiboMediaId).not.toBeNull();
  return row!;
}
const mediaRow = async (id: string) => (await b.handle.db.select().from(mediaTable).where(eq(mediaTable.id, id)))[0];

let nextEventId = 70_000;
/**
 * Diffusion express écrite en base (déjà passée ou à venir selon l'horloge du test).
 * T112 : décision de Mehdi du 2026-12-25 — une diffusion terminée ou annulée ne bloque plus que tant
 * qu'elle n'est pas retirée de Xibo : elle garde ici son événement (pas encore retirée).
 */
async function express(mediaId: string, startsAt: string, status: "active" | "ended" | "cancelled" = "ended", screenId = b.ids.screen1) {
  const start = new Date(startsAt);
  const [row] = await b.handle.db
    .insert(expressBroadcasts)
    .values({ clientId: b.ids.A, mediaId, startsAt: start, endsAt: new Date(start.getTime() + HOUR), status, xiboEventId: nextEventId++ })
    .returning();
  await b.handle.db.insert(expressBroadcastScreens).values({ broadcastId: row!.id, screenId });
}

async function remove(who: "a" | "b", locale: Locale, mediaId: string, extra: Partial<AccessContext> = {}) {
  const fd = new FormData();
  fd.set("espaceClientId", as(who, locale, extra));
  fd.set("mediaId", mediaId);
  const { supprimerMedia } = await import("@/app/(client)/mediatheque/actions");
  return supprimerMedia({ status: "idle" }, fd);
}

async function page(who: "a" | "b", locale: Locale): Promise<string> {
  as(who, locale);
  const { default: MediathequePage } = await import("@/app/(client)/mediatheque/page");
  const html = renderToStaticMarkup((await MediathequePage({ searchParams: Promise.resolve({}) } as never)) as ReactElement);
  return html
    .replace(/<[^>]*>/g, " ")
    .replace(/&#x27;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&amp;/g, "&");
}
const deleteJob = async (mediaId: string) =>
  (await b.handle.db.select().from(jobs).where(eq(jobs.type, "delete_media"))).find((j) => j.payload.mediaId === mediaId);
const inXibo = (mediaId: string) => [...b.mock.state.media.values()].some((m) => m.name === `tevee-media-${mediaId}`);

describe("QA T46 — suppression refusée pendant l'heure répétée", () => {
  it("refus dans la page : deux diffusions à « 02:30 » distinguées, dans les deux langues ; la suivante sans précision", async () => {
    const media = await uploaded();
    await express(media.id, SUMMER);
    await express(media.id, WINTER, "active");
    await express(media.id, AFTER, "cancelled");

    const fr = await remove("a", "fr", media.id);
    expect(fr).toMatchObject({ status: "error", message: translate("fr", "mediaActions.inUse") });
    expect((fr as { places: string[] }).places.map(plain)).toEqual([
      "La diffusion express du 25 octobre 2026 à 02:30 (heure d'été) (terminée, pas encore retirée des écrans)",
      "La diffusion express du 25 octobre 2026 à 02:30 (heure d'hiver)",
      "La diffusion express du 25 octobre 2026 à 03:30 (terminée, pas encore retirée des écrans)",
    ]);
    const en = await remove("a", "en", media.id);
    expect(en).toMatchObject({ status: "error", message: translate("en", "mediaActions.inUse") });
    expect((en as { places: string[] }).places.map(plain)).toEqual([
      "Express broadcast of Oct 25, 2026, 2:30 AM (summer time) (finished, not yet removed from screens)",
      "Express broadcast of Oct 25, 2026, 2:30 AM (winter time)",
      "Express broadcast of Oct 25, 2026, 3:30 AM (finished, not yet removed from screens)",
    ]);
    // Rien n'a été demandé ni écrit.
    expect(await deleteJob(media.id)).toBeUndefined();
    expect((await mediaRow(media.id))!.deletingAt).toBeNull();
  });

  it("refus tardif du worker (Xibo en panne 500) : texte enregistré exact, relu par la page en français et traduit en anglais ; le média reste", async () => {
    const media = await uploaded();
    expect(await remove("a", "fr", media.id)).toEqual({ status: "ok", message: translate("fr", "mediaActions.deleteRequested") });
    // Diffusion apparue entre la demande et le passage du worker.
    await express(media.id, SUMMER, "active");
    await express(media.id, WINTER);
    b.mock.control({ type: "http", path: `/api/library/${media.xiboMediaId}`, method: "DELETE", status: 500, times: 99 });
    await run();

    const job = (await deleteJob(media.id))!;
    expect(job.status).toBe("failed");
    const stored =
      "Ce média est encore utilisé\u00a0: la diffusion express du 25 octobre 2026 à 02:30 (heure d'été), " +
      `la diffusion express du 25 octobre 2026 à 02:30 (heure d'hiver) (terminée, pas encore retirée des écrans)${FR_END}`;
    expect(job.error).toBe(stored);
    expect((await mediaRow(media.id))!.deletingAt).toBeNull();
    expect(inXibo(media.id)).toBe(true);

    const fr = await page("a", "fr");
    expect(fr).toContain(translate("fr", "mediaState.deleteFailed", { message: stored }));
    expect(findClientJargon(stored)).toBeNull();
    const en = await page("a", "en");
    expect(en).toContain(translate("en", "mediaState.deleteFailed", { message: translate("en", "mediaError.stillUsed") }));
    expect(en).not.toMatch(/Ce média|heure d'|02:30/);
  });

  it("refus déjà enregistrés par les anciennes versions (sans la précision) : toujours reconnus par la page", async () => {
    const media = await uploaded();
    // Libellé écrit avant T112 (« (terminée) »), et, T112 : décision de Mehdi du 2026-12-25, le libellé actuel ;
    // chacun avec toutes les fins.
    for (const place of [
      "la diffusion express du 25 octobre 2026 à 02:30 (terminée)",
      "la diffusion express du 25 octobre 2026 à 02:30 (terminée, pas encore retirée des écrans)",
    ]) for (const end of [
      ". Retirez-le d'abord de ces endroits.",
      ". Retirez-le d'abord des écrans et des campagnes ; s'il a servi à une diffusion express, même terminée, il ne peut pas être supprimé.",
      OLD_T40_END,
      FR_END,
    ]) {
      await b.handle.db.delete(jobs).where(eq(jobs.type, "delete_media"));
      const start = `Ce média est encore utilisé${end === FR_END || end === OLD_T40_END ? "\u00a0" : " "}: ${place}`;
      const error = `${start}${end}`;
      await b.handle.db.insert(jobs).values({
        clientId: b.ids.A, type: "delete_media", status: "failed", payload: { mediaId: media.id }, error, finishedAt: new Date(),
      });
      // T161 : les fins de T39 et T40 (« … il ne peut pas être supprimé », faux depuis T112) sont montrées avec la fin actuelle.
      const shown = end.endsWith("il ne peut pas être supprimé.") ? `${start}${FR_END}` : error;
      expect(await page("a", "fr")).toContain(translate("fr", "mediaState.deleteFailed", { message: shown }));
      const en = await page("a", "en");
      expect(en).toContain(translate("en", "mediaState.deleteFailed", { message: translate("en", "mediaError.stillUsed") }));
      expect(en).not.toContain("diffusion");
    }
  });

  it("un autre client : « introuvable », aucune date ni nom, avant comme après le refus du worker ; sa page n'en dit rien", async () => {
    const media = await uploaded("a", "Secret de A.png");
    await remove("a", "fr", media.id);
    await express(media.id, WINTER);
    await run();
    for (const locale of ["fr", "en"] as const) {
      // Réponse identique à celle d'un média qui n'existe pas.
      const unknown = await remove("b", locale, "00000000-0000-4000-8000-000000000000");
      expect(await remove("b", locale, media.id)).toEqual(unknown);
      expect(unknown).toEqual({ status: "error", message: translate(locale, "mediaActions.notFound") });
      const text = await page("b", locale);
      expect(text).not.toMatch(/Secret de A|02:30|2:30|heure d'|winter|summer|encore utilisé|still (?:being )?used/i);
    }
    expect((await mediaRow(media.id))!.deletingAt).toBeNull();
  });

  it("gérant limité à un autre restaurant : refus sans la date de la diffusion", async () => {
    const media = await uploaded();
    const data = createDataAccess(b.handle.db);
    const other = await data.restaurants.create(b.ctx.admin, b.ids.A, "Annexe");
    await express(media.id, SUMMER);
    for (const locale of ["fr", "en"] as const) {
      const result = await remove("a", locale, media.id, { restaurantIds: [other.id] });
      expect(result).toEqual({ status: "error", message: translate(locale, "mediaError.usedElsewhere") });
      expect(JSON.stringify(result)).not.toMatch(/2:30|heure d'|summer/);
    }
  });
});
