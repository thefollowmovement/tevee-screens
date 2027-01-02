// Tests QA (T05a) : option `skip` des pannes du Xibo simulé (panne au milieu d'une pagination).
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { MOCK_XIBO_CLIENT_SECRET } from "./defaults";
import { startMockXibo, type MockXibo } from "./server";

let mock: MockXibo;
let token: string;

beforeAll(async () => {
  mock = await startMockXibo({ port: 0 });
});
afterAll(async () => {
  await mock.stop();
});
beforeEach(async () => {
  mock.reset();
  const r = await fetch(`${mock.url}/api/authorize/access_token`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: `grant_type=client_credentials&client_id=exemple&client_secret=${MOCK_XIBO_CLIENT_SECRET}`,
  });
  token = ((await r.json()) as { access_token: string }).access_token;
});

const page = (start: number) =>
  fetch(`${mock.url}/api/display?start=${start}&length=1`, { headers: { Authorization: `Bearer ${token}` } });

describe("QA T05a — panne avec skip", () => {
  it("skip: 1, times: 1 : la 1re requête passe, la 2e échoue, la 3e passe", async () => {
    const r = await fetch(`${mock.url}/__control/fault`, {
      method: "POST",
      body: JSON.stringify({ type: "http", path: "/api/display", status: 500, skip: 1, times: 1 }),
    });
    expect(r.status).toBe(204);
    expect((await page(0)).status).toBe(200);
    expect((await page(1)).status).toBe(500);
    expect((await page(2)).status).toBe(200);
  });

  it("sans skip : comportement inchangé (la 1re requête échoue)", async () => {
    mock.control({ type: "http", path: "/api/display", status: 503, times: 1 });
    expect((await page(0)).status).toBe(503);
    expect((await page(0)).status).toBe(200);
  });
});
