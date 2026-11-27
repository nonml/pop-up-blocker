/**
 * Client for the local DNS sinkhole's control API (spec 4.2). It is used only when the user has
 * turned the sinkhole on in options, and it only ever talks to 127.0.0.1. Every failure becomes a
 * `connected: false` answer with a reason, so the popup can show a status dot instead of an error.
 */
export const PAUSE_MINUTES = 15;
const TIMEOUT_MS = 1500;

/** Clamp to the range the sinkhole accepts (1 to 60 minutes). */
export function clampMinutes(minutes) {
  const value = Math.round(Number(minutes));
  if (!Number.isFinite(value)) return PAUSE_MINUTES;
  return Math.min(60, Math.max(1, value));
}

/**
 * `config` is the `sinkhole` part of the settings: { enabled, port, token }. `fetchFn` is passed
 * in so tests can stand in for the network.
 */
export function createSinkholeClient(config, fetchFn = fetch) {
  async function request(method, path, body) {
    if (!config?.enabled) return { connected: false, reason: 'disabled' };
    if (!config.token) return { connected: false, reason: 'no-token' };
    try {
      const res = await fetchFn(`http://127.0.0.1:${config.port}${path}`, {
        method,
        headers: {
          Authorization: `Bearer ${config.token}`,
          ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      if (!res.ok) return { connected: false, reason: `http-${res.status}` };
      return { connected: true, ...(await res.json()) };
    } catch {
      return { connected: false, reason: 'unreachable' };
    }
  }

  return {
    status: () => request('GET', '/status'),
    pause: (minutes = PAUSE_MINUTES) => request('POST', '/pause', { minutes: clampMinutes(minutes) }),
    resume: () => request('POST', '/resume'),
    allow: (domain) => request('POST', '/allow', { domain }),
  };
}
