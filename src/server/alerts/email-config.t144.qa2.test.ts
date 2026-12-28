// QA T144 tour 2 : nouvelle vue de recherche de `redactSmtpSecrets` (une
// passe, expression globale partagée, table des suites lue par dichotomie,
// vue construite seulement pour une forme à espace). La sortie doit être celle
// du tour 1 : l'algorithme du tour 1 (commit 5f6a3706) est recopié ci-dessous
// tel quel comme oracle et comparé sur des textes tirés au hasard (graine
// fixe). Plus : suite en tout début / toute fin de texte, `\\` juste avant une
// suite, exception au milieu de la lecture puis nouvel appel correct, textes
// de plusieurs Mo sous 2 s. Adresses example.com uniquement ; caractères
// spéciaux en échappements.
import { describe, expect, it } from "vitest";
import { NBSP, NNBSP } from "@/test-utils/espaces";
import { redactSmtpSecrets } from "./email-config";

const BS = "\\";
const smtpUrl = (user: string, password: string) =>
  `smtps://${encodeURIComponent(user)}:${encodeURIComponent(password)}@smtp.example.com:465`;

// ---------------------------------------------------------------------------
// Oracle : `redactSmtpSecrets` du tour 1 (5f6a3706), recopié sans changement
// hormis les noms.
// ---------------------------------------------------------------------------
const T1_JSON_LEVELS = 3;
function t1JsonForms(secret: string): string[] {
  const forms: string[] = [];
  let current = secret;
  for (let level = 0; level < T1_JSON_LEVELS; level++) {
    const next = JSON.stringify(current).slice(1, -1);
    if (next === current) break;
    forms.push(next);
    current = next;
  }
  return forms;
}
const T1_MIN = 3;
function t1Forms(url: string): string[] {
  const secrets = new Set<string>();
  secrets.add(url);
  try {
    const parsed = new URL(url);
    for (const value of [parsed.username, parsed.password]) {
      if (!value) continue;
      secrets.add(value);
      try {
        secrets.add(decodeURIComponent(value));
      } catch {
        // valeur mal encodée
      }
    }
  } catch {
    // adresse illisible
  }
  for (const secret of [...secrets]) for (const form of t1JsonForms(secret)) secrets.add(form);
  try {
    const parsed = new URL(url);
    const user = decodeURIComponent(parsed.username);
    if (user.length >= T1_MIN) secrets.add(Buffer.from(user).toString("base64"));
    if (parsed.password) {
      const password = decodeURIComponent(parsed.password);
      secrets.add(Buffer.from(`\u0000${user}\u0000${password}`).toString("base64"));
      secrets.add(Buffer.from(password).toString("base64"));
    }
  } catch {
    // rien de plus
  }
  return [...secrets].filter((s) => s.length >= T1_MIN);
}
const T1_PIECES = /(\\\\)|((?:\s|\\[nrt])+)|[^]/g;
function t1View(text: string): { view: string; from: number[]; to: number[] } {
  let view = "";
  const from: number[] = [];
  const to: number[] = [];
  for (const match of text.matchAll(T1_PIECES)) {
    const at = match.index;
    if (match[2] !== undefined) {
      view += " ";
      from.push(at);
      to.push(at + match[0].length);
      continue;
    }
    for (let k = 0; k < match[0].length; k++) {
      view += match[0][k];
      from.push(at + k);
      to.push(at + k + 1);
    }
  }
  return { view, from, to };
}
function t1Push(ranges: [number, number][], haystack: string, form: string, toRange: (at: number) => [number, number]) {
  let last: [number, number] | undefined;
  for (let at = haystack.indexOf(form); at !== -1; at = haystack.indexOf(form, at + 1)) {
    const [start, end] = toRange(at);
    if (last !== undefined && start <= last[1]) last[1] = end;
    else ranges.push((last = [start, end]));
  }
}
function tour1Redact(text: string, url: string): string {
  const ranges: [number, number][] = [];
  const forms = t1Forms(url);
  for (const form of forms) t1Push(ranges, text, form, (at) => [at, at + form.length]);
  const { view, from, to } = t1View(text);
  const viewForms = new Set(forms.map((form) => t1View(form).view));
  for (const form of viewForms) {
    if (form.length < T1_MIN) continue;
    const lead = form.startsWith(" ") ? 1 : 0;
    const trail = form.endsWith(" ") ? 1 : 0;
    t1Push(ranges, view, form, (at) => [from[at + lead]!, to[at + form.length - 1 - trail]!]);
  }
  if (ranges.length === 0) return text;
  ranges.sort((a, b) => a[0] - b[0]);
  let out = "";
  let cursor = 0;
  let [start, end] = ranges[0]!;
  for (const [rangeFrom, rangeTo] of ranges.slice(1)) {
    if (rangeFrom <= end) {
      end = Math.max(end, rangeTo);
      continue;
    }
    out += `${text.slice(cursor, start)}***`;
    cursor = end;
    [start, end] = [rangeFrom, rangeTo];
  }
  return `${out}${text.slice(cursor, start)}***${text.slice(end)}`;
}
// ---------------------------------------------------------------------------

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
const pick = <T>(rnd: () => number, items: readonly T[]): T => items[Math.floor(rnd() * items.length)]!;

/** Suites d'espaces de remplacement (vraies et écrites en JSON). */
const RUNS = [" ", "  ", NBSP, NNBSP, "\n", "\t", "\r\n", "\u2028", `${BS}n`, `${BS}r${BS}n`, `${BS}t `, `${NNBSP}\n`, ` ${BS}n${NBSP}`];
/** `s` avec chaque suite d'espaces (et d'échappements `\n`, `\r`, `\t`) remplacée au hasard. */
const vary = (rnd: () => number, s: string) => s.replace(/(?:\s|\\[nrt])+/g, () => pick(rnd, RUNS));

const CONFIGS: { name: string; user: string; password: string }[] = [
  { name: "espaces ordinaires", user: "alertes-t144qa2@example.com", password: "Mot de passe-t144" },
  { name: "espaces de bord", user: "alertes-t144qa2@example.com", password: "  x9 y8  " },
  { name: "barre puis espace", user: "alertes-t144qa2@example.com", password: `a${BS} b${BS}${BS} c` },
  { name: "`\\n` écrit dans le mot de passe", user: "alertes-t144qa2@example.com", password: `ab${BS}ncd ef` },
  { name: "insécables, tabulation", user: "alertes-t144qa2@example.com", password: `Clé${NBSP}${NBSP}secrète\tqa` },
  { name: "guillemet et espace", user: "alertes-t144qa2@example.com", password: `q"uo te 1` },
  { name: "sans espace (vue jamais construite)", user: "alertes-t144qa2@example.com", password: "sansespace-t144" },
  { name: "utilisateur à espaces", user: "équipe alertes t144", password: "pw-t144-qa2" },
];

function randomText(rnd: () => number, password: string, user: string): string {
  const words = [...password.split(/\s+/), ...user.split(/\s+/)].filter((w) => w.length > 0);
  const tokens = [
    ...RUNS,
    BS,
    `${BS}${BS}`,
    `${BS}${BS}n`,
    "n",
    "t",
    "x",
    "é",
    '"',
    "535 auth",
    ...words,
    ...words.map((w) => JSON.stringify(w).slice(1, -1)),
  ];
  let text = "";
  const length = 1 + Math.floor(rnd() * 14);
  for (let i = 0; i < length; i++) {
    const r = rnd();
    if (r < 0.12) text += vary(rnd, password);
    else if (r < 0.17) text += vary(rnd, JSON.stringify(password).slice(1, -1));
    else if (r < 0.2) text += vary(rnd, user);
    else text += pick(rnd, tokens);
  }
  return text;
}

describe("tour 2 identique au tour 1 (oracle recopié de 5f6a3706)", () => {
  it.each(CONFIGS.map((c, i) => [c.name, c, i] as const))("%s : 1 500 textes tirés au hasard, même sortie", (_name, config, i) => {
    const url = smtpUrl(config.user, config.password);
    const rnd = random(0x7144 + i);
    let masked = 0;
    for (let n = 0; n < 1500; n++) {
      const text = randomText(rnd, config.password, config.user);
      const expected = tour1Redact(text, url);
      if (expected !== text) masked++;
      expect(redactSmtpSecrets(text, url), JSON.stringify(text)).toBe(expected);
    }
    // Le tirage fait bien apparaître le secret (sinon le test ne vérifierait rien).
    expect(masked).toBeGreaterThan(150);
  });

  it("textes faits seulement de suites, de `\\` et de lettres du secret : même sortie", () => {
    const url = smtpUrl("u-t144qa2@example.com", "a b");
    const rnd = random(0x1442);
    const tokens = ["a", "b", " ", NBSP, `${BS}n`, `${BS}t`, BS, `${BS}${BS}`, "n"];
    for (let n = 0; n < 4000; n++) {
      let text = "";
      for (let k = Math.floor(rnd() * 16); k > 0; k--) text += pick(rnd, tokens);
      expect(redactSmtpSecrets(text, url), JSON.stringify(text)).toBe(tour1Redact(text, url));
    }
  });
});

describe("bornes de la table des suites", () => {
  const url = smtpUrl("alertes-t144qa2@example.com", "Mot de passe-t144");
  it.each([
    ["texte vide", "", ""],
    ["texte fait d'une seule suite", `${BS}n ${NBSP}`, `${BS}n ${NBSP}`],
    ["suite en tout début de texte, puis le secret", `${BS}n Mot${NBSP}de${BS}npasse-t144`, `${BS}n ***`],
    ["secret en tout début, suite dès le 4e caractère", `Mot${BS}r${BS}nde passe-t144 refusé`, "*** refusé"],
    ["secret en toute fin de texte", `refusé : Mot de${BS}tpasse-t144`, "refusé : ***"],
    ["secret puis suite en toute fin de texte", `refusé : Mot\nde passe-t144${BS}n`, `refusé : ***${BS}n`],
    ["secret puis une seule espace en fin", `Mot${NNBSP}de passe-t144 `, "*** "],
    ["secret coupé, suite seule à la toute fin (secret incomplet)", `refusé : Mot de${BS}n`, `refusé : Mot de${BS}n`],
    ["deux secrets séparés par une seule suite : suite gardée", `Mot de passe-t144${BS}nMot de${NBSP}passe-t144`, `***${BS}n***`],
    ["mille suites avant le secret", `${"x ".repeat(1000)}Mot${BS}nde passe-t144 fin`, `${"x ".repeat(1000)}*** fin`],
  ])("%s", (_name, text, expected) => {
    expect(redactSmtpSecrets(text, url)).toBe(expected);
    expect(tour1Redact(text, url)).toBe(expected);
  });

  it("secret qui commence et finit par une espace, texte qui commence et finit par une suite", () => {
    const edgeUrl = smtpUrl("alertes-t144qa2@example.com", " x9 y8 ");
    for (const [text, expected] of [
      [`${BS}nx9${NBSP}y8${BS}n`, `${BS}n***${BS}n`],
      [` x9${BS}ty8\n`, " ***\n"],
      [`x9 y8`, "x9 y8"], // sans les espaces de bord : pas le secret
    ] as const) {
      expect(redactSmtpSecrets(text, edgeUrl), JSON.stringify(text)).toBe(expected);
      expect(tour1Redact(text, edgeUrl)).toBe(expected);
    }
  });
});

describe("`\\\\` (barre oblique échappée) juste avant une suite", () => {
  const url = smtpUrl("alertes-t144qa2@example.com", "ab cd-t144");
  it.each([
    ["`\\\\` puis espace au milieu : pas le secret", `ab${BS}${BS} cd-t144`, `ab${BS}${BS} cd-t144`],
    ["`\\\\` puis `\\n` au milieu : pas le secret", `ab${BS}${BS}${BS}ncd-t144`, `ab${BS}${BS}${BS}ncd-t144`],
    ["`\\\\` puis « n » : jamais un retour à la ligne", `ab${BS}${BS}ncd-t144`, `ab${BS}${BS}ncd-t144`],
    ["`\\\\` juste avant le secret coupé : masqué, `\\\\` gardé", `x${BS}${BS}ab${BS}ncd-t144`, `x${BS}${BS}***`],
    ["`\\\\` puis suite juste avant le secret : suite gardée", `${BS}${BS}${BS}n ab${NBSP}cd-t144`, `${BS}${BS}${BS}n ***`],
    ["`\\\\` collé après le secret", `ab\tcd-t144${BS}${BS}n`, `***${BS}${BS}n`],
  ])("%s", (_name, text, expected) => {
    expect(redactSmtpSecrets(text, url)).toBe(expected);
    expect(tour1Redact(text, url)).toBe(expected);
  });

  it("mot de passe « barre puis espace » renvoyé en JSON avec `\\n` : masqué (`\\\\` puis `\\n`)", () => {
    const slashUrl = smtpUrl("alertes-t144qa2@example.com", `a${BS} b-t144`);
    // Forme JSON du secret : `a\\ b-t144` ; renvoyée avec `\n` au lieu de l'espace.
    const text = `refusé a${BS}${BS}${BS}nb-t144 fin`;
    expect(redactSmtpSecrets(text, slashUrl)).toBe("refusé *** fin");
    expect(tour1Redact(text, slashUrl)).toBe("refusé *** fin");
  });
});

describe("expression globale partagée : un appel interrompu ne gêne pas le suivant", () => {
  const url = smtpUrl("alertes-t144qa2@example.com", "Mot de passe-t144");
  const sample = `a${BS}nb Mot${NBSP}de${BS}npasse-t144 c\n`;
  const expected = `a${BS}nb *** c\n`;

  it("exception levée au milieu de la lecture du texte, puis appels ordinaires corrects", () => {
    // Faux texte : lu une fois (sa suite est trouvée, la lecture avance), puis
    // sa conversion en texte lève au milieu de `searchView`.
    let reads = 0;
    const exploding = {
      indexOf: () => -1,
      slice: (a?: number, b?: number) => " ".repeat(40).slice(a, b),
      toString: () => {
        reads++;
        if (reads > 1) throw new Error("lecture interrompue");
        return `${"y".repeat(30)}   Mot de passe-t144`;
      },
    };
    expect(() => redactSmtpSecrets(exploding as never, url)).toThrow("lecture interrompue");
    expect(reads).toBe(2);
    for (let n = 0; n < 3; n++) expect(redactSmtpSecrets(sample, url)).toBe(expected);
    // Un mot de passe dont la seule espace est tout au début de sa forme.
    const leadUrl = smtpUrl("alertes-t144qa2@example.com", `x${NBSP}Mot-t144`);
    expect(() => redactSmtpSecrets(exploding as never, leadUrl)).toThrow("lecture interrompue");
    expect(redactSmtpSecrets(`x${BS}nMot-t144`, leadUrl)).toBe("***");
  });

  it("adresse SMTP collée avec des insécables (acceptée par le réglage) : après une exception, adresse renvoyée avec une espace masquée en entier", () => {
    // La première forme lue après l'exception est l'adresse brute : ses suites
    // sont au début (avant l'endroit où la lecture interrompue s'est arrêtée).
    const raw = `smtps://qa2:Mot${NBSP}${NBSP}de${NBSP}passe-t144@smtp.example.com:465`;
    expect(new URL(raw).hostname).toBe("smtp.example.com");
    let reads = 0;
    const exploding = {
      indexOf: () => -1,
      slice: (a?: number, b?: number) => " ".repeat(60).slice(a, b),
      toString: () => {
        if (++reads > 1) throw new Error("lecture interrompue");
        return `${"y".repeat(50)}   Mot de passe-t144`;
      },
    };
    expect(() => redactSmtpSecrets(exploding as never, raw)).toThrow("lecture interrompue");
    const text = "refusé : smtps://qa2:Mot de passe-t144@smtp.example.com:465 fin";
    expect(redactSmtpSecrets(text, raw)).toBe("refusé : *** fin");
    expect(tour1Redact(text, raw)).toBe("refusé : *** fin");
  });

  it("appels entrelacés avec deux réglages différents : chacun son résultat", () => {
    const other = smtpUrl("autre-t144qa2@example.com", "pw ab-t144");
    for (let n = 0; n < 50; n++) {
      expect(redactSmtpSecrets(sample, url)).toBe(expected);
      expect(redactSmtpSecrets(`x pw${BS}tab-t144 y`, other)).toBe("x *** y");
      expect(redactSmtpSecrets(sample, other)).toBe(sample);
    }
  });

  it("`String.prototype.replace` ou `matchAll` d'un appelant sur la même forme d'expression : sans effet", () => {
    const outside = /\\\\|(?:\s|\\[nrt])+/g;
    outside.exec(sample);
    expect(outside.lastIndex).toBeGreaterThan(0);
    expect(redactSmtpSecrets(sample, url)).toBe(expected);
  });
});

describe("textes de plusieurs Mo, secret à espaces : moins de 2 s", () => {
  const password = "Mot de passe-t144";
  const url = smtpUrl("alertes-t144qa2@example.com", password);

  it("4 Mo de texte JSON (`\\n`, insécables), secret coupé au début, au milieu et à la fin", () => {
    const filler = `ligne d'erreur${BS}n${NBSP}code 535 ; `.repeat(110_000);
    const secret = `Mot${BS}nde${NBSP}passe-t144`;
    const text = `${secret}${filler}${secret}${filler}${secret}`;
    expect(text.length).toBeGreaterThan(4_000_000);
    const started = performance.now();
    const out = redactSmtpSecrets(text, url);
    const elapsed = performance.now() - started;
    expect(out).toBe(`***${filler}***${filler}***`);
    expect(elapsed).toBeLessThan(2000);
  });

  it("4 Mo d'une suite tous les deux caractères (2 millions de suites) : temps borné, masqué", () => {
    const filler = `a${NBSP}`.repeat(1_000_000);
    const text = `${filler}Mot de${BS}tpasse-t144${filler}`;
    const started = performance.now();
    const out = redactSmtpSecrets(text, url);
    const elapsed = performance.now() - started;
    expect(out).toBe(`${filler}***${filler}`);
    expect(elapsed).toBeLessThan(2000);
  });

  it("4 Mo sans secret, mot de passe à espaces : texte rendu tel quel", () => {
    const text = `Mot de passe-t14${BS}n ${NNBSP}`.repeat(200_000);
    const started = performance.now();
    expect(redactSmtpSecrets(text, url)).toBe(text);
    expect(performance.now() - started).toBeLessThan(2000);
  });
});
