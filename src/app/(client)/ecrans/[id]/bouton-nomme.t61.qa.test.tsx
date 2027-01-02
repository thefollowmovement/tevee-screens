// QA T61 : publication ratée ou interrompue. Dans chaque situation de la page
// (liste vide, modifications en attente, écran hors ligne), en français et en
// anglais, le bouton nommé par la phrase est dans la page, utilisable, et il
// relance vraiment une publication. Vraie page, vraie action, base PGlite ;
// session et navigation de Next simulées. Aucune date fixe.
import { and, eq } from "drizzle-orm";
import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createAuthFixture, type AuthFixture } from "@/server/auth/auth-test-helpers";
import { JOB_REPLACED_BY_ASSIGNMENT } from "@/server/auth/job-replaced";
import { jobs, media, screenItems, screens, users, type JobStep } from "@/server/db/schema";
import { PUBLISH_CLIENT_INACTIVE, PUBLISH_STEPS, toPublishedItem } from "@/server/publish/state";
import { EDITOR_IDLE } from "./editor-state";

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
  usePathname: () => "/ecrans",
}));
vi.mock("next/cache", () => ({ revalidatePath: () => undefined, refresh: () => undefined }));
vi.mock("@/server/db/unsafe-system", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/server/db/unsafe-system")>()),
  getSystemDatabase: () => state.handle,
}));

let f: AuthFixture;
let mediaId = "";
beforeAll(async () => {
  f = await createAuthFixture();
  state.handle = f.handle;
  const [row] = await f.handle.db
    .insert(media)
    .values({ clientId: f.ids.A, name: "Ardoise", type: "image", sizeBytes: 10, mimeType: "image/png", xiboMediaId: 11 })
    .returning();
  mediaId = row!.id;
});
afterAll(() => f.close());
beforeEach(async () => {
  const { db } = f.handle;
  await db.delete(jobs);
  await db.delete(screenItems);
  await db.delete(screens);
});

type Situation = "liste vide" | "modifications en attente" | "rien à publier" | "écran hors ligne";
const stepsFailedAt = (key: string | null): JobStep[] => {
  const at = PUBLISH_STEPS.findIndex((s) => s.key === key);
  return PUBLISH_STEPS.map((s, i) => ({
    key: s.key,
    label: s.label,
    status: at === -1 ? "pending" : i < at ? "succeeded" : i === at ? "failed" : "pending",
  }));
};
const FAILURES: [string, string, JobStep[]][] = [
  ["envoi raté", "500 sur /api/playlist", stepsFailedAt("sent")],
  ["téléchargement trop long", "délai dépassé", stepsFailedAt("downloaded")],
  ["capture ratée", "capture absente", stepsFailedAt("confirmed")],
  ["arrêt avant la première étape", JOB_REPLACED_BY_ASSIGNMENT, stepsFailedAt(null)],
  ["client désactivé pendant le téléchargement", PUBLISH_CLIENT_INACTIVE, stepsFailedAt("downloaded")],
];

async function setUp(situation: Situation, error: string, steps: JobStep[]): Promise<string> {
  const { db } = f.handle;
  const offline = situation === "écran hors ligne";
  const now = new Date();
  const [screen] = await db
    .insert(screens)
    .values({
      clientId: f.ids.A,
      name: "Vitrine",
      xiboDisplayId: 1,
      xiboDisplayGroupId: 21,
      xiboPlaylistId: 31,
      online: !offline,
      lastSeenAt: new Date(now.getTime() - (offline ? 3 * 3_600_000 : 0)),
    })
    .returning();
  if (situation !== "liste vide") {
    const [item] = await db.insert(screenItems).values({ screenId: screen!.id, mediaId, position: 0 }).returning();
    if (situation === "rien à publier") {
      await db.update(screens).set({ publishedItems: [toPublishedItem(item!)] }).where(eq(screens.id, screen!.id));
    }
  }
  const base = { clientId: f.ids.A, payload: { screenId: screen!.id } };
  await db.insert(jobs).values({ ...base, type: "prepare_screen", status: "succeeded", createdByRole: "admin" });
  await db.insert(jobs).values({ ...base, type: "publish", status: "failed", error, steps, createdByRole: "client", finishedAt: now });
  return screen!.id;
}
async function page(id: string): Promise<string> {
  const { default: Page } = await import("./page");
  const props = { params: Promise.resolve({ id }), searchParams: Promise.resolve({}) };
  return renderToStaticMarkup((await Page(props as never)) as ReactElement)
    .replace(/&#x27;/g, "'")
    .replace(/&quot;/g, '"');
}

describe.each(["fr", "en"] as const)("QA T61 : le bouton nommé existe et relance (%s)", (locale) => {
  beforeAll(async () => {
    await f.handle.db.update(users).set({ locale }).where(eq(users.id, f.ids.userA));
    state.headers = await f.login("a");
  });

  it.each(
    (["liste vide", "modifications en attente", "rien à publier", "écran hors ligne"] as const).flatMap((situation) =>
      FAILURES.map(([name, error, steps]) => [situation, name, error, steps] as const),
    ),
  )("%s, %s", async (situation, _name, error, steps) => {
    const id = await setUp(situation, error, steps);
    const html = await page(id);
    const message = /data-testid="message-publication"[^>]*>([^<]*)</.exec(html)![1]!;
    expect(message).not.toContain(error);
    const named = (locale === "fr" ? /Vous pouvez réessayer avec « ([^»]+) »/ : /You can try again with “([^”]+)”/).exec(message)?.[1];
    expect(named, message).toBeDefined();
    const buttons = [...html.matchAll(/<button([^>]*)>([^<]*)<\/button>/g)].filter(([, , label]) => label === named);
    expect(buttons).toHaveLength(1);
    expect(buttons[0]![1]).toMatch(/type="submit"/);
    expect(buttons[0]![1]).toMatch(/value="publier"/);
    expect(buttons[0]![1]).not.toMatch(/\sdisabled=/);

    const { publierEcran } = await import("./actions");
    const fd = new FormData();
    fd.set("screenId", id);
    fd.set("espaceClientId", f.ids.A);
    expect((await publierEcran(EDITOR_IDLE, fd)).status).toBe("ok");
    const waiting = and(eq(jobs.type, "publish"), eq(jobs.status, "pending"));
    expect(await f.handle.db.select({ id: jobs.id }).from(jobs).where(waiting)).toHaveLength(1);
    expect(await page(id)).not.toContain(message);
  });

  it("le client B ne voit pas cette page et ne relance rien", async () => {
    const id = await setUp("modifications en attente", FAILURES[0]![1], FAILURES[0]![2]);
    const mine = state.headers;
    state.headers = await f.login("b");
    try {
      await expect(page(id)).rejects.toThrow("404");
      const { publierEcran } = await import("./actions");
      const fd = new FormData();
      fd.set("screenId", id);
      fd.set("espaceClientId", f.ids.B);
      expect((await publierEcran(EDITOR_IDLE, fd)).status).toBe("error");
      const waiting = and(eq(jobs.type, "publish"), eq(jobs.status, "pending"));
      expect(await f.handle.db.select({ id: jobs.id }).from(jobs).where(waiting)).toEqual([]);
    } finally {
      state.headers = mine;
    }
  });
});
