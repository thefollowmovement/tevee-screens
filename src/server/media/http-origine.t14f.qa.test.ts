// QA T14f — `isSameOrigin` : cas limites non couverts par le développeur
// (X-Forwarded-Host vide ou multiple derrière un proxy, ports, Origin piégée,
// TRUSTED_PROXY_HOPS invalide) et route d'envoi de médias de bout en bout.
import { afterEach, describe, expect, it, vi } from "vitest";
import { handleUploadRequest, isSameOrigin, NOT_SAME_ORIGIN } from "./http";

afterEach(() => {
  vi.unstubAllEnvs();
});

const req = (headers: Record<string, string>) =>
  new Request("http://localhost:3000/api/medias", { method: "POST", headers });

describe("QA T14f — derrière un proxy (TRUSTED_PROXY_HOPS=1)", () => {
  it("X-Forwarded-Host vide : repli sur Host (Origin du site acceptée, Origin étrangère refusée)", () => {
    expect(isSameOrigin(req({ origin: "http://localhost:3000", "x-forwarded-host": "", host: "localhost:3000" }), 1)).toBe(true);
    expect(isSameOrigin(req({ origin: "https://evil.example.com", "x-forwarded-host": "", host: "localhost:3000" }), 1)).toBe(false);
    expect(isSameOrigin(req({ origin: "https://evil.example.com", "x-forwarded-host": "   ", host: "localhost:3000" }), 1)).toBe(false);
  });

  it("X-Forwarded-Host multiple : seule la première valeur compte", () => {
    const multi = "ecrans.example.com, evil.example.com";
    expect(isSameOrigin(req({ origin: "https://ecrans.example.com", "x-forwarded-host": multi, host: "app:3000" }), 1)).toBe(true);
    expect(isSameOrigin(req({ origin: "https://evil.example.com", "x-forwarded-host": multi, host: "app:3000" }), 1)).toBe(false);
  });

  it("première valeur vide (« , evil.example.com ») : repli sur Host, la seconde valeur n'est jamais lue", () => {
    expect(
      isSameOrigin(req({ origin: "https://evil.example.com", "x-forwarded-host": ", evil.example.com", host: "localhost:3000" }), 1),
    ).toBe(false);
  });

  it("port différent entre Origin et X-Forwarded-Host : refusé", () => {
    expect(
      isSameOrigin(req({ origin: "https://ecrans.example.com:8443", "x-forwarded-host": "ecrans.example.com", host: "app" }), 1),
    ).toBe(false);
  });
});

describe("QA T14f — sans proxy (TRUSTED_PROXY_HOPS=0)", () => {
  it("port différent : refusé ; port par défaut implicite contre port explicite : refusé (prudent)", () => {
    expect(isSameOrigin(req({ origin: "http://localhost:3001", host: "localhost:3000" }), 0)).toBe(false);
    expect(isSameOrigin(req({ origin: "http://localhost", host: "localhost:3000" }), 0)).toBe(false);
    expect(isSameOrigin(req({ origin: "https://localhost:3000", host: "localhost:3000" }), 0)).toBe(true);
  });

  it("Origin piégée (null, identifiants, fragment, chemin, schéma inconnu, illisible) : jamais acceptée pour un autre hôte", () => {
    for (const origin of [
      "null",
      "http://localhost:3000@evil.example.com",
      "http://evil.example.com/#localhost:3000",
      "http://evil.example.com/localhost:3000",
      "http://evil.example.com/?h=localhost:3000",
      "localhost:3000",
      "://localhost:3000",
      "",
    ]) {
      expect(isSameOrigin(req({ origin, host: "localhost:3000" }), 0), origin).toBe(false);
    }
    // Fragment et paramètres ne déplacent pas l'hôte : c'est bien evil.example.com qui est comparé.
    for (const origin of ["http://evil.example.com/#localhost:3000", "http://evil.example.com/?h=localhost:3000"]) {
      expect(new URL(origin).host, origin).toBe("evil.example.com");
    }
  });

  it("X-Forwarded-Host égal au Host mais Origin étrangère : refusé (l'en-tête n'aide jamais)", () => {
    expect(
      isSameOrigin(req({ origin: "https://evil.example.com", "x-forwarded-host": "localhost:3000", host: "localhost:3000" }), 0),
    ).toBe(false);
  });

  it("X-Forwarded-Host multiple forgé, première valeur = origine de l'attaquant : refusé", () => {
    expect(
      isSameOrigin(
        req({ origin: "https://evil.example.com", "x-forwarded-host": "evil.example.com, localhost:3000", host: "localhost:3000" }),
        0,
      ),
    ).toBe(false);
  });
});

describe("QA T14f — TRUSTED_PROXY_HOPS mal réglé", () => {
  it.each(["abc", "-1", "11", "1.5", "1e1", "0x1"])("« %s » : jamais de confiance silencieuse dans X-Forwarded-Host", (value) => {
    vi.stubEnv("TRUSTED_PROXY_HOPS", value);
    const forged = req({ origin: "https://evil.example.com", "x-forwarded-host": "evil.example.com", host: "localhost:3000" });
    let verdict: boolean | "erreur";
    try {
      verdict = isSameOrigin(forged);
    } catch {
      verdict = "erreur"; // refus bruyant (le démarrage du serveur refuse déjà ce réglage)
    }
    expect(verdict).not.toBe(true);
  });

  it("« 1 » entouré d'espaces : compris comme 1", () => {
    vi.stubEnv("TRUSTED_PROXY_HOPS", " 1 ");
    expect(isSameOrigin(req({ origin: "https://ecrans.example.com", "x-forwarded-host": "ecrans.example.com", host: "app" }))).toBe(
      true,
    );
  });
});

describe("QA T14f — route d'envoi de médias", () => {
  it("réglage par défaut, X-Forwarded-Host forgé : 403 avec le message d'origine, sans mention technique", async () => {
    vi.stubEnv("TRUSTED_PROXY_HOPS", "");
    const response = await handleUploadRequest(
      new Request("http://localhost:3000/api/medias?nom=a.png", {
        method: "POST",
        headers: { origin: "https://evil.example.com", "x-forwarded-host": "evil.example.com", host: "localhost:3000" },
        body: new Uint8Array([1, 2, 3]),
      }),
      null,
    );
    expect(response.status).toBe(403);
    const body = (await response.json()) as { ok: boolean; error: string };
    expect(body).toEqual({ ok: false, error: NOT_SAME_ORIGIN });
    expect(body.error).not.toMatch(/xibo|forwarded|\b403\b|HTTP/i);
  });
});
