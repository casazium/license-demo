// All of the app's licensing, in one place and free of Electron, so it
// can be read on its own and tested. main.js wires it to Electron:
// storage, the machine id and the fetch.
//
// The four moments from the desktop guide:
//   activate()     - once per machine; keeps the activation token
//   launchCheck()  - once per start: is the license good, and is THIS
//                    machine still activated on it?
//   offline        - when the server can't be reached, a signed license
//                    file verified on the machine (the server's key set,
//                    or its public key), for at most
//                    MAX_DAYS_OFFLINE since the last good online check
//   deactivate()   - frees this machine's seat, so the key can move
//
// Sections marked DEMO ONLY exist to show several machines, or keys in
// states you can't reach yourself, from one computer. A real app leaves
// them out.

import crypto from 'node:crypto';
import { isRefusal } from '@casazium/license-sdk';

// How long the app keeps working without reaching the server. The offline
// file's own expiry is the license's (a perpetual license's file never
// expires), so it can't be the limit: without one, a revoked user could
// stay offline forever. Choose your own; 14 days covers a holiday.
export const MAX_DAYS_OFFLINE = 14;
const DAY = 24 * 60 * 60 * 1000;

/**
 * @param {object} deps
 * @param {(options: object) => object} deps.createClient - builds an SDK client
 * @param {object} deps.vault - encrypted storage for everything the license
 *   decision depends on: { get(): object | null, set(object): Promise,
 *   clear(): Promise }. In the app it's safeStorage (the OS keychain), so
 *   editing a file on disk can't forge a pass. set() and clear() resolve
 *   once the change is saved.
 * @param {object} deps.state - plain storage for things that aren't secret
 *   (the demo's seed.json): { get(): object, update(patch) }
 * @param {() => {serverUrl: string, productUuid: string, helperUrl?: string}} deps.settings
 * @param {() => string} deps.instanceId - this machine's id for this app
 * @param {object} [deps.rootKeys] - root public keys by issuer origin
 *   (the SDK's CASAZIUM_HOSTED_ROOT_KEYS). With the matching built-in key
 *   set, files are verified against the server's signed key set, which
 *   survives a replacement of its signing key: what a real app on SDK
 *   0.6.0 should do.
 * @param {object} [deps.builtInKeySets] - the key set shipped in the app
 *   for each issuer origin (GET /v1/signing-keys, saved at build time)
 * @param {object} [deps.keySetStore] - encrypted storage for the newest key
 *   set seen per issuer, kept when a license is deactivated:
 *   { get(): object | null, update(fn): Promise } - update(fn) saves
 *   fn(what's stored), in the store's own queue of writes
 * @param {string|null} [deps.builtInPublicKey] - your server's public key,
 *   shipped in the app: the setup before SDK 0.6.0. When it's null and the
 *   server has no key set built in (this demo pointed at a server of your
 *   own), the key is fetched once and pinned.
 * @param {typeof fetch} [deps.fetch] - for the demo helper's seed.json
 * @param {() => number} [deps.now]
 */
export function createLicensing({
  createClient,
  vault,
  state,
  settings,
  instanceId,
  rootKeys = null,
  builtInKeySets = {},
  keySetStore = null,
  builtInPublicKey = null,
  fetch = globalThis.fetch,
  now = () => Date.now(),
}) {
  // One retry, not the SDK's default three: with its 5-second timeout per
  // attempt, a server that doesn't answer holds up the launch check for
  // about 10 seconds before the offline fallback, not 15.
  //
  // One client per server URL, kept while the URL stays the same: a client
  // with a key set remembers when it last fetched the set, so a new client
  // for every call would fetch it again each time.
  let cached = null;
  function client() {
    const baseUrl = settings().serverUrl;
    if (cached?.baseUrl !== baseUrl) cached = { baseUrl, client: createClient(clientOptions(baseUrl)) };
    return cached.client;
  }
  const productUuid = () => settings().productUuid;

  function issuerOf(baseUrl) {
    try {
      return new URL(baseUrl).origin;
    } catch {
      return null;
    }
  }

  // How offline files are trusted for this server:
  //   key_set      - the server's signed key set, checked with root keys
  //                  built into the app (SDK 0.6.0; the hosted servers)
  //   built_in_key - one public key shipped in the app
  //   pinned       - DEMO ONLY: the key fetched on first use and pinned
  function trustMode(baseUrl = settings().serverUrl) {
    const issuer = issuerOf(baseUrl);
    if (issuer && rootKeys?.[issuer] && builtInKeySets[issuer]) return 'key_set';
    return builtInPublicKey ? 'built_in_key' : 'pinned';
  }

  function clientOptions(baseUrl) {
    const options = { baseUrl, retries: 1 };
    if (trustMode(baseUrl) !== 'key_set') return options;
    const issuer = issuerOf(baseUrl);
    return {
      ...options,
      rootKeys,
      keySet: builtInKeySets[issuer],
      // The SDK keeps the newest valid set here and ignores an older one,
      // so after a key replacement the app never goes back to trusting the
      // replaced key.
      keySetStore: {
        get: () => keySetStore?.get()?.[issuer] ?? null,
        // Merged inside the store's queue, so two issuers saving at once
        // can't drop one another's set.
        set: (doc) => keySetStore?.update((all) => ({ ...(all ?? {}), [issuer]: doc })),
      },
    };
  }

  // The client that verifies offline files: with a key set, the same
  // client (it holds the set); otherwise one built with the public key.
  async function fileVerifier() {
    if (trustMode() === 'key_set') return client();
    const key = await publicKey().catch(() => null);
    return key ? createClient({ publicKey: key }) : null;
  }

  const record = () => vault.get();
  // Resolves once the change is saved; await it.
  const update = (patch) => vault.set({ ...record(), ...patch });

  function requireKey() {
    const saved = record();
    if (!saved?.key) throw Object.assign(new Error('No license key on this machine yet'), { code: 'no_key' });
    return saved;
  }

  function requireProduct() {
    if (!productUuid()) {
      throw Object.assign(
        new Error(
          "Set the product UUID first - it's how the app knows a license is for this product. " +
            "In Server settings, or with \"Use the demo server's settings\" under Demo keys."
        ),
        { code: 'no_product' }
      );
    }
  }

  // --- The public key ---------------------------------------------------
  // Without a key set, offline files are verified with the server's public
  // key. A real app ships it (builtInPublicKey). Pointed at a server it
  // has no key set for, this demo fetches the key once and pins it in the
  // vault - DEMO ONLY: trusting a key on first use is weaker than shipping
  // it.
  async function publicKey() {
    if (builtInPublicKey) return builtInPublicKey;
    const pinned = record()?.publicKey;
    if (pinned) return pinned;
    const fetched = await client().getPublicKey();
    await update({ publicKey: fetched });
    return fetched;
  }

  async function checkPublicKeyUnchanged() {
    // With a key set, a new signing key is announced in the signed set and
    // followed without asking.
    if (trustMode() === 'key_set') return true;
    const expected = builtInPublicKey ?? record()?.publicKey;
    if (!expected) return true;
    return (await client().getPublicKey()) === expected;
  }

  // DEMO ONLY: accept a changed server key (a rebuilt demo server). A real
  // app that ships its key gets a new key only with a new release.
  async function trustNewPublicKey() {
    if (trustMode() === 'key_set') throw new Error("This server's signing keys come from its signed key set; there's nothing to pin");
    if (builtInPublicKey) throw new Error('This app ships its public key; a new key comes with a new release');
    await update({ publicKey: await client().getPublicKey() });
    const file = await exportOffline();
    return { outcome: 'repinned', offlineFile: file };
  }

  // --- The offline file -----------------------------------------------

  async function exportOffline() {
    const { key } = requireKey();
    const file = await client().exportOfflineLicense(key);
    if (trustMode() === 'pinned') await publicKey();
    await update({ offlineFile: file });
    return describeFile(file);
  }

  /**
   * Verifies the saved offline file on this machine - no server needed.
   * Valid only when:
   *  - the file is for this key and this product, signed by the server, and
   *    not expired (verifySignedFile);
   *  - the last good online check was at most MAX_DAYS_OFFLINE ago;
   *  - the clock hasn't gone back since the app last ran. Rolling the clock
   *    back is the usual way to stretch an expiry, so then the app asks for
   *    an online check instead. This deters casual tampering; it isn't
   *    protection against someone who controls the machine.
   */
  async function verifyOffline() {
    const saved = record();
    if (!saved?.offlineFile) return { valid: false, reason: 'no_file' };
    const current = now();
    const lastSeenAt = saved.lastSeenAt ?? 0;
    if (current < lastSeenAt) return { valid: false, reason: 'clock_went_back' };
    await update({ lastSeenAt: current });

    if (saved.offlineFile.license?.key !== saved.key) return { valid: false, reason: 'not_this_key' };
    const verifier = await fileVerifier();
    if (!verifier) return { valid: false, reason: 'no_public_key' };
    let authentic;
    try {
      authentic = await verifier.verifySignedFile(saved.offlineFile, productUuid());
    } catch (err) {
      // Not a refused file: the check itself couldn't run. With a key set,
      // that means the set built into the app doesn't verify - a build
      // error, which a new build fixes.
      return { valid: false, reason: 'verifier_error', message: err.message, file: describeFile(saved.offlineFile) };
    }
    if (!authentic) {
      return { valid: false, reason: 'file_refused', file: describeFile(saved.offlineFile) };
    }
    const offlineFor = current - (saved.lastCheckedAt ?? 0);
    const daysLeft = Math.floor((MAX_DAYS_OFFLINE * DAY - offlineFor) / DAY);
    if (daysLeft < 0) return { valid: false, reason: 'offline_too_long', file: describeFile(saved.offlineFile) };
    return { valid: true, daysLeft, file: describeFile(saved.offlineFile) };
  }

  // --- Activation -----------------------------------------------------

  async function activate(key) {
    requireProduct();
    const trimmed = key.trim();
    // Check the key before taking a seat: a key for another product, or a
    // revoked one, shouldn't use up a machine.
    let license;
    try {
      license = await client().verifyKey(trimmed, productUuid());
    } catch (err) {
      if (isRefusal(err)) return { outcome: 'refused', message: err.message, status: err.status ?? null };
      throw err;
    }
    // Read the vault before taking a seat: if it can't be read, fail now,
    // not after the server has handed over a token there's nowhere to keep.
    const previous = record();
    const result = await client().activate(trimmed, instanceId());
    if (result.alreadyActivated && !result.token) {
      // Activated on this machine before, but the token was lost (a
      // reinstall, cleared storage). The token is returned only once, so
      // the seat has to be freed - from the license portal - and the
      // machine activated again.
      return { outcome: 'already_activated_without_token' };
    }
    try {
      await vault.set({
        key: trimmed,
        token: result.token,
        lastCheckedAt: now(),
        lastSeenAt: now(),
        // Same key: keep the pinned key and the demo's simulated machines.
        publicKey: previous?.key === trimmed ? previous.publicKey : previous?.publicKey,
        simulated: previous?.key === trimmed ? previous.simulated ?? [] : [],
      });
    } catch (err) {
      // Couldn't store the token: give the seat back now, while we still
      // have it, rather than leave a seat nobody can free.
      await client().deactivate(trimmed, result.token).catch(() => {});
      throw err;
    }
    // Saved straight away, so the app keeps working if the network goes.
    // A failure here isn't a failed activation: the next launch check
    // tries again.
    const offlineFile = await exportOffline().catch(() => null);
    return { outcome: 'activated', license: describeLicense(license), offlineFile };
  }

  // Activates this machine again with the stored key - after its seat
  // was freed elsewhere. The page never sees the full key, so it asks for
  // this rather than calling activate(key).
  async function reactivate() {
    return activate(requireKey().key);
  }

  /**
   * Once per start, never on a timer.
   * @returns {Promise<object>} state:
   *   ok          - license good, this machine activated
   *   seat_freed  - license good, but this machine's seat was freed elsewhere
   *   refused     - the server says no: revoked, expired or unknown key
   *   offline     - no usable answer; the offline file decides (`valid`)
   *   no_key      - nothing activated on this machine
   */
  async function launchCheck({ offline = false } = {}) {
    if (!record()?.key) return { state: 'no_key' };
    if (offline) return { state: 'offline', forced: true, ...(await verifyOffline()) };
    requireProduct();
    const { key } = record();
    // To tell whether this check brings a newer key set: the SDK may take
    // one in the background as soon as the server answers.
    const sequenceBefore = trustMode() === 'key_set' ? heldKeySet()?.sequence : null;
    try {
      const license = await client().verifyKey(key, productUuid());
      const { valid } = await client().validate(key, instanceId());
      if (!valid) {
        // Not activated here any more: the token is no use now, and the
        // offline file mustn't keep the app working either. The key stays,
        // so the machine can be activated again.
        await update({ offlineFile: null, token: null });
        return { state: 'seat_freed', license: describeLicense(license) };
      }
      await update({ lastCheckedAt: now(), lastSeenAt: Math.max(now(), record().lastSeenAt ?? 0) });
      // Refresh the file, so its expiry and terms follow the server's.
      const exported = await exportOffline().then(
        () => true,
        () => false
      );
      // The server answered, so this is the time to learn of a changed
      // signing key, before an offline check relies on the old one. With a
      // key set: make sure the server's current set has been fetched (the
      // SDK starts that in the background once the server answers, and
      // keeps a set only if it verifies and is newer); without one, compare
      // the pinned key.
      if (trustMode() === 'key_set') {
        const result = { state: 'ok', license: describeLicense(license), publicKeyChanged: false };
        try {
          await client().refreshKeySet();
        } catch (err) {
          // Only a built-in set that doesn't verify makes this throw. The
          // license is still good; say what's wrong rather than "offline".
          return { ...result, keySetError: err.message };
        }
        result.keySetUpdated = (heldKeySet()?.sequence ?? 0) > (sequenceBefore ?? 0);
        // A new set may revoke the key that signed the file kept here; if
        // no fresh file could be saved, don't keep one that won't verify.
        if (!exported && record().offlineFile) {
          const check = await verifyOffline();
          if (check.reason === 'file_refused') {
            await update({ offlineFile: null });
            result.offlineFileDropped = true;
          }
        }
        return result;
      }
      const publicKeyChanged = !(await checkPublicKeyUnchanged().catch(() => true));
      return { state: 'ok', license: describeLicense(license), publicKeyChanged };
    } catch (err) {
      if (isRefusal(err)) {
        // A real answer - revoked, expired, unknown key. Drop the offline
        // file, or going offline would undo the refusal.
        await update({ offlineFile: null });
        return { state: 'refused', message: err.message, status: err.status ?? null };
      }
      return { state: 'offline', message: err.message, ...(await verifyOffline()) };
    }
  }

  // Frees this machine's seat and forgets the license. If the server says
  // the license or activation no longer exists (refused), there's no seat
  // to free: forget it anyway. Only a server that can't be reached keeps
  // it, so the seat can still be freed later.
  async function deactivate() {
    const { key, token, simulated = [] } = requireKey();
    const free = async (t) => {
      try {
        await client().deactivate(key, t);
      } catch (err) {
        if (!isRefusal(err)) throw err;
      }
    };
    for (const machine of simulated) await free(machine.token).catch(() => {});
    if (token) await free(token);
    await vault.clear();
    return { outcome: 'deactivated' };
  }

  // --- Usage ------------------------------------------------------------

  async function usage() {
    const { key } = requireKey();
    return client().getUsageReport(key);
  }

  async function trackUsage(metric) {
    const { key, token } = requireKey();
    return client().trackUsage(key, token, metric, 1);
  }

  function status() {
    let saved;
    try {
      saved = record();
    } catch (err) {
      return { hasKey: false, storageError: err.message, instanceId: instanceId() };
    }
    return {
      hasKey: Boolean(saved?.key),
      keyHint: saved?.key ? `…${saved.key.slice(-4)}` : null,
      activated: Boolean(saved?.token),
      simulatedMachines: (saved?.simulated ?? []).length,
      offlineFile: saved?.offlineFile ? describeFile(saved.offlineFile) : null,
      lastCheckedAt: saved?.lastCheckedAt ?? null,
      maxDaysOffline: MAX_DAYS_OFFLINE,
      instanceId: instanceId(),
      trust: describeTrust(),
    };
  }

  // The key set in use for this server, read for display: the newer of
  // the built-in set and the one stored since. The SDK decides which set
  // it trusts, and stores only sets that verify.
  function heldKeySet() {
    const issuer = issuerOf(settings().serverUrl);
    let stored = null;
    try {
      stored = keySetStore?.get()?.[issuer] ?? null;
    } catch {
      // Unreadable: the SDK falls back to the built-in set, and so does this.
    }
    const builtIn = keySetSummary(builtInKeySets[issuer]);
    const seen = keySetSummary(stored);
    return seen && builtIn && seen.sequence > builtIn.sequence ? seen : builtIn;
  }

  // For the Server panel: how this app decides a license file is genuine.
  function describeTrust() {
    const mode = trustMode();
    if (mode !== 'key_set') return { mode };
    const issuer = issuerOf(settings().serverUrl);
    return { mode, issuer, ...heldKeySet(), builtInSequence: keySetSummary(builtInKeySets[issuer])?.sequence ?? null };
  }

  // --- Seats - DEMO ONLY ------------------------------------------------
  // A real app activates once, as itself. These let one machine show what
  // happens on several: other machines taking seats, the limit, and this
  // machine's seat being freed from somewhere else.

  // Activates the key under another machine id, as a second (then third)
  // computer would. The demo license allows two machines, so the third
  // is refused by the server.
  async function simulateAnotherMachine() {
    const saved = requireKey();
    const simulated = saved.simulated ?? [];
    const machine = simulated.length + 2;
    const id = `${instanceId()}:machine-${machine}`;
    try {
      const result = await client().activate(saved.key, id);
      if (!result.token) return { outcome: 'already_activated_without_token', machine };
      await update({ simulated: [...(record().simulated ?? []), { id, token: result.token }] });
      return { outcome: 'activated', machine };
    } catch (err) {
      if (isRefusal(err)) return { outcome: 'refused', machine, message: err.message };
      throw err;
    }
  }

  async function freeSimulatedMachines() {
    const saved = requireKey();
    const simulated = saved.simulated ?? [];
    for (const machine of simulated) {
      await client()
        .deactivate(saved.key, machine.token)
        .catch((err) => {
          if (!isRefusal(err)) throw err;
        });
    }
    await update({ simulated: [] });
    return { outcome: 'freed', count: simulated.length };
  }

  // Frees this machine's seat as the license portal or another machine
  // would - with this machine's token - but keeps the key stored here, so
  // the next launch check finds the license good and this machine no
  // longer activated: the case validate() exists to catch.
  async function freeThisSeatElsewhere() {
    const saved = requireKey();
    if (!saved.token) return { outcome: 'not_activated' };
    const result = await client().deactivate(saved.key, saved.token);
    if (result?.deactivated === false) return { outcome: 'not_activated' };
    await update({ token: null });
    return { outcome: 'freed' };
  }

  // --- The demo server's seed.json - DEMO ONLY ---------------------------
  // The demo helper publishes keys a visitor can't create on their own -
  // revoked, expired, a higher tier - with offline files exported before
  // they were revoked or backdated. They're only ever verified, never
  // activated: they're shared by everyone trying the demo.

  async function loadSeed() {
    const helperUrl = settings().helperUrl;
    if (!helperUrl) {
      state.update({ seed: null });
      return { loaded: false, reason: 'no_helper' };
    }
    // Not an SDK call, so it needs a time limit of its own.
    const res = await fetch(`${helperUrl.replace(/\/$/, '')}/seed.json`, { signal: AbortSignal.timeout(5000) });
    if (!res.ok) throw Object.assign(new Error(`seed.json: the demo helper answered ${res.status}`), { status: res.status });
    const seed = await res.json();
    const keysOk =
      seed?.keys && typeof seed.keys === 'object' && Object.values(seed.keys).every((entry) => typeof entry?.key === 'string');
    if (typeof seed?.server_url !== 'string' || typeof seed?.product_uuid !== 'string' || !keysOk) {
      throw new Error("seed.json isn't in the expected shape");
    }
    state.update({ seed });
    return { loaded: true, ...describeSeed(seed) };
  }

  function describeSeed(seed) {
    return {
      serverUrl: seed.server_url,
      productUuid: seed.product_uuid,
      generatedAt: seed.generated_at,
      getKeyUrl: seed.get_key_url ?? null,
      kinds: Object.keys(seed.keys ?? {}),
      // The seed is for one server; pointed at another, its keys mean nothing.
      matchesSettings: seed.server_url === settings().serverUrl && seed.product_uuid === settings().productUuid,
    };
  }

  function seedSummary() {
    const seed = state.get().seed;
    return seed ? describeSeed(seed) : null;
  }

  // The helper publishes a fingerprint of the server's public key, from a
  // separate host: a second way to notice the app is talking to a
  // different server than the demo's.
  // Not used with a key set: the signed set already ties the keys to the
  // server, and while a replaced key is being re-seeded the fingerprint
  // would warn for nothing.
  async function seedKeyMatchesServer() {
    if (trustMode() === 'key_set') return null;
    const seed = state.get().seed;
    if (!seed?.public_key_sha256) return null;
    const serverKey = await client().getPublicKey();
    return crypto.createHash('sha256').update(serverKey).digest('hex') === seed.public_key_sha256;
  }

  /**
   * Checks a seeded key online (verifyKey) and, if the seed has one, its
   * offline file (verifySignedFile). Never activates it.
   */
  async function tryDemoKey(kind) {
    const seed = state.get().seed;
    const entry = seed?.keys && Object.hasOwn(seed.keys, kind) ? seed.keys[kind] : null;
    if (!entry) throw Object.assign(new Error(`No "${kind}" key in seed.json`), { code: 'no_seed' });
    let online;
    try {
      const license = await client().verifyKey(entry.key, seed.product_uuid);
      online = { state: 'ok', license: describeLicense(license) };
    } catch (err) {
      online =
        isRefusal(err)
          ? { state: 'refused', status: err.status ?? null, message: err.message }
          : { state: 'unreachable', message: err.message };
    }
    let offline = null;
    if (entry.offline_file) {
      const verifier = await fileVerifier();
      offline = { valid: false, file: describeFile(entry.offline_file) };
      try {
        offline.valid = verifier ? await verifier.verifySignedFile(entry.offline_file, seed.product_uuid) : false;
      } catch (err) {
        offline.error = err.message;
      }
    }
    return { kind, keyHint: `…${entry.key.slice(-4)}`, online, offline };
  }

  return {
    activate,
    reactivate,
    launchCheck,
    deactivate,
    exportOffline,
    verifyOffline,
    usage,
    trackUsage,
    status,
    checkPublicKeyUnchanged,
    trustNewPublicKey,
    simulateAnotherMachine,
    freeSimulatedMachines,
    freeThisSeatElsewhere,
    loadSeed,
    seedSummary,
    seedKeyMatchesServer,
    tryDemoKey,
  };
}

function describeLicense(license) {
  return {
    tier: license.tier ?? null,
    productId: license.product_id ?? null,
    expiresAt: license.expires_at ?? null,
    limits: license.limits ?? null,
    status: license.status ?? null,
  };
}

// The sequence and keys of a key set, read for display. Not a check: the
// SDK verifies every set before it trusts it.
function keySetSummary(doc) {
  try {
    const payload = JSON.parse(Buffer.from(doc.payload, 'base64').toString('utf8'));
    const active = payload.keys.find((k) => k.status === 'active');
    return {
      sequence: payload.sequence,
      activeKeyId: active?.key_id ?? null,
      keys: payload.keys.map((k) => ({ keyId: k.key_id, status: k.status })),
    };
  } catch {
    return null;
  }
}

function describeFile(file) {
  const license = file?.license ?? {};
  return { tier: license.tier ?? null, expiresAt: license.expires_at ?? null };
}
