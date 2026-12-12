import { test } from "node:test";
import assert from "node:assert/strict";
import { NosanaApiError, NosanaClient } from "../src/nosana/client.js";
import { loadConfig } from "../src/config.js";

type Call = { url: string; init: RequestInit };

function mockFetch(responses: Array<{ status: number; body?: unknown }>) {
  const calls: Call[] = [];
  const impl = (async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    const r = responses[Math.min(calls.length - 1, responses.length - 1)]!;
    return new Response(JSON.stringify(r.body ?? {}), { status: r.status });
  }) as unknown as typeof fetch;
  return { impl, calls };
}

const mk = (impl: typeof fetch, apiKey?: string) =>
  new NosanaClient({ baseUrl: "https://api.example.test/", apiKey, fetchImpl: impl, retries: 2 });

test("public reads send no Authorization header", async () => {
  const { impl, calls } = mockFetch([{ status: 200, body: [] }]);
  await mk(impl, "nos_secret").listMarkets();
  assert.equal(calls[0]!.url, "https://api.example.test/markets/");
  assert.equal((calls[0]!.init.headers as Record<string, string>).authorization, undefined);
});

test("authenticated calls send the bearer token and the expected body", async () => {
  const { impl, calls } = mockFetch([{ status: 200, body: { id: "d1", name: "n", market: "m", status: "STARTING" } }]);
  await mk(impl, "nos_secret").submitJob({
    name: "n",
    market: "m",
    timeoutMinutes: 3,
    jobDefinition: { version: "0.1", type: "container", ops: [] },
  });
  assert.equal((calls[0]!.init.headers as Record<string, string>).authorization, "Bearer nos_secret");
  const body = JSON.parse(calls[0]!.init.body as string);
  assert.equal(body.replicas, 1);
  assert.equal(body.autostart, true);
  assert.equal(body.timeout, 3);
  assert.equal(body.strategy, "SIMPLE");
});

test("authenticated call without a key fails before any network request", async () => {
  const { impl, calls } = mockFetch([{ status: 200 }]);
  await assert.rejects(() => mk(impl).stopDeployment("d1"), /NOSANA_API_KEY/);
  assert.equal(calls.length, 0);
});

test("GET retries on 503 then succeeds", async () => {
  const { impl, calls } = mockFetch([{ status: 503 }, { status: 200, body: [{ address: "a" }] }]);
  const markets = await mk(impl).listMarkets();
  assert.equal(markets.length, 1);
  assert.equal(calls.length, 2);
});

test("4xx is not retried and carries the status", async () => {
  const { impl, calls } = mockFetch([{ status: 404, body: { message: "nope" } }]);
  await assert.rejects(
    () => mk(impl).getJob("x"),
    (e: unknown) => e instanceof NosanaApiError && e.status === 404,
  );
  assert.equal(calls.length, 1);
});

test("POST is never retried, even on 500 (it may spend credits)", async () => {
  const { impl, calls } = mockFetch([{ status: 500 }, { status: 200 }]);
  await assert.rejects(() => mk(impl, "k").stopDeployment("d1"));
  assert.equal(calls.length, 1);
});

test("config defaults to the documented API host and rejects bad numbers", () => {
  assert.equal(loadConfig({}).nosanaApiUrl, "https://api.nosana.com");
  assert.throws(() => loadConfig({ PORT: "abc" }), /PORT/);
  assert.throws(() => loadConfig({ CANARY_DEADLINE_SECONDS: "5" }), /CANARY_DEADLINE_SECONDS/);
});
