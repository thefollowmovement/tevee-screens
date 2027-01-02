// QA T14zc tour 2 : `redactSmtpSecrets`, fusion des occurrences d'une même
// forme en une seule plage prolongée (mémoire bornée). Vérifié contre deux
// oracles écrits indépendamment du code : (1) caractère par caractère (chaque
// caractère couvert par une occurrence d'une forme est masqué, chaque suite
// masquée devient `***`) ; (2) l'algorithme du tour 1 (une plage par
// occurrence, puis union). Alphabets de 2 ou 3 lettres, mots de passe qui se
// chevauchent eux-mêmes (`aba`, `abab`, `aaa`), utilisateur et mot de passe
// qui se chevauchent entre eux, occurrences qui se touchent, formes JSON et
// base64 entrelacées, textes de plusieurs Mo d'un seul caractère. Adresses
// example.com uniquement ; caractères spéciaux en échappements.
import { describe, expect, it } from "vitest";
import { redactSmtpSecrets } from "./email-config";

const smtpUrl = (user: string, password: string) =>
  `smtps://${encodeURIComponent(user)}:${encodeURIComponent(password)}@smtp.example.com:465`;
const json = (text: string) => JSON.stringify(text).slice(1, -1);
const b64 = (text: string) => Buffer.from(text).toString("base64");

/** Formes attendues (spécification T14n/T14zb/T14zc/T73), écrites indépendamment du code. */
function expectedForms(user: string, password: string): string[] {
  const url = smtpUrl(user, password);
  const base = new Set<string>([url, user, password, encodeURIComponent(user), encodeURIComponent(password)]);
  const all = new Set<string>(base);
  for (const s of base) {
    let cur = s;
    for (let i = 0; i < 3; i++) {
      cur = json(cur);
      all.add(cur);
    }
  }
  // T73 : l'utilisateur seul en base64, sauf s'il fait moins de 3 caractères.
  if (user.length >= 3) all.add(b64(user));
  if (password) {
    all.add(b64(`\u0000${user}\u0000${password}`));
    all.add(b64(password));
  }
  return [...all].filter((s) => s.length >= 3);
}

/** Oracle 1 : caractère par caractère. */
function oracleChars(text: string, forms: string[]): string {
  const covered = new Uint8Array(text.length);
  for (const f of forms) {
    for (let i = 0; i + f.length <= text.length; i++) {
      if (text.startsWith(f, i)) covered.fill(1, i, i + f.length);
    }
  }
  let out = "";
  for (let i = 0; i < text.length; i++) {
    if (!covered[i]) out += text[i];
    else if (i === 0 || !covered[i - 1]) out += "***";
  }
  return out;
}

/** Oracle 2 : algorithme du tour 1 (une plage par occurrence, toutes positions de départ, puis union). */
function oracleTour1(text: string, forms: string[]): string {
  const ranges: [number, number][] = [];
  for (const form of forms) {
    for (let at = text.indexOf(form); at !== -1; at = text.indexOf(form, at + 1)) ranges.push([at, at + form.length]);
  }
  if (ranges.length === 0) return text;
  ranges.sort((a, b) => a[0] - b[0]);
  let out = "";
  let cursor = 0;
  let [start, end] = ranges[0]!;
  for (const [from, to] of ranges.slice(1)) {
    if (from <= end) {
      end = Math.max(end, to);
      continue;
    }
    out += `${text.slice(cursor, start)}***`;
    cursor = end;
    [start, end] = [from, to];
  }
  return `${out}${text.slice(cursor, start)}***${text.slice(end)}`;
}

/** Générateur reproductible (mulberry32). */
function rng(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function randomText(rand: () => number, alphabet: string[], length: number): string {
  let s = "";
  for (let i = 0; i < length; i++) s += alphabet[Math.floor(rand() * alphabet.length)];
  return s;
}

function check(text: string, user: string, password: string) {
  const forms = expectedForms(user, password);
  const out = redactSmtpSecrets(text, smtpUrl(user, password));
  const label = JSON.stringify({ text, user, password });
  expect(out, label).toBe(oracleChars(text, forms));
  expect(out, label).toBe(oracleTour1(text, forms));
  // Idempotence : masquer le texte masqué ne change plus rien (aucune forme ne contient « *** »).
  expect(redactSmtpSecrets(out, smtpUrl(user, password)), label).toBe(out);
  return out;
}

describe("QA T14zc tour 2 — oracle sur des alphabets très petits", () => {
  // Couples (utilisateur, mot de passe) : auto-chevauchants, chevauchants entre eux, trop courts.
  const COUPLES: [string, string][] = [
    ["bab", "aba"],
    ["abab", "baba"],
    ["aaa", "aaaa"],
    ["ab", "aba"],
    ["aba", "aa"],
    ["abb", "bba"],
    ["abc", "cab"],
    ["aab", "aba"],
    ["abcab", "bcabc"],
    ["a", "abab"],
  ];

  it("alphabet {a, b} : 300 textes par couple, résultat identique aux deux oracles", () => {
    const rand = rng(20261209);
    for (const [user, password] of COUPLES) {
      for (let n = 0; n < 300; n++) {
        check(randomText(rand, ["a", "b"], 1 + Math.floor(rand() * 40)), user, password);
      }
    }
  });

  it("alphabet {a, b, c} : 300 textes par couple, résultat identique aux deux oracles", () => {
    const rand = rng(14);
    for (const [user, password] of COUPLES) {
      for (let n = 0; n < 300; n++) {
        check(randomText(rand, ["a", "b", "c"], 1 + Math.floor(rand() * 40)), user, password);
      }
    }
  });

  it("textes exhaustifs sur {a, b} jusqu'à 12 lettres, mot de passe `aba` et utilisateur `bab`", () => {
    for (let len = 1; len <= 12; len++) {
      for (let mask = 0; mask < 1 << len; mask++) {
        let text = "";
        for (let i = 0; i < len; i++) text += mask & (1 << i) ? "b" : "a";
        check(text, "bab", "aba");
      }
    }
  });

  it("mot de passe auto-chevauchant : chaîne de chevauchements → un seul `***`", () => {
    expect(check("ababa", "zoe", "aba")).toBe("***");
    expect(check("xabababax", "zoe", "aba")).toBe("x***x");
    expect(check("aaaaaaa", "zoe", "aaa")).toBe("***");
    expect(check("abababab", "zoe", "abab")).toBe("***");
    // Occurrence partielle en fin : le « ab » restant n'est pas une occurrence.
    expect(check("ababab", "zoe", "abab")).toBe("***");
    expect(check("abaab", "zoe", "aba")).toBe("***ab");
  });

  it("occurrences qui se touchent sans se chevaucher : un seul `***` ; séparées d'un caractère : deux", () => {
    expect(check("abcabc", "zoe", "abc")).toBe("***");
    expect(check("abcabcabc", "zoe", "abc")).toBe("***");
    expect(check("abcxabc", "zoe", "abc")).toBe("***x***");
    // Deux formes différentes qui se touchent (utilisateur puis mot de passe).
    expect(check("[zoexyz]", "zoe", "xyz")).toBe("[***]");
    expect(check("[zoe-xyz]", "zoe", "xyz")).toBe("[***-***]");
  });

  it("utilisateur et mot de passe qui se chevauchent entre eux : union masquée", () => {
    expect(check("babab", "bab", "aba")).toBe("***");
    expect(check("xbabax", "bab", "aba")).toBe("x***x");
    // Le mot de passe commence dans l'utilisateur, une seconde occurrence de l'utilisateur prolonge.
    expect(check("cabcab", "abc", "cab")).toBe("***");
    expect(check("abcabcab", "abcab", "bcabc")).toBe("***");
  });

  it("plage d'une forme qui se prolonge PAR-DESSUS une autre forme commencée avant", () => {
    // « aba » (mot de passe) en 1, 3, 5 ; « xab » (utilisateur) en 0 : union [0, 8).
    expect(check("xabababa.", "xab", "aba")).toBe("***.");
    // Forme longue au milieu d'une chaîne d'une forme courte.
    expect(check("aaaaXYZWaaaa", "XYZW", "aaa")).toBe("***");
    expect(check("aaa.XYZW.aaa", "XYZW", "aaa")).toBe("***.***.***");
  });
});

describe("QA T14zc tour 2 — formes JSON et base64 entrelacées", () => {
  const COUPLES: [string, string][] = [
    ['a"b', 'b"a'],
    ['a\\a', 'a"a'],
    ['"a"', 'a"a"'],
    ["a\\\"", "\\\"a"],
    ["YWJh", "aba"],
  ];

  it("textes faits de morceaux de formes (brutes, JSON, base64) : identique aux deux oracles", () => {
    const rand = rng(912);
    for (const [user, password] of COUPLES) {
      const forms = expectedForms(user, password);
      const pieces = [...forms, ...forms.map((f) => f.slice(1)), ...forms.map((f) => f.slice(0, -1)), "a", "b", '"', "\\", "x"];
      for (let n = 0; n < 400; n++) {
        let text = "";
        const count = 1 + Math.floor(rand() * 8);
        for (let k = 0; k < count; k++) text += pieces[Math.floor(rand() * pieces.length)];
        check(text, user, password);
      }
    }
  });

  it("forme JSON de niveau 2 collée au base64 du mot de passe, puis à la forme brute : un seul `***`", () => {
    const password = 'a"b';
    const level2 = json(json(password));
    const out = check(`[${level2}${b64(password)}${password}]`, "zoe", password);
    expect(out).toBe("[***]");
  });

  it("utilisateur à cheval sur la forme JSON du mot de passe et sur son base64 : un seul `***`", () => {
    const password = 'a"b';
    expect(b64(password)).toBe("YSJi");
    // `a\"b` (JSON) puis `YSJi` (base64) ; l'utilisateur `bYSJ` chevauche les deux.
    const out = check(`<${json(password)}YSJi>`, "bYSJ", password);
    expect(out).toBe("<***>");
    // Sans l'utilisateur, les deux formes se touchent : un seul `***` aussi.
    expect(check(`<${json(password)}YSJi>`, "zoe", password)).toBe("<***>");
  });
});

describe("QA T14zc tour 2 — textes de plusieurs Mo", () => {
  const URL_AAA = smtpUrl("zoe", "aaa");

  it("4 Mo d'un seul caractère, mot de passe « aaa » : `***`, < 2 s", () => {
    const text = "a".repeat(4 * 1024 * 1024);
    const t0 = performance.now();
    const out = redactSmtpSecrets(text, URL_AAA);
    const elapsed = performance.now() - t0;
    expect(out).toBe("***");
    expect(elapsed).toBeLessThan(2000);
  });

  it("4 Mo d'un seul caractère, mot de passe qui n'y est pas (« aab ») : rendu à l'identique, < 2 s", () => {
    const text = "a".repeat(4 * 1024 * 1024);
    const t0 = performance.now();
    const out = redactSmtpSecrets(text, smtpUrl("zoe", "aab"));
    const elapsed = performance.now() - t0;
    expect(out).toBe(text);
    expect(elapsed).toBeLessThan(2000);
  });

  it("4 Mo d'un seul caractère, utilisateur « aaaa » ET mot de passe « aaa » : `***`, < 2 s", () => {
    const text = "a".repeat(4 * 1024 * 1024);
    const t0 = performance.now();
    const out = redactSmtpSecrets(text, smtpUrl("aaaa", "aaa"));
    expect(out).toBe("***");
    expect(performance.now() - t0).toBeLessThan(2000);
  });

  it("4 Mo de « ab » répété, mot de passe auto-chevauchant « abab » : `***`, < 2 s", () => {
    const text = "ab".repeat(2 * 1024 * 1024);
    const t0 = performance.now();
    const out = redactSmtpSecrets(text, smtpUrl("zoe", "abab"));
    expect(out).toBe("***");
    expect(performance.now() - t0).toBeLessThan(2000);
  });

  it("4 Mo d'un seul caractère, mot de passe de 60 « a » : `***`, < 2 s", () => {
    const text = "a".repeat(4 * 1024 * 1024);
    const t0 = performance.now();
    const out = redactSmtpSecrets(text, smtpUrl("zoe", "a".repeat(60)));
    expect(out).toBe("***");
    expect(performance.now() - t0).toBeLessThan(2000);
  });

  it("8 Mo d'un seul caractère : pas d'explosion mémoire (tas < +150 Mo pendant l'appel)", () => {
    const text = "a".repeat(8 * 1024 * 1024);
    const before = process.memoryUsage().heapUsed;
    let peak = before;
    const t0 = performance.now();
    const out = redactSmtpSecrets(text, URL_AAA);
    peak = Math.max(peak, process.memoryUsage().heapUsed);
    expect(out).toBe("***");
    expect(performance.now() - t0).toBeLessThan(2000);
    // Une plage par occurrence (tour 1) coûterait ~8 millions de tableaux, plusieurs centaines de Mo.
    expect(peak - before).toBeLessThan(150 * 1024 * 1024);
  });

  it("4 Mo de « aaax » répété (un million d'occurrences disjointes) : masquées une à une, < 2 s", () => {
    const text = "aaax".repeat(1024 * 1024);
    const t0 = performance.now();
    const out = redactSmtpSecrets(text, URL_AAA);
    expect(out).toBe("***x".repeat(1024 * 1024));
    expect(performance.now() - t0).toBeLessThan(2000);
  });
});
