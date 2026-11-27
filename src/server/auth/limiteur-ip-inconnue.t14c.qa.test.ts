// T14c — QA tour 1 : adresse IP « inconnue » et limite de connexion.
// - la clé UNKNOWN_IP ne peut pas être forgée par le visiteur derrière un
//   proxy de confiance (il ajoute l'adresse réelle en fin d'en-tête) ;
// - en-tête X-Forwarded-For vide ou mal formé = inconnue ;
// - un attaquant qui alterne les e-mails ne bloque un compte réel qu'avec la
//   règle par compte (5 échecs sur CE compte) ;
// - variantes de la chaîne (« Inconnue », « INCONNUE ») = adresses ordinaires,
//   limitées à 30 ;
// - prix assumé documenté (docs/decisions.md) : table pleine → « réessayez plus tard ».
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createAuthFixture, EMAILS, PASSWORDS, type AuthFixture } from "./auth-test-helpers";
import { LOGIN_LIMITS, LoginAttemptGuard, UNKNOWN_IP } from "./login-rate-limit";
import { clientIp } from "./next";
import { createAuthService } from "./session";

const WRONG = "mauvais-mot-de-passe";
const REELLE = "203.0.113.9";

/** En-tête tel qu'il arrive à l'app : ce qu'envoie le visiteur, puis ce qu'ajoute chaque proxy. */
function viaProxys(envoyeParLeVisiteur: string | null, ajoutsProxys: string[]): Headers {
  const morceaux = [...(envoyeParLeVisiteur === null ? [] : [envoyeParLeVisiteur]), ...ajoutsProxys];
  const h = new Headers();
  if (morceaux.length > 0) h.set("x-forwarded-for", morceaux.join(", "));
  return h;
}

function guard(options: { maxEntries?: number } = {}) {
  const clock = { now: 5_000_000 };
  return { clock, g: new LoginAttemptGuard({ now: () => clock.now, ...options }) };
}

describe("QA T14c — la clé « inconnue » ne peut pas être forgée derrière un proxy de confiance", () => {
  it.each([
    ["la chaîne exacte de UNKNOWN_IP", UNKNOWN_IP],
    ["UNKNOWN_IP en liste", `${UNKNOWN_IP}, ${UNKNOWN_IP}`],
    ["valeur vide", ""],
    ["seulement des virgules", ", , ,"],
    ["espaces", "   "],
    ["UNKNOWN_IP avec virgule finale", `${UNKNOWN_IP},`],
  ])("1 proxy : le visiteur envoie %s → adresse réelle ajoutée par le proxy", (_nom, envoye) => {
    expect(clientIp(viaProxys(envoye, [REELLE]), 1)).toBe(REELLE);
  });

  it("2 proxys : le visiteur envoie « inconnue » → adresse réelle (vue par le 1er proxy)", () => {
    expect(clientIp(viaProxys(UNKNOWN_IP, [REELLE, "10.0.0.2"]), 2)).toBe(REELLE);
    expect(clientIp(viaProxys(`${UNKNOWN_IP}, ${UNKNOWN_IP}`, [REELLE, "10.0.0.2"]), 2)).toBe(REELLE);
  });

  it("plusieurs en-têtes X-Forwarded-For (dont « inconnue ») : la dernière valeur, ajoutée par le proxy, gagne", () => {
    const h = new Headers();
    h.append("x-forwarded-for", UNKNOWN_IP);
    h.append("x-forwarded-for", REELLE);
    expect(clientIp(h, 1)).toBe(REELLE);
  });

  it("de bout en bout : un attaquant qui envoie « inconnue » reste limité à 30 échecs par son adresse réelle", () => {
    const { g } = guard();
    const ip = clientIp(viaProxys(UNKNOWN_IP, [REELLE]), 1);
    for (let i = 0; i < LOGIN_LIMITS.perIp; i++) expect(g.acquire(`cible-${i}@ex.fr`, ip).allowed).toBe(true);
    expect(g.acquire("encore@ex.fr", ip)).toMatchObject({ allowed: false, reason: "limit" });
    // Les autres visiteurs (autre adresse réelle, ou adresse inconnue) ne sont pas touchés.
    expect(g.acquire("encore@ex.fr", "198.51.100.1").allowed).toBe(true);
    expect(g.acquire("autre@ex.fr", UNKNOWN_IP).allowed).toBe(true);
  });

  it.each(["Inconnue", "INCONNUE", "inconnu", "unknown", "inconnue x", "inconnue.", "in connue"])(
    "variante %j (si elle arrivait en position de confiance) = adresse ordinaire, limitée à 30",
    (variante) => {
      const ip = clientIp(new Headers({ "x-forwarded-for": `1.1.1.1, ${variante}` }), 1);
      expect(ip).toBe(variante);
      expect(ip).not.toBe(UNKNOWN_IP);
      const { g } = guard();
      for (let i = 0; i < LOGIN_LIMITS.perIp; i++) g.acquire(`v-${i}@ex.fr`, ip);
      expect(g.acquire("encore@ex.fr", ip)).toMatchObject({ allowed: false, reason: "limit" });
    },
  );

  // Sans proxy de confiance réel devant l'app (configuration incorrecte :
  // TRUSTED_PROXY_HOPS≥1 mais app joignable directement), le visiteur contrôle
  // l'en-tête : il peut alors se faire passer pour « inconnue » — comme il
  // pourrait déjà inventer n'importe quelle adresse. Ce qui reste garanti :
  // les limites par compte.
  it("configuration incorrecte (pas de proxy) : même avec « inconnue » forgée, 5 échecs par compte et 20 par e-mail tiennent", () => {
    const forgee = clientIp(new Headers({ "x-forwarded-for": UNKNOWN_IP }), 1);
    expect(forgee).toBe(UNKNOWN_IP);
    const { g } = guard();
    for (let k = 0; k < LOGIN_LIMITS.perEmailAndIp; k++) expect(g.acquire("victime@ex.fr", forgee).allowed).toBe(true);
    expect(g.acquire("victime@ex.fr", forgee)).toMatchObject({ allowed: false, reason: "limit" });
    // 15 de plus depuis 3 adresses inventées → 20 par e-mail : bloqué partout.
    for (let ip = 0; ip < 3; ip++) for (let k = 0; k < 5; k++) g.acquire("victime@ex.fr", `10.9.9.${ip}`);
    expect(g.acquire("victime@ex.fr", "10.9.9.200")).toMatchObject({ allowed: false, reason: "limit" });
  });
});

describe("QA T14c — en-tête X-Forwarded-For vide ou mal formé = inconnue", () => {
  it.each([
    [1, ","],
    [1, " , "],
    [1, "203.0.113.5,"],
    [1, "203.0.113.5,   "],
    [2, "203.0.113.5"],
    [3, "a, b"],
  ])("hops=%i, en-tête %j → UNKNOWN_IP", (hops, entete) => {
    expect(clientIp(new Headers({ "x-forwarded-for": entete }), hops)).toBe(UNKNOWN_IP);
  });

  it.each([-1, 0])("hops=%i : en-tête ignoré, même s'il contient une adresse → UNKNOWN_IP", (hops) => {
    expect(clientIp(new Headers({ "x-forwarded-for": "6.6.6.6" }), hops)).toBe(UNKNOWN_IP);
  });
});

describe("QA T14c — attaquant à IP inconnue qui alterne les e-mails", () => {
  it("100 échecs sur d'autres comptes + 4 sur la victime (entrelacés) : la victime se connecte encore", () => {
    const { g } = guard();
    for (let i = 0; i < 100; i++) {
      expect(g.acquire(`leurre-${i}@ex.fr`, UNKNOWN_IP).allowed).toBe(true);
      if (i % 25 === 0) expect(g.acquire("victime@ex.fr", UNKNOWN_IP).allowed).toBe(true);
    }
    const essai = g.acquire("victime@ex.fr", UNKNOWN_IP);
    expect(essai.allowed).toBe(true); // 5e tentative : encore permise
    // ... et c'est la règle par compte (5) qui bloque la suivante, pas un compteur commun.
    expect(g.acquire("victime@ex.fr", UNKNOWN_IP)).toMatchObject({ allowed: false, reason: "limit" });
    expect(g.acquire("leurre-100@ex.fr", UNKNOWN_IP).allowed).toBe(true);
  });

  it("variantes d'écriture de l'e-mail de la victime : toutes comptent pour le même compte", () => {
    const { g } = guard();
    for (const v of ["victime@ex.fr", "VICTIME@ex.fr", " victime@EX.FR", "Victime@Ex.Fr  ", "victime@ex.fr"]) {
      expect(g.acquire(v, UNKNOWN_IP).allowed).toBe(true);
    }
    expect(g.acquire("victime@ex.fr", UNKNOWN_IP)).toMatchObject({ allowed: false, reason: "limit" });
  });

  it("victime à IP connue : non bloquée par les échecs à IP inconnue sur son compte tant que < 20 au total", () => {
    const { g } = guard();
    for (let k = 0; k < LOGIN_LIMITS.perEmailAndIp; k++) g.acquire("victime@ex.fr", UNKNOWN_IP);
    expect(g.acquire("victime@ex.fr", UNKNOWN_IP).allowed).toBe(false);
    expect(g.acquire("victime@ex.fr", "192.0.2.10").allowed).toBe(true);
  });

  it("fenêtre glissante : après 15 minutes, le compte bloqué à IP inconnue est libéré", () => {
    const { g, clock } = guard();
    for (let k = 0; k < LOGIN_LIMITS.perEmailAndIp; k++) g.acquire("victime@ex.fr", UNKNOWN_IP);
    expect(g.acquire("victime@ex.fr", UNKNOWN_IP).allowed).toBe(false);
    clock.now += LOGIN_LIMITS.windowMs - 1;
    expect(g.acquire("victime@ex.fr", UNKNOWN_IP).allowed).toBe(false);
    clock.now += 1;
    expect(g.acquire("victime@ex.fr", UNKNOWN_IP).allowed).toBe(true);
  });

  // Prix assumé (docs/decisions.md, T14c) : sans limite par IP, un attaquant à
  // IP inconnue peut remplir les tables ; les nouveaux visiteurs reçoivent
  // alors « réessayez plus tard » (et non « trop de tentatives »). Avant T14c,
  // il était arrêté au 30e échec (et bloquait tout le monde dès ce moment-là).
  it("table pleine (taille réduite à 50) : un attaquant à IP inconnue la remplit → nouveaux comptes refusés « full »", () => {
    const { g, clock } = guard({ maxEntries: 50 });
    for (let i = 0; i < 50; i++) expect(g.acquire(`r-${i}@ex.fr`, UNKNOWN_IP).allowed).toBe(true);
    expect(g.acquire("gerant@ex.fr", UNKNOWN_IP)).toMatchObject({ allowed: false, reason: "full" });
    // Un compte déjà présent dans les tables peut encore essayer (pas de faux déblocage ni de faux blocage).
    expect(g.acquire("r-0@ex.fr", UNKNOWN_IP).allowed).toBe(true);
    clock.now += LOGIN_LIMITS.windowMs;
    expect(g.acquire("gerant@ex.fr", UNKNOWN_IP).allowed).toBe(true);
  });

  it("même table réduite, attaquant à IP connue : arrêté à 30, la table ne se remplit pas", () => {
    const { g } = guard({ maxEntries: 50 });
    for (let i = 0; i < 60; i++) g.acquire(`r-${i}@ex.fr`, "198.51.100.66");
    expect(g.byEmailAndIp.size).toBe(LOGIN_LIMITS.perIp);
    expect(g.acquire("gerant@ex.fr", UNKNOWN_IP).allowed).toBe(true);
  });

  it("refus « limit » ou « full » à IP inconnue : rien n'est noté (ni par IP, ni ailleurs)", () => {
    const { g } = guard();
    for (let k = 0; k < LOGIN_LIMITS.perEmailAndIp; k++) g.acquire("v@ex.fr", UNKNOWN_IP);
    const avant = [g.byEmailAndIp.size, g.byEmail.size, g.byIp.size];
    for (let k = 0; k < 10; k++) g.acquire("v@ex.fr", UNKNOWN_IP);
    expect([g.byEmailAndIp.size, g.byEmail.size, g.byIp.size]).toEqual(avant);
    expect(g.byIp.size).toBe(0);
  });
});

describe("QA T14c — service de connexion : en-tête forgé derrière un proxy", () => {
  let f: AuthFixture;
  beforeEach(async () => {
    f = await createAuthFixture();
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    await f.close();
  });

  it("attaquant qui envoie X-Forwarded-For: inconnue derrière 1 proxy : bloqué à 30 (adresse réelle), le gérant à IP inconnue passe", async () => {
    const guardSvc = new LoginAttemptGuard({ now: () => f.clock.now });
    const s = createAuthService({ db: f.handle.db, auth: f.auth, limiter: guardSvc });
    const ipAttaquant = clientIp(viaProxys(UNKNOWN_IP, [REELLE]), 1);
    const spy = vi.spyOn(f.auth.api, "signInEmail");
    for (let i = 0; i < 40; i++) await s.signIn({ email: `w${i}@ex.fr`, password: WRONG, ip: ipAttaquant });
    expect(spy.mock.calls.length).toBe(LOGIN_LIMITS.perIp);
    expect(await s.signIn({ email: EMAILS.a, password: PASSWORDS.a, ip: ipAttaquant })).toMatchObject({
      reason: "rate_limited",
    });
    expect(await s.signIn({ email: EMAILS.a, password: PASSWORDS.a, ip: UNKNOWN_IP })).toMatchObject({ ok: true });
  });
});
