// T44 : journal d'audit de l'équipe Tevee — le type d'une tâche est affiché
// avec son nom lisible, à l'affichage seulement. Le `type` d'un média ou d'une
// alerte n'est pas un type de tâche : laissé tel quel. Page → garde → session
// better-auth → base PGlite ; seuls `next/headers` et `next/navigation` sont simulés.
import { eq } from "drizzle-orm";
import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createAuthFixture, type AuthFixture } from "@/server/auth/auth-test-helpers";
import { auditLog, JOB_TYPES, sessions, users } from "@/server/db/schema";
import { jobTypeLabel } from "@/server/alerts/types";
import { auditDetailsForDisplay } from "./journal/labels";

const state = vi.hoisted(() => ({
  headers: new Headers(),
  handle: undefined as unknown,
}));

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
  usePathname: () => "/admin/journal",
}));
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
  await f.handle.db.delete(sessions);
  await f.handle.db.delete(auditLog);
});

/** Détails affichés (HTML brut) pour une ligne du journal, dans la langue voulue. */
async function shown(action: string, details: Record<string, unknown>, locale: "fr" | "en" = "fr"): Promise<string> {
  const { db } = f.handle;
  await db.update(users).set({ locale }).where(eq(users.id, f.ids.admin));
  state.headers = await f.login("admin");
  await db.delete(auditLog);
  await db.insert(auditLog).values({
    actorUserId: f.ids.admin,
    clientId: f.ids.A,
    action,
    targetType: action.split(".")[0]!,
    targetId: "cible-1",
    details,
  });
  const { default: Page } = await import("./journal/page");
  const html = renderToStaticMarkup((await Page({ params: Promise.resolve({}), searchParams: Promise.resolve({}) } as never)) as ReactElement);
  // La base garde la valeur d'origine.
  expect((await db.select().from(auditLog)).map((r) => r.details)).toEqual([details]);
  const blocks = [...html.matchAll(/<span class="block font-mono text-xs text-prune\/60">([^<]*)<\/span>/g)].map((m) => m[1]!);
  expect(blocks).toHaveLength(2); // Code de l'action, puis détails.
  return blocks[1]!;
}
const decoded = (html: string) => html.replace(/&quot;/g, '"').replace(/&#x27;/g, "'").replace(/&amp;/g, "&");

describe("/admin/journal — type de tâche lisible (T44)", () => {
  it("tâche créée ou supprimée : nom lisible, en français et en anglais", async () => {
    expect(decoded(await shown("job.create", { type: "publish" }))).toBe(`{"type":"Publication d'un écran"}`);
    expect(decoded(await shown("job.delete", { type: "sync_campaign" }))).toBe(`{"type":"Mise à jour d'une campagne"}`);
    expect(decoded(await shown("job.create", { type: "publish" }, "en"))).toBe(`{"type":"Publishing to a screen"}`);
  });

  it("média, alerte et autres lignes : `type` laissé tel quel, même s'il ressemble à un type de tâche", async () => {
    expect(decoded(await shown("media.create", { name: "Menu", type: "image" }))).toBe('{"name":"Menu","type":"image"}');
    expect(decoded(await shown("alert.handle", { type: "job_failed" }))).toBe('{"type":"job_failed"}');
    expect(decoded(await shown("media.create", { name: "Menu", type: "publish" }))).toBe('{"name":"Menu","type":"publish"}');
    expect(decoded(await shown("job.update", { status: "failed", currentStep: "publish" }))).toBe('{"status":"failed","currentStep":"publish"}');
  });

  it("valeur inconnue : laissée telle quelle et échappée", async () => {
    expect(await shown("job.create", { type: "<b>x</b>" })).toBe("{&quot;type&quot;:&quot;&lt;b&gt;x&lt;/b&gt;&quot;}");
    expect(decoded(await shown("job.create", { type: "ancien_type" }))).toBe('{"type":"ancien_type"}');
  });

  it("coupe à 300 faite après le remplacement, sans casser un emoji", async () => {
    const prefix = `{"type":"Publication d'un écran","zone":"`;
    const note = "a".repeat(300 - prefix.length - 1);
    const text = decoded(await shown("job.create", { type: "publish", zone: `${note}😀 suite` }));
    expect(text).toBe(`${prefix}${note}`);
    expect(text.isWellFormed()).toBe(true);
  });

  it("chaque type de tâche a son nom ; valeurs piégées rendues telles quelles ; l'objet reçu n'est pas modifié", () => {
    for (const locale of ["fr", "en"] as const) {
      for (const type of JOB_TYPES) {
        const details = { before: 1, type, after: 2 };
        const result = auditDetailsForDisplay("job.create", details, locale);
        expect(result).toEqual({ before: 1, type: jobTypeLabel(type, locale), after: 2 });
        expect(Object.keys(result)).toEqual(["before", "type", "after"]);
        expect(details.type).toBe(type);
      }
    }
    for (const type of ["toString", "constructor", "", 42, null, ["publish"], { a: 1 }]) {
      expect(auditDetailsForDisplay("job.create", { type })).toEqual({ type });
    }
    expect(auditDetailsForDisplay("job.delete", {})).toEqual({});
    expect(auditDetailsForDisplay("jobs", { type: "publish" })).toEqual({ type: "publish" });
  });
});
