import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { log, redact, setLogLevel } from "../src/log.js";

describe("Logger & Redaction", () => {
  it("redacts authorization/apiKey/token/secret/password fields", () => {
    const input = {
      authorization: "Bearer 12345",
      apiKey: "nos_secret_key",
      api_key: "nos_secret_key_2",
      token: "jwt_token",
      secret: "my_secret",
      password: "p@ssword123",
      normal: "hello",
    };
    const redacted = redact(input) as Record<string, unknown>;
    assert.equal(redacted.authorization, "[redacted]");
    assert.equal(redacted.apiKey, "[redacted]");
    assert.equal(redacted.api_key, "[redacted]");
    assert.equal(redacted.token, "[redacted]");
    assert.equal(redacted.secret, "[redacted]");
    assert.equal(redacted.password, "[redacted]");
    assert.equal(redacted.normal, "hello");
  });

  it("redacts nested plain objects and arrays", () => {
    const input = {
      user: {
        password: "secret_password",
        profile: {
          token: "abc_token",
          name: "Alice",
        },
      },
      items: [{ apiKey: "key1" }, { normal: "val" }],
    };
    const redacted = redact(input) as any;
    assert.equal(redacted.user.password, "[redacted]");
    assert.equal(redacted.user.profile.token, "[redacted]");
    assert.equal(redacted.user.profile.name, "Alice");
    assert.equal(redacted.items[0].apiKey, "[redacted]");
    assert.equal(redacted.items[1].normal, "val");
  });

  it("redacts 'Bearer abc123def456' and 'nos_abcdefgh12345' inside msg and string fields", () => {
    const msg =
      "Auth header Bearer abc123def456 and Nosana key nos_abcdefgh12345 detected";
    const redactedMsg = redact(msg) as string;
    assert.equal(redactedMsg.includes("abc123def456"), false);
    assert.equal(redactedMsg.includes("nos_abcdefgh12345"), false);

    const obj = {
      info: "Bearer abc123def456 is active with nos_abcdefgh12345",
    };
    const redactedObj = redact(obj) as any;
    assert.equal(redactedObj.info.includes("abc123def456"), false);
    assert.equal(redactedObj.info.includes("nos_abcdefgh12345"), false);
  });

  it("serialises Error as {name, message}", () => {
    const err = new Error("something went wrong");
    const redacted = redact(err) as any;
    assert.equal(redacted.name, "Error");
    assert.equal(redacted.message, "something went wrong");
    assert.equal("stack" in redacted, false);

    const redactedDebug = redact(err, "debug") as any;
    assert.equal(redactedDebug.name, "Error");
    assert.equal(redactedDebug.message, "something went wrong");
    assert.equal(typeof redactedDebug.stack, "string");
  });

  it("survives a circular object", () => {
    const circular: any = { name: "test" };
    circular.self = circular;

    const redacted = redact(circular) as any;
    assert.equal(redacted.name, "test");
    assert.equal(redacted.self, "[unserialisable]");
  });

  it("respects log level and emits valid JSON per line", () => {
    const logs: string[] = [];
    const errors: string[] = [];

    const origLog = console.log;
    const origError = console.error;

    console.log = (line: string) => {
      logs.push(line);
    };
    console.error = (line: string) => {
      errors.push(line);
    };

    try {
      setLogLevel("warn");

      log.debug("debug message");
      log.info("info message");
      assert.equal(logs.length, 0);
      assert.equal(errors.length, 0);

      log.warn("warn message", { extra: "data" });
      assert.equal(errors.length, 1);
      const warnParsed = JSON.parse(errors[0]!);
      assert.equal(warnParsed.level, "warn");
      assert.equal(warnParsed.msg, "warn message");
      assert.equal(warnParsed.extra, "data");
      assert.ok(warnParsed.t);

      log.error("error message");
      assert.equal(errors.length, 2);
      const errParsed = JSON.parse(errors[1]!);
      assert.equal(errParsed.level, "error");
      assert.equal(errParsed.msg, "error message");
    } finally {
      console.log = origLog;
      console.error = origError;
      setLogLevel("info");
    }
  });
});
