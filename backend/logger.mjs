const LEVELS = Object.freeze({
  debug: 10,
  info: 20,
  warn: 30,
  error: 40,
  silent: 99,
});

const REDACTED_KEY_RE = /^(token|auth_?token|api_?key|authorization|cookie|set-cookie|secret|password|x-auth-token)$/i;

/**
 * Recursively redact sensitive fields before structured JSON serialization.
 */
export function redactLogMeta(value, seen = new WeakSet()) {
  if (value === null || value === undefined) return value;
  if (value instanceof Error) {
    return {
      name: value.name,
      message: value.message,
      ...(value.code ? { code: value.code } : {}),
    };
  }
  if (typeof value !== 'object') return value;
  if (seen.has(value)) return '[Circular]';
  seen.add(value);
  if (Array.isArray(value)) {
    return value.map((item) => redactLogMeta(item, seen));
  }
  const out = {};
  for (const [k, v] of Object.entries(value)) {
    out[k] = REDACTED_KEY_RE.test(k) ? '[REDACTED]' : redactLogMeta(v, seen);
  }
  return out;
}

function resolveThreshold(levelName) {
  const normalized = String(levelName || process.env.LOG_LEVEL || 'warn').trim().toLowerCase();
  return LEVELS[normalized] ?? LEVELS.warn;
}

/**
 * Zero-dependency structured JSON-lines logger for backend observability.
 */
export function createLogger(component = 'app', { level, sink } = {}) {
  const write = sink || ((line) => process.stderr.write(`${line}\n`));

  function emit(entryLevel, msg, meta = undefined) {
    const threshold = resolveThreshold(level);
    if ((LEVELS[entryLevel] ?? LEVELS.info) < threshold) return;
    const safeMeta = meta && typeof meta === 'object' ? redactLogMeta(meta) : undefined;
    const payload = {
      ts: new Date().toISOString(),
      level: entryLevel,
      component,
      msg: String(msg),
      ...(safeMeta && Object.keys(safeMeta).length > 0 ? safeMeta : {}),
    };
    write(JSON.stringify(payload));
  }

  return Object.freeze({
    debug: (msg, meta) => emit('debug', msg, meta),
    info: (msg, meta) => emit('info', msg, meta),
    warn: (msg, meta) => emit('warn', msg, meta),
    error: (msg, meta) => emit('error', msg, meta),
  });
}
