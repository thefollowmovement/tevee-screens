// QA T16b1 (tour 2) — refus de la garde rendus par CODE, de bout en bout
// (action serveur → garde → base PGlite → session better-auth) :
// - publication refusée (élément en suppression / pas prêt) avec des noms
//   piégés (accents, « », `{name}`, `$&`) en anglais ET en français (texte
//   français identique à celui d'avant T16b1) ;
// - éléments : durée hors bornes, fin avant début, bornes 2000/2037 ;
// - médiathèque : gérant anglais qui supprime un média partagé, suppression
//   en échec (générique de suppression, jamais celui de l'envoi), accès refusé ;
// - période d'affichage avec l'heure répétée d'octobre en anglais.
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
import {
  auditLog,
  jobs,
  media,
  restaurants,
  screenItems,
  screens,
  sessions,
  userRestaurants,
  users,
} from "@/server/db/schema";

const state = vi.hoisted(() => ({
  headers: new Headers(),
  handle: undefined as unknown,
  /** Erreur forcée de `deleteMedia` (accès refusé), sinon le vrai service. */
  deleteError: undefined as unknown,
}));
class Redirected extends Error {
  constructor(readonly url: string) {
    super(`redirect ${url}`);
  }
}
vi.mock("next/headers", () => ({
  headers: async () => state.headers,
  cookies: async () => ({ get: () => undefined, set: () => undefined, delete: () => undefined }),
}));
vi.mock("next/navigation", () => ({
  redirect: (url: string) => {
    throw new Redirected(url);
  },
  notFound: () => {
    throw new Error("404");
  },
  usePathname: () => "/mediatheque",
  useRouter: () => ({ refresh: () => undefined, push: () => undefined }),
}));
vi.mock("next/cache", () => ({ revalidatePath: () => undefined, refresh: () => undefined }));
vi.mock("next/font/local", () => ({ default: () => ({ className: "police", variable: "var", style: {} }) }));
vi.mock("@/server/db/unsafe-system", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/server/db/unsafe-system")>()),
  getSystemDatabase: () => state.handle,
}));
vi.mock("@/server/media", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/server/media")>();
  return {
    ...original,
    deleteMedia: (...args: Parameters<typeof original.deleteMedia>) => {
      if (state.deleteError) throw state.deleteError;
      return original.deleteMedia(...args);
    },
  };
});

let f: AuthFixture;
let storageDir: string;
let ip = 0;

/** Noms piégés : accents, guillemets français, gabarit `{name}`, motif de remplacement `$&`. */
const TRAPS = {
  accents: "Crêpes « été » à l'œuf",
  template: "Promo {name} {to}",
  dollar: "Menu $& $1 $$",
};
const ids = {
  bastille: "",
  montmartre: "",
  vitrine: "",
  terrasse: "",
  shared: "",
  onlyMontmartre: "",
  ready: "",
  deleteFailed: "",
};

beforeAll(async () => {
  storageDir = await mkdtemp(path.join(tmpdir(), "tevee-t16b1-qa2-"));
  vi.stubEnv("STORAGE_DIR", storageDir);
  f = await createAuthFixture();
  state.handle = f.handle;
});
afterAll(async () => {
  vi.unstubAllEnvs();
  await f.close();
  await rm(storageDir, { recursive: true, force: true });
});

let xibo = 100;
beforeEach(async () => {
  state.headers = new Headers();
  state.deleteError = undefined;
  const { db } = f.handle;
  await db.delete(sessions);
  await db.delete(auditLog);
  await db.delete(jobs);
  await db.delete(screenItems);
  await db.delete(screens);
  await db.delete(media);
  await db.delete(userRestaurants);
  await db.delete(restaurants);
  await db.update(users).set({ limitedToRestaurants: false, locale: "fr" });
  const resto = async (name: string) => (await db.insert(restaurants).values({ clientId: f.ids.A, name }).returning())[0]!.id;
  ids.bastille = await resto("Bastille");
  ids.montmartre = await resto("Montmartre");
  const screen = async (restaurantId: string, name: string) => {
    xibo += 10;
    const [row] = await db
      .insert(screens)
      .values({
        clientId: f.ids.A,
        restaurantId,
        name,
        xiboDisplayId: xibo,
        xiboDisplayGroupId: xibo + 1,
        xiboPlaylistId: xibo + 2,
        xiboLayoutId: xibo + 3,
        online: true,
        lastSeenAt: new Date(),
        mediaStatus: "up_to_date",
      })
      .returning();
    // Écran préparé par l'équipe Tevee : « Publier » passe la vérification de l'écran.
    await db.insert(jobs).values({
      clientId: f.ids.A,
      type: "prepare_screen",
      payload: { screenId: row!.id },
      status: "succeeded",
      finishedAt: new Date(),
    });
    return row!.id;
  };
  ids.vitrine = await screen(ids.bastille, "Vitrine");
  ids.terrasse = await screen(ids.montmartre, "Terrasse");
  const addMedia = async (name: string, extra: Partial<typeof media.$inferInsert> = {}) =>
    (
      await db
        .insert(media)
        .values({ clientId: f.ids.A, name, type: "image", sizeBytes: 500_000, mimeType: "image/png", ...extra })
        .returning()
    )[0]!.id;
  ids.ready = await addMedia("Prêt", { xiboMediaId: 900 });
  ids.shared = await addMedia("Partagé", { xiboMediaId: 901 });
  ids.onlyMontmartre = await addMedia("Seulement Montmartre", { xiboMediaId: 902 });
  ids.deleteFailed = await addMedia("Suppression ratée", { xiboMediaId: 903 });
  await db.insert(screenItems).values([
    { screenId: ids.vitrine, mediaId: ids.shared, position: 0 },
    { screenId: ids.terrasse, mediaId: ids.shared, position: 0 },
    { screenId: ids.terrasse, mediaId: ids.onlyMontmartre, position: 1 },
  ]);
});

async function as(locale: "fr" | "en") {
  await f.handle.db.update(users).set({ locale }).where(eq(users.id, f.ids.userA));
  ip += 1;
  state.headers = await f.login("a", `198.51.100.${ip % 250}`);
}
async function limitToBastille() {
  const { db } = f.handle;
  await db.update(users).set({ limitedToRestaurants: true }).where(eq(users.id, f.ids.userA));
  await db.insert(userRestaurants).values({ userId: f.ids.userA, restaurantId: ids.bastille, clientId: f.ids.A });
}
function form(values: Record<string, string>): FormData {
  const fd = new FormData();
  for (const [k, v] of Object.entries(values)) fd.set(k, v);
  return fd;
}
const idle = { status: "idle" as const, message: null };
const FRENCH = /[àâçéèêëîïôûùüÿœ«»]/i;

/** Vitrine : un seul élément, le média `name` dans l'état voulu. */
async function vitrineWith(name: string, extra: Partial<typeof media.$inferInsert>) {
  const { db } = f.handle;
  await db.delete(screenItems).where(eq(screenItems.screenId, ids.vitrine));
  const [row] = await db
    .insert(media)
    .values({ clientId: f.ids.A, name, type: "image", sizeBytes: 1000, mimeType: "image/png", ...extra })
    .returning();
  await db.insert(screenItems).values({ screenId: ids.vitrine, mediaId: row!.id, position: 0 });
}
async function vitrineItemId(): Promise<string> {
  const [row] = await f.handle.db.select().from(screenItems).where(eq(screenItems.screenId, ids.vitrine));
  return row!.id;
}

// ------------------------------------------------------------------------------------------

describe("QA2 T16b1 — « Publier » refusé par la garde, noms piégés", () => {
  const publish = async () => {
    const editeur = await import("@/app/(client)/ecrans/[id]/actions");
    return editeur.publierEcran(idle, form({ screenId: ids.vitrine, espaceClientId: f.ids.A }));
  };

  for (const name of Object.values(TRAPS)) {
    it(`élément en suppression « ${name} » : anglais traduit, nom intact ; français identique à avant`, async () => {
      await vitrineWith(name, { xiboMediaId: 950, deletingAt: new Date() });
      await as("en");
      expect(await publish()).toEqual({
        status: "error",
        message: `“${name}” is being deleted: remove it from the screen before publishing.`,
      });
      await as("fr");
      expect(await publish()).toEqual({
        status: "error",
        message: `« ${name} » est en cours de suppression\u00a0: retirez-le de l'écran avant de publier.`,
      });
    });

    it(`élément pas prêt « ${name} » : anglais traduit, nom intact ; français identique à avant`, async () => {
      await vitrineWith(name, { xiboMediaId: null });
      await as("en");
      expect(await publish()).toEqual({
        status: "error",
        message: `“${name}” isn't ready yet (still uploading or the upload failed): wait for the upload to finish or remove it from the screen.`,
      });
      await as("fr");
      expect(await publish()).toEqual({
        status: "error",
        message: `« ${name} » n'est pas encore prêt (envoi en cours ou en échec)\u00a0: attendez la fin de l'envoi ou retirez-le de l'écran.`,
      });
    });
  }

  it("aucune tâche de publication créée par un refus (anglais)", async () => {
    await vitrineWith(TRAPS.accents, { xiboMediaId: null });
    await as("en");
    await publish();
    const publishes = await f.handle.db.select().from(jobs).where(eq(jobs.type, "publish"));
    expect(publishes).toEqual([]);
  });

  it("écran prêt et élément prêt : publication demandée en anglais (le refus n'est pas systématique)", async () => {
    await vitrineWith("OK", { xiboMediaId: 951 });
    await as("en");
    expect(await publish()).toEqual({ status: "ok", message: en["editor.publishRequested"] });
  });
});

describe("QA2 T16b1 — éléments : durée, fin avant début, bornes 2000/2037", () => {
  const edit = async (values: Record<string, string>) => {
    const editeur = await import("@/app/(client)/ecrans/[id]/actions");
    const base = { itemId: await vitrineItemId(), espaceClientId: f.ids.A, duree: "", debut: "", fin: "" };
    return editeur.modifierElement(idle, form({ ...base, ...values }));
  };

  it("durée 0 et 86401 s : anglais dédié ; français identique à avant ; 86400 s accepté", async () => {
    await as("en");
    for (const duree of ["0", "86401"]) {
      expect(await edit({ duree })).toEqual({ status: "error", message: en["editor.durationOutOfRange"] });
    }
    await as("fr");
    for (const duree of ["0", "86401"]) {
      expect(await edit({ duree })).toEqual({
        status: "error",
        message: "La durée doit être un nombre entier de secondes, entre 1 seconde et 24 heures.",
      });
    }
    await as("en");
    expect(await edit({ duree: "86400" })).toEqual({ status: "ok", message: en["editor.saved"] });
  });

  it("fin avant début, et fin égale au début : anglais dédié ; français identique à avant", async () => {
    for (const fin of ["2026-12-01T10:00", "2026-12-02T10:00"]) {
      await as("en");
      expect(await edit({ debut: "2026-12-02T10:00", fin })).toEqual({
        status: "error",
        message: en["period.endBeforeStart"],
      });
      await as("fr");
      expect(await edit({ debut: "2026-12-02T10:00", fin })).toEqual({
        status: "error",
        message: "La fin de la période d'affichage doit être après son début.",
      });
    }
  });

  it("fin avant début à travers l'heure répétée d'octobre (02:30 hiver → 02:15) : anglais", async () => {
    // Saisie libre : 02:30 = première occurrence (été, 00:30 UTC) ; 02:15 = 00:15 UTC → avant.
    await as("en");
    expect(await edit({ debut: "2026-10-25T02:30", fin: "2026-10-25T02:15" })).toEqual({
      status: "error",
      message: en["period.endBeforeStart"],
    });
  });

  it("bornes exactes acceptées en anglais : 01/01/2000 00:00 et 31/12/2037 23:59", async () => {
    await as("en");
    expect(await edit({ debut: "2000-01-01T00:00", fin: "2037-12-31T23:59" })).toEqual({
      status: "ok",
      message: en["editor.saved"],
    });
    const [row] = await f.handle.db.select().from(screenItems).where(eq(screenItems.screenId, ids.vitrine));
    expect(row!.fromAt!.toISOString()).toBe("1999-12-31T23:00:00.000Z");
    expect(row!.toAt!.toISOString()).toBe("2037-12-31T22:59:00.000Z");
  });

  it("hors bornes (1999, 2038) en anglais : message dédié, sans mot français ; français inchangé", async () => {
    await as("en");
    const early = await edit({ debut: "1999-12-31T23:59" });
    expect(early).toEqual({ status: "error", message: en["period.tooEarly.start"].replace("{year}", "2000") });
    const lateEnd = await edit({ fin: "2038-01-01T00:00" });
    expect(lateEnd).toEqual({ status: "error", message: en["period.tooLate"] });
    for (const r of [early, lateEnd]) expect(r.message).not.toMatch(FRENCH);
    await as("fr");
    expect(await edit({ fin: "2038-01-01T00:00" })).toEqual({
      status: "error",
      message: "Les dates de la période d'affichage doivent être au plus tard le 31 décembre 2037.",
    });
  });

  it("garde (sans passer par le formulaire) : 31/12/1999 23:59:59 Paris → « January 1, 2000 » en anglais, français inchangé", async () => {
    const { updateScreenItem } = await import("@/server/publish");
    const { localizedErrorMessage, ValidationError } = await import("@/server/auth");
    const ctx = { userId: f.ids.userA, role: "client" as const, clientId: f.ids.A };
    const item = await vitrineItemId();
    let caught: unknown;
    try {
      await updateScreenItem(ctx, item, { fromAt: new Date("1999-12-31T22:59:59Z") });
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeInstanceOf(ValidationError);
    const error = caught as InstanceType<typeof ValidationError>;
    expect(localizedErrorMessage("en", error)).toBe(en["period.tooEarlyLimit"]);
    expect(localizedErrorMessage("fr", error)).toBe(
      "Les dates de la période d'affichage doivent être au plus tôt le 1er janvier 2000.",
    );
    caught = undefined;
    try {
      await updateScreenItem(ctx, item, { toAt: new Date("2037-12-31T23:00:00Z") });
    } catch (e) {
      caught = e;
    }
    expect(localizedErrorMessage("en", caught as InstanceType<typeof ValidationError>)).toBe(en["period.tooLate"]);
    // Date invalide (NaN) → code dédié.
    caught = undefined;
    try {
      await updateScreenItem(ctx, item, { fromAt: new Date("pas une date") });
    } catch (e) {
      caught = e;
    }
    expect(localizedErrorMessage("en", caught as InstanceType<typeof ValidationError>)).toBe(en["period.invalidDate"]);
    expect(localizedErrorMessage("fr", caught as InstanceType<typeof ValidationError>)).toBe(
      "Une date de la période d'affichage n'est pas valide\u00a0: choisissez de nouveau la date et l'heure.",
    );
  });
});

describe("QA2 T16b1 — période d'affichage en anglais, heure répétée d'octobre", () => {
  it("02:30 été et 02:30 hiver du 25/10/2026 : « 2:30 AM » + (summer time) / (winter time), sans français", async () => {
    const { formatPeriod } = await import("@/server/publish/period");
    const summer = new Date("2026-10-25T00:30:00Z");
    const winter = new Date("2026-10-25T01:30:00Z");
    const text = formatPeriod(summer, winter, "en");
    expect(text).toMatch(/^From .*2:30\sAM \(summer time\) to .*2:30\sAM \(winter time\)$/);
    expect(text).toContain("Oct 25, 2026");
    expect(text).not.toMatch(FRENCH);
    expect(text).not.toMatch(/heure|été|hiver/);
    // Français inchangé : 24 h, (heure d'été) / (heure d'hiver).
    const fr24 = formatPeriod(summer, winter, "fr");
    expect(fr24).toContain("02:30 (heure d'été)");
    expect(fr24).toContain("02:30 (heure d'hiver)");
  });

  it("heure sautée de mars (29/03/2026 02:30) en anglais : « 2:30 AM », date mois/jour/année", async () => {
    const { parseParisInput } = await import("@/server/publish/period");
    const r = parseParisInput("2026-03-29T02:30", "début", "en");
    expect(r.ok).toBe(false);
    const message = (r as { message: string }).message;
    expect(message).toContain("03/29/2026");
    expect(message).toMatch(/2:30\sAM/);
    expect(message).not.toMatch(FRENCH);
    const rf = parseParisInput("2026-03-29T02:30", "début", "fr");
    expect((rf as { message: string }).message).toContain("29/03/2026");
    expect((rf as { message: string }).message).toContain("02:30");
  });

  it("minuit et midi en anglais : 12:00 AM / 12:00 PM (pas 0:00 AM)", async () => {
    const { parseParisInput } = await import("@/server/publish/period");
    const midnight = parseParisInput("2026-02-30T00:00", "fin", "en");
    expect((midnight as { message: string }).message).toMatch(/12:00\sAM/);
    const noon = parseParisInput("2026-02-30T12:00", "fin", "en");
    expect((noon as { message: string }).message).toMatch(/12:00\sPM/);
  });
});

describe("QA2 T16b1 — médiathèque : refus de la garde en anglais", () => {
  const remove = async (mediaId: string) => {
    const lib = await import("@/app/(client)/mediatheque/actions");
    return lib.supprimerMedia({ status: "idle" }, form({ mediaId, espaceClientId: f.ids.A }));
  };

  it("gérant anglais : média aussi sur un autre restaurant → « used elsewhere », pas le générique serveur", async () => {
    await limitToBastille();
    await as("en");
    const r = await remove(ids.shared);
    expect(r).toEqual({ status: "error", message: en["mediaError.usedElsewhere"] });
    expect((r as { message: string }).message).not.toBe(en["mediaError.uploadFailedGeneric"]);
    expect((r as { message: string }).message).not.toBe(en["error.generic"]);
    // Les écrans d'autrui ne sont jamais nommés.
    expect(JSON.stringify(r)).not.toContain("Terrasse");
    // Rien n'a été marqué « en cours de suppression ».
    const [row] = await f.handle.db.select().from(media).where(eq(media.id, ids.shared));
    expect(row!.deletingAt).toBeNull();
  });

  it("gérant anglais : média utilisé SEULEMENT sur l'écran d'un autre restaurant → « used elsewhere »", async () => {
    await limitToBastille();
    await as("en");
    expect(await remove(ids.onlyMontmartre)).toEqual({ status: "error", message: en["mediaError.usedElsewhere"] });
  });

  it("gérant français : même refus, texte d'avant T16b1", async () => {
    await limitToBastille();
    await as("fr");
    expect(await remove(ids.shared)).toEqual({
      status: "error",
      message:
        "Ce visuel est aussi utilisé ailleurs (autres restaurants, campagnes ou diffusions)\u00a0: il ne peut pas être supprimé depuis votre compte.",
    });
  });

  it("commerçant (non limité) anglais : média utilisé sur ses écrans → « in use » + écrans, pas « used elsewhere »", async () => {
    await as("en");
    const r = await remove(ids.shared);
    expect(r.status).toBe("error");
    expect((r as { message: string }).message).toBe(en["mediaActions.inUse"]);
  });

  it("accès refusé (code) dans la médiathèque en anglais → message d'accès refusé ; français inchangé", async () => {
    const { AccessDeniedError } = await import("@/server/auth");
    state.deleteError = new AccessDeniedError();
    await as("en");
    expect(await remove(ids.ready)).toEqual({ status: "error", message: en["error.accessDenied"] });
    await as("fr");
    expect(await remove(ids.ready)).toEqual({ status: "error", message: fr["error.accessDenied"] });
  });

  it("accès refusé SANS code (texte français historique) en anglais → accès refusé, jamais « screen server »", async () => {
    const { AccessDeniedError } = await import("@/server/auth");
    state.deleteError = new AccessDeniedError("Ce compte n'est rattaché à aucun commerce.");
    await as("en");
    const r = await remove(ids.ready);
    expect(r).toEqual({ status: "error", message: en["error.accessDenied"] });
    await as("fr");
    expect(await remove(ids.ready)).toEqual({ status: "error", message: "Ce compte n'est rattaché à aucun commerce." });
  });

  it("refus média connu SANS code (ancien texte « en cours de suppression ») en anglais → traduit", async () => {
    const { ValidationError } = await import("@/server/auth");
    state.deleteError = new ValidationError("Ce média est en cours de suppression.");
    await as("en");
    expect(await remove(ids.ready)).toEqual({ status: "error", message: en["mediaError.beingDeleted"] });
  });
});

describe("QA2 T16b1 — suppression en échec en anglais : générique de suppression", () => {
  const decode = (s: string) =>
    s
      .replace(/&#x27;/g, "'")
      .replace(/&quot;/g, '"')
      .replace(/&lt;/g, "<")
      .replace(/&gt;/g, ">")
      .replace(/&amp;/g, "&");
  const visible = (html: string) => decode(html).replace(/<[^>]+>/g, " ").replace(/\s+/g, " ");

  it("stateLabel : message inconnu → « Deletion failed: The deletion couldn't… », jamais l'envoi", async () => {
    const { stateLabel } = await import("@/app/(client)/mediatheque/format");
    for (const message of ["Xibo HTTP 500 /api/library/12", ""]) {
      const label = stateLabel({ kind: "delete_failed", message, technical: null, blocked: false }, "en");
      expect(label).toBe(`Deletion failed: ${en["mediaError.deleteFailedGeneric"]}`);
      expect(label).not.toContain(en["mediaError.uploadFailedGeneric"]);
    }
    // Encore utilisé (liste d'endroits en français) → même sens en anglais, sans la liste (T39).
    expect(
      stateLabel(
        {
          kind: "delete_failed",
          message: "Ce média est encore utilisé : Écran Vitrine, Campagne Noël",
          technical: null,
          blocked: false,
        },
        "en",
      ),
    ).toBe(`Deletion failed: ${en["mediaError.stillUsed"]}`);
    // Message connu de suppression → sa traduction.
    expect(
      stateLabel(
        { kind: "delete_failed", message: fr["mediaError.deleteNeedsTevee"], technical: null, blocked: false },
        "en",
      ),
    ).toBe(`Deletion failed: ${en["mediaError.deleteNeedsTevee"]}`);
    // Envoi en échec inconnu : toujours le générique de l'envoi.
    expect(stateLabel({ kind: "upload_failed", message: "Xibo HTTP 500", technical: null }, "en")).toBe(
      `Sending failed: ${en["mediaError.uploadFailedGeneric"]}`,
    );
    // Français : texte tel quel.
    expect(
      stateLabel({ kind: "delete_failed", message: fr["mediaError.deleteFailedGeneric"], technical: null, blocked: false }, "fr"),
    ).toBe(fr["mediaState.deleteFailed"].replace("{message}", fr["mediaError.deleteFailedGeneric"]));
  });

  it("page médiathèque en anglais : suppression en échec (Xibo 500, encore utilisé côté serveur) → « encore utilisé » en anglais, sans la liste", async () => {
    const { db } = f.handle;
    await db.insert(jobs).values({
      clientId: f.ids.A,
      type: "delete_media",
      payload: { mediaId: ids.deleteFailed },
      status: "failed",
      error: "Ce média est encore utilisé : Écran Vitrine (HTTP 409)",
      finishedAt: new Date(),
    });
    await as("en");
    const page = (await import("@/app/(client)/mediatheque/page")).default;
    const html = renderToStaticMarkup(
      (await page({ params: Promise.resolve({}), searchParams: Promise.resolve({}) } as never)) as ReactElement,
    );
    const text = visible(html);
    expect(text).toContain(`Deletion failed: ${en["mediaError.stillUsed"]}`);
    expect(text).not.toContain(en["mediaError.uploadFailedGeneric"]);
    expect(html).not.toMatch(/HTTP 409|xibo/i);
  });
});
