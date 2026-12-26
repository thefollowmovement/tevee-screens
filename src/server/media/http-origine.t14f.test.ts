// T14f (reprise T07b) : `isSameOrigin` ne lit X-Forwarded-Host que derrière un
// proxy de confiance (TRUSTED_PROXY_HOPS > 0). Sinon, seul Host compte.
import { afterEach, describe, expect, it, vi } from "vitest";
import { isSameOrigin } from "./http";

afterEach(() => {
  vi.unstubAllEnvs();
});

function request(headers: Record<string, string>): Request {
  return new Request("http://localhost:3000/api/medias", { method: "POST", headers });
}

const forged = () =>
  request({ origin: "https://evil.example.com", "x-forwarded-host": "evil.example.com", host: "localhost:3000" });

describe("isSameOrigin et X-Forwarded-Host", () => {
  it("TRUSTED_PROXY_HOPS=0 (défaut) : X-Forwarded-Host forgé ignoré → refusé", () => {
    expect(isSameOrigin(forged(), 0)).toBe(false);
    vi.stubEnv("TRUSTED_PROXY_HOPS", "");
    expect(isSameOrigin(forged())).toBe(false);
    vi.stubEnv("TRUSTED_PROXY_HOPS", "0");
    expect(isSameOrigin(forged())).toBe(false);
  });

  it("TRUSTED_PROXY_HOPS=0 : la page du site lui-même passe (Host)", () => {
    const ok = request({ origin: "http://localhost:3000", "x-forwarded-host": "evil.example.com", host: "localhost:3000" });
    expect(isSameOrigin(ok, 0)).toBe(true);
    expect(isSameOrigin(request({ origin: "http://localhost:3000", host: "localhost:3000" }), 0)).toBe(true);
  });

  it("TRUSTED_PROXY_HOPS=1 : X-Forwarded-Host (posé par le proxy) fait foi", () => {
    vi.stubEnv("TRUSTED_PROXY_HOPS", "1");
    const viaProxy = request({ origin: "https://ecrans.example.com", "x-forwarded-host": "ecrans.example.com", host: "localhost:3000" });
    expect(isSameOrigin(viaProxy)).toBe(true);
    expect(isSameOrigin(viaProxy, 1)).toBe(true);
    // Le proxy annonce un autre hôte que l'origine : refusé.
    expect(isSameOrigin(request({ origin: "https://evil.example.com", "x-forwarded-host": "ecrans.example.com", host: "localhost:3000" }), 1)).toBe(false);
    // Sans X-Forwarded-Host, repli sur Host.
    expect(isSameOrigin(request({ origin: "http://localhost:3000", host: "localhost:3000" }), 1)).toBe(true);
  });

  it("la même requête change de verdict selon le réglage (pas de lecture divergente)", () => {
    const viaProxy = () => request({ origin: "https://ecrans.example.com", "x-forwarded-host": "ecrans.example.com", host: "localhost:3000" });
    vi.stubEnv("TRUSTED_PROXY_HOPS", "2");
    expect(isSameOrigin(viaProxy())).toBe(true);
    vi.stubEnv("TRUSTED_PROXY_HOPS", "0");
    expect(isSameOrigin(viaProxy())).toBe(false);
  });

  it("Origin absente : toujours refusé", () => {
    expect(isSameOrigin(request({ host: "localhost:3000" }), 0)).toBe(false);
    expect(isSameOrigin(request({ "x-forwarded-host": "localhost:3000", host: "localhost:3000" }), 1)).toBe(false);
  });
});
