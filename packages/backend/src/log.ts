const LEVELS = { debug: 10, info: 20, warn: 30, error: 40 } as const;
type Level = keyof typeof LEVELS;

let threshold: number = LEVELS.info;

export function setLogLevel(level: Level): void {
  threshold = LEVELS[level];
}

const SENSITIVE_KEY_PATTERNS = [
  "authorization",
  "apikey",
  "api_key",
  "token",
  "secret",
  "password",
];

function isSensitiveKey(key: string): boolean {
  const lower = key.toLowerCase();
  return SENSITIVE_KEY_PATTERNS.some((pattern) => lower.includes(pattern));
}

function redactString(str: string): string {
  return str
    .replace(/Bearer\s+[A-Za-z0-9._~+\/-]+=*/gi, "[redacted]")
    .replace(/nos_[A-Za-z0-9_-]{8,}/g, "[redacted]");
}

export function redact(
  value: unknown,
  level: Level = "info",
  depth = 0,
  seen: Set<unknown> = new Set(),
): unknown {
  try {
    if (value === null || value === undefined) {
      return value;
    }

    if (typeof value === "string") {
      return redactString(value);
    }

    if (
      typeof value === "number" ||
      typeof value === "boolean" ||
      typeof value === "symbol" ||
      typeof value === "bigint"
    ) {
      return value;
    }

    if (typeof value === "function") {
      return "[unserialisable]";
    }

    if (typeof value === "object") {
      if (seen.has(value)) {
        return "[unserialisable]";
      }

      if (depth >= 5) {
        return "[unserialisable]";
      }

      if (value instanceof Error) {
        const errObj: Record<string, unknown> = {
          name: value.name,
          message:
            typeof value.message === "string"
              ? redactString(value.message)
              : String(value.message),
        };
        if (level === "debug" && value.stack) {
          errObj.stack = redactString(value.stack);
        }
        return errObj;
      }

      seen.add(value);

      try {
        if (Array.isArray(value)) {
          return value.map((item) => redact(item, level, depth + 1, seen));
        }

        const objResult: Record<string, unknown> = {};
        for (const key of Object.keys(value)) {
          if (isSensitiveKey(key)) {
            objResult[key] = "[redacted]";
          } else {
            const val = (value as Record<string, unknown>)[key];
            objResult[key] = redact(val, level, depth + 1, seen);
          }
        }
        return objResult;
      } finally {
        seen.delete(value);
      }
    }

    return String(value);
  } catch {
    return "[unserialisable]";
  }
}

function emit(level: Level, msg: string, fields?: Record<string, unknown>): void {
  try {
    if (LEVELS[level] < threshold) return;
    const redactedMsg =
      typeof msg === "string" ? (redact(msg, level) as string) : String(msg);
    const redactedFields = fields
      ? (redact(fields, level) as Record<string, unknown>)
      : undefined;

    const line = JSON.stringify({
      t: new Date().toISOString(),
      level,
      msg: redactedMsg,
      ...redactedFields,
    });
    (level === "error" || level === "warn" ? console.error : console.log)(line);
  } catch {
    // Never throw from the logger
  }
}

export const log = {
  debug: (msg: string, f?: Record<string, unknown>) => emit("debug", msg, f),
  info: (msg: string, f?: Record<string, unknown>) => emit("info", msg, f),
  warn: (msg: string, f?: Record<string, unknown>) => emit("warn", msg, f),
  error: (msg: string, f?: Record<string, unknown>) => emit("error", msg, f),
};
