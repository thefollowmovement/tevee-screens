// QA T144 : cas limites du masquage du mot de passe SMTP renvoyé avec d'autres
// espaces (`redactSmtpSecrets`, `safeEmailError`) et des caractères C1 retirés
// des e-mails d'alerte (`oneLine`).
// - secret en début / fin de texte, répété, collé à lui-même ;
// - secret qui se chevauche avec l'utilisateur ou l'adresse ;
// - secret fait presque que d'espaces, ou que d'espaces (jamais « toute espace masquée ») ;
// - parité des barres obliques : `\\\\n` (deux barres échappées puis « n »), `\\\n` ;
// - U+2028 dans un objet sans prototype ; `\u2028` déjà écrit (six caractères) ;
// - texte très long : temps borné ;
// - utilisateur SMTP avec espaces ; formes base64 / encodée toujours masquées ;
// - texte sans secret strictement identique (tirages au hasard) ;
// - liens d'invitation (T107a) ; coupe à 500 unités sans morceau de secret ;
// - parcours : e-mail d'essai refusé par un faux transport → base → page /admin ;
// - C1 (NEL, U+009B…) dans un e-mail d'alerte produit par le worker (écart Xibo).
// Faux transport, aucune connexion ; adresses example.com seulement.
import { eq } from "drizzle-orm";
import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { readAlertEmailConfig, redactSmtpSecrets, type AlertEmailConfig } from "@/server/alerts/email-config";
import { alertTypeLabel, JOB_FAILED_ALERT } from "@/server/alerts/types";
import { createAuthFixture, type AuthFixture } from "@/server/auth/auth-test-helpers";
import { alerts, auditLog, clients, jobs, serviceHeartbeat, serviceState } from "@/server/db/schema";
import { NBSP, NNBSP } from "@/test-utils/espaces";
import { openJobFailedAlert } from "./alerts";
import type { Logger } from "./deps";
import { createEmailTester } from "./email-test";
import { JOB_HANDLERS } from "./jobs/handlers";
import { runNextJob } from "./jobs/runner";
import { createAlertNotifier, safeEmailError, type AlertMail, type AlertMailer } from "./notify";
import { closeSharedDatabase, createBench, type Bench } from "./test-utils";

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
vi.mock("@/server/db/unsafe-system", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/server/db/unsafe-system")>();
  return {
    ...original,
    getSystemDatabase: (...args: Parameters<typeof original.getSystemDatabase>) =>
      (state.handle as ReturnType<typeof original.getSystemDatabase> | undefined) ?? original.getSystemDatabase(...args),
  };
});

const USER = "alertes-t144qa@example.com";
const BS = "\\";
const smtpUrlFor = (encodedPassword: string, user = USER) =>
  `smtps://${encodeURIComponent(user)}:${encodedPassword}@smtp.example.com:465`;
/** Réglage actif (type rétréci : `smtpUrl` lisible). */
const configFor = (encodedPassword: string, user = USER): Extract<AlertEmailConfig, { enabled: true }> => {
  const config = readAlertEmailConfig({
    ALERT_SMTP_URL: smtpUrlFor(encodedPassword, user),
    ALERT_EMAIL_TO: "equipe@example.com",
    ALERT_EMAIL_FROM: "tevee@example.com",
  });
  if (!config.enabled) throw new Error(config.reason);
  return config;
};
const detail = (message: string, config: AlertEmailConfig, extras: readonly string[] = []) =>
  safeEmailError(new Error(message), config, extras);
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

/** Générateur pseudo-aléatoire reproductible (mulberry32). */
function random(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// Mot de passe à espaces ordinaires : « Mot de passe-t144 ».
const PASSWORD = "Mot de passe-t144";
const main = configFor("Mot%20de%20passe-t144");

describe("secret en début ou en fin de texte, répété, collé à lui-même", () => {
  it.each([
    ["seul, insécables", `Mot${NBSP}de${NBSP}passe-t144`, "***"],
    ["seul, `\\n` écrit en JSON", `Mot${BS}nde passe-t144`, "***"],
    ["au début", `Mot\nde${NNBSP}passe-t144 refusée`, "*** refusée"],
    ["à la fin", `refusée : Mot\tde  passe-t144`, "refusée : ***"],
    ["à la fin, suivi d'espaces gardées", `refusée : Mot${BS}r${BS}nde passe-t144${BS}n `, `refusée : ***${BS}n `],
    ["répété, séparé", `Mot de${BS}npasse-t144 puis Mot${NBSP}de passe-t144 et Mot  de  passe-t144.`, "*** puis *** et ***."],
    ["répété, collé à lui-même", `Mot${BS}nde passe-t144Mot de${BS}tpasse-t144`, "***"],
    ["répété, séparé par une seule espace", `Mot de${NBSP}passe-t144 Mot${BS}n de passe-t144`, "*** ***"],
  ])("%s : masqué", (_name, text, expected) => {
    const out = redactSmtpSecrets(text, main.smtpUrl);
    expect(out).toBe(expected);
    expectNoPiece(out, PASSWORD);
  });

  it("objet sans prototype dont le message est le secret coupé : `{\"msg\":\"***\"}`", () => {
    for (const msg of ["Mot\nde passe-t144", `Mot${NBSP}\r\nde\tpasse-t144`, " Mot de  passe-t144 "]) {
      const out = safeEmailError(bare({ msg }), main);
      expect(out, JSON.stringify(msg)).toMatch(/^\{"msg":" ?\*\*\* ?"\}$/);
      expectNoPiece(out, PASSWORD);
    }
  });

  it("le masquage est idempotent : repasser le texte masqué ne change plus rien", () => {
    const once = redactSmtpSecrets(`a Mot${BS}nde passe-t144 b Mot de${NBSP}passe-t144`, main.smtpUrl);
    expect(redactSmtpSecrets(once, main.smtpUrl)).toBe(once);
  });
});

describe("secret qui se chevauche avec l'utilisateur ou l'adresse", () => {
  // La fin du mot de passe (« alertes ») est le début de l'utilisateur.
  const user = "alertes-t144chev@example.com";
  const config = configFor("cl%C3%A9%20t144%20alertes", user);
  const password = "clé t144 alertes";

  it("mot de passe aux espaces changées collé à l'utilisateur qui le prolonge : un seul `***`", () => {
    const out = detail(`auth cl\u00e9\nt144${NBSP}alertes-t144chev@example.com refusée`, config);
    expect(out).toBe("Error: auth *** refusée");
    expectNoPiece(out, password);
    expectNoPiece(out, user);
  });

  it("même chose dans un objet sans prototype (JSON, `\\n` écrit)", () => {
    const out = safeEmailError(bare({ msg: `auth cl\u00e9\nt144  alertes-t144chev@example.com` }), config);
    expect(out).toBe('{"msg":"auth ***"}');
    expectNoPiece(out, password);
  });

  it("adresse SMTP complète suivie du mot de passe coupé : deux masquages, rien entre", () => {
    const out = detail(`${config.smtpUrl} cl\u00e9${NNBSP}${NBSP}t144\talertes`, config);
    expect(out).toBe("Error: *** ***");
  });

  it("utilisateur dans le mot de passe : jamais de morceau du mot de passe autour", () => {
    const inner = configFor(`x%20${encodeURIComponent(USER)}%20y-t144`);
    const out = detail(`auth x\n${USER}${NBSP}${NBSP}y-t144 fin`, inner);
    expect(out).toBe("Error: auth *** fin");
    expect(out).not.toContain("y-t144");
  });
});

describe("secret fait presque que d'espaces", () => {
  it("« ␣␣x9␣␣ » : renvoyé avec d'autres espaces, masqué ; « x9 » sans espace autour gardé", () => {
    const url = smtpUrlFor("%20%20x9%20%20");
    expect(redactSmtpSecrets(`auth\nx9${BS}tfin`, url)).toBe(`auth\n***${BS}tfin`);
    expect(redactSmtpSecrets(`auth${NBSP}x9 fin`, url)).toBe(`auth${NBSP}*** fin`);
    expect(redactSmtpSecrets("auth x9fin et x9", url)).toBe("auth x9fin et x9");
    expect(detail("auth\t x9 \nfin", configFor("%20%20x9%20%20"))).not.toContain("x9");
  });

  it.each([
    ["quatre espaces", "%20%20%20%20"],
    ["tabulation, retour à la ligne, espace", "%09%0A%20"],
    ["insécables seules", "%C2%A0%C2%A0%C2%A0"],
  ])("mot de passe fait de %s : les espaces d'un texte ordinaire ne sont jamais toutes masquées", (_name, encoded) => {
    const url = smtpUrlFor(encoded);
    for (const text of ["Erreur 535 : a b", `a${BS}nb${BS}tc d`, `a${NBSP}b${NNBSP}c`, "a\nb"]) {
      expect(redactSmtpSecrets(text, url), JSON.stringify(text)).toBe(text);
    }
  });
});

describe("parité des barres obliques", () => {
  it("`\\\\\\\\n` (deux barres échappées puis « n ») : pas un retour à la ligne, texte inchangé", () => {
    const text = `{"msg":"auth Mot${BS.repeat(4)}nde passe-t144"}`;
    expect(redactSmtpSecrets(text, main.smtpUrl)).toBe(text);
    // Six barres puis « n » : toujours pas.
    const six = `{"msg":"auth Mot${BS.repeat(6)}nde passe-t144"}`;
    expect(redactSmtpSecrets(six, main.smtpUrl)).toBe(six);
  });

  it("`\\\\\\n` (barre échappée puis retour à la ligne) : la barre n'est pas une espace, texte inchangé", () => {
    const text = `{"msg":"auth Mot${BS.repeat(3)}nde passe-t144"}`;
    expect(redactSmtpSecrets(text, main.smtpUrl)).toBe(text);
  });

  it("secret à deux barres puis espace : `\\\\\\\\\\n` (deux barres échappées puis retour à la ligne) masqué, `\\\\\\\\\\\\n` non", () => {
    const url = smtpUrlFor("Ab%5C%5C%20cd-t144");
    expect(decodeURIComponent(new URL(url).password)).toBe(`Ab${BS}${BS} cd-t144`);
    // JSON de « Ab\\<retour>cd-t144 » : quatre barres (deux échappées) puis `\n`.
    const cut = JSON.stringify({ msg: `auth Ab${BS}${BS}\ncd-t144` });
    expect(cut).toBe(`{"msg":"auth Ab${BS.repeat(5)}ncd-t144"}`);
    expect(redactSmtpSecrets(cut, url)).toBe('{"msg":"auth ***"}');
    // Six barres puis « n » : trois barres échappées puis la lettre n, pas le secret.
    const notCut = `{"msg":"auth Ab${BS.repeat(6)}ncd-t144"}`;
    expect(redactSmtpSecrets(notCut, url)).toBe(notCut);
  });

  it("secret qui commence par « barre puis espace » : `\\\\n` (barre échappée puis « n ») ne le fait pas apparaître, `\\\\\\n` oui", () => {
    const url = smtpUrlFor("%5C%20cd-t144x");
    expect(decodeURIComponent(new URL(url).password)).toBe(`${BS} cd-t144x`);
    // Texte « foo\ncd-t144x » avec une vraie barre oblique : pas le secret.
    const literal = JSON.stringify({ msg: `foo${BS}ncd-t144x` });
    expect(literal).toBe(`{"msg":"foo${BS}${BS}ncd-t144x"}`);
    expect(redactSmtpSecrets(literal, url)).toBe(literal);
    // Texte « foo\<retour>cd-t144x » : le secret, retour à la ligne au lieu de l'espace.
    const cut = JSON.stringify({ msg: `foo${BS}\ncd-t144x` });
    expect(cut).toBe(`{"msg":"foo${BS.repeat(3)}ncd-t144x"}`);
    expect(redactSmtpSecrets(cut, url)).toBe('{"msg":"foo***"}');
  });

  it("barre seule devant une vraie espace (`\\ `) : pas confondue avec un échappement", () => {
    const text = `auth Mot${BS} de passe-t144`;
    expect(redactSmtpSecrets(text, main.smtpUrl)).toBe(text);
  });
});

describe("U+2028 et `\\u2028` écrit en JSON", () => {
  it("objet sans prototype, U+2028 au milieu du secret (JSON.stringify le garde tel quel) : masqué", () => {
    expect(JSON.stringify({ m: "a\u2028b" })).toBe('{"m":"a\u2028b"}');
    const out = safeEmailError(bare({ msg: "auth Mot\u2028de\u2029passe-t144 refusée" }), main);
    expect(out).toBe('{"msg":"auth *** refusée"}');
    expectNoPiece(out, PASSWORD);
  });

  it("U+2028 hors secret : une espace ordinaire, comme avant", () => {
    expect(detail("ligne\u2028suite", main)).toBe("Error: ligne suite");
    // Toute suite d'espaces, U+2028 compris, devient une espace ordinaire (T102c1 tour 2).
    expect(safeEmailError(bare({ msg: "ligne\u2028suite" }), main)).toBe('{"msg":"ligne suite"}');
  });

  it("`\\u2028` déjà écrit (six caractères) sans secret : texte strictement identique", () => {
    const text = `{"msg":"ligne${BS}u2028suite${BS}u00a0fin"}`;
    expect(redactSmtpSecrets(text, main.smtpUrl)).toBe(text);
  });
});

describe("texte très long : temps borné", () => {
  it("200 000 caractères d'espaces et de `\\n` écrits, secret coupé à la fin : masqué en moins de 10 s", () => {
    const filler = "a\n b\t".repeat(40_000);
    const started = performance.now();
    const out = safeEmailError(bare({ msg: `${filler}Mot\nde${NBSP}passe-t144` }), main);
    const direct = redactSmtpSecrets(JSON.stringify({ msg: `${filler}Mot\nde passe-t144` }), main.smtpUrl);
    const elapsed = performance.now() - started;
    expect(elapsed).toBeLessThan(10_000);
    expect(out.length).toBeLessThanOrEqual(500);
    expect(direct.endsWith('***"}')).toBe(true);
    expectNoPiece(direct.slice(-40), PASSWORD);
  }, 30_000);

  it("presque-secrets répétés (« Mot de passe-t14 » ×20 000) : temps borné, rien masqué à tort", () => {
    const text = "Mot de passe-t14\n".repeat(20_000);
    const started = performance.now();
    const out = redactSmtpSecrets(JSON.stringify(text), main.smtpUrl);
    expect(performance.now() - started).toBeLessThan(10_000);
    expect(out).toBe(JSON.stringify(text));
  }, 30_000);
});

describe("utilisateur SMTP avec espaces", () => {
  const user = `Jean${NBSP}Dupont t144`;
  const config = configFor("MotSansEspace-t144", user);

  it("utilisateur renvoyé avec d'autres espaces : masqué ; mot de passe sans espace masqué comme avant", () => {
    expect(decodeURIComponent(new URL(config.smtpUrl).username)).toBe(user);
    const out = detail("auth Jean Dupont\nt144 / MotSansEspace-t144 refusée", config);
    expect(out).toBe("Error: auth *** / *** refusée");
    expectNoPiece(out, "Jean Dupont t144");
    const json = safeEmailError(bare({ msg: "user Jean\n\nDupont  t144" }), config);
    expect(json).toBe('{"msg":"user ***"}');
  });

  it("base64 de l'utilisateur et du couple AUTH PLAIN : masqués, texte autour inchangé", () => {
    const b64User = Buffer.from(user).toString("base64");
    const plain = Buffer.from(`\u0000${user}\u0000MotSansEspace-t144`).toString("base64");
    expect(detail(`334 ${b64User}\nAUTH PLAIN ${plain}`, config)).toBe("Error: 334 *** AUTH PLAIN ***");
  });
});

describe("formes base64 et encodées : toujours masquées, au texte exact", () => {
  it.each([
    ["base64 du mot de passe", Buffer.from(PASSWORD).toString("base64")],
    ["base64 AUTH PLAIN", Buffer.from(`\u0000${USER}\u0000${PASSWORD}`).toString("base64")],
    ["base64 de l'utilisateur", Buffer.from(USER).toString("base64")],
    ["mot de passe encodé (%20)", "Mot%20de%20passe-t144"],
    ["utilisateur encodé", encodeURIComponent(USER)],
    ["adresse SMTP complète", main.smtpUrl],
  ])("%s", (_name, form) => {
    expect(redactSmtpSecrets(`avant ${form}\napres`, main.smtpUrl)).toBe("avant ***\napres");
    expect(detail(`avant ${form} apres`, main)).toBe("Error: avant *** apres");
    expect(safeEmailError(bare({ msg: `avant\n${form}\napres` }), main)).toBe(`{"msg":"avant${BS}${BS}n***${BS}${BS}napres"}`);
  });
});

describe("texte sans secret : strictement identique", () => {
  it.each([
    ["retours à la ligne écrits et vrais", `{"msg":"a${BS}nb${BS}r${BS}n${BS}tc"}\nsuite\r\n`],
    ["insécables et suites d'espaces", `Erreur${NBSP}: a${NBSP}${NBSP}b${NNBSP}\n c   d`],
    ["barres obliques en tous sens", `C:${BS}${BS}Xibo${BS}n${BS}${BS}${BS}n${BS}${BS}${BS}${BS}t fin${BS}`],
    ["morceaux du secret séparés", "Mot de passe-t14 / de passe-t144x / Mot  de  passe /  passe-t144"],
    ["emoji et moitiés écrites", `ok 😀 ${BS}ud83d${BS}ude00 ${BS}ud800 fin`],
  ])("%s", (_name, text) => {
    // « passe-t144 » seul, sans « Mot de » devant : pas le mot de passe.
    expect(redactSmtpSecrets(text, main.smtpUrl)).toBe(text);
  });

  it("2 000 textes tirés au hasard (espaces, `\\`, n, r, t, insécables) : rendus tels quels", () => {
    const next = random(144);
    const alphabet = ["a", "b", " ", "\n", "\t", BS, "n", "r", "t", NBSP, NNBSP, '"', "\u2028"];
    for (let i = 0; i < 2000; i++) {
      let text = "";
      const length = Math.floor(next() * 40);
      for (let k = 0; k < length; k++) text += alphabet[Math.floor(next() * alphabet.length)];
      expect(redactSmtpSecrets(text, main.smtpUrl), JSON.stringify(text)).toBe(text);
      const json = JSON.stringify(text);
      expect(redactSmtpSecrets(json, main.smtpUrl), json).toBe(json);
    }
  });

  it("2 000 textes au hasard avec le secret aux espaces changées glissé dedans : jamais de morceau", () => {
    const next = random(1440);
    const alphabet = ["a", "b", " ", "\n", "\t", BS, "n", "r", "t", NBSP, NNBSP];
    const runs = [" ", NBSP, NNBSP, "\t", "\n", "  ", `${NBSP}\n`, "\r\n", "\u2028"];
    const draw = (length: number) => {
      let text = "";
      for (let k = 0; k < length; k++) text += alphabet[Math.floor(next() * alphabet.length)];
      return text;
    };
    for (let i = 0; i < 2000; i++) {
      const run = () => runs[Math.floor(next() * runs.length)]!;
      const echoed = `Mot${run()}de${run()}passe-t144`;
      // « x » de part et d'autre : une barre oblique tirée au hasard ne touche jamais le secret.
      const raw = `${draw(Math.floor(next() * 20))}x${echoed}x${draw(Math.floor(next() * 20))}`;
      for (const out of [
        redactSmtpSecrets(raw, main.smtpUrl),
        redactSmtpSecrets(JSON.stringify(raw), main.smtpUrl),
        safeEmailError(new Error(raw), main),
        safeEmailError(bare({ msg: raw }), main),
      ]) {
        expect(out, JSON.stringify(raw)).toContain("x***x");
        expectNoPiece(out, PASSWORD);
      }
    }
  }, 60_000);
});

describe("liens d'invitation (T107a) et coupe à 500 unités", () => {
  const link = "https://ecrans.example.com/invitation/jeton-t144qa-abcdef0123";
  const token = "jeton-t144qa-abcdef0123";

  it("lien collé au mot de passe aux espaces changées : lien « … », secret `***`", () => {
    expect(detail(`refus ${link}Mot\nde${NBSP}passe-t144`, main, [link, token])).toBe("Error: refus …***");
    expect(safeEmailError(bare({ msg: `refus ${token}\nMot de\tpasse-t144` }), main, [link, token])).toBe(
      `{"msg":"refus …${BS}${BS}n***"}`,
    );
  });

  it("jeton seul, et texte sans secret : inchangé hormis le « … »", () => {
    expect(detail(`a${NBSP}: ${token} b\nc`, main, [link, token])).toBe("Error: a : … b c");
  });

  it("secret coupé placé de part et d'autre de la 500e unité : au plus 500 unités, aucun morceau", () => {
    for (let pad = 460; pad <= 520; pad++) {
      for (const make of [
        () => new Error(`${"x".repeat(pad)} Mot\nde${NBSP}passe-t144 fin`),
        () => bare({ msg: `${"x".repeat(pad)} Mot\nde${NNBSP}\tpasse-t144 fin` }),
        () => new Error(`${"é😀".repeat(Math.floor(pad / 3))}Mot  de passe-t144`),
      ]) {
        const out = safeEmailError(make(), main);
        expect(out.length).toBeLessThanOrEqual(500);
        expectNoPiece(out, PASSWORD);
      }
    }
  });

  it("lien d'invitation de part et d'autre de la 500e unité : aucun morceau du jeton", () => {
    for (let pad = 460; pad <= 520; pad++) {
      const out = detail(`${"x".repeat(pad)} ${link} Mot${NBSP}de passe-t144`, main, [link, token]);
      expect(out.length).toBeLessThanOrEqual(500);
      expectNoPiece(out, token, 6);
      expectNoPiece(out, PASSWORD);
    }
  });
});

describe("parcours : e-mail d'essai refusé par un faux transport → base → page /admin, sans le secret", () => {
  const password = `Clé  secrète${NBSP}t144-qa`;
  const config = configFor(encodeURIComponent(password));
  const pieces = ["secrète", "t144-qa", "Clé ", Buffer.from(password).toString("base64"), encodeURIComponent(password)];
  let f: AuthFixture;
  let adminHeaders: Headers;

  beforeAll(async () => {
    f = await createAuthFixture();
    state.handle = f.handle;
    adminHeaders = await f.login("admin");
  });
  afterAll(async () => {
    state.handle = undefined;
    await f.close();
  });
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
    ["(a)+(b) espaces ordinaires seules", () => new Error(`535 auth ${USER} Clé secrète t144-qa refusée`), "Error: 535 auth *** *** refusée"],
    ["(d) fine insécable suivie d'un retour à la ligne", () => new Error(`535 auth Clé${NNBSP}\nsecrète\tt144-qa`), "Error: 535 auth ***"],
    ["(c) objet sans prototype, `\\n` écrit en JSON", () => bare({ code: 535, msg: `auth Clé\n\nsecrète\nt144-qa refusée` }), '{"code":535,"msg":"auth *** refusée"}'],
    ["secret en tête, suivi de l'adresse", () => new Error(`Clé secrète${NBSP}${NBSP}t144-qa ${config.smtpUrl}`), "Error: *** ***"],
  ])("%s", async (_name, thrown, expected) => {
    const lines: string[] = [];
    const logger: Logger = { info: (m) => lines.push(m), warn: (m) => lines.push(m), error: (m) => lines.push(m) };
    let attempts = 0;
    const mailer: AlertMailer = {
      async send() {
        attempts++;
        throw thrown();
      },
    };
    const tester = createEmailTester({ config, mailer, appUrl: "https://ecrans.example.com/" });
    const deps = { db: f.handle.db, logger, now: () => new Date() };
    await tester.run(deps);
    expect(await (await import("@/app/admin/actions")).envoyerEmailEssai()).toEqual({ message: null });
    await tester.run(deps);
    expect(attempts).toBe(1);

    const row = (await f.handle.db.select().from(serviceState))[0]!;
    expect(row.emailTestStatus).toBe("failed");
    expect(row.emailTestError).toBe(expected);
    expect(lines).toContain(`E-mail d'essai non envoyé (${expected}).`);

    const html = await adminSection();
    expect(html).toContain("L&#x27;e-mail d&#x27;essai n&#x27;est pas parti");
    expect(html).toContain("***");
    // `emailTestId` est un UUID tiré au hasard, sans lien avec le secret : il
    // peut contenir « 144- » (vu une fois sur 30 : « …-b144-… »). Hors de la
    // recherche de morceaux, mais vérifié comme UUID.
    const { emailTestId, ...stored } = row;
    expect(emailTestId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
    for (const text of [JSON.stringify(stored), lines.join("\n"), html]) {
      for (const piece of pieces) expect(text).not.toContain(piece);
      expect(text).not.toContain(USER);
      expectNoPiece(text, "secrète t144-qa");
      expectNoPiece(text, "secrète\u00a0t144-qa");
    }
  });
});

describe("C1 dans un e-mail d'alerte produit par le worker (tâche en échec, faux transport)", () => {
  let b: Bench;
  let sent: AlertMail[] = [];
  beforeEach(async () => {
    b = await createBench({ jobRetryBaseMs: 0 });
    sent = [];
  }, 60_000);
  afterEach(async () => {
    await b?.close();
  }, 60_000);
  afterAll(closeSharedDatabase);

  const config = readAlertEmailConfig({
    ALERT_SMTP_URL: "smtp://127.0.0.1:2525",
    ALERT_EMAIL_TO: "equipe@example.com",
    ALERT_EMAIL_FROM: "tevee@example.com",
  });
  const notifier = () =>
    createAlertNotifier({ config, mailer: { send: async (mail: AlertMail) => void sent.push(mail) }, appUrl: "http://localhost:3000/" });
  const C1_NAME = `Chez\u0085Lou${NBSP}!\u009b2J\u0080\u009f fin`;
  const FLAT_NAME = `Chez Lou${NBSP}! 2J fin`;

  it("tâche jouée par le worker en échec, nom du client avec NEL, U+009B, U+0080, U+009F : une espace dans l'objet et le corps", async () => {
    await b.handle.db.update(clients).set({ name: C1_NAME }).where(eq(clients.id, b.ids.A));
    await b.handle.db.insert(jobs).values({ clientId: b.ids.A, type: "upload_media", status: "pending", payload: {} });
    expect(await runNextJob(b.deps, JOB_HANDLERS)).toBe(true);
    const [alert, ...others] = await b.handle.db.select().from(alerts);
    expect(others).toEqual([]);
    expect(alert!.type).toBe(JOB_FAILED_ALERT);
    expect(await notifier().run(b.deps)).toEqual({ sent: 1 });
    expect(sent).toHaveLength(1);
    expect(sent[0]!.subject).toBe(`[Tevee Screens] ${alertTypeLabel(JOB_FAILED_ALERT)} — ${FLAT_NAME}`);
    expect(sent[0]!.text).toContain(`• ${alertTypeLabel(JOB_FAILED_ALERT)} — ${FLAT_NAME}\n`);
    for (const text of [sent[0]!.subject, sent[0]!.text]) expect(text).not.toMatch(/[\u0080-\u009f]/);
    // En base, le nom du client n'est pas réécrit : seul l'e-mail est aplati.
    expect((await b.handle.db.select().from(clients).where(eq(clients.id, b.ids.A)))[0]!.name).toBe(C1_NAME);
  }, 60_000);

  it("détail d'erreur interne avec NEL et U+009B (`openJobFailedAlert`) : une espace dans le corps, suites resserrées", async () => {
    const job = { id: "tache-c1-t144", type: "publish" as const, clientId: b.ids.A, payload: {} };
    await openJobFailedAlert(b.deps, job, "Erreur\u0085\u0085ligne 2\u009b[2J \u0085 fin", { internal: true });
    expect(await notifier().run(b.deps)).toEqual({ sent: 1 });
    const mail = sent[0]!;
    expect(mail.text).not.toMatch(/[\u0080-\u009f]/);
    expect(mail.subject).not.toMatch(/[\u0080-\u009f]/);
    expect(mail.text).toContain("Erreur ligne 2 [2J fin");
    expect(mail.text).not.toContain("  [2J");
  }, 60_000);

  it("témoin : caractères juste hors de la plage C1 (U+007E, U+00A0 seule, U+00A1) gardés", async () => {
    await b.handle.db.update(clients).set({ name: `Lou~${NBSP}!\u00a1fin` }).where(eq(clients.id, b.ids.A));
    await openJobFailedAlert(b.deps, { id: "tache-temoin-t144", type: "publish" as const, clientId: b.ids.A, payload: {} }, "x", {
      internal: true,
    });
    expect(await notifier().run(b.deps)).toEqual({ sent: 1 });
    expect(sent[0]!.subject).toBe(`[Tevee Screens] ${alertTypeLabel(JOB_FAILED_ALERT)} — Lou~${NBSP}!\u00a1fin`);
  }, 60_000);
});
