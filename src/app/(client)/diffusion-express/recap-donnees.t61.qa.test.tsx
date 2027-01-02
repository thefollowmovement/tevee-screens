// QA T61 : « Remplacera la diffusion en cours sur… » et « aucun écran relié »
// avec de vraies données (garde d'accès, base PGlite) et le vrai formulaire :
// plusieurs restaurants, deux écrans du même nom, gérant limité à un
// restaurant, autre client. Aucune date fixe.
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { translate, type Locale } from "@/i18n";
import type { AccessContext } from "@/server/auth";
import { createAuthFixture, type AuthFixture } from "@/server/auth/auth-test-helpers";
import {
  expressBroadcasts,
  expressBroadcastScreens,
  jobs,
  media,
  restaurants,
  screens,
  userRestaurants,
  users,
} from "@/server/db/schema";
import { loadExpressPage } from "@/server/express/page-data";
import { replacementParts, type ReplacementInput } from "@/server/express/recap";
import { ExpressForm } from "./express-form";

const state = vi.hoisted(() => ({ handle: undefined as unknown }));
vi.mock("./actions", () => ({ lancerDiffusion: vi.fn(), annulerDiffusion: vi.fn() }));
vi.mock("@/server/db/unsafe-system", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/server/db/unsafe-system")>()),
  getSystemDatabase: () => state.handle,
}));

let f: AuthFixture;
let responsable: AccessContext;
let gerantBastille: AccessContext;
/** Gérant d'un restaurant qui n'a encore aucun écran. */
let gerantNation: AccessContext;
let clientB: AccessContext;
const HOUR = 3_600_000;

beforeAll(async () => {
  f = await createAuthFixture();
  state.handle = f.handle;
  const { db } = f.handle;
  const A = f.ids.A;
  const now = Date.now();
  let n = 10;
  const restaurant = async (name: string) => (await db.insert(restaurants).values({ clientId: A, name }).returning())[0]!.id;
  const addScreen = async (clientId: string, name: string, restaurantId?: string) => {
    n += 1;
    const [row] = await db
      .insert(screens)
      .values({
        clientId,
        restaurantId,
        name,
        xiboDisplayId: n,
        xiboDisplayGroupId: 200 + n,
        xiboPlaylistId: 300 + n,
        online: true,
        mediaStatus: "up_to_date",
        lastSeenAt: new Date(now),
      })
      .returning();
    await db
      .insert(jobs)
      .values({ clientId, type: "prepare_screen", status: "succeeded", createdByRole: "admin", payload: { screenId: row!.id } });
    return row!.id;
  };
  const broadcast = async (clientId: string, name: string, screenIds: string[], over: { endsAt?: Date; releasedAt?: Date } = {}) => {
    n += 1;
    const [image] = await db
      .insert(media)
      .values({ clientId, name, type: "image", sizeBytes: 10, mimeType: "image/png", xiboMediaId: n })
      .returning();
    const [row] = await db
      .insert(expressBroadcasts)
      .values({
        clientId,
        mediaId: image!.id,
        startsAt: new Date(now - 2 * HOUR),
        endsAt: over.endsAt ?? new Date(now + 2 * HOUR),
        status: "active",
        xiboEventId: 900 + n,
      })
      .returning();
    await db
      .insert(expressBroadcastScreens)
      .values(screenIds.map((screenId) => ({ broadcastId: row!.id, screenId, releasedAt: over.releasedAt ?? null })));
  };

  const bastille = await restaurant("Bastille");
  const montmartre = await restaurant("Montmartre");
  const nation = await restaurant("Nation");
  const comptoirB = await addScreen(A, "Comptoir", bastille);
  const comptoirM = await addScreen(A, "Comptoir", montmartre);
  const vitrine = await addScreen(A, "Vitrine", bastille);
  const four = await addScreen(f.ids.B, "Four à pain");
  await broadcast(A, "Café minute", [comptoirB, comptoirM]);
  await broadcast(A, "Cidre minute", [comptoirB, vitrine]);
  await broadcast(A, "Menu secret", [comptoirM]);
  // Plus à l'antenne : terminée, ou écran déjà repris par une autre diffusion.
  await broadcast(A, "Promo finie", [vitrine], { endsAt: new Date(now - HOUR) });
  await broadcast(A, "Promo reprise", [vitrine], { releasedAt: new Date(now - HOUR) });
  await broadcast(f.ids.B, "Croissants secrets", [four]);
  // Donnée incohérente : un écran de A rattaché à une diffusion de B.
  await broadcast(f.ids.B, "Brioche secrète", [four, comptoirB]);

  const limited = async (restaurantId: string): Promise<AccessContext> => {
    const [u] = await db
      .insert(users)
      .values({ email: `${restaurantId}@comptoir.example.com`, name: "Gérant", role: "client", clientId: A, limitedToRestaurants: true })
      .returning();
    await db.insert(userRestaurants).values({ userId: u!.id, restaurantId, clientId: A });
    return { userId: u!.id, role: "client", clientId: A, restaurantIds: [restaurantId] };
  };
  responsable = { userId: f.ids.userA, role: "client", clientId: A };
  clientB = { userId: f.ids.userB, role: "client", clientId: f.ids.B };
  gerantBastille = await limited(bastille);
  gerantNation = await limited(nation);
});
afterAll(() => f.close());

async function formOf(ctx: AccessContext, locale: Locale): Promise<string> {
  const now = new Date();
  const data = await loadExpressPage(ctx, now, { locale });
  return renderToStaticMarkup(
    <ExpressForm espaceClientId={ctx.clientId!} nowIso={now.toISOString()} {...data} locale={locale} />,
  ).replaceAll("&#x27;", "'");
}
/** Le récapitulatif en « écran(s) : visuels », sans dépendre de l'ordre (identifiants tirés au hasard). */
function recap(html: string, locale: Locale): string[] {
  const text = /data-testid="recap-remplacement"[^>]*>([^<]*)</.exec(html)?.[1];
  if (text === undefined) return [];
  const prefix = translate(locale, "express.recap.replaces", { list: "" });
  expect(text.startsWith(prefix)).toBe(true);
  return text
    .slice(prefix.length)
    .split(locale === "en" ? "; " : "\u00a0; ")
    .map((part) => {
      const [, names, list] = /^(.+) \((.+)\)$/.exec(part)!;
      expect(list).toMatch(locale === "en" ? /^“[^“”]+”(, “[^“”]+”)*$/ : /^« [^«»]+ »(, « [^«»]+ »)*$/);
      return `${names} : ${[...list!.matchAll(/(?:« |“)([^«»“”]+?)(?: »|”)/g)].map((m) => m[1]).sort().join(", ")}`;
    })
    .sort();
}

describe.each<Locale>(["fr", "en"])("QA T61 : récapitulatif sur de vraies données (%s)", (locale) => {
  it("responsable : chaque écran une fois avec ses diffusions ; les deux « Comptoir » restent séparés ; rien de terminé ni de repris", async () => {
    const html = await formOf(responsable, locale);
    expect(recap(html, locale)).toEqual([
      "Comptoir : Café minute, Cidre minute",
      "Comptoir : Café minute, Menu secret",
      "Vitrine : Cidre minute",
    ]);
    expect(html).not.toMatch(/Four à pain|Croissants secrets|Brioche/);
  });

  it("gérant de Bastille : seulement ses écrans, sans trace du « Comptoir » ni du visuel de Montmartre", async () => {
    const html = await formOf(gerantBastille, locale);
    expect(recap(html, locale)).toEqual(["Comptoir : Café minute, Cidre minute", "Vitrine : Cidre minute"]);
    expect(/data-testid="recap-remplacement"[^>]*>([^<]*)</.exec(html)![1]).not.toContain("Menu secret");
    expect(html).not.toMatch(/Montmartre|Four à pain|Brioche/);
  });

  it("client B : seulement le sien, même si une de ses diffusions cite par erreur un écran de A", async () => {
    const html = await formOf(clientB, locale);
    expect(recap(html, locale)).toEqual(["Four à pain : Brioche secrète, Croissants secrets"]);
    expect(html).not.toMatch(/Comptoir|Vitrine|minute/);
  });

  it("gérant d'un restaurant sans écran : la raison une seule fois, l'option grisée y renvoie, rien des autres", async () => {
    const html = await formOf(gerantNation, locale);
    const text = translate(locale, "express.noScreens");
    expect(html.split(text)).toHaveLength(2);
    expect(html).toMatch(new RegExp(`<p id="champ-screenIds"[^>]*data-testid="ecrans-vide"[^>]*>${text}</p>`));
    const option = /<input[^>]*value="fermeture"[^>]*>/.exec(html)![0];
    expect(option).toContain("disabled");
    expect(option).toContain('aria-describedby="champ-screenIds"');
    expect(recap(html, locale)).toEqual([]);
    expect(html).not.toMatch(/Comptoir|Vitrine|Bastille|Montmartre|Four à pain/);
  });
});

it("QA T61 : tous les cas de 2 diffusions sur 3 écrans (dont deux du même nom), cochés ou non : chaque écran une fois, rien d'oublié ni d'ajouté", () => {
  // Noms des deux premiers écrans identiques : on les reconnaît à leurs visuels.
  const names = new Map([
    ["c1", "Comptoir"],
    ["c2", "Comptoir"],
    ["v", "Vitrine"],
  ]);
  const ids = [...names.keys()];
  const subset = (bits: number) => ids.filter((_, i) => bits & (1 << i));
  for (let first = 0; first < 8; first++) {
    for (let second = 0; second < 8; second++) {
      for (let on = 0; on < 8; on++) {
        const list: ReplacementInput[] = [
          { mediaName: "Un", screenIds: subset(first) },
          { mediaName: "Deux", screenIds: subset(second) },
        ];
        const checked = new Set(subset(on));
        const expected = ids
          .filter((id) => checked.has(id))
          .map((id) => [names.get(id), list.filter((r) => r.screenIds.includes(id)).map((r) => `« ${r.mediaName} »`).join(", ")])
          .filter(([, shown]) => shown !== "")
          .map(([name, shown]) => `${name} (${shown})`)
          .sort();
        const shown = replacementParts(list, checked, names)
          .flatMap((part) => {
            const at = part.indexOf(" (");
            return part.slice(0, at).split(", ").map((name) => name + part.slice(at));
          })
          .sort();
        expect(shown, `${first}/${second}/${on}`).toEqual(expected);
      }
    }
  }
});
