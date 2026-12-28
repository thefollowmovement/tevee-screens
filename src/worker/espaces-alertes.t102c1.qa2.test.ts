// QA T102c1, tour 2 : détail d'erreur SMTP (`safeEmailError`). Toute suite
// d'espaces, insécables comprises, devient une espace ordinaire (décision du
// Chef) et le mot de passe reste masqué :
// - secret renvoyé coupé par une insécable puis un retour à la ligne ;
// - secret qui contient lui-même une fine insécable (U+202F) ;
// - secret écrit encodé dans l'adresse SMTP (`%20`, `%C2%A0`) ;
// - e-mail d'essai refusé, de bout en bout : worker → base → page /admin ;
// - non-régression : sur les cas témoins de T14zb/T14zc, même détail qu'avant
//   le ticket (copie de l'ancienne fonction ci-dessous).
// Faux transport, aucune connexion ; adresses example.com seulement.
import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { readAlertEmailConfig, redactSmtpSecrets, type AlertEmailConfig } from "@/server/alerts/email-config";
import { createAuthFixture, type AuthFixture } from "@/server/auth/auth-test-helpers";
import { auditLog, serviceHeartbeat, serviceState } from "@/server/db/schema";
import { NBSP, NNBSP } from "@/test-utils/espaces";
import type { Logger } from "./deps";
import { createEmailTester } from "./email-test";
import { logRedactedText, namedErrorText } from "./log-text";
import { safeEmailError, type AlertMailer } from "./notify";
import { removeLoneSurrogates } from "./text";

const state = vi.hoisted(() => ({ headers: new Headers(), handle: undefined as unknown }));
vi.mock("next/headers", () => ({
  headers: async () => state.headers,
  cookies: async () => ({ get: () => undefined, set: () => undefined, delete: () => undefined }),
}));
vi.mock("next/navigation", () => ({
  redirect: (url: string) => {
    throw new Error(`→ ${url}`);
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

const USER = "alertes-qa2@example.com";
const smtpUrl = (encodedPassword: string, user = USER) =>
  `smtps://${encodeURIComponent(user)}:${encodedPassword}@smtp.example.com:465`;
/** Réglage actif (type rétréci : `smtpUrl` lisible), comme les fichiers voisins. */
const configFor = (encodedPassword: string): Extract<AlertEmailConfig, { enabled: true }> => {
  const config = readAlertEmailConfig({
    ALERT_SMTP_URL: smtpUrl(encodedPassword),
    ALERT_EMAIL_TO: "equipe@example.com",
    ALERT_EMAIL_FROM: "tevee@example.com",
  });
  if (!config.enabled) throw new Error(config.reason);
  return config;
};
const detail = (message: string, config: AlertEmailConfig) => safeEmailError(new Error(message), config);
/** Objet sans prototype : `namedErrorText` l'écrit en JSON. */
const bare = (fields: Record<string, unknown>) => Object.assign(Object.create(null) as object, fields);

/** Aucun morceau de `secret` d'au moins `min` unités dans `out`. */
function expectNoPiece(out: string, secret: string, min = 4) {
  for (let k = min; k <= secret.length; k++) {
    for (let i = 0; i + k <= secret.length; i++) {
      expect(out, `morceau « ${secret.slice(i, i + k)} »`).not.toContain(secret.slice(i, i + k));
    }
  }
}

describe("secret renvoyé coupé par une insécable puis un retour à la ligne", () => {
  // Mot de passe à espaces ordinaires (`%20` dans l'adresse).
  const config = configFor("Mot%20de%20passe-qa2");

  it.each([
    ["insécable puis \\n", `Mot${NBSP}\nde passe-qa2`],
    ["\\n puis insécable", `Mot\n${NBSP}de passe-qa2`],
    ["insécable, \\r\\n, fine insécable", `Mot${NBSP}\r\n${NNBSP}de passe-qa2`],
    ["coupé deux fois", `Mot${NBSP}\nde${NNBSP}\tpasse-qa2`],
    ["insécables seules, puis \\n ailleurs", `Mot${NBSP}de${NBSP}${NBSP}passe-qa2\n`],
    ["fine insécable puis U+2028", `Mot${NNBSP}\u2028de passe-qa2`],
  ])("%s : masqué", (_name, echoed) => {
    const out = detail(`535 auth ${echoed} refusée`, config);
    expect(out).toBe("Error: 535 auth *** refusée");
    expectNoPiece(out, "passe-qa2");
  });

  it("objet sans prototype (texte JSON), insécables seules : masqué", () => {
    expect(safeEmailError(bare({ msg: `auth Mot${NBSP}de${NNBSP}passe-qa2` }), config)).toBe('{"msg":"auth ***"}');
  });

  // Ancienne limite (T102c1) : dans le texte JSON, le retour à la ligne est
  // écrit `\n` (deux caractères) et coupait le secret, laissé en clair. T144 :
  // `\n` compte comme une espace pour la recherche, le secret est masqué
  // (renforcement : texte exact au lieu de « même détail qu'avant »).
  it("objet sans prototype (texte JSON), insécable puis \\n : masqué (T144)", () => {
    for (const msg of [`auth Mot${NBSP}\nde passe-qa2`, "auth Mot \nde passe-qa2"]) {
      const thrown = bare({ msg });
      expect(safeEmailError(thrown, config)).toBe('{"msg":"auth ***"}');
    }
  });

  it("aucune insécable gardée dans le détail, même loin du secret", () => {
    const out = detail(`Erreur${NBSP}: auth Mot${NBSP}\nde passe-qa2 refusée${NNBSP}!`, config);
    expect(out).toBe("Error: Erreur : auth *** refusée !");
    expect(out).not.toMatch(/[\u00a0\u202f]/);
  });
});

describe("secret qui contient lui-même une fine insécable (U+202F)", () => {
  const config = configFor("Mot%E2%80%AFsecret-qa2");
  const password = `Mot${NNBSP}secret-qa2`;

  it("le réglage lit bien la fine insécable dans le mot de passe", () => {
    expect(decodeURIComponent(new URL(config.smtpUrl).password)).toBe(password);
  });

  it.each([
    ["tel quel", password],
    ["fine insécable doublée", `Mot${NNBSP}${NNBSP}secret-qa2`],
    ["fine insécable triplée", `Mot${NNBSP}${NNBSP}${NNBSP}secret-qa2`],
    ["forme encodée de l'adresse", "Mot%E2%80%AFsecret-qa2"],
    ["base64", Buffer.from(password).toString("base64")],
  ])("renvoyé %s : masqué", (_name, echoed) => {
    const out = detail(`auth ${echoed} refusée`, config);
    expect(out).toBe("Error: auth *** refusée");
    expect(out).not.toContain("secret-qa2");
  });

  // Ancienne limite (T102c1) : la fine insécable du secret remplacée par une
  // suite mélangée (U+202F + \n) devenait une espace ordinaire, et le texte
  // n'était plus le secret. T144 : le secret est aussi cherché aux espaces
  // resserrées, il est masqué (renforcement : texte exact).
  it("renvoyé avec la fine insécable suivie d'un \\n : masqué (T144)", () => {
    const error = new Error(`auth Mot${NNBSP}\nsecret-qa2 refusée`);
    expect(safeEmailError(error, config)).toBe("Error: auth *** refusée");
  });

  it.each([
    ["deux espaces ordinaires de suite", "Mot%20%20double-qa2", "Mot  double-qa2"],
    ["insécable puis espace ordinaire", "Mot%C2%A0%20mix-qa2", `Mot${NBSP} mix-qa2`],
    ["deux fines insécables de suite", "Mot%E2%80%AF%E2%80%AFfin-qa2", `Mot${NNBSP}${NNBSP}fin-qa2`],
    ["fine insécable puis retour à la ligne", "Mot%E2%80%AF%0Aligne-qa2", `Mot${NNBSP}\nligne-qa2`],
  ])("secret avec %s, renvoyé tel quel : masqué", (_name, encoded, password) => {
    const withRun = configFor(encoded);
    expect(decodeURIComponent(new URL(withRun.smtpUrl).password)).toBe(password);
    const out = detail(`auth ${password} refusée`, withRun);
    expect(out).toBe("Error: auth *** refusée");
    expectNoPiece(out, password.slice(4));
  });

  it("adresse SMTP entière renvoyée : masquée", () => {
    const out = detail(`connexion à ${config.smtpUrl} refusée`, config);
    expect(out).toBe("Error: connexion à *** refusée");
  });
});

describe("secret encodé dans l'adresse SMTP (%20, %C2%A0)", () => {
  it.each([
    ["%20", "Mot%20de%20passe-qa2", "Mot de passe-qa2"],
    ["%C2%A0", "Mot%C2%A0de%C2%A0passe-qa2", `Mot${NBSP}de${NBSP}passe-qa2`],
    ["%20 et %C2%A0 mêlés", "Mot%20de%C2%A0passe-qa2", `Mot de${NBSP}passe-qa2`],
  ])("%s : forme encodée, décodée, base64 et adresse masquées", (_name, encoded, decoded) => {
    const config = configFor(encoded);
    expect(decodeURIComponent(new URL(config.smtpUrl).password)).toBe(decoded);
    for (const echoed of [encoded, decoded, Buffer.from(decoded).toString("base64"), config.smtpUrl]) {
      const out = detail(`535 ${echoed} refusée`, config);
      expect(out, echoed).toBe("Error: 535 *** refusée");
    }
  });

  it("%C2%A0 : décodé puis renvoyé avec des insécables doublées : masqué", () => {
    const config = configFor("Mot%C2%A0de%C2%A0passe-qa2");
    const out = detail(`535 Mot${NBSP}${NBSP}de${NBSP}${NBSP}${NBSP}passe-qa2 refusée`, config);
    expect(out).toBe("Error: 535 *** refusée");
  });

  it("%20 : décodé puis renvoyé avec des insécables à la place des espaces : masqué", () => {
    const config = configFor("Mot%20de%20passe-qa2");
    for (const space of [NBSP, NNBSP, `${NBSP}${NNBSP}`, `${NBSP}\n`]) {
      const out = detail(`535 Mot${space}de${space}passe-qa2 refusée`, config);
      expect(out, JSON.stringify(space)).toBe("Error: 535 *** refusée");
    }
  });

  it("utilisateur encodé (%40) renvoyé décodé ou encodé : masqué", () => {
    const config = configFor("Mot%20de%20passe-qa2");
    expect(detail(`refus pour ${USER}`, config)).toBe("Error: refus pour ***");
    expect(detail(`refus pour ${encodeURIComponent(USER)}`, config)).toBe("Error: refus pour ***");
  });
});

// Copie de `safeEmailError` telle qu'avant le ticket (commit 0e6c52e) : toute
// suite d'espaces devient une espace ordinaire. Elle appelle le
// `redactSmtpSecrets` du jour (formes T144 comprises) : elle ne fige que la
// chaîne de `safeEmailError`, pas le masquage lui-même.
const SURROGATE_ESCAPES =
  /\\\\|\\u[dD][89abAB][0-9a-fA-F]{2}\\u[dD][c-fC-F][0-9a-fA-F]{2}|\\u[dD][89abAB][0-9a-fA-F]{2}|\\u[dD][c-fC-F][0-9a-fA-F]{2}/g;
function beforeTicketSafeEmailError(error: unknown, config: AlertEmailConfig): string {
  const mask = (text: string) => (config.enabled ? redactSmtpSecrets(text, config.smtpUrl) : text);
  const collapseSpaces = (text: string) => text.replace(/\s+/g, " ");
  const clean = (text: string) => mask(collapseSpaces(mask(text)));
  const removeEscapes = (text: string) =>
    text.replace(SURROGATE_ESCAPES, (match) => (match === "\\\\" || match.length === 12 ? match : ""));
  const removeHalves = (text: string) => removeEscapes(removeLoneSurrogates(text));
  const raw = namedErrorText(error);
  const kept = clean(raw);
  const withoutHalves = clean(removeHalves(raw));
  const harmless = collapseSpaces(removeHalves(kept)) === withoutHalves;
  return logRedactedText(harmless ? kept : withoutHalves, 500, mask);
}

describe("non-régression du masquage : cas témoins de T14zb et T14zc, même détail qu'avant le ticket", () => {
  const ZB = "Zb7-smtp-t14zb-Kq";
  const BS = "\\";
  const cases: [string, unknown, string][] = [
    ["T14zb : mot de passe tel quel", new Error(`auth ${ZB} pour ${USER}`), ZB],
    ["T14zb : ESC et bidi autour", new Error(`\u001b[31mauth ${ZB.slice(0, 5)}\ud800${ZB.slice(5)}\u202e refusée`), ZB],
    ["T14zb : barre oblique", new Error(`auth Zb\\7-smtp\\t14zb\u001b refusée`), "Zb\\7-smtp\\t14zb"],
    ["T14zb : \\u001b + suite", new Error("auth \u001b-Smtp9zb refusée"), "u001b-Smtp9zb"],
    ["T14zb : guillemet, JSON", bare({ msg: `auth Zb"7-smtp-quote pour ${USER}` }), 'Zb"7-smtp-quote'],
    ["T14zb : tabulation, JSON", bare({ msg: `auth Zb\t7-smtp-tab pour ${USER}` }), "Zb\t7-smtp-tab"],
    ["T14zb : ESC, JSON", bare({ msg: `auth Zb\u001b7-smtp-esc pour ${USER}` }), "Zb\u001b7-smtp-esc"],
    [
      "T14zb : derrière une longue suite d'ESC et de bidi",
      new Error(`${"\u001b\u202e".repeat(38)}${ZB} ${USER}${"z".repeat(100)}`),
      ZB,
    ],
    ["T14zb : à cheval sur la limite", new Error(`${"a".repeat(460)}\u001b\u001b\u001b${ZB.slice(0, 5)}\udc00${ZB.slice(5)}${"b".repeat(80)}`), ZB],
    ["T14zc : moitié dans le mot de passe, JSON", bare({ msg: "auth secretpass\ud800word42" }), "secretpassword42"],
    ["T14zc : moitié échappée tapée, JSON", bare({ msg: "auth secretpass\\ud800word42" }), "secretpassword42"],
    ["T14zc : emoji complet, JSON", bare({ msg: "auth secretpass\u{1F600}word42" }), "secretpassword42"],
    ["T14zc : barres obliques puis moitié", new Error(`auth secretpass${BS.repeat(3)}\ud800word42`), `secretpass${BS.repeat(3)}word42`],
    ["T14zc : moitiés inoffensives, JSON", bare({ msg: "a\ud800b \udc00 fin" }), "secretpassword42"],
    ["T14zc : deux champs", bare({ a: "x\udc00y", b: "auth secretpass\ud83dword42" }), "secretpassword42"],
    ["T14zc : JSON dans JSON", bare({ body: JSON.stringify({ pass: "secretpassword42" }) }), "secretpassword42"],
    ["T14zc : très long", bare({ msg: "auth secretpassword42 ".repeat(200) }), "secretpassword42"],
  ];

  it.each(cases)("%s : détail identique, secret masqué", (_name, error, password) => {
    const config = configFor(encodeURIComponent(password));
    const now = safeEmailError(error, config);
    expect(now).toBe(beforeTicketSafeEmailError(error, config));
    expect(now).not.toContain(password);
    expect(now).not.toContain(USER);
  });

  it.each(cases)("%s, espaces remplacées par des insécables : jamais moins masqué qu'avant", (_name, error, password) => {
    const config = configFor(encodeURIComponent(password));
    const withNbsp = (value: unknown): unknown => {
      if (value instanceof Error) return new Error(value.message.replace(/ /g, NBSP));
      return bare(Object.fromEntries(Object.entries(value as Record<string, string>).map(([k, v]) => [k, v.replace(/ /g, NNBSP)])));
    };
    const piege = withNbsp(error);
    const now = safeEmailError(piege, config);
    expect(now).toBe(beforeTicketSafeEmailError(piege, config));
    expect(now).not.toContain(password);
    expect(now).not.toMatch(/[\u00a0\u202f]/);
  });
});

describe("e-mail d'essai refusé, de bout en bout : secret masqué au journal, en base et sur /admin", () => {
  const password = "Clé secrète qa2-T102c1";
  const config = configFor(encodeURIComponent(password));
  const pieces = ["secrète", "qa2-T102c1", "Clé", Buffer.from(password).toString("base64"), encodeURIComponent(password)];
  let f: AuthFixture;
  let adminHeaders: Headers;

  beforeAll(async () => {
    f = await createAuthFixture();
    state.handle = f.handle;
    adminHeaders = await f.login("admin");
  });
  afterAll(() => f.close());
  beforeEach(async () => {
    state.headers = adminHeaders;
    await f.handle.db.delete(serviceState);
    await f.handle.db.delete(serviceHeartbeat);
    await f.handle.db.delete(auditLog);
    await f.handle.db.insert(serviceHeartbeat).values({ id: 1, lastRunAt: new Date(), lastSyncOkAt: new Date() });
  });

  async function adminSection(): Promise<string> {
    const Page = (await import("@/app/admin/page")).default;
    const all = renderToStaticMarkup((await Page({ searchParams: Promise.resolve({}) } as never)) as ReactElement);
    return /<section[^>]*data-testid="etat-service"[\s\S]*?<\/section>/.exec(all)![0];
  }

  it.each([
    ["insécable puis retour à la ligne", `Cl\u00e9${NBSP}\nsecr\u00e8te qa2-T102c1`],
    ["fines insécables", `Cl\u00e9${NNBSP}secr\u00e8te${NNBSP}qa2-T102c1`],
    ["insécable et fine insécable mêlées", `Cl\u00e9${NBSP}${NNBSP}secr\u00e8te${NBSP}qa2-T102c1`],
  ])("serveur qui renvoie le mot de passe avec %s", async (_name, echoed) => {
    const lines: string[] = [];
    const logger: Logger = {
      info: (m) => lines.push(m),
      warn: (m) => lines.push(m),
      error: (m) => lines.push(m),
    };
    const sent: string[] = [];
    const mailer: AlertMailer = {
      async send(mail) {
        sent.push(mail.subject);
        throw new Error(`535 5.7.8 auth ${USER} ${echoed} refusée${NBSP}; ${config.smtpUrl}`);
      },
    };
    const tester = createEmailTester({ config, mailer, appUrl: "https://ecrans.example.com/" });
    const deps = { db: f.handle.db, logger, now: () => new Date() };
    await tester.run(deps); // réglage enregistré : e-mails actifs
    expect((await (await import("@/app/admin/actions")).envoyerEmailEssai())).toEqual({ message: null });
    await tester.run(deps);
    expect(sent).toHaveLength(1);

    const row = (await f.handle.db.select().from(serviceState))[0]!;
    expect(row.emailTestStatus).toBe("failed");
    const expected = "Error: 535 5.7.8 auth *** *** refusée ; ***";
    expect(row.emailTestError).toBe(expected);
    expect(row.emailLastError).toBe(expected);
    expect(lines).toContain(`E-mail d'essai non envoyé (${expected}).`);

    const html = await adminSection();
    expect(html).toContain("L&#x27;e-mail d&#x27;essai n&#x27;est pas parti");
    expect(html).toContain("auth *** *** refusée");
    // `emailTestId` : UUID tiré au hasard, sans lien avec le secret, qui peut
    // contenir « 102c » (T144 QA tour 2) : hors de la recherche de morceaux.
    const { emailTestId, ...stored } = row;
    expect(emailTestId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
    for (const text of [JSON.stringify(stored), lines.join("\n"), html]) {
      for (const piece of pieces) expect(text).not.toContain(piece);
      expect(text).not.toContain(USER);
      expectNoPiece(text, "qa2-T102c1");
    }
  });
});
