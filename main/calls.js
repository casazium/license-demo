// The fetch the SDK calls through. The SDK accepts a `fetch` option, so
// an Electron app can use the system proxy settings (net.fetch) and, for
// this demo, record each call for the developer panel. The timeouts of
// the SDK's calls are its own (0.7.0+) and reach the request through
// `init.signal`; a call made without the SDK needs its own.

const SECRET_FIELDS = new Set(['key', 'token', 'instance_id', 'signature', 'portal_token']);
const MAX_LOGGED_BODY = 64 * 1024;

// Keys, activation tokens and portal links stay out of the call log:
// only their last four characters are shown.
export function mask(value) {
  if (typeof value !== 'string' || value.length <= 4) return '****';
  return `****${value.slice(-4)}`;
}

function maskBody(body) {
  if (Array.isArray(body)) return body.map(maskBody);
  if (!body || typeof body !== 'object') return body;
  return Object.fromEntries(
    Object.entries(body).map(([k, v]) => [k, SECRET_FIELDS.has(k) ? mask(v) : maskBody(v)])
  );
}

// SDKs before 0.5.0 put the license key in export URLs
// (/export-license/:key/offline); kept for anyone running an older one.
function maskUrl(url, secrets) {
  let masked = url;
  for (const secret of secrets) {
    if (secret) masked = masked.split(encodeURIComponent(secret)).join(mask(secret));
  }
  return masked;
}

function parseJson(text) {
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

/**
 * @param {object} options
 * @param {typeof fetch} options.baseFetch - Electron's net.fetch in the app; any fetch in tests
 * @param {(call: object) => void} options.onCall - receives each finished call
 * @param {() => string[]} [options.secrets] - values to mask wherever they appear in a URL
 * @param {() => number} [options.now]
 */
export function createRecordingFetch({ baseFetch, onCall, secrets = () => [], now = () => Date.now() }) {
  return async function recordingFetch(url, init = {}) {
    const started = now();
    const request = init.body ? maskBody(parseJson(init.body)) : undefined;
    const call = { method: init.method ?? 'GET', url: maskUrl(String(url), secrets()), request, startedAt: started };
    try {
      const res = await baseFetch(url, init);
      // Read the body once here, for the log, and hand the SDK a response
      // it can still read.
      const text = await res.text();
      // The log keeps a bounded copy; the SDK still gets the whole response.
      const logged = text.length > MAX_LOGGED_BODY ? `(${text.length} characters, not shown)` : maskBody(parseJson(text));
      onCall({ ...call, status: res.status, response: logged, ms: now() - started });
      // A 204, 205 or 304 can't have a body, not even an empty one.
      return new Response([204, 205, 304].includes(res.status) ? null : text, { status: res.status, headers: res.headers });
    } catch (err) {
      // On a timeout the SDK aborts the signal with its own error, which
      // says so; fetch may throw a vaguer one.
      const { message } = init.signal?.aborted ? init.signal.reason : err;
      onCall({ ...call, error: message, ms: now() - started });
      throw err;
    }
  };
}
