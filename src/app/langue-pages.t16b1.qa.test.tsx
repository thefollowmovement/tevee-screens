// QA T16b1 — pages du commerçant et du gérant rendues de bout en bout en
// anglais (page → garde → session better-auth → base PGlite), avec des
// données « difficiles » : publication en échec par refus du worker, capture
// en échec, médias en échec d'envoi / de suppression / en cours d'envoi,
// alertes de chaque sorte, noms saisis accentués, gérant limité à un
// restaurant, client sans rien (états vides), erreurs des actions.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { eq } from "drizzle-orm";
import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { en } from "@/i18n/en";
import { fr } from "@/i18n/fr";
import { createAuthFixture, type AuthFixture } from "@/server/auth/auth-test-helpers";
import { alerts, auditLog, jobs, media, restaurants, screenItems, screens, sessions, userRestaurants, users } from "@/server/db/schema";
import { MOV_NEEDS_CONVERSION } from "@/server/media/formats";
import { PUBLISH_MEDIA_DELETING, PUBLISH_MEDIA_NOT_READY, SCREEN_NOT_READY } from "@/server/publish/state";
import { CAPTURE_GAVE_UP_OFFLINE } from "@/server/screens/capture-errors";

const state = vi.hoisted(() => ({ headers: new Headers(), handle: undefined as unknown }));
class Redirected extends Error {
  constructor(readonly url: string) {
    super(`redirect ${url}`);
  }
}
class NotFound extends Error {}
vi.mock("next/headers", () => ({
  headers: async () => state.headers,
  cookies: async () => ({ get: () => undefined, set: () => undefined, delete: () => undefined }),
}));
vi.mock("next/navigation", () => ({
  redirect: (url: string) => {
    throw new Redirected(url);
  },
  notFound: () => {
    throw new NotFound();
  },
  usePathname: () => "/ecrans",
  useRouter: () => ({ refresh: () => undefined, push: () => undefined }),
}));
vi.mock("next/cache", () => ({ revalidatePath: () => undefined, refresh: () => undefined }));
vi.mock("next/font/local", () => ({ default: () => ({ className: "police", variable: "var", style: {} }) }));
vi.mock("@/server/db/unsafe-system", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/server/db/unsafe-system")>()),
  getSystemDatabase: () => state.handle,
}));

let f: AuthFixture;
let storageDir: string;
let ip = 0;

/** Noms saisis (jamais traduits) : accents, guillemets, mots français. */
const N = {
  bastille: "Bastille",
  montmartre: "Montmartre",
  vitrine: "Vitrine été",
  terrasse: "Terrasse secrète",
  promo: "Promo été « spéciale »",
  mov: "Vidéo iPhone",
  ancien: "Ancien menu",
  enRoute: "Arrivée en cours",
  secretB: "Secret de B",
};
const ids = { bastille: "", montmartre: "", vitrine: "", terrasse: "", promo: "", mov: "", ancien: "", enRoute: "", screenB: "" };

beforeAll(async () => {
  storageDir = await mkdtemp(path.join(tmpdir(), "tevee-t16b1-qa-"));
  vi.stubEnv("STORAGE_DIR", storageDir);
  f = await createAuthFixture();
  state.handle = f.handle;
});
afterAll(async () => {
  vi.unstubAllEnvs();
  await f.close();
  await rm(storageDir, { recursive: true, force: true });
});

beforeEach(async () => {
  state.headers = new Headers();
  const { db } = f.handle;
  await db.delete(sessions);
  await db.delete(auditLog);
  await db.delete(alerts);
  await db.delete(jobs);
  await db.delete(screenItems);
  await db.delete(screens);
  await db.delete(media);
  await db.delete(userRestaurants);
  await db.delete(restaurants);
  await db.update(users).set({ limitedToRestaurants: false, locale: "fr" });
  const now = Date.now();
  const resto = async (name: string) => (await db.insert(restaurants).values({ clientId: f.ids.A, name }).returning())[0]!.id;
  ids.bastille = await resto(N.bastille);
  ids.montmartre = await resto(N.montmartre);
  const screen = async (clientId: string, restaurantId: string | null, name: string, n: number, lastSeenAt: Date) =>
    (
      await db
        .insert(screens)
        .values({ clientId, restaurantId, name, xiboDisplayId: n, online: true, lastSeenAt, mediaStatus: "up_to_date" })
        .returning()
    )[0]!.id;
  ids.vitrine = await screen(f.ids.A, ids.bastille, N.vitrine, 1, new Date(now - 30_000));
  ids.terrasse = await screen(f.ids.A, ids.montmartre, N.terrasse, 2, new Date(now - 3 * 3_600_000));
  const [restoB] = await db.insert(restaurants).values({ clientId: f.ids.B, name: "Boulangerie Martin" }).returning();
  ids.screenB = await screen(f.ids.B, restoB!.id, N.secretB, 3, new Date(now - 30_000));
  const addMedia = async (name: string, extra: Partial<typeof media.$inferInsert> = {}) =>
    (
      await db
        .insert(media)
        .values({ clientId: f.ids.A, name, type: "image", sizeBytes: 2_500_000, mimeType: "image/png", ...extra })
        .returning()
    )[0]!.id;
  ids.promo = await addMedia(N.promo, { xiboMediaId: 21 });
  ids.mov = await addMedia(N.mov, { type: "video", mimeType: "video/mp4", sizeBytes: 1_048_000 });
  ids.ancien = await addMedia(N.ancien, { xiboMediaId: 22, deletingAt: new Date(now - 60_000) });
  ids.enRoute = await addMedia(N.enRoute);
  await db.insert(screenItems).values({ screenId: ids.vitrine, mediaId: ids.promo, position: 0 });
  await db.insert(screenItems).values({ screenId: ids.terrasse, mediaId: ids.promo, position: 0 });
  const steps = (s: "failed" | "succeeded") => [
    { key: "sent", label: "Envoyée au serveur", status: s },
    { key: "downloaded", label: "Téléchargée par l'écran", status: "pending" as const },
    { key: "confirmed", label: "Affichage confirmé par capture", status: "pending" as const },
  ];
  await db.insert(jobs).values([
    {
      clientId: f.ids.A,
      type: "publish",
      payload: { screenId: ids.vitrine },
      status: "failed",
      steps: steps("failed"),
      error: PUBLISH_MEDIA_DELETING(N.promo),
      finishedAt: new Date(now - 120_000),
    },
    {
      clientId: f.ids.A,
      type: "screenshot",
      payload: { screenId: ids.vitrine },
      status: "failed",
      error: CAPTURE_GAVE_UP_OFFLINE,
      finishedAt: new Date(now - 60_000),
    },
    { clientId: f.ids.A, type: "upload_media", payload: { mediaId: ids.mov }, status: "failed", error: MOV_NEEDS_CONVERSION },
    {
      clientId: f.ids.A,
      type: "delete_media",
      payload: { mediaId: ids.ancien },
      status: "failed",
      error: "Xibo indique que ce média est encore utilisé (HTTP 409 sur /api/library/22)",
    },
    { clientId: f.ids.A, type: "upload_media", payload: { mediaId: ids.enRoute }, status: "running" },
  ]);
  const alert = (values: Partial<typeof alerts.$inferInsert>) =>
    db.insert(alerts).values({ clientId: f.ids.A, type: "job_failed", message: "Xibo HTTP 500 /api/schedule", ...values });
  await alert({ type: "screen_offline", targetType: "screen", targetId: ids.terrasse, details: { screenId: ids.terrasse } });
  await alert({ targetType: "screen", targetId: ids.vitrine, details: { jobType: "publish", screenId: ids.vitrine } });
  await alert({ targetType: "media", targetId: ids.mov, details: { jobType: "upload_media", mediaId: ids.mov } });
  await alert({ targetType: "media", targetId: ids.ancien, details: { jobType: "delete_media", mediaId: ids.ancien } });
  await alert({ details: { jobType: "sync_campaign" } });
  await alert({ details: { jobType: "sync_express" } });
  await alert({ details: { jobType: "<script>" } });
  // Alerte résolue autour du changement d'heure d'octobre (02:30 heure d'hiver).
  await alert({
    details: { jobType: "publish", screenId: ids.vitrine },
    targetType: "screen",
    targetId: ids.vitrine,
    resolved: true,
    createdAt: new Date(now - 3 * 86_400_000),
    resolvedAt: new Date(now - 86_400_000),
  });
});

async function as(who: "a" | "b", locale: "fr" | "en") {
  const userId = who === "a" ? f.ids.userA : f.ids.userB;
  await f.handle.db.update(users).set({ locale }).where(eq(users.id, userId));
  ip += 1;
  state.headers = await f.login(who, `198.51.100.${ip % 250}`);
}
async function limitToBastille() {
  const { db } = f.handle;
  await db.update(users).set({ limitedToRestaurants: true }).where(eq(users.id, f.ids.userA));
  await db.insert(userRestaurants).values({ userId: f.ids.userA, restaurantId: ids.bastille, clientId: f.ids.A });
}

const decode = (s: string) =>
  s
    .replace(/&#x27;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&");
async function render(load: () => unknown): Promise<string> {
  try {
    return decode(renderToStaticMarkup((await load()) as ReactElement));
  } catch (error) {
    if (error instanceof Redirected) return `→ ${error.url}`;
    if (error instanceof NotFound) return "404";
    throw error;
  }
}
const visible = (html: string) => html.replace(/<[^>]+>/g, " ").replace(/[\s  ]+/g, " ");
/** Texte visible en français : espaces regroupés, mais l'espace insécable gardée telle quelle (T100b). */
const visibleFr = (html: string) => html.replace(/<[^>]+>/g, " ").replace(/[^\S\u00a0]+/g, " ");
const props = (searchParams: Record<string, string> = {}) =>
  ({ params: Promise.resolve({}), searchParams: Promise.resolve(searchParams) }) as never;
const pages = {
  ecrans: (sp: Record<string, string> = {}) =>
    render(async () => (await import("@/app/(client)/ecrans/page")).default(props(sp))),
  ecran: (id: string) =>
    render(async () =>
      (await import("@/app/(client)/ecrans/[id]/page")).default({
        params: Promise.resolve({ id }),
        searchParams: Promise.resolve({}),
      } as never),
    ),
  mediatheque: () => render(async () => (await import("@/app/(client)/mediatheque/page")).default(props())),
  alertes: () => render(async () => (await import("@/app/(client)/alertes/page")).default()),
};

/** Texte visible sans les noms saisis, sans « Français » (nom de langue) ni le nom du client / de l'utilisateur. */
function withoutUserContent(html: string): string {
  let text = visible(html).replace(/Français/g, "");
  for (const name of [...Object.values(N), "Le Comptoir", "Gérant A", "Gérant B", "Boulangerie Martin"]) {
    text = text.split(name).join("");
  }
  return text;
}
function expectEnglishPage(name: string, html: string) {
  expect(html.startsWith("→") || html === "404", `${name} rendue`).toBe(false);
  const text = withoutUserContent(html);
  expect(text.match(/[àâçéèêëîïôûùüÿœ«»]/gi) ?? [], `${name} : lettres françaises dans « ${text.slice(0, 4000)} »`).toEqual([]);
  expect(text, name).not.toMatch(/\b(écrans?|Publier|Médiathèque|Modifier|Alertes|Aucun|Rechercher|Réessayer|Supprimer)\b/);
  expect(html, name).not.toMatch(/xibo|HTTP 4\d\d|HTTP 5\d\d|\/api\/(library|schedule|playlist|display)/i);
  expect(html, name).not.toContain(N.secretB);
}

describe("QA T16b1 — commerçant en anglais, données difficiles", () => {
  it("quatre pages : entièrement en anglais, noms saisis intacts, aucun détail technique", async () => {
    await as("a", "en");
    const rendered = {
      ecrans: await pages.ecrans(),
      ecran: await pages.ecran(ids.vitrine),
      mediatheque: await pages.mediatheque(),
      alertes: await pages.alertes(),
    };
    for (const [name, html] of Object.entries(rendered)) expectEnglishPage(name, html);

    // Noms saisis non traduits.
    expect(visible(rendered.ecrans)).toContain(N.vitrine);
    expect(visible(rendered.ecran)).toContain(`Edit screen “${N.vitrine}”`);
    expect(visible(rendered.mediatheque)).toContain(N.promo);

    // Publication refusée par le worker (média en suppression) : traduite, nom intact.
    expect(visible(rendered.ecran)).toContain(
      `The file “${N.promo}” is being deleted: remove it from the list, then publish again.`,
    );
    // Capture abandonnée (écran resté hors ligne).
    expect(visible(rendered.ecran)).toContain(en["capture.failed.offline"]);
    // États des médias.
    const lib = visible(rendered.mediatheque);
    expect(lib).toContain(`Sending failed: ${en["mediaError.movNeedsConversion"]}`);
    expect(lib).toContain(`Deletion failed: ${en["mediaError.deleteNeedsTevee"]}`);
    expect(lib).toContain(en["mediaState.uploading"]);
    expect(lib).toMatch(/1,023 KB|1023 KB/);

    // Alertes : chaque sorte en anglais.
    const al = visible(rendered.alertes);
    expect(al).toContain(`Screen “${N.terrasse}” hasn't responded for 3 hr`);
    expect(al).toContain(`Publishing to screen “${N.vitrine}” didn't work.`);
    expect(al).toContain(`Sending the file “${N.mov}” to your screens didn't work.`);
    expect(al).toContain(`Deleting the file “${N.ancien}” didn't work.`);
    expect(al).toContain(en["alert.campaignFailed"]);
    expect(al).toContain(en["alert.expressFailed"]);
    expect(al).toContain(en["alert.jobFailed"]);
    expect(al).toMatch(/resolved on [A-Z][a-z]{2} \d{1,2}, \d{4}, \d{1,2}:\d{2} (AM|PM)/);
  });

  it("même compte en français : textes français d'avant (refus, capture, états des médias, alertes)", async () => {
    await as("a", "fr");
    const ecran = visibleFr(await pages.ecran(ids.vitrine));
    expect(ecran).toContain(`Modifier l'écran « ${N.vitrine} »`.replace(/[^\S\u00a0]+/g, " "));
    expect(ecran).toContain(PUBLISH_MEDIA_DELETING(N.promo).replace(/[^\S\u00a0]+/g, " "));
    expect(ecran).toContain(fr["capture.failed.offline"].replace(/[^\S\u00a0]+/g, " "));
    const lib = visibleFr(await pages.mediatheque());
    expect(lib).toContain(`Échec de l'envoi\u00a0: ${MOV_NEEDS_CONVERSION}`);
    expect(lib).toContain(`Échec de la suppression\u00a0: ${fr["mediaError.deleteNeedsTevee"]}`.replace(/[^\S\u00a0]+/g, " "));
    const al = visibleFr(await pages.alertes());
    expect(al).toContain(`L'écran « ${N.terrasse} » ne répond plus depuis 3 h`.replace(/[^\S\u00a0]+/g, " "));
    expect(al).toContain("Une campagne n'a pas pu être mise à jour sur vos écrans.");
    expect(al).not.toMatch(/\b(Screen|Sending|didn't)\b/);
  });

  it("chaque état de la publication, page « modifier un écran » en anglais", async () => {
    await as("a", "en");
    const { db } = f.handle;
    // T75b : « the Tevee team has been notified » suppose que l'e-mail de l'alerte de cette tâche est parti.
    const [publication] = await db.select().from(jobs).where(eq(jobs.type, "publish"));
    await db
      .insert(alerts)
      .values({ clientId: f.ids.A, type: "job_failed", message: "x", targetType: "job", targetId: publication!.id, details: { screenId: publication!.payload.screenId }, notifiedAt: new Date() });
    const set = async (values: Partial<typeof jobs.$inferInsert>) =>
      db.update(jobs).set(values).where(eq(jobs.type, "publish"));
    const step = (s: string, status: "pending" | "running" | "succeeded" | "failed" | "waiting") => ({ key: s, label: s, status });
    const cases: [Partial<typeof jobs.$inferInsert>, string][] = [
      [{ status: "pending", steps: [], error: null }, en["publication.inProgress"]],
      [{ status: "running", steps: [step("sent", "running")], startedAt: new Date() }, en["publication.inProgress"]],
      [
        { status: "waiting", steps: [step("sent", "succeeded"), step("downloaded", "waiting")] },
        en["publication.waitingOffline"],
      ],
      [{ status: "succeeded", steps: [], error: null, finishedAt: new Date() }, en["publication.succeeded"]],
      [{ status: "failed", steps: [step("sent", "failed")], error: SCREEN_NOT_READY }, en["publication.screenNotReady"]],
      [
        { status: "failed", steps: [step("sent", "failed")], error: PUBLISH_MEDIA_NOT_READY(N.mov) },
        `The file “${N.mov}” isn't ready yet: wait until it has finished uploading in the media library, then publish again.`,
      ],
      [
        { status: "failed", steps: [step("sent", "succeeded"), step("downloaded", "failed")], error: "Xibo : HTTP 504" },
        en["publication.failed.downloaded"],
      ],
      [
        {
          status: "failed",
          steps: [step("sent", "succeeded"), step("downloaded", "succeeded"), step("confirmed", "failed")],
          error: "capture absente",
        },
        en["publication.failed.confirmed"],
      ],
    ];
    for (const [values, message] of cases) {
      await set(values);
      const html = await pages.ecran(ids.vitrine);
      expectEnglishPage(`publication ${values.status}`, html);
      const block = /data-testid="message-publication"[^>]*>([^<]*)</.exec(html)?.[1] ?? "";
      expect(block, String(values.status)).toBe(message);
    }
  });
});

describe("QA T16b1 — gérant limité à Bastille, en anglais", () => {
  it("ne voit rien de Montmartre (écran, restaurant, alerte), même avec le filtre sur Montmartre", async () => {
    await limitToBastille();
    await as("a", "en");
    const rendered = {
      ecrans: await pages.ecrans(),
      ecransMontmartre: await pages.ecrans({ restaurant: ids.montmartre }),
      alertes: await pages.alertes(),
      mediatheque: await pages.mediatheque(),
    };
    for (const [name, html] of Object.entries(rendered)) {
      expectEnglishPage(name, html);
      expect(html, name).not.toContain(N.terrasse);
      expect(html, name).not.toContain(ids.terrasse);
    }
    expect(rendered.ecrans).not.toContain(N.montmartre);
    expect(rendered.alertes).not.toContain(N.montmartre);
    expect(visible(rendered.ecrans)).toContain(N.vitrine);
    expect(await pages.ecran(ids.terrasse)).toBe("404");
    // Action sur l'écran de Montmartre : « introuvable », en anglais.
    const ecrans = await import("@/app/(client)/ecrans/actions");
    const fd = new FormData();
    fd.set("screenId", ids.terrasse);
    fd.set("espaceClientId", f.ids.A);
    expect(await ecrans.rafraichirCapture({ status: "idle", message: null }, fd)).toEqual({
      status: "error",
      message: "Screen not found. Reload the page.",
    });
  });
});

describe("QA T16b1 — états vides en anglais (client B sans écran assigné visible, sans média, sans alerte)", () => {
  it("Mes écrans vide, médiathèque vide, aucune alerte", async () => {
    const { db } = f.handle;
    await db.delete(screens).where(eq(screens.clientId, f.ids.B));
    await as("b", "en");
    const ecrans = await pages.ecrans();
    const lib = await pages.mediatheque();
    const al = await pages.alertes();
    for (const [n, html] of Object.entries({ ecrans, lib, al })) expectEnglishPage(n, html);
    expect(visible(ecrans)).toContain(en["screens.empty"]);
    expect(visible(lib)).toContain(en["media.emptyTitle"]);
    expect(visible(al)).toContain(en["alerts.none"]);
  });
});

// --- Actions en anglais ------------------------------------------------------------------

function form(values: Record<string, string>): FormData {
  const fd = new FormData();
  for (const [k, v] of Object.entries(values)) fd.set(k, v);
  return fd;
}
const idle = { status: "idle" as const, message: null };
const FRENCH = /[àâçéèêëîïôûùüÿœ«»]/i;

describe("QA T16b1 — erreurs des actions en anglais", () => {
  async function itemId() {
    const [row] = await f.handle.db.select().from(screenItems).where(eq(screenItems.screenId, ids.vitrine));
    return row!.id;
  }

  it("éditeur : durée invalide, heure qui n'existe pas (29 mars), fin avant début, date trop tard → anglais", async () => {
    await as("a", "en");
    const editeur = await import("@/app/(client)/ecrans/[id]/actions");
    const item = await itemId();
    const base = { itemId: item, espaceClientId: f.ids.A, duree: "", debut: "", fin: "" };
    const r1 = await editeur.modifierElement(idle, form({ ...base, duree: "dix" }));
    expect(r1).toEqual({ status: "error", message: en["editor.durationInvalid"] });
    const r2 = await editeur.modifierElement(idle, form({ ...base, debut: "2026-03-29T02:30" }));
    expect(r2.status).toBe("error");
    expect(r2.message).toContain("03/29/2026");
    expect(r2.message).not.toMatch(FRENCH);
    const r3 = await editeur.modifierElement(idle, form({ ...base, debut: "2026-12-02T10:00", fin: "2026-12-01T10:00" }));
    expect(r3.status).toBe("error");
    expect(r3.message).not.toMatch(FRENCH);
    const r4 = await editeur.modifierElement(idle, form({ ...base, fin: "2040-01-01T10:00" }));
    expect(r4.status).toBe("error");
    expect(r4.message).not.toMatch(FRENCH);
    const r5 = await editeur.modifierElement(idle, form({ ...base, duree: "0" }));
    expect(r5.status).toBe("error");
    expect(r5.message).not.toMatch(FRENCH);
    const ok = await editeur.modifierElement(idle, form({ ...base, duree: "15" }));
    expect(ok).toEqual({ status: "ok", message: en["editor.saved"] });
  });

  it("éditeur : ajouter un média en suppression / pas prêt, retirer, dépôt en échec d'envoi → anglais, noms intacts", async () => {
    await as("a", "en");
    const editeur = await import("@/app/(client)/ecrans/[id]/actions");
    const common = { screenId: ids.vitrine, espaceClientId: f.ids.A };
    expect(await editeur.ajouterMedia(idle, form({ ...common, mediaId: ids.ancien }))).toEqual({
      status: "error",
      message: en["mediaError.beingDeleted"],
    });
    expect(await editeur.ajouterMedia(idle, form({ ...common, mediaId: ids.enRoute }))).toEqual({
      status: "error",
      message: `“${N.enRoute}” isn't ready yet: wait until it has finished uploading in the media library.`,
    });
    expect(await editeur.ajouterMediaDepose(idle, form({ ...common, mediaId: ids.mov }))).toEqual({
      status: "error",
      message: en["mediaError.movNeedsConversion"],
    });
    expect(await editeur.ajouterMediaDepose(idle, form({ ...common, mediaId: ids.enRoute }))).toEqual({
      status: "idle",
      message: en["drop.preparing"],
      waiting: true,
    });
    const removed = await editeur.retirerElement(idle, form({ itemId: await itemId(), espaceClientId: f.ids.A }));
    expect(removed).toEqual({ status: "ok", message: `“${N.promo}” has been removed from the list.` });
  });

  it("médiathèque : supprimer un média en cours d'envoi, réessayer un média en suppression, média utilisé → anglais", async () => {
    await as("a", "en");
    const lib = await import("@/app/(client)/mediatheque/actions");
    const uploading = await lib.supprimerMedia({ status: "idle" }, form({ mediaId: ids.enRoute, espaceClientId: f.ids.A }));
    expect(uploading).toEqual({ status: "error", message: en["mediaError.stillUploading"] });
    const retryDeleting = await lib.reessayerEnvoi({ status: "idle" }, form({ mediaId: ids.ancien, espaceClientId: f.ids.A }));
    expect(retryDeleting.status).toBe("error");
    expect((retryDeleting as { message: string }).message).toBe(en["mediaError.beingDeleted"]);
    const inUse = await lib.supprimerMedia({ status: "idle" }, form({ mediaId: ids.promo, espaceClientId: f.ids.A }));
    expect(inUse.status).toBe("error");
    expect((inUse as { message: string }).message).toBe(en["mediaActions.inUse"]);
    const otherTab = await lib.supprimerMedia({ status: "idle" }, form({ mediaId: ids.promo, espaceClientId: f.ids.B }));
    expect(otherTab).toEqual({ status: "error", message: en["error.otherTab"] });
  });

  // Refus de « Publier » par la garde (écran pas encore préparé par l'équipe
  // Tevee) : le texte anglais dédié existe (`publication.screenNotReady`) et
  // `refusalRef` sait le retrouver, mais l'action passe par
  // `localizedErrorMessage`, qui ne connaît pas ce message français sans code →
  // « Could not save. Check what you entered and try again. », trompeur (le
  // commerçant n'a rien saisi). Attendu : le message dédié, comme en français.
  it("publier sur un écran pas encore prêt : message dédié en anglais (pas « Could not save… »)", async () => {
    await as("a", "en");
    const editeur = await import("@/app/(client)/ecrans/[id]/actions");
    const r = await editeur.publierEcran(idle, form({ screenId: ids.vitrine, espaceClientId: f.ids.A }));
    expect(r).toEqual({ status: "error", message: en["publication.screenNotReady"] });
  });

  it("publier sur un écran pas encore prêt : jamais de français ni de mot technique en anglais ; français inchangé", async () => {
    const editeur = await import("@/app/(client)/ecrans/[id]/actions");
    await as("a", "en");
    const r = await editeur.publierEcran(idle, form({ screenId: ids.vitrine, espaceClientId: f.ids.A }));
    expect(r.status).toBe("error");
    expect(r.message).not.toMatch(FRENCH);
    expect(r.message).not.toMatch(/xibo|http/i);
    await as("a", "fr");
    const rf = await editeur.publierEcran(idle, form({ screenId: ids.vitrine, espaceClientId: f.ids.A }));
    expect(rf).toEqual({ status: "error", message: SCREEN_NOT_READY });
  });
});
