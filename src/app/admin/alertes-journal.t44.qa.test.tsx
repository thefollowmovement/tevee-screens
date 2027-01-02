// T44 — tests QA (cas limites) : heure répétée d'octobre sur les pages réelles
// (équipe Tevee, commerçant) et dans l'e-mail, de 2025 à 2028 ; type de tâche
// du journal : valeurs piégées, filtres, coupe à 300, accès refusé aux
// commerçants. Pages → garde → session better-auth → base PGlite ; seuls
// `next/*` et le transport d'e-mail sont simulés. Aucun appel à un serveur d'écrans.
import { eq, sql } from "drizzle-orm";
import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { alertOpenedAtKey, alertOpenedAtText } from "@/server/alerts/types";
import { createDataAccess } from "@/server/auth";
import { createAuthFixture, type AuthFixture } from "@/server/auth/auth-test-helpers";
import { alerts, auditLog, jobs, sessions, users } from "@/server/db/schema";
import { repeatedHourSeason } from "@/server/publish/period";
import { auditDetailsForDisplay } from "./journal/labels";

const state = vi.hoisted(() => ({ headers: new Headers(), handle: undefined as unknown }));

vi.mock("next/headers", () => ({
  headers: async () => state.headers,
  cookies: async () => ({ get: () => undefined, set: () => undefined, delete: () => undefined }),
}));
vi.mock("next/navigation", () => ({
  redirect: (url: string) => {
    throw new Error(`redirect ${url}`);
  },
  notFound: () => {
    throw new Error("404");
  },
  usePathname: () => "/admin",
  useRouter: () => ({ refresh: () => undefined, push: () => undefined }),
}));
vi.mock("next/cache", () => ({ revalidatePath: () => undefined, refresh: () => undefined }));
vi.mock("@/server/db/unsafe-system", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/server/db/unsafe-system")>()),
  getSystemDatabase: () => state.handle,
}));

let f: AuthFixture;
beforeAll(async () => {
  f = await createAuthFixture();
  state.handle = f.handle;
});
afterAll(async () => {
  await f?.close();
});
beforeEach(async () => {
  const { db } = f.handle;
  await db.delete(sessions);
  await db.delete(auditLog);
  await db.delete(alerts);
  await db.delete(jobs);
  await db.update(users).set({ locale: "fr" });
});
afterEach(() => {
  vi.useRealTimers();
});

const HOUR = 3_600_000;
type Locale = "fr" | "en";
type Who = "admin" | "a" | "b";

async function signIn(who: Who, locale: Locale) {
  const id = { admin: f.ids.admin, a: f.ids.userA, b: f.ids.userB }[who];
  await f.handle.db.update(users).set({ locale }).where(eq(users.id, id));
  state.headers = await f.login(who);
}
async function render(page: { default: unknown }, searchParams: Record<string, string> = {}): Promise<string> {
  const Page = page.default as (props: unknown) => Promise<ReactElement>;
  return renderToStaticMarkup(await Page({ params: Promise.resolve({}), searchParams: Promise.resolve(searchParams) }));
}
const decode = (html: string) =>
  html
    .replace(/&quot;/g, '"')
    .replace(/&#x27;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&")
    .replace(/[\u00a0\u202f]/g, " ");
const visible = (html: string) => decode(html.replace(/<[^>]*>/g, ""));
const times = (html: string) =>
  [...html.matchAll(/<time[^>]*dateTime="([^"]+)"[^>]*>([^<]*)<\/time>/gi)].map((m) => [m[1]!, decode(m[2]!)]);

async function addAlert(clientId: string | null, createdAt: string, resolvedAt: string | null = null) {
  await f.handle.db.insert(alerts).values({
    clientId,
    type: "job_failed",
    level: "warning",
    details: { jobType: "publish" },
    message: "détail",
    createdAt: new Date(createdAt),
    resolved: resolvedAt !== null,
    resolvedAt: resolvedAt ? new Date(resolvedAt) : null,
  });
}

/** Dernier dimanche d'octobre et de mars, année par année. */
const YEARS = [
  ["2025", "2025-10-26", "2025-03-30"],
  ["2026", "2026-10-25", "2026-03-29"],
  ["2027", "2027-10-31", "2027-03-28"],
  ["2028", "2028-10-29", "2028-03-26"],
] as const;

describe("T44 QA : heure répétée d'octobre", () => {
  it.each(YEARS)("%s : précisée de 00:00:00.000Z à 01:59:59.999Z, nulle part ailleurs dans l'année", (year, october) => {
    const start = Date.parse(`${october}T00:00:00.000Z`);
    expect(alertOpenedAtKey(new Date(start - 1))).toBe("admin.alerts.openedAt");
    expect(alertOpenedAtKey(new Date(start))).toBe("admin.alerts.openedAtSummer");
    expect(alertOpenedAtKey(new Date(start + HOUR - 1))).toBe("admin.alerts.openedAtSummer");
    expect(alertOpenedAtKey(new Date(start + HOUR))).toBe("admin.alerts.openedAtWinter");
    expect(alertOpenedAtKey(new Date(start + 2 * HOUR - 1))).toBe("admin.alerts.openedAtWinter");
    expect(alertOpenedAtKey(new Date(start + 2 * HOUR))).toBe("admin.alerts.openedAt");
    // Toutes les demi-heures de l'année : quatre seulement sont précisées.
    const marked: string[] = [];
    for (let at = Date.UTC(Number(year), 0, 1); at < Date.UTC(Number(year) + 1, 0, 1); at += HOUR / 2) {
      if (repeatedHourSeason(new Date(at + 29_999)) !== null) marked.push(new Date(at).toISOString());
    }
    expect(marked).toEqual(["00:00", "00:30", "01:00", "01:30"].map((h) => `${october}T${h}:00.000Z`));
  });

  it("31 octobre 2027 : page de l'équipe Tevee, en français et en anglais, instants exacts inchangés", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: new Date("2027-10-31T09:00:00Z") });
    const instants = ["2027-10-30T23:59:59.999Z", "2027-10-31T00:30:15.123Z", "2027-10-31T01:30:15.123Z", "2027-10-31T02:00:00.000Z"];
    for (const iso of instants) await addAlert(f.ids.A, iso);
    const overview = await import("./page");
    await signIn("admin", "fr");
    const frHtml = await render(overview);
    const frText = visible(frHtml);
    for (const line of [
      "Ouverte le 31/10/2027 01:59 (heure de Paris)",
      "Ouverte le 31/10/2027 02:30 (heure d'été, heure de Paris)",
      "Ouverte le 31/10/2027 02:30 (heure d'hiver, heure de Paris)",
      "Ouverte le 31/10/2027 03:00 (heure de Paris)",
    ]) {
      expect(frText.split(line), line).toHaveLength(2);
    }
    expect(frText.match(/heure d'(?:été|hiver)/g)).toHaveLength(2);
    await signIn("admin", "en");
    const enHtml = await render(overview);
    const enText = visible(enHtml);
    for (const line of [
      "Opened Oct 31, 2027, 1:59 AM (Paris time)",
      "Opened Oct 31, 2027, 2:30 AM (summer time, Paris time)",
      "Opened Oct 31, 2027, 2:30 AM (winter time, Paris time)",
      "Opened Oct 31, 2027, 3:00 AM (Paris time)",
    ]) {
      expect(enText.split(line), line).toHaveLength(2);
    }
    expect(enText).not.toMatch(/heure d'|\{time\}/);
    for (const html of [frHtml, enHtml]) {
      for (const iso of instants) expect(html.split(`dateTime="${iso}"`), iso).toHaveLength(2);
    }
  });

  it("31 octobre 2027 : page du commerçant (ouverture et résolution), rien chez l'autre client", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: new Date("2027-10-31T09:00:00Z") });
    await addAlert(f.ids.A, "2027-10-31T00:59:59.999Z", "2027-10-31T01:00:00.000Z");
    await addAlert(f.ids.A, "2027-10-30T23:30:00.000Z", "2027-10-31T02:00:00.000Z");
    const page = await import("../(client)/alertes/page");
    await signIn("a", "fr");
    const frHtml = await render(page);
    expect(times(frHtml)).toEqual(
      expect.arrayContaining([
        ["2027-10-31T00:59:59.999Z", "31/10/2027 02:59 (heure d'été)"],
        ["2027-10-31T01:00:00.000Z", "31/10/2027 02:00 (heure d'hiver)"],
        ["2027-10-30T23:30:00.000Z", "31/10/2027 01:30"],
        ["2027-10-31T02:00:00.000Z", "31/10/2027 03:00"],
      ]),
    );
    await signIn("a", "en");
    const enTimes = times(await render(page));
    expect(enTimes).toEqual(
      expect.arrayContaining([
        ["2027-10-31T00:59:59.999Z", "Oct 31, 2027, 2:59 AM (summer time)"],
        ["2027-10-31T01:00:00.000Z", "Oct 31, 2027, 2:00 AM (winter time)"],
        ["2027-10-31T02:00:00.000Z", "Oct 31, 2027, 3:00 AM"],
      ]),
    );
    await signIn("b", "fr");
    const other = await render(page);
    expect(times(other)).toEqual([]);
    expect(visible(other)).not.toMatch(/31\/10\/2027|heure d'/);
  });

  it("e-mail : une seule ligne, sans paramètre oublié ; avant 2000 ou après 2037, jamais d'erreur", () => {
    expect(alertOpenedAtText(new Date("2027-10-31T00:00:00Z"))).toBe("Ouverte le 31/10/2027 02:00 (heure d'été, heure de Paris)");
    expect(alertOpenedAtText(new Date("2027-10-31T01:59:59.999Z"))).toBe("Ouverte le 31/10/2027 02:59 (heure d'hiver, heure de Paris)");
    expect(alertOpenedAtText(new Date("2026-12-31T23:00:00Z"))).toBe("Ouverte le 01/01/2027 00:00 (heure de Paris)");
    expect(alertOpenedAtText(new Date("1970-01-01T00:00:00Z"))).toBe("Ouverte le 01/01/1970 01:00 (heure de Paris)");
    expect(alertOpenedAtText(new Date("2040-10-28T00:30:00Z"))).toContain("28/10/2040 02:30");
  });
});

describe("T44 QA : type de tâche au journal d'audit", () => {
  async function addLine(action: string, details: unknown, clientId: string | null = f.ids.A) {
    await f.handle.db.insert(auditLog).values({
      actorUserId: f.ids.admin,
      clientId,
      action,
      targetType: action.split(".")[0]!,
      targetId: "cible-1",
      details: sql`${JSON.stringify(details)}::jsonb`,
    });
  }
  /** Blocs de détails (HTML brut), sans le code de l'action. */
  async function detailBlocks(searchParams: Record<string, string> = {}): Promise<string[]> {
    const html = await render(await import("./journal/page"), searchParams);
    return [...html.matchAll(/<span class="block font-mono text-xs text-prune\/60">([^<]*)<\/span>/g)].map((m) => m[1]!).filter((_, i) => i % 2 === 1);
  }

  it("valeurs piégées lues dans la base : telles quelles, échappées, jamais « Type inconnu »", async () => {
    await signIn("admin", "fr");
    const values = [
      "constructor",
      "__proto__",
      "hasOwnProperty",
      "PUBLISH",
      " publish",
      "publish ",
      "publish\u200b",
      "",
      0,
      42,
      true,
      null,
      ["publish"],
      { type: "publish" },
      "<img src=x onerror=alert(1)>",
      "</span><script>alert(1)</script>",
      "\ud83d\udc68\u200d\ud83d\udc69\u200d\ud83d\udc67",
      "admin.jobType.publish",
    ];
    for (const type of values) {
      await f.handle.db.delete(auditLog);
      await addLine("job.create", { type });
      const [html] = await detailBlocks();
      expect(html, JSON.stringify(type)).not.toMatch(/[<>]/);
      expect(decode(html!)).toBe(JSON.stringify({ type }));
    }
  });

  it("clé « __proto__ », « toJSON » ou tableau venus de la base : ni erreur, ni clé perdue", () => {
    const trapped = JSON.parse('{"__proto__":{"type":"sync"},"type":"publish","toJSON":"x"}') as Record<string, unknown>;
    expect(JSON.stringify(auditDetailsForDisplay("job.create", trapped))).toBe(
      `{"__proto__":{"type":"sync"},"type":"Publication d'un écran","toJSON":"x"}`,
    );
    // `type` hérité, pas à lui : rien n'est inventé.
    const inherited = JSON.parse('{"__proto__":{"type":"publish"}}') as Record<string, unknown>;
    expect(JSON.stringify(auditDetailsForDisplay("job.create", inherited))).toBe('{"__proto__":{"type":"publish"}}');
    const list = ["publish"] as unknown as Record<string, unknown>;
    expect(auditDetailsForDisplay("job.create", list)).toBe(list);
  });

  it("autres sortes de lignes : action voisine, média, alerte, campagne → `type` intact", async () => {
    await signIn("admin", "en");
    for (const action of ["media.create", "alert.create", "alert.handle", "campaign.create", "xjob.create", "JOB.create", "job", "jobs.create"]) {
      await f.handle.db.delete(auditLog);
      await addLine(action, { type: "sync", jobType: "publish" });
      // jsonb range les clés par longueur.
      expect((await detailBlocks()).map(decode), action).toEqual(['{"type":"sync","jobType":"publish"}']);
    }
  });

  it("parcours : tâche créée puis supprimée par la garde d'accès, filtrée par action et par client", async () => {
    const data = createDataAccess(f.handle.db);
    const ctx = { role: "admin", userId: f.ids.admin, clientId: null } as never;
    const job = await data.jobs.create(ctx, { clientId: f.ids.A, type: "publish", payload: {} } as never);
    await data.jobs.delete(ctx, job.id);
    await signIn("admin", "en");
    const expected = [`{"type":"Publishing to a screen"}`];
    expect((await detailBlocks({ action: "job.create" })).map(decode)).toEqual(expected);
    expect((await detailBlocks({ action: "job.delete", client: f.ids.A })).map(decode)).toEqual(expected);
    expect(await detailBlocks({ action: "job.create", client: f.ids.B })).toEqual([]);
    // Base inchangée.
    expect((await f.handle.db.select().from(auditLog)).map((r) => r.details)).toEqual([{ type: "publish" }, { type: "publish" }]);
  });

  it("coupe à 300 après le remplacement : 299, 300 et 301 unités, famille à cheval jamais coupée en deux", async () => {
    await signIn("admin", "fr");
    const around = `{"type":"Publication d'un écran","zone":""}`.length;
    for (const total of [299, 300, 301]) {
      await f.handle.db.delete(auditLog);
      const zone = "z".repeat(total - around);
      await addLine("job.create", { type: "publish", zone });
      const full = `{"type":"Publication d'un écran","zone":"${zone}"}`;
      expect(full).toHaveLength(total);
      const shown = decode((await detailBlocks())[0]!);
      if (total <= 300) expect(shown).toBe(full);
      else {
        expect(shown.length).toBeLessThanOrEqual(300);
        expect(shown.startsWith(full.slice(0, 290))).toBe(true);
      }
    }
    await f.handle.db.delete(auditLog);
    const family = "\ud83d\udc68\u200d\ud83d\udc69\u200d\ud83d\udc67";
    await addLine("job.create", { type: "publish", zone: `${"z".repeat(300 - around - 1)}${family}` });
    const cut = decode((await detailBlocks())[0]!);
    expect(cut.length).toBeLessThanOrEqual(300);
    expect(cut.isWellFormed()).toBe(true);
    expect(cut).not.toContain("\ud83d\udc68");
  });

  it("commerçants A et B : page refusée, garde des données aussi, même avec un filtre forgé", async () => {
    await addLine("job.create", { type: "publish" }, f.ids.B);
    const page = await import("./journal/page");
    for (const who of ["a", "b"] as const) {
      for (const params of [{}, { client: f.ids.B }, { action: "job.create" }] as Record<string, string>[]) {
        await signIn(who, "fr");
        await expect(render(page, params)).rejects.toThrow(/^(404|redirect \/)/);
      }
    }
    state.headers = new Headers();
    await expect(render(page)).rejects.toThrow(/^(404|redirect \/)/);
    const data = createDataAccess(f.handle.db);
    const ctxA = { role: "client", userId: f.ids.userA, clientId: f.ids.A } as never;
    await expect(data.auditLog.search(ctxA, { clientId: f.ids.B })).rejects.toThrow();
    expect(await data.auditLog.list(ctxA)).toEqual([]);
  });
});
