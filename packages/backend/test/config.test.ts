import { test } from "node:test";
import assert from "node:assert/strict";
import { loadConfig } from "../src/config.js";

test("loadConfig({}) returns all default values", () => {
  const config = loadConfig({});
  assert.equal(config.port, 3001);
  assert.equal(config.databasePath, "./data/reliability.db");
  assert.equal(config.nosanaApiUrl, "https://api.nosana.com");
  assert.equal(config.canaryImage, "docker.io/library/alpine:3.20");
  assert.equal(config.canaryIntervalMinutes, 10);
  assert.equal(config.maxCanariesPerHour, 20);
  assert.equal(config.canaryDeadlineSeconds, 90);
  assert.deepEqual(config.canaryMarkets, []);
  assert.equal(config.logLevel, "info");
  assert.equal(config.nosanaApiKey, undefined);
  assert.equal(config.routerToken, undefined);
  assert.equal(config.routerAttemptTimeoutSeconds, 600);
});

test("NOSANA_API_URL trailing slashes are stripped", () => {
  assert.equal(
    loadConfig({ NOSANA_API_URL: "https://api.nosana.com/" }).nosanaApiUrl,
    "https://api.nosana.com",
  );
  assert.equal(
    loadConfig({ NOSANA_API_URL: "https://api.nosana.com///" }).nosanaApiUrl,
    "https://api.nosana.com",
  );
  assert.equal(
    loadConfig({ NOSANA_API_URL: "http://localhost:8080/v1/" }).nosanaApiUrl,
    "http://localhost:8080/v1",
  );
});

test("NOSANA_API_URL rejects non-http(s) schemes and invalid URLs", () => {
  assert.throws(() => loadConfig({ NOSANA_API_URL: "ftp://api.nosana.com" }), /NOSANA_API_URL/);
  assert.throws(() => loadConfig({ NOSANA_API_URL: "not-a-url" }), /NOSANA_API_URL/);
  assert.throws(() => loadConfig({ NOSANA_API_URL: "file:///tmp/x" }), /NOSANA_API_URL/);
});

test("CANARY_MARKETS parses comma-separated market slugs", () => {
  const config = loadConfig({ CANARY_MARKETS: "gpu-market-1, cpu-market-2 , " });
  assert.deepEqual(config.canaryMarkets, ["gpu-market-1", "cpu-market-2"]);
});

test("LOG_LEVEL validation and rejection", () => {
  assert.equal(loadConfig({ LOG_LEVEL: "debug" }).logLevel, "debug");
  assert.equal(loadConfig({ LOG_LEVEL: "info" }).logLevel, "info");
  assert.equal(loadConfig({ LOG_LEVEL: "warn" }).logLevel, "warn");
  assert.equal(loadConfig({ LOG_LEVEL: "error" }).logLevel, "error");
  assert.throws(() => loadConfig({ LOG_LEVEL: "invalid" }), /LOG_LEVEL/);
  assert.throws(() => loadConfig({ LOG_LEVEL: "INFO" }), /LOG_LEVEL/);
});

test("PORT rejects non-integer strings '12abc', '1.5', and values below min 1", () => {
  assert.throws(() => loadConfig({ PORT: "12abc" }), /PORT/);
  assert.throws(() => loadConfig({ PORT: "1.5" }), /PORT/);
  assert.throws(() => loadConfig({ PORT: "0" }), /PORT/);
  assert.equal(loadConfig({ PORT: "8080" }).port, 8080);
  assert.throws(() => loadConfig({ PORT: "65536" }), /PORT/);
});

test("CANARY_DEADLINE_SECONDS enforces min 10 rule", () => {
  assert.throws(() => loadConfig({ CANARY_DEADLINE_SECONDS: "9" }), /CANARY_DEADLINE_SECONDS/);
  assert.throws(() => loadConfig({ CANARY_DEADLINE_SECONDS: "5" }), /CANARY_DEADLINE_SECONDS/);
  assert.equal(loadConfig({ CANARY_DEADLINE_SECONDS: "10" }).canaryDeadlineSeconds, 10);
  assert.equal(loadConfig({ CANARY_DEADLINE_SECONDS: "120" }).canaryDeadlineSeconds, 120);
  assert.throws(() => loadConfig({ CANARY_DEADLINE_SECONDS: "901" }), /CANARY_DEADLINE_SECONDS/);
});

test("ROUTER_API_TOKEN and ROUTER_ATTEMPT_TIMEOUT_SECONDS parsing", () => {
  const config = loadConfig({
    ROUTER_API_TOKEN: "my-router-token-ok",
    ROUTER_ATTEMPT_TIMEOUT_SECONDS: "300",
  });
  assert.equal(config.routerToken, "my-router-token-ok");
  assert.throws(() => loadConfig({ ROUTER_API_TOKEN: "short" }), /ROUTER_API_TOKEN/);
  assert.equal(config.routerAttemptTimeoutSeconds, 300);

  assert.throws(
    () => loadConfig({ ROUTER_ATTEMPT_TIMEOUT_SECONDS: "29" }),
    /ROUTER_ATTEMPT_TIMEOUT_SECONDS/,
  );
});

test("host defaults to 0.0.0.0 and can be overridden", () => {
  assert.equal(loadConfig({}).host, "0.0.0.0");
  assert.equal(loadConfig({ HOST: " 127.0.0.1 " }).host, "127.0.0.1");
});
