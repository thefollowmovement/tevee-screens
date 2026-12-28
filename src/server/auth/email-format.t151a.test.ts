// T151a, tour 2 : une adresse acceptée à la saisie (création, invitation,
// changement d'adresse) permet toujours de se connecter avec elle. La règle
// est celle de better-auth (`z.email()`), lue dans le même zod que lui.
import { createRequire } from "node:module";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { serviceState } from "@/server/db/schema";
import { createAuthFixture, PASSWORDS, type AuthFixture } from "./auth-test-helpers";
import { createEmailChangeService, type EmailChangeService } from "./email-change";
import { isLoginEmail } from "./email-format";
import { ValidationError } from "./errors";
import { parseUserEmail } from "./session";

const accepts = (email: string) => {
  try {
    return parseUserEmail(email);
  } catch (error) {
    if (error instanceof ValidationError) return null;
    throw error;
  }
};

/** Tirage reproductible (même suite à chaque lancement). */
function prng(seed: number) {
  let x = seed;
  return () => {
    x = (x * 1103515245 + 12345) % 2147483648;
    return x / 2147483648;
  };
}
/** Caractères ordinaires d'une adresse, puis caractères qui piègent (accents, espaces invisibles, signes). */
const COMMON = [..."abcxyzXYZ0129._-+'"];
const TRAPS = [..."é@ <>\u200b\u00a0ÉÀçß!#%&*/=?^`{|}~\"", "..", "@@", ".c"];
function randomCandidates(count: number): string[] {
  const rand = prng(151);
  const pick = () => (rand() < 0.9 ? COMMON[Math.floor(rand() * COMMON.length)]! : TRAPS[Math.floor(rand() * TRAPS.length)]!);
  const label = (max: number) => Array.from({ length: 1 + Math.floor(rand() * max) }, pick).join("");
  const out: string[] = [];
  for (let i = 0; i < count; i++) {
    const tld = ["com", "fr", "c", "co", "museum", "Fr", "1a"][Math.floor(rand() * 7)]!;
    out.push(`${label(8)}@${label(6)}${rand() < 0.4 ? `.${label(5)}` : ""}.${tld}`);
  }
  return out;
}

describe("T151a tour 2 — même règle que la connexion", () => {
  it("ce module et better-auth chargent le même zod", () => {
    const fromApp = createRequire(path.join(process.cwd(), "package.json")).resolve("zod");
    const fromBetterAuth = createRequire(path.join(process.cwd(), "node_modules", "better-auth", "package.json")).resolve("zod");
    expect(fromApp).toBe(fromBetterAuth);
  });

  it.each([
    "élodie@comptoir.example.com",
    "elodie@café.example.com",
    "elodie@comptoir.example.com\u200b",
    "elodie..martin@comptoir.example.com",
    "elodie@comptoir.example.c",
    "<elodie@comptoir.example.com>",
    ".elodie@comptoir.example.com",
    "elodie.@comptoir.example.com",
    "elodie@-comptoir.example.com",
  ])("refusée à la saisie : %j", (email) => {
    expect(accepts(email)).toBeNull();
    expect(isLoginEmail(email.trim().toLowerCase())).toBe(false);
  });

  it("acceptée par la saisie ⇔ acceptée par la règle de la connexion (adresses tirées au hasard)", () => {
    const candidates = randomCandidates(2000);
    let accepted = 0;
    for (const raw of candidates) {
      const cleaned = raw.trim().toLowerCase();
      const parsed = accepts(raw);
      if (parsed !== null) {
        accepted++;
        expect(isLoginEmail(parsed), raw).toBe(true);
      } else if (cleaned.length <= 254) {
        // Refusée : la connexion la refuserait aussi.
        expect(isLoginEmail(cleaned), raw).toBe(false);
      }
    }
    // L'échantillon contient des deux.
    expect(accepted).toBeGreaterThan(5);
    expect(accepted).toBeLessThan(candidates.length);
  });
});

describe("T151a tour 2 — adresse acceptée ⇒ connexion possible avec elle", () => {
  let f: AuthFixture;
  let service: EmailChangeService;
  beforeEach(async () => {
    f = await createAuthFixture();
    service = createEmailChangeService({ db: f.handle.db, auth: f.auth, secret: "secret-de-test-format-t151a-0123456789abcdef" });
    await f.handle.db.insert(serviceState).values({ id: 1, emailEnabled: false });
  });
  afterEach(async () => {
    await f.close();
  });

  it("adresses variées et tirées au hasard : chaque adresse enregistrée ouvre une session", async () => {
    const varied = [
      "o'brien+ecrans@comptoir.example.com",
      "Jean-Pierre_Dupont@Sous.Domaine.Example.FR",
      "  a@b.co  ",
      "x.y.z@exemple-avec-tiret.museum",
      "123@456.example.com",
    ];
    const random = randomCandidates(2000)
      .filter((raw) => accepts(raw) !== null)
      .slice(0, 12);
    expect(random.length).toBeGreaterThan(5);
    const seen = new Set<string>();
    let n = 0;
    for (const raw of [...varied, ...random]) {
      const parsed = accepts(raw);
      expect(parsed, raw).not.toBeNull();
      if (seen.has(parsed!)) continue;
      seen.add(parsed!);
      await service.changeEmail({ userId: f.ids.admin, role: "admin", clientId: null }, { userId: f.ids.userA, email: raw });
      const login = await f.service.signIn({ email: parsed, password: PASSWORDS.a, ip: `203.0.113.${100 + (n++ % 100)}` });
      expect({ adresse: parsed, connexion: login.ok }).toEqual({ adresse: parsed, connexion: true });
    }
  });
});
