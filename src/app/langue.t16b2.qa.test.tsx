// QA T16b2 : campagnes en anglais, parcours de bout en bout (page → actions →
// service → garde → session better-auth → base PGlite), cas limites :
// - campagne créée en français puis relue en anglais, changement de langue
//   (Réglages) entre deux chargements de la même session ;
// - noms piégés (apostrophes, guillemets, émoji, « $& ») jamais traduits ni abîmés ;
// - refus de validation complets en anglais par l'action ; copie « Copy of … » au nom long ;
// - message technique du worker jamais montré tel quel ;
// - campagne en cours de suppression ; aperçu de la semaine autour du 25 octobre ;
// - isolation en anglais : autre client (lecture, modification, suppression,
//   choix d'écran / de design), gérant limité à son restaurant, admin dans un espace.
// Aucun appel au serveur des écrans : les actions écrivent en base et créent une tâche.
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
  campaignMedia,
  campaigns,
  campaignScreens,
  jobs,
  media,
  restaurants,
  screens,
  sessions,
  userRestaurants,
  users,
} from "@/server/db/schema";

const state = vi.hoisted(() => ({
  headers: new Headers(),
  handle: undefined as unknown,
}));

class Redirected extends Error {
  constructor(readonly url: string) {
    super(`redirect ${url}`);
  }
}
class NotFound extends Error {
  constructor() {
    super("404");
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
    throw new NotFound();
  },
  usePathname: () => "/campagnes",
  useRouter: () => ({ refresh: () => undefined, push: () => undefined }),
}));
vi.mock("next/cache", () => ({
  revalidatePath: () => undefined,
  refresh: () => undefined,
}));
vi.mock("next/font/local", () => ({
  default: () => ({ className: "police-albert", variable: "variable-albert", style: {} }),
}));
vi.mock("@/server/db/unsafe-system", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/server/db/unsafe-system")>()),
  getSystemDatabase: () => state.handle,
}));

let f: AuthFixture;
let storageDir: string;
let ipCounter = 0;
const ids = { vitrine: "", terrasse: "", fourB: "", promo: "", mediaB: "", happy: "", campB: "" };

/** Noms piégés : apostrophes, guillemets, « », $&, accolades (jamais d'émoji : refusé à la saisie). */
const TRICKY = `L'apéro "du" « jeudi » $& {name}`;

beforeAll(async () => {
  storageDir = await mkdtemp(path.join(tmpdir(), "tevee-t16b2-qa-"));
  vi.stubEnv("STORAGE_DIR", storageDir);
  f = await createAuthFixture();
  state.handle = f.handle;
});
afterAll(async () => {
  vi.unstubAllEnvs();
  await f.close();
  await rm(storageDir, { recursive: true, force: true });
});

type CampaignInsert = typeof campaigns.$inferInsert;
async function addCampaign(
  values: Omit<CampaignInsert, "mode"> & { mode?: CampaignInsert["mode"] },
  mediaIds: string[],
  screenIds: string[],
) {
  const { db } = f.handle;
  const [row] = await db
    .insert(campaigns)
    .values({ mode: "replace", ...values })
    .returning();
  for (const [position, mediaId] of mediaIds.entries()) await db.insert(campaignMedia).values({ campaignId: row!.id, mediaId, position });
  for (const screenId of screenIds) await db.insert(campaignScreens).values({ campaignId: row!.id, screenId });
  return row!.id;
}

beforeEach(async () => {
  state.headers = new Headers();
  const { db } = f.handle;
  await db.delete(sessions);
  await db.delete(auditLog);
  await db.delete(jobs);
  await db.delete(campaigns);
  await db.delete(screens);
  await db.delete(media);
  await db.update(users).set({ locale: "fr" });
  const screen = async (clientId: string, name: string, n: number) => {
    const [row] = await db
      .insert(screens)
      .values({ clientId, name, xiboDisplayId: n, xiboDisplayGroupId: 20 + n, xiboPlaylistId: 30 + n })
      .returning();
    await db
      .insert(jobs)
      .values({ type: "prepare_screen", clientId, status: "succeeded", payload: { screenId: row!.id }, createdByRole: "admin" });
    return row!.id;
  };
  ids.vitrine = await screen(f.ids.A, "Vitrine", 1);
  ids.terrasse = await screen(f.ids.A, "Terrasse", 2);
  ids.fourB = await screen(f.ids.B, "Four secret B", 3);
  const mk = async (clientId: string, name: string, extra: Partial<typeof media.$inferInsert> = {}) =>
    (
      await db
        .insert(media)
        .values({ clientId, name, type: "image", sizeBytes: 1000, mimeType: "image/png", ...extra })
        .returning()
    )[0]!.id;
  ids.promo = await mk(f.ids.A, "Promo cafe", { xiboMediaId: 11 });
  ids.mediaB = await mk(f.ids.B, "Media secret B", { xiboMediaId: 15 });
  ids.happy = await addCampaign(
    { clientId: f.ids.A, name: "Happy hour", frequency: "daily", startTime: "18:00", endTime: "20:00", startDate: "2026-01-01" },
    [ids.promo],
    [ids.vitrine],
  );
  ids.campB = await addCampaign(
    { clientId: f.ids.B, name: "Campagne secrete B", frequency: "daily", allDay: true, startDate: "2026-01-01" },
    [ids.mediaB],
    [ids.fourB],
  );
});

// --- Outils -------------------------------------------------------------------

async function as(who: "admin" | "a" | "b") {
  ipCounter += 1;
  state.headers = await f.login(who, `198.51.100.${ipCounter % 250}`);
}
async function asAdminIn(clientId: string) {
  await as("admin");
  const { getAuthService } = await import("@/server/auth/next");
  const session = (await getAuthService().getSession(state.headers))!;
  await getAuthService().openClientSpace(session, clientId);
}
async function setLocale(userId: string, locale: "fr" | "en") {
  await f.handle.db.update(users).set({ locale }).where(eq(users.id, userId));
}

const decode = (s: string) =>
  s
    .replace(/&#x27;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&");
async function render(load: () => Promise<ReactElement>): Promise<string> {
  try {
    return decode(renderToStaticMarkup(await load()));
  } catch (error) {
    if (error instanceof Redirected) return `→ ${error.url}`;
    if (error instanceof NotFound) return "404";
    throw error;
  }
}
const visible = (html: string) =>
  html
    .replace(/<[^>]+>/g, " ")
    .replace(/[  ]/g, " ")
    .replace(/\s+/g, " ");

/** Identifiants aléatoires (UUID) masqués : ils peuvent contenir n'importe quels chiffres (T79b). */
const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;
const withoutIds = (html: string) => html.replace(UUID, "<id>");
const ID_WITH_500 = "00000500-0000-4000-8000-000000000500";

const listPage = async (searchParams: Record<string, string> = {}) => {
  const { default: Page } = await import("./(client)/campagnes/page");
  return render(() => Page({ params: Promise.resolve({}), searchParams: Promise.resolve(searchParams) } as never));
};
const newPage = async () => {
  const { default: Page } = await import("./(client)/campagnes/nouvelle/page");
  return render(() => Page());
};
const editPage = async (id: string) => {
  const { default: Page } = await import("./(client)/campagnes/[id]/modifier/page");
  return render(() => Page({ params: Promise.resolve({ id }) } as never));
};
const actions = () => import("./(client)/campagnes/actions");

function form(values: Record<string, string | string[]>): FormData {
  const fd = new FormData();
  for (const [k, v] of Object.entries(values)) {
    if (Array.isArray(v)) for (const x of v) fd.append(k, x);
    else fd.set(k, v);
  }
  return fd;
}
const idle = { status: "idle" as const, message: null };
const idleForm = { status: "idle" as const, message: null, errors: {} };

/** Lance une action qui redirige en cas de succès : renvoie l'URL ou l'état de refus. */
async function save(values: Record<string, string | string[]>) {
  try {
    return await (await actions()).enregistrerCampagne(idleForm, form(values));
  } catch (error) {
    if (error instanceof Redirected) return `→ ${error.url}`;
    throw error;
  }
}

/** Noms saisis retirés avant de chercher du français. */
const NAMES = ["Le Comptoir", "Gérant A", "Gérant B", "Admin Tevee", "Salle", "Boulangerie Martin", TRICKY, "Français"];
function frenchLeftovers(html: string): string[] {
  let text = visible(html);
  for (const name of NAMES) text = text.split(name).join("");
  return text.match(/[àâçéèêëîïôûùüÿœ«»]|\b(Campagnes?|Modifier|Toutes|Programmées|En clair|Écrans|Période|Aucune?|Prochaine|Tous les jours)\b/gi) ?? [];
}
function expectEnglishPage(name: string, html: string) {
  expect(html.startsWith("→") || html === "404", `${name} rendue`).toBe(false);
  expect(frenchLeftovers(html), name).toEqual([]);
  expect(html, name).not.toMatch(/xibo|display group|HTTP \d{3}|\bevent\b/i);
  expect(html, name).not.toContain("secret");
}
function expectEnglishText(text: string) {
  expect(text, text).not.toMatch(/[àâçéèêëîïôûùüÿœ«»]/i);
  expect(text, text).not.toMatch(/xibo|layout|display group|HTTP|\b[45]\d\d\b|introuvable|campagne/i);
}

const baseForm = () => ({
  espaceClientId: f.ids.A,
  name: "Brunch",
  mediaIds: [ids.promo],
  screenIds: [ids.vitrine],
  frequency: "daily",
  startDate: "2037-01-01",
  endDate: "2037-01-31",
  startTime: "10:00",
  endTime: "12:00",
  mode: "replace",
});

// --- Créée en français, lue en anglais ------------------------------------------------

describe("QA T16b2 : campagne créée en français puis relue en anglais", () => {
  it("création par un compte français, changement de langue (Réglages) entre deux chargements : tout passe en anglais, le nom reste intact", async () => {
    await as("a");
    const created = await save({ ...baseForm(), name: TRICKY, frequency: "weekdays", weekdays: ["6", "7"], mode: "rotation" });
    expect(created).toBe("→ /campagnes?enregistree=creee");
    const [row] = await f.handle.db.select().from(campaigns).where(eq(campaigns.name, TRICKY));
    expect(row, "nom enregistré tel quel").toBeDefined();

    const before = await listPage();
    expect(visible(before)).toContain("En clair : Le samedi et le dimanche de 10:00 à 12:00");
    expect(before).toContain(`>${TRICKY}</h2>`);

    // Même session : la langue change dans Réglages, la page suivante est en anglais.
    const { changerLangue } = await import("./(client)/reglages/actions");
    await changerLangue(form({ langue: "en", espaceClientId: f.ids.A }));
    const after = await listPage({ enregistree: "creee" });
    expectEnglishPage("liste", after);
    expect(after).toContain(`>${TRICKY}</h2>`);
    expect(visible(after)).toContain(
      "In plain words: Every Saturday and Sunday from 10:00 AM to 12:00 PM, Thursday, January 1, 2037 through Saturday, January 31, 2037, 1 design, along with the rest of your content.",
    );
    expect(visible(after)).toContain("Campaign created. Follow the update of your screens below.");
    expect(after).toContain(`aria-label="Edit “${TRICKY}”"`);
    expect(after).toContain(`Delete the campaign “${TRICKY}”?`);

    const edit = await editPage(row!.id);
    expectEnglishPage("modifier", edit);
    expect(visible(edit)).toContain(`Edit the campaign “${TRICKY}”`);
    expect(edit).toContain(`value="${TRICKY}"`);

    // Retour au français : textes d'avant.
    await changerLangue(form({ langue: "fr", espaceClientId: f.ids.A }));
    expect(await listPage()).toContain("Campagnes</h1>");
  });

  it("modification en anglais d'une campagne française : refus anglais, puis enregistrement sans toucher au nom", async () => {
    await setLocale(f.ids.userA, "en");
    await as("a");
    const refused = await save({ ...baseForm(), campaignId: ids.happy, name: "Happy hour", startTime: "02:30", endTime: "01:00" });
    expect(typeof refused).toBe("object");
    if (typeof refused === "string") return;
    expect(refused.message).toBe(en["campaignActions.formInvalid"]);
    expect(refused.errors.startTime).toBe(en["campaignError.ambiguousHour"]);
    expect(refused.errors.endTime).toBe(en["campaignError.crossesMidnight"]);
    expect(await save({ ...baseForm(), campaignId: ids.happy, name: "Happy hour" })).toBe("→ /campagnes?enregistree=modifiee");
    const [row] = await f.handle.db.select().from(campaigns).where(eq(campaigns.id, ids.happy));
    expect(row!.name).toBe("Happy hour");
  });
});

// --- Refus par l'action, en anglais ------------------------------------------------------

describe("QA T16b2 : refus de l'action « enregistrer » en anglais", () => {
  const cases: [string, Record<string, string | string[]>, Record<string, string>][] = [
    ["nom vide, aucun design, aucun écran", { name: "   ", mediaIds: [], screenIds: [] }, {
      name: en["campaignError.nameMissing"],
      mediaIds: en["campaignError.mediaMissing"],
      screenIds: en["campaignError.screensMissing"],
    }],
    ["émoji dans le nom", { name: "Promo 🍕" }, { name: en["campaignError.nameEmoji"] }],
    ["fin avant début", { startDate: "2037-02-10", endDate: "2037-02-01" }, { endDate: en["campaignError.endDateBeforeStart"] }],
    ["heures invalides", { startTime: "25:00", endTime: "midi" }, {
      startTime: en["campaignError.startTimeInvalid"],
      endTime: en["campaignError.endTimeInvalid"],
    }],
    ["heures vides", { startTime: "", endTime: "" }, {
      startTime: en["campaignError.startTimeMissing"],
      endTime: en["campaignError.endTimeMissing"],
    }],
    ["certains jours sans jour coché", { frequency: "weekdays" }, { weekdays: en["campaignError.weekdaysMissing"] }],
    ["fréquence et mode forgés", { frequency: "xibo", mode: "layout" }, {
      frequency: en["campaignError.frequency"],
      mode: en["campaignError.mode"],
    }],
    ["date hors bornes", { startDate: "1999-12-31" }, { startDate: "Choose a date between January 1, 2000 and December 31, 2037." }],
    ["déjà terminée (création)", { startDate: "2026-01-01", endDate: "2026-01-31" }, { endDate: en["campaignError.alreadyEnded"] }],
  ];
  for (const [label, overrides, expected] of cases) {
    it(`${label} : refus par champ en anglais, jamais de français ni de mot technique`, async () => {
      await setLocale(f.ids.userA, "en");
      await as("a");
      const result = await save({ ...baseForm(), ...overrides });
      expect(typeof result, label).toBe("object");
      if (typeof result === "string") return;
      expect(result.status).toBe("error");
      expect(result.message).toBe(en["campaignActions.formInvalid"]);
      expect(result.errors).toEqual(expected);
      for (const text of [result.message!, ...Object.values(result.errors)]) expectEnglishText(text as string);
      // Rien n'a été créé.
      expect(await f.handle.db.select().from(campaigns).where(eq(campaigns.name, String(overrides.name ?? "Brunch")))).toEqual([]);
    });
  }

  it("le même refus pour un compte français reste en français (texte d'avant)", async () => {
    await as("a");
    const result = await save({ ...baseForm(), name: "", startDate: "2037-02-10", endDate: "2037-02-01" });
    expect(typeof result === "object" && result.errors).toEqual({
      name: fr["campaignError.nameMissing"],
      endDate: fr["campaignError.endDateBeforeStart"],
    });
  });
});

// --- Copie ------------------------------------------------------------------------------

describe("QA T16b2 : duplication « Copy of … »", () => {
  it("nom de 80 caractères : copie tronquée à 80 ; nom piégé recopié tel quel ; copie de copie dans l'autre langue", async () => {
    const long = "A".repeat(80);
    const longId = await addCampaign(
      { clientId: f.ids.A, name: long, frequency: "daily", allDay: true, startDate: "2026-01-01" },
      [ids.promo],
      [ids.vitrine],
    );
    const trickyId = await addCampaign(
      { clientId: f.ids.A, name: TRICKY, frequency: "daily", allDay: true, startDate: "2026-01-01" },
      [ids.promo],
      [ids.vitrine],
    );
    await setLocale(f.ids.userA, "en");
    await as("a");
    const { dupliquer } = await actions();
    const r1 = await dupliquer(idle, form({ campaignId: longId, espaceClientId: f.ids.A }));
    expect(r1.status).toBe("ok");
    const expectedLong = `Copy of ${"A".repeat(72)}`;
    expect(r1.message).toBe(`Copy created and paused: “${expectedLong}”. Edit it, then click “Resume campaign” to play it.`);
    const r2 = await dupliquer(idle, form({ campaignId: trickyId, espaceClientId: f.ids.A }));
    expect(r2.message).toBe(`Copy created and paused: “Copy of ${TRICKY}”. Edit it, then click “Resume campaign” to play it.`);
    const names = (await f.handle.db.select({ name: campaigns.name, status: campaigns.status }).from(campaigns)).filter((r) =>
      r.name.startsWith("Copy of"),
    );
    expect(names.map((r) => r.name).sort()).toEqual([expectedLong, `Copy of ${TRICKY}`].sort());
    expect(names.every((r) => r.status === "paused")).toBe(true);
    // Aucune tâche de mise à jour : une copie en pause n'a aucun effet sur les écrans.
    expect(await f.handle.db.select().from(jobs).where(eq(jobs.type, "sync_campaign"))).toEqual([]);

    // Copie de la copie, par un compte revenu au français : « Copie de Copy of … ».
    await setLocale(f.ids.userA, "fr");
    const [copy] = await f.handle.db.select().from(campaigns).where(eq(campaigns.name, `Copy of ${TRICKY}`));
    const r3 = await dupliquer(idle, form({ campaignId: copy!.id, espaceClientId: f.ids.A }));
    expect(r3.message).toBe(`Copie créée en pause : « Copie de Copy of ${TRICKY} ». Modifiez-la, puis cliquez sur « Reprendre » pour la diffuser.`);
  });
});

// --- Worker et suppression ------------------------------------------------------------

describe("QA T16b2 : messages techniques et campagne en cours de suppression", () => {
  it("échec de mise à jour au texte technique (Xibo, HTTP 500, token expiré) : message générique anglais, jamais le texte brut", async () => {
    await f.handle.db.insert(jobs).values({
      type: "sync_campaign",
      clientId: f.ids.A,
      status: "failed",
      error: "Xibo HTTP 500 : layout 42 introuvable (token expiré)",
      payload: { campaignId: ids.happy },
      createdByRole: "client",
    });
    // T79b : un identifiant tiré au hasard peut contenir « 500 » (vu sur GitHub) ;
    // en voici un, écrit exprès, pour que ce cas soit vérifié à chaque fois.
    await addCampaign(
      { id: ID_WITH_500, clientId: f.ids.A, name: "Brunch", frequency: "daily", startTime: "10:00", endTime: "12:00", startDate: "2026-01-01" },
      [ids.promo],
      [ids.terrasse],
    );
    await setLocale(f.ids.userA, "en");
    await as("a");
    const html = await listPage();
    expectEnglishPage("liste", html);
    expect(visible(html)).toContain(en["campaignSync.failed"]);
    expect(html).toContain(ID_WITH_500);
    // Ni dans le texte visible, ni dans un attribut (libellé lu, bulle) : seuls les identifiants sont masqués.
    expect(visible(html)).not.toMatch(/500|token|introuvable|layout/i);
    expect(withoutIds(html)).not.toMatch(/500|token|introuvable|layout/i);
    expect(html).toContain('aria-label="Retry the update of “Happy hour”"');
    // Français : générique français, jamais le texte brut non plus.
    await setLocale(f.ids.userA, "fr");
    const htmlFr = await listPage();
    expect(visible(htmlFr)).toContain(fr["campaignSync.failed"]);
    expect(withoutIds(htmlFr)).not.toMatch(/HTTP 500|token/i);
  });

  it("campagne en cours de suppression : état, note et page « modifier » en anglais ; actions refusées en anglais", async () => {
    await f.handle.db.update(campaigns).set({ deletingAt: new Date() }).where(eq(campaigns.id, ids.happy));
    await setLocale(f.ids.userA, "en");
    await as("a");
    const list = await listPage();
    expectEnglishPage("liste", list);
    expect(visible(list)).toContain("Being deleted");
    const edit = await editPage(ids.happy);
    expectEnglishPage("modifier", edit);
    expect(visible(edit)).toContain(en["campaignPage.deleting"]);
    const a = await actions();
    for (const action of [a.mettreEnPause, a.reprendre, a.dupliquer]) {
      expect(await action(idle, form({ campaignId: ids.happy, espaceClientId: f.ids.A }))).toEqual({
        status: "error",
        message: en["campaignError.beingDeleted"],
      });
    }
    const saved = await save({ ...baseForm(), campaignId: ids.happy });
    expect(typeof saved === "object" && saved.message).toBe(en["campaignError.beingDeleted"]);
  });

  it("aperçu de la semaine d'une campagne du 25 octobre 2026 (02:30 → 03:30, heure qui existe deux fois), en anglais", async () => {
    const id = await addCampaign(
      {
        clientId: f.ids.A,
        name: "Nuit",
        frequency: "once",
        startDate: "2026-10-25",
        endDate: "2026-10-25",
        startTime: "02:30",
        endTime: "03:30",
      },
      [ids.promo],
      [ids.vitrine],
    );
    await setLocale(f.ids.userA, "en");
    await as("a");
    const edit = await editPage(id);
    expectEnglishPage("modifier", edit);
    const text = visible(edit);
    expect(text).toContain("Just once, on Sunday, October 25, 2026 from 2:30 AM to 3:30 AM");
    expect(text).toContain("Week of October 19, 2026");
    // Jour et créneaux sont dans deux balises : on lit le HTML brut entre elles.
    expect(edit.replace(/<[^>]+>/g, "").replace(/[\u00a0\u202f]/g, " ")).toContain("Sun, Oct 25: 2:30 AM – 3:30 AM");
    expect(visible(await listPage())).toContain("On Sunday, October 25, 2026");
  });
});

// --- Médias encore utilisés --------------------------------------------------------------

describe("QA T16b2 : « ce média est encore utilisé » en anglais", () => {
  it("noms de campagnes piégés : endroits anglais, noms intacts ; rien d'un autre client", async () => {
    await addCampaign({ clientId: f.ids.A, name: TRICKY, frequency: "daily", allDay: true, startDate: "2026-01-01" }, [ids.promo], [ids.vitrine]);
    // B utilise aussi un média qui s'appelle pareil : jamais cité chez A.
    await addCampaign({ clientId: f.ids.B, name: "Campagne secrete B2", frequency: "daily", allDay: true, startDate: "2026-01-01" }, [ids.mediaB], [ids.fourB]);
    await setLocale(f.ids.userA, "en");
    await as("a");
    const { supprimerMedia } = await import("./(client)/mediatheque/actions");
    const refus = (await supprimerMedia({ status: "idle" }, form({ mediaId: ids.promo, espaceClientId: f.ids.A }))) as {
      status: string;
      message: string;
      places: string[];
    };
    expect(refus.status).toBe("error");
    expect(refus.message).toBe(en["mediaActions.inUse"]);
    expect([...refus.places].sort()).toEqual([`Campaign “${TRICKY}”`, "Campaign “Happy hour”"].sort());
    expect(refus.places.join(" ")).not.toMatch(/secret|campagne|la campagne|l'écran/i);
    // Le média de B est introuvable pour A, en anglais.
    const autre = await supprimerMedia({ status: "idle" }, form({ mediaId: ids.mediaB, espaceClientId: f.ids.A }));
    expect(autre).toEqual({ status: "error", message: en["mediaActions.notFound"] });
  });
});

// --- Isolation ------------------------------------------------------------------------------

describe("QA T16b2 : isolation, en anglais", () => {
  it("client B (anglais) : ne peut ni modifier, ni supprimer, ni dupliquer, ni reprendre la campagne de A ; rien ne change", async () => {
    await setLocale(f.ids.userB, "en");
    await as("b");
    const a = await actions();
    const target = form({ campaignId: ids.happy, espaceClientId: f.ids.B });
    for (const action of [a.mettreEnPause, a.reprendre, a.dupliquer, a.supprimer]) {
      expect(await action(idle, target)).toEqual({ status: "error", message: en["campaignActions.notFound"] });
    }
    const edit = await save({
      ...baseForm(),
      espaceClientId: f.ids.B,
      campaignId: ids.happy,
      name: "Piratée",
      mediaIds: [ids.mediaB],
      screenIds: [ids.fourB],
    });
    expect(edit).toEqual({ status: "error", message: en["campaignActions.notFound"], errors: {} });
    const [row] = await f.handle.db.select().from(campaigns).where(eq(campaigns.id, ids.happy));
    expect(row).toMatchObject({ name: "Happy hour", status: "active", deletingAt: null });
    expect((await f.handle.db.select().from(campaigns)).length).toBe(2);
    expect(await f.handle.db.select().from(jobs).where(eq(jobs.type, "sync_campaign"))).toEqual([]);
    // Page « modifier » d'une campagne de A : 404, même message que n'importe quel identifiant.
    expect(await editPage(ids.happy)).toBe("404");
    expect(await editPage("00000000-0000-0000-0000-000000000000")).toBe("404");
    expect(await editPage("pas-un-uuid")).toBe("404");
  });

  it("client B (anglais) : créer une campagne avec un écran ou un design de A → « choice not found » en anglais, rien créé", async () => {
    await setLocale(f.ids.userB, "en");
    await as("b");
    for (const choice of [
      { mediaIds: [ids.promo], screenIds: [ids.fourB] },
      { mediaIds: [ids.mediaB], screenIds: [ids.vitrine] },
      { mediaIds: [ids.mediaB], screenIds: [ids.fourB, ids.vitrine] },
    ]) {
      const result = await save({ ...baseForm(), espaceClientId: f.ids.B, name: "Volée", ...choice });
      expect(result).toEqual({ status: "error", message: en["campaignActions.choiceNotFound"], errors: {} });
    }
    expect(await f.handle.db.select().from(campaigns).where(eq(campaigns.name, "Volée"))).toEqual([]);
    // Et la page « Nouvelle campagne » de B ne propose rien de A.
    const html = await newPage();
    expect(html).not.toMatch(/Vitrine|Terrasse|Promo cafe|Happy hour/);
  });

  it("espace forgé : A (anglais) envoie l'espace de B → « other tab » en anglais, la campagne de B intacte", async () => {
    await setLocale(f.ids.userA, "en");
    await as("a");
    const a = await actions();
    expect(await a.supprimer(idle, form({ campaignId: ids.campB, espaceClientId: f.ids.B }))).toEqual({
      status: "error",
      message: en["error.otherTab"],
    });
    expect(await a.supprimer(idle, form({ campaignId: ids.campB, espaceClientId: f.ids.A }))).toEqual({
      status: "error",
      message: en["campaignActions.notFound"],
    });
    const [row] = await f.handle.db.select().from(campaigns).where(eq(campaigns.id, ids.campB));
    expect(row!.deletingAt).toBeNull();
  });

  it("admin anglophone dans l'espace de A : actions en anglais, copie « Copy of … », campagne de B introuvable", async () => {
    await setLocale(f.ids.admin, "en");
    await asAdminIn(f.ids.A);
    const a = await actions();
    expect(await a.dupliquer(idle, form({ campaignId: ids.happy, espaceClientId: f.ids.A }))).toEqual({
      status: "ok",
      message: "Copy created and paused: “Copy of Happy hour”. Edit it, then click “Resume campaign” to play it.",
    });
    expect(await a.mettreEnPause(idle, form({ campaignId: ids.campB, espaceClientId: f.ids.A }))).toEqual({
      status: "error",
      message: en["campaignActions.notFound"],
    });
    const refused = await save({ ...baseForm(), name: "" });
    expect(typeof refused === "object" && refused.errors.name).toBe(en["campaignError.nameMissing"]);
    expect(await editPage(ids.campB)).toBe("404");
    // Le commerçant de A (français) relit la copie : nom tel quel, page en français.
    await as("a");
    const list = await listPage();
    expect(list).toContain("Campagnes</h1>");
    expect(list).toContain(">Copy of Happy hour</h2>");
  });

  it("gérant anglophone limité à un restaurant : sélecteur limité à ses écrans, refus de la garde en anglais", async () => {
    const { db } = f.handle;
    const [salle] = await db.insert(restaurants).values({ clientId: f.ids.A, name: "Salle" }).returning();
    await db.update(screens).set({ restaurantId: salle!.id }).where(eq(screens.id, ids.terrasse));
    await db.update(users).set({ limitedToRestaurants: true }).where(eq(users.id, f.ids.userA));
    await db.insert(userRestaurants).values({ userId: f.ids.userA, restaurantId: salle!.id, clientId: f.ids.A });
    try {
      await setLocale(f.ids.userA, "en");
      await as("a");
      const nouvelle = await newPage();
      expectEnglishPage("nouvelle", nouvelle);
      expect(nouvelle).toContain("Terrasse");
      expect(nouvelle).not.toContain("Vitrine");
      // Son seul écran est coché d'office.
      expect(visible(nouvelle)).toContain("All screens 1 of 1 Terrasse 1 screen selected");
      // Écran d'un autre restaurant du même client : introuvable pour lui, en anglais.
      const other = await save({ ...baseForm(), screenIds: [ids.vitrine] });
      expect(other).toEqual({ status: "error", message: en["campaignActions.choiceNotFound"], errors: {} });
      const mixed = await save({ ...baseForm(), screenIds: [ids.terrasse, ids.vitrine] });
      expect(mixed).toEqual({ status: "error", message: en["campaignActions.choiceNotFound"], errors: {} });
      // Campagne de A qui ne passe que sur Vitrine : invisible et introuvable.
      expect(await editPage(ids.happy)).toBe("404");
      expect(await (await actions()).dupliquer(idle, form({ campaignId: ids.happy, espaceClientId: f.ids.A }))).toEqual({
        status: "error",
        message: en["campaignActions.notFound"],
      });
      // Sa propre campagne : créée normalement.
      expect(await save({ ...baseForm(), name: "Terrasse brunch", screenIds: [ids.terrasse] })).toBe("→ /campagnes?enregistree=creee");
      // Campagne partagée (Terrasse + Vitrine) : modification refusée en anglais.
      const shared = await addCampaign(
        { clientId: f.ids.A, name: "Partagée", frequency: "daily", allDay: true, startDate: "2026-01-01" },
        [ids.promo],
        [ids.terrasse, ids.vitrine],
      );
      const edit = await save({ ...baseForm(), campaignId: shared, name: "Partagée", screenIds: [ids.terrasse] });
      expect(edit).toEqual({ status: "error", message: en["campaignError.sharedDenied"], errors: {} });
      const [row] = await db.select().from(campaigns).where(eq(campaigns.id, shared));
      expect(row!.allDay).toBe(true);
    } finally {
      await db.delete(userRestaurants).where(eq(userRestaurants.userId, f.ids.userA));
      await db.update(users).set({ limitedToRestaurants: false }).where(eq(users.id, f.ids.userA));
      const [comptoir] = await db.select().from(restaurants).where(eq(restaurants.name, "Le Comptoir")).limit(1);
      await db.update(screens).set({ restaurantId: comptoir!.id }).where(eq(screens.id, ids.terrasse));
      await db.delete(restaurants).where(eq(restaurants.id, salle!.id));
    }
  });
});

// --- Titres d'onglet ---------------------------------------------------------------------

describe("QA T16b2 : titres d'onglet des pages des campagnes", () => {
  it("anglais pour un compte anglais, français pour un compte français", async () => {
    const pages = [
      ["./(client)/campagnes/page", "meta.campaigns"],
      ["./(client)/campagnes/nouvelle/page", "meta.newCampaign"],
      ["./(client)/campagnes/[id]/modifier/page", "meta.editCampaign"],
    ] as const;
    const load = (p: (typeof pages)[number][0]) =>
      p === "./(client)/campagnes/page"
        ? import("./(client)/campagnes/page")
        : p === "./(client)/campagnes/nouvelle/page"
          ? import("./(client)/campagnes/nouvelle/page")
          : import("./(client)/campagnes/[id]/modifier/page");
    await setLocale(f.ids.userA, "en");
    await as("a");
    for (const [p, key] of pages) expect((await (await load(p)).generateMetadata()).title, p).toBe(en[key]);
    await setLocale(f.ids.userA, "fr");
    for (const [p, key] of pages) expect((await (await load(p)).generateMetadata()).title, p).toBe(fr[key]);
  });
});

// --- Refus de la garde sans code ----------------------------------------------------------

describe("QA T16b2 : refus de la garde sans code (saisie forgée), en anglais", () => {
  it("même design ou même écran envoyé deux fois, identifiant mal formé : message anglais, jamais de français", async () => {
    await setLocale(f.ids.userA, "en");
    await as("a");
    for (const forged of [
      { mediaIds: [ids.promo, ids.promo] },
      { screenIds: [ids.vitrine, ids.vitrine] },
      { mediaIds: ["pas-un-uuid"] },
      { screenIds: ["'; drop table campaigns; --"] },
    ]) {
      const result = await save({ ...baseForm(), name: "Forgée", ...forged });
      expect(typeof result, JSON.stringify(forged)).toBe("object");
      if (typeof result === "string") continue;
      expect(result.status).toBe("error");
      expectEnglishText(result.message!);
      expect(Object.values(result.errors)).toEqual([]);
    }
    expect(await f.handle.db.select().from(campaigns).where(eq(campaigns.name, "Forgée"))).toEqual([]);
  });
});
