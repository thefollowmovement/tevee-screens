// QA T14t (critère 2), niveau garde : CHAQUE caractère limite (U+0000, tab,
// U+000A, U+001F, U+007F, U+0080, U+009F, moitié haute seule, moitié basse
// seule, paire inversée) dans CHAQUE texte libre écrit en base par la garde
// (média : créer/renommer ; restaurant : créer/renommer ; écran : renommer,
// attribuer avec un nom ; client : créer/modifier nom et ville ; utilisateur :
// créer/modifier nom et e-mail) → `ValidationError` (message FR + EN sans
// détail technique), jamais une erreur de la base, rien d'écrit, aucune ligne
// d'audit. Caractères admis (insécables, U+200B, U+FEFF, emojis composés) :
// jamais une erreur de la base. Isolation : B sur un objet de A → introuvable.
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { auditLog, clients, media, restaurants, screens, users } from "@/server/db/schema";
import { localizedErrorMessage, NotFoundError, ValidationError } from "./errors";
import { createFixture, type Fixture } from "./test-fixtures";

let f: Fixture;
beforeAll(async () => {
  f = await createFixture();
});
afterAll(async () => {
  await f.handle.close();
});

const INTERDITS: [string, string][] = [
  ["U+0000", "\u0000"],
  ["U+0009", "\u0009"],
  ["U+000A", "\u000a"],
  ["U+001F", "\u001f"],
  ["U+007F", "\u007f"],
  ["U+0080", "\u0080"],
  ["U+009F", "\u009f"],
  ["moitié haute seule", "\ud83d"],
  ["moitié basse seule", "\udc4d"],
  ["paire inversée", "\udc4d\ud83d"],
];

const ADMIS: [string, string][] = [
  ["U+00A0", " "],
  ["U+202F", " "],
  ["U+200B", "​"],
  ["U+FEFF", "﻿"],
  ["ZWJ", "👩🏽‍🍳"],
  ["drapeau", "🇧🇪"],
];

/** Un snapshot de toutes les tables visées + l'audit : rien ne doit changer après un refus. */
async function snapshot(): Promise<string> {
  const { db } = f.handle;
  const rows = await Promise.all([
    db.select().from(clients),
    db.select().from(users),
    db.select().from(restaurants),
    db.select().from(screens),
    db.select().from(media),
    db.select().from(auditLog),
  ]);
  return JSON.stringify(rows);
}

async function refusProprement(run: () => Promise<unknown>): Promise<void> {
  const avant = await snapshot();
  const error: unknown = await run().then(
    () => null,
    (e: unknown) => e,
  );
  expect(error, "refus attendu").toBeInstanceOf(ValidationError);
  const v = error as ValidationError;
  expect(v.messageRef, "message par code (traduit)").toBeDefined();
  for (const locale of ["fr", "en"] as const) {
    const message = localizedErrorMessage(locale, v);
    expect(message.length).toBeGreaterThan(5);
    expect(message).not.toMatch(/postgres|sql|u0000|0x00|unicode|surrogate|invalid byte|\{/i);
  }
  expect(await snapshot(), "rien d'écrit").toBe(avant);
}

type Cas = [string, (texte: string) => Promise<unknown>];
const CAS: () => Cas[] = () => [
  ["média : renommer", (t) => f.data.media.update(f.ctx.a, f.ids.mediaA, { name: `Promo${t}Z` })],
  [
    "média : créer",
    (t) => f.data.media.create(f.ctx.a, { name: `Affiche${t}Z`, type: "image", sizeBytes: 1, mimeType: "image/png" }),
  ],
  ["restaurant : renommer (gérant)", (t) => f.data.restaurants.rename(f.ctx.a, f.ids.restaurantA, `Comptoir${t}2`)],
  ["restaurant : renommer (admin dans l'espace)", (t) => f.data.restaurants.rename(f.ctx.adminAsA, f.ids.restaurantA, `Comptoir${t}3`)],
  ["restaurant : créer (admin)", (t) => f.data.restaurants.create(f.ctx.admin, f.ids.A, `Annexe${t}Z`)],
  ["écran : renommer", (t) => f.data.screens.update(f.ctx.admin, f.ids.screenA, { name: `Vitrine${t}Z` })],
  [
    "écran : attribuer avec un nom",
    (t) => f.data.screens.assignWithXiboJob(f.ctx.admin, f.ids.screenFree, f.ids.A, { name: `Entrée${t}Z` }),
  ],
  ["client : créer (nom)", (t) => f.data.clients.create(f.ctx.admin, { name: `Bistrot${t}Z`, city: null })],
  ["client : créer (ville)", (t) => f.data.clients.create(f.ctx.admin, { name: "Bistrot", city: `Lyon${t}Z` })],
  ["client : modifier (nom)", (t) => f.data.clients.update(f.ctx.admin, f.ids.A, { name: `Comptoir${t}Z` })],
  ["client : modifier (ville)", (t) => f.data.clients.update(f.ctx.admin, f.ids.A, { city: `Paris${t}Z` })],
  ["utilisateur : modifier (nom)", (t) => f.data.users.update(f.ctx.admin, f.ids.userA, { name: `Gérant${t}Z` })],
  ["utilisateur : modifier (e-mail)", (t) => f.data.users.update(f.ctx.admin, f.ids.userA, { email: `g${t}@example.com` })],
  [
    "gérant : créer (nom)",
    (t) =>
      f.data.users.createClientUserWithPasswordHash(
        f.ctx.admin,
        { email: "qa.t14t@example.com", name: `Chloé${t}Z`, clientId: f.ids.A },
        "empreinte",
      ),
  ],
  [
    "gérant : créer (e-mail)",
    (t) =>
      f.data.users.createClientUserWithPasswordHash(
        f.ctx.admin,
        { email: `qa${t}t14t@example.com`, name: "Chloé", clientId: f.ids.A },
        "empreinte",
      ),
  ],
];

describe("QA T14t — garde : chaque caractère interdit dans chaque texte libre", () => {
  for (const [domaine] of CAS()) {
    it.each(INTERDITS)(`${domaine}, %s : refus propre, rien d'écrit`, async (_nom, c) => {
      const run = CAS().find(([d]) => d === domaine)![1];
      await refusProprement(() => run(c));
    });
  }
});

describe("QA T14t — garde : caractères admis, jamais une erreur de la base", () => {
  for (const [domaine] of CAS()) {
    it.each(ADMIS)(`${domaine}, %s : enregistré ou refus de validation, jamais une erreur de la base`, async (_nom, c) => {
      const run = CAS().find(([d]) => d === domaine)![1];
      const error: unknown = await run(c).then(
        () => null,
        (e: unknown) => e,
      );
      if (error !== null) {
        // Seuls refus admis : validation (ex. nom déjà pris, écran déjà attribué au 2e passage).
        expect(error, String(error)).toBeInstanceOf(ValidationError);
      }
    });
  }

  it("le nom enregistré garde exactement les insécables et l'emoji composé", async () => {
    const nom = "Chez Zoé ! 👩🏽‍🍳 🇧🇪 🏴󠁧󠁢󠁳󠁣󠁴󠁿";
    const r = await f.data.restaurants.rename(f.ctx.a, f.ids.restaurantA, nom);
    expect(r.name).toBe(nom);
    const [ligne] = await f.handle.db.select().from(restaurants).where(eq(restaurants.id, f.ids.restaurantA));
    expect(ligne!.name).toBe(nom);
  });
});

describe("QA T14t — isolation : B sur un objet de A, nom invalide", () => {
  it.each(INTERDITS)("%s : média, écran, campagne de A → introuvable pour B ; rien d'écrit", async (_nom, c) => {
    const avant = await snapshot();
    await expect(f.data.media.update(f.ctx.b, f.ids.mediaA, { name: `X${c}` })).rejects.toBeInstanceOf(NotFoundError);
    await expect(f.data.screens.update(f.ctx.b, f.ids.screenA, { name: `X${c}` })).rejects.toBeInstanceOf(NotFoundError);
    expect(await snapshot()).toBe(avant);
  });

  it.each(INTERDITS)(
    "%s : renommer le restaurant de A par B → même refus que sur un identifiant inexistant (aucun indice), rien d'écrit",
    async (_nom, c) => {
      const avant = await snapshot();
      const surA = await f.data.restaurants.rename(f.ctx.b, f.ids.restaurantA, `X${c}`).then(
        () => null,
        (e: unknown) => e,
      );
      const surRien = await f.data.restaurants.rename(f.ctx.b, "00000000-0000-4000-8000-000000000000", `X${c}`).then(
        () => null,
        (e: unknown) => e,
      );
      expect(surA).not.toBeNull();
      expect(surA!.constructor).toBe(surRien!.constructor);
      expect((surA as Error).message).toBe((surRien as Error).message);
      expect(await snapshot()).toBe(avant);
    },
  );
});
