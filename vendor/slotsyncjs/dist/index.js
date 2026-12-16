import { ZstdCodec } from 'zstd-codec';

// src/errors.ts
var SlotSyncError = class extends Error {
  code;
  status;
  constructor(message, options = {}) {
    super(message, options.cause === void 0 ? void 0 : { cause: options.cause });
    this.name = new.target.name;
    this.code = options.code;
    this.status = options.status;
  }
};
var ScopeDeniedError = class extends SlotSyncError {
  constructor(message = "The access token does not grant the required scope for this cid.", options = {}) {
    super(message, { code: "insufficient_scope", status: 403, ...options });
  }
};
var CidDeletedError = class extends SlotSyncError {
  constructor(message = "The client namespace (cid) no longer exists. Re-authorize to recreate it.", options = {}) {
    super(message, { code: "cid_not_found", status: 404, ...options });
  }
};
var RateLimitedError = class extends SlotSyncError {
  retryAfter;
  constructor(retryAfter, message = "Rate limited by SlotSync.", options = {}) {
    super(message, { code: "rate_limited", status: 429, ...options });
    this.retryAfter = retryAfter;
  }
};
var NetworkError = class extends SlotSyncError {
  constructor(message = "Network request failed.", options = {}) {
    super(message, { code: "network_error", ...options });
  }
};

// src/registration.ts
function clientScopeTemplate(cid) {
  return `client:${cid}:read client:${cid}:write`;
}
async function registerClient(options) {
  const scope = clientScopeTemplate(options.cid);
  let response;
  try {
    response = await fetch(new URL("/oauth2/register", options.baseUrl).toString(), {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json"
      },
      body: JSON.stringify({
        redirect_uris: [options.redirectUri],
        scope,
        token_endpoint_auth_method: "none",
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"]
      }),
      cache: "no-store"
    });
  } catch (cause) {
    throw new NetworkError("OAuth client registration request failed.", { cause });
  }
  if (!response.ok) {
    let code = "registration_failed";
    let description = response.statusText || "OAuth client registration failed";
    try {
      const body2 = await response.json();
      if (typeof body2.error === "string") code = body2.error;
      if (typeof body2.error_description === "string") description = body2.error_description;
    } catch {
    }
    throw new SlotSyncError(description, { code, status: response.status });
  }
  const body = await response.json().catch(() => null);
  if (!body || typeof body.client_id !== "string" || body.client_id.length === 0) {
    throw new SlotSyncError("Client registration response returned no client_id.", {
      code: "invalid_response"
    });
  }
  return {
    clientId: body.client_id,
    redirectUri: options.redirectUri,
    scope,
    registeredAt: Date.now()
  };
}

// src/scope.ts
function clientStorageScope(options) {
  if (options.clientId !== void 0) {
    return `${encodeURIComponent(options.clientId)}.${encodeURIComponent(options.cid)}`;
  }
  return [
    "dynamic",
    encodeURIComponent(options.baseUrl),
    encodeURIComponent(options.cid),
    encodeURIComponent(options.redirectUri)
  ].join(":");
}

// src/auth.ts
var ACCESS_EXPIRY_SKEW_MS = 6e4;
var PKCE_TTL_MS = 15 * 6e4;
function bytesToBase64Url(bytes) {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
function randomToken(byteLength = 32) {
  const bytes = new Uint8Array(byteLength);
  crypto.getRandomValues(bytes);
  return bytesToBase64Url(bytes);
}
async function codeChallenge(verifier) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
  return bytesToBase64Url(new Uint8Array(digest));
}
function encodePolicy(policy) {
  return bytesToBase64Url(new TextEncoder().encode(JSON.stringify(policy)));
}
var AuthManager = class {
  ready;
  options;
  injected;
  tokenKey;
  pkceKey;
  registrationKey;
  tokens;
  refreshPromise = null;
  registerPromise = null;
  callbackError = null;
  constructor(options) {
    this.options = options;
    this.injected = options.injected !== void 0;
    const scope = clientStorageScope(options);
    this.tokenKey = `slotsync.token.${scope}`;
    this.pkceKey = `slotsync.pkce.${scope}`;
    this.registrationKey = `slotsync.registration.${scope}`;
    this.tokens = this.injected ? {
      accessToken: options.injected?.accessToken ?? "",
      refreshToken: options.injected?.refreshToken,
      expiresAt: options.injected?.expiresAt
    } : this.readStoredTokens();
    this.ready = this.injected ? Promise.resolve() : this.handleCallback().catch((error) => {
      this.callbackError = error;
      throw error;
    });
    void this.ready.catch(() => {
    });
  }
  get status() {
    if (this.injected) {
      if (!this.tokens?.accessToken) return "anonymous";
      return this.isAccessExpired() ? "expired" : "authenticated";
    }
    if (!this.tokens) return "anonymous";
    if (this.tokens.accessToken && !this.isAccessExpired()) return "authenticated";
    return this.tokens.refreshToken ? "expired" : "anonymous";
  }
  async login() {
    if (this.injected) {
      throw new SlotSyncError("login() is unavailable when tokens are injected.", {
        code: "injected_tokens"
      });
    }
    if (this.callbackError) {
      const error = this.callbackError;
      this.callbackError = null;
      throw error;
    }
    const currentUrl = new URL(window.location.href);
    if (this.isCallbackUrl(currentUrl) && (currentUrl.searchParams.has("code") || currentUrl.searchParams.has("error"))) {
      await this.ready;
      return;
    }
    if (this.tokens?.accessToken && !this.isAccessExpired()) return;
    if (this.tokens?.refreshToken) {
      const refreshed = await this.refreshAccessToken();
      if (refreshed) return;
    }
    const clientId = await this.ensureClientId();
    const verifier = randomToken(32);
    const state = randomToken(32);
    const entry = {
      verifier,
      state,
      redirectUri: this.options.redirectUri,
      returnTo: window.location.href,
      createdAt: Date.now()
    };
    this.writePkce(entry);
    const authorizeUrl = new URL("/oauth2/authorize", this.options.baseUrl);
    authorizeUrl.searchParams.set("response_type", "code");
    authorizeUrl.searchParams.set("client_id", clientId);
    authorizeUrl.searchParams.set("redirect_uri", this.options.redirectUri);
    authorizeUrl.searchParams.set("code_challenge", await codeChallenge(verifier));
    authorizeUrl.searchParams.set("code_challenge_method", "S256");
    authorizeUrl.searchParams.set("state", state);
    authorizeUrl.searchParams.set(
      "scope",
      `client:${this.options.cid}:read client:${this.options.cid}:write`
    );
    authorizeUrl.searchParams.set("policy", encodePolicy(this.options.policy));
    window.location.assign(authorizeUrl.toString());
    await this.ready;
  }
  async logout() {
    if (this.injected) {
      throw new SlotSyncError("logout() is unavailable when tokens are injected.", {
        code: "injected_tokens"
      });
    }
    const tokens = this.tokens;
    this.tokens = null;
    this.removeStoredTokens();
    this.removePkce();
    try {
      await this.options.cache.clear();
    } catch {
    }
    if (tokens) {
      await Promise.allSettled([
        this.revoke(tokens.accessToken, "access_token"),
        ...tokens.refreshToken ? [this.revoke(tokens.refreshToken, "refresh_token")] : []
      ]);
    }
  }
  /** Refresh proactively when the access token is (about to be) expired. */
  async getAccessToken() {
    if (!this.tokens) return null;
    if (!this.injected && this.tokens.refreshToken && this.isAccessExpired()) {
      const refreshed = await this.refreshAccessToken();
      if (!refreshed) return null;
    }
    return this.tokens?.accessToken ?? null;
  }
  async refreshAccessToken() {
    if (this.injected) return false;
    if (this.refreshPromise) return this.refreshPromise;
    const refreshToken = this.tokens?.refreshToken;
    if (!refreshToken) return false;
    const clientId = this.storedClientId();
    if (!clientId) {
      await this.failAuth("OAuth client registration is missing. Sign in again.");
      return false;
    }
    this.refreshPromise = (async () => {
      const response = await this.postToken({
        grant_type: "refresh_token",
        refresh_token: refreshToken,
        client_id: clientId
      });
      if (!response.ok) {
        const error = await this.readOAuthError(response);
        await this.failAuth(error.message);
        return false;
      }
      const next = await this.parseTokenResponse(response);
      this.tokens = {
        ...next,
        refreshToken: next.refreshToken ?? refreshToken
      };
      this.saveStoredTokens(this.tokens);
      return true;
    })().finally(() => {
      this.refreshPromise = null;
    });
    return this.refreshPromise;
  }
  async handleCallback() {
    const url = new URL(window.location.href);
    if (!this.isCallbackUrl(url)) return;
    const oauthError = url.searchParams.get("error");
    if (oauthError) {
      const description = url.searchParams.get("error_description") ?? oauthError;
      this.clearCallbackParams();
      throw new SlotSyncError(description, { code: oauthError, status: 400 });
    }
    const code = url.searchParams.get("code");
    const state = url.searchParams.get("state");
    if (!code || !state) return;
    const entry = this.readPkce();
    if (!entry) {
      this.clearCallbackParams();
      throw new SlotSyncError("No PKCE state found for this callback.", { code: "invalid_state" });
    }
    if (Date.now() - entry.createdAt > PKCE_TTL_MS) {
      this.removePkce();
      this.clearCallbackParams();
      throw new SlotSyncError("The PKCE authorization attempt has expired. Try again.", {
        code: "expired_state"
      });
    }
    if (entry.state !== state) {
      this.removePkce();
      this.clearCallbackParams();
      throw new SlotSyncError("OAuth state does not match the pending authorization.", {
        code: "invalid_state"
      });
    }
    const clientId = this.storedClientId();
    if (!clientId) {
      this.removePkce();
      this.clearCallbackParams();
      throw new SlotSyncError(
        "No stored dynamic client registration for this callback. Call auth.login() again to register and sign in.",
        { code: "registration_missing" }
      );
    }
    let response;
    try {
      response = await this.postToken({
        grant_type: "authorization_code",
        code,
        redirect_uri: this.options.redirectUri,
        client_id: clientId,
        code_verifier: entry.verifier
      });
    } catch (error) {
      this.clearCallbackParams();
      throw error;
    }
    if (!response.ok) {
      const error = await this.readOAuthError(response);
      this.removePkce();
      this.clearCallbackParams();
      throw error;
    }
    let tokens;
    try {
      tokens = await this.parseTokenResponse(response);
    } catch (error) {
      this.removePkce();
      this.clearCallbackParams();
      throw error;
    }
    this.tokens = tokens;
    this.saveStoredTokens(tokens);
    this.removePkce();
    this.clearCallbackParams();
    this.restoreReturnTo(entry.returnTo);
  }
  restoreReturnTo(returnTo) {
    const target = new URL(returnTo);
    const current = new URL(window.location.href);
    if (target.origin === current.origin && target.pathname === current.pathname && target.search === current.search) {
      if (target.hash && target.hash !== current.hash) {
        window.history.replaceState(
          window.history.state,
          "",
          target.pathname + target.search + target.hash
        );
      }
      return;
    }
    window.location.replace(returnTo);
  }
  isCallbackUrl(url) {
    const target = new URL(this.options.redirectUri, window.location.origin);
    return url.origin === target.origin && url.pathname === target.pathname;
  }
  clearCallbackParams() {
    const url = new URL(window.location.href);
    for (const key of ["code", "state", "error", "error_description", "error_uri", "scope"]) {
      url.searchParams.delete(key);
    }
    window.history.replaceState(window.history.state, "", url.pathname + url.search + url.hash);
  }
  async failAuth(message) {
    if (this.injected) return;
    this.tokens = null;
    this.removeStoredTokens();
    try {
      await this.options.cache.clear();
    } catch {
    }
    this.options.events.emit(
      "auth-expired",
      new SlotSyncError(message, { code: "auth_expired", status: 401 })
    );
  }
  isAccessExpired() {
    const expiresAt = this.tokens?.expiresAt;
    return expiresAt !== void 0 && Date.now() >= expiresAt - ACCESS_EXPIRY_SKEW_MS;
  }
  async postToken(params) {
    try {
      return await fetch(new URL("/oauth2/token", this.options.baseUrl).toString(), {
        method: "POST",
        headers: {
          "Content-Type": "application/x-www-form-urlencoded",
          Accept: "application/json"
        },
        body: new URLSearchParams(params),
        cache: "no-store"
      });
    } catch (cause) {
      throw new NetworkError("OAuth token request failed.", { cause });
    }
  }
  async readOAuthError(response) {
    let code = "oauth_error";
    let description = response.statusText || "OAuth request failed";
    try {
      const body = await response.json();
      if (typeof body.error === "string") code = body.error;
      if (typeof body.error_description === "string") description = body.error_description;
    } catch {
    }
    return new SlotSyncError(description, { code, status: response.status });
  }
  async parseTokenResponse(response) {
    const body = await response.json();
    if (typeof body.access_token !== "string" || body.access_token.length === 0) {
      throw new SlotSyncError("Token endpoint returned no access_token.", {
        code: "invalid_response"
      });
    }
    const expiresIn = Number(body.expires_in);
    return {
      accessToken: body.access_token,
      refreshToken: typeof body.refresh_token === "string" ? body.refresh_token : void 0,
      expiresAt: Number.isFinite(expiresIn) && expiresIn > 0 ? Date.now() + expiresIn * 1e3 : void 0,
      scope: typeof body.scope === "string" ? body.scope : void 0
    };
  }
  async revoke(token, hint) {
    try {
      await fetch(new URL("/oauth2/revoke", this.options.baseUrl).toString(), {
        method: "POST",
        headers: {
          "Content-Type": "application/x-www-form-urlencoded",
          Accept: "application/json"
        },
        body: new URLSearchParams({ token, token_type_hint: hint }),
        cache: "no-store"
      });
    } catch {
    }
  }
  /** Explicit client_id, or the persisted dynamic registration's id. */
  storedClientId() {
    if (this.options.clientId !== void 0) return this.options.clientId;
    return this.readStoredRegistration()?.clientId ?? null;
  }
  /**
   * Resolve a client_id for a new authorize request, registering once via
   * RFC 7591 when none is configured or persisted. Concurrent callers share
   * the same in-flight registration request.
   */
  async ensureClientId() {
    if (this.options.clientId !== void 0) return this.options.clientId;
    const stored = this.readStoredRegistration();
    if (stored) return stored.clientId;
    if (this.registerPromise) return this.registerPromise;
    this.registerPromise = (async () => {
      const registration = await registerClient({
        baseUrl: this.options.baseUrl,
        redirectUri: this.options.redirectUri,
        cid: this.options.cid
      });
      this.saveRegistration(registration);
      return registration.clientId;
    })().finally(() => {
      this.registerPromise = null;
    });
    return this.registerPromise;
  }
  readStoredRegistration() {
    const raw = this.localStore?.getItem(this.registrationKey);
    if (!raw) return null;
    try {
      const parsed = JSON.parse(raw);
      if (typeof parsed.clientId !== "string" || parsed.clientId.length === 0) return null;
      if (parsed.redirectUri !== this.options.redirectUri) return null;
      if (parsed.scope !== clientScopeTemplate(this.options.cid)) return null;
      return {
        clientId: parsed.clientId,
        redirectUri: parsed.redirectUri,
        scope: parsed.scope,
        registeredAt: typeof parsed.registeredAt === "number" ? parsed.registeredAt : 0
      };
    } catch {
      return null;
    }
  }
  saveRegistration(registration) {
    const store = this.localStore;
    if (!store) {
      throw new SlotSyncError(
        "Local storage is unavailable; cannot persist dynamic client registration.",
        { code: "storage_unavailable" }
      );
    }
    try {
      store.setItem(this.registrationKey, JSON.stringify(registration));
    } catch {
      throw new SlotSyncError(
        "Local storage is unavailable; cannot persist dynamic client registration.",
        { code: "storage_unavailable" }
      );
    }
  }
  get localStore() {
    try {
      return window.localStorage;
    } catch {
      return null;
    }
  }
  get sessionStore() {
    try {
      return window.sessionStorage;
    } catch {
      return null;
    }
  }
  readStoredTokens() {
    const raw = this.localStore?.getItem(this.tokenKey);
    if (!raw) return null;
    try {
      const parsed = JSON.parse(raw);
      if (typeof parsed.accessToken !== "string" || parsed.accessToken.length === 0) return null;
      return {
        accessToken: parsed.accessToken,
        refreshToken: typeof parsed.refreshToken === "string" ? parsed.refreshToken : void 0,
        expiresAt: typeof parsed.expiresAt === "number" ? parsed.expiresAt : void 0,
        scope: typeof parsed.scope === "string" ? parsed.scope : void 0
      };
    } catch {
      return null;
    }
  }
  saveStoredTokens(tokens) {
    try {
      this.localStore?.setItem(this.tokenKey, JSON.stringify(tokens));
    } catch {
    }
  }
  removeStoredTokens() {
    try {
      this.localStore?.removeItem(this.tokenKey);
    } catch {
    }
  }
  readPkce() {
    const raw = this.sessionStore?.getItem(this.pkceKey);
    if (!raw) return null;
    try {
      const parsed = JSON.parse(raw);
      if (typeof parsed.verifier !== "string" || typeof parsed.state !== "string" || typeof parsed.redirectUri !== "string" || typeof parsed.returnTo !== "string" || typeof parsed.createdAt !== "number") {
        return null;
      }
      return {
        verifier: parsed.verifier,
        state: parsed.state,
        redirectUri: parsed.redirectUri,
        returnTo: parsed.returnTo,
        createdAt: parsed.createdAt
      };
    } catch {
      return null;
    }
  }
  writePkce(entry) {
    const store = this.sessionStore;
    if (!store) {
      throw new SlotSyncError("Session storage is unavailable; cannot start PKCE login.", {
        code: "storage_unavailable"
      });
    }
    try {
      store.setItem(this.pkceKey, JSON.stringify(entry));
    } catch {
      throw new SlotSyncError("Session storage is unavailable; cannot start PKCE login.", {
        code: "storage_unavailable"
      });
    }
  }
  removePkce() {
    try {
      this.sessionStore?.removeItem(this.pkceKey);
    } catch {
    }
  }
};

// src/cache.ts
var STORE = "slots";
function requestResult(request) {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error("IndexedDB request failed"));
  });
}
function transactionDone(transaction) {
  return new Promise((resolve, reject) => {
    transaction.oncomplete = () => resolve();
    transaction.onerror = () => reject(transaction.error ?? new Error("IndexedDB transaction failed"));
    transaction.onabort = () => reject(transaction.error ?? new Error("IndexedDB transaction aborted"));
  });
}
function cacheDatabaseName(scope) {
  return `slotsync.${scope}`;
}
var SlotCache = class {
  dbName;
  dbPromise = null;
  constructor(dbName) {
    this.dbName = dbName;
  }
  async get(sid) {
    const db = await this.open();
    const transaction = db.transaction(STORE, "readonly");
    const result = await requestResult(
      transaction.objectStore(STORE).get(sid)
    );
    return result ?? null;
  }
  async put(entry) {
    const db = await this.open();
    const transaction = db.transaction(STORE, "readwrite");
    const done = transactionDone(transaction);
    await requestResult(transaction.objectStore(STORE).put(entry));
    await done;
  }
  async delete(sid) {
    const db = await this.open();
    const transaction = db.transaction(STORE, "readwrite");
    const done = transactionDone(transaction);
    await requestResult(transaction.objectStore(STORE).delete(sid));
    await done;
  }
  async clear() {
    const db = await this.open();
    const transaction = db.transaction(STORE, "readwrite");
    const done = transactionDone(transaction);
    await requestResult(transaction.objectStore(STORE).clear());
    await done;
  }
  async all() {
    const db = await this.open();
    const transaction = db.transaction(STORE, "readonly");
    return requestResult(transaction.objectStore(STORE).getAll());
  }
  open() {
    if (this.dbPromise) return this.dbPromise;
    this.dbPromise = new Promise((resolve, reject) => {
      if (typeof indexedDB === "undefined") {
        reject(new SlotSyncError("IndexedDB is unavailable in this environment.", { code: "cache_unavailable" }));
        return;
      }
      const request = indexedDB.open(this.dbName, 1);
      request.onupgradeneeded = () => {
        const db = request.result;
        if (!db.objectStoreNames.contains(STORE)) {
          db.createObjectStore(STORE, { keyPath: "sid" });
        }
      };
      request.onsuccess = () => {
        const db = request.result;
        db.onversionchange = () => {
          db.close();
          this.dbPromise = null;
        };
        resolve(db);
      };
      request.onerror = () => {
        reject(request.error ?? new SlotSyncError("Failed to open IndexedDB.", { code: "cache_unavailable" }));
      };
    });
    return this.dbPromise;
  }
};

// src/version.ts
var ZERO_VERSION = { incarnation: 0, version: 0 };
function versionToken(ref) {
  return `${ref.incarnation}:${ref.version}`;
}
function parseVersionToken(raw) {
  if (!raw) return { ...ZERO_VERSION };
  const normalized = raw.trim().replace(/^W\//, "").replace(/^"|"$/g, "");
  const separator = normalized.indexOf(":");
  if (separator < 0) {
    const version2 = Number(normalized);
    return Number.isFinite(version2) ? { incarnation: 0, version: version2 } : { ...ZERO_VERSION };
  }
  const incarnation = Number(normalized.slice(0, separator));
  const version = Number(normalized.slice(separator + 1));
  if (!Number.isFinite(incarnation) || !Number.isFinite(version)) {
    return { ...ZERO_VERSION };
  }
  return { incarnation, version };
}
function versionEquals(left, right) {
  return left.incarnation === right.incarnation && left.version === right.version;
}
function compareVersions(left, right) {
  if (left.incarnation !== right.incarnation) {
    return left.incarnation < right.incarnation ? -1 : 1;
  }
  return left.version === right.version ? 0 : left.version < right.version ? -1 : 1;
}
var zstdPromise = null;
function loadZstd() {
  if (!zstdPromise) {
    zstdPromise = new Promise((resolve) => {
      ZstdCodec.run((zstd) => resolve(zstd));
    });
  }
  return zstdPromise;
}
async function decompressPatch(patch, checkpoint) {
  const zstd = await loadZstd();
  const dict = new zstd.Dict.Decompression(checkpoint);
  const restored = new zstd.Simple().decompressUsingDict(patch, dict);
  if (!restored) {
    throw new SlotSyncError("Failed to apply the zstd patch.", { code: "invalid_patch" });
  }
  return restored;
}

// src/data.ts
function normalizeVersion(value) {
  if (typeof value === "number") {
    return { incarnation: 0, version: value };
  }
  if (value !== null && typeof value === "object") {
    const candidate = value;
    if (typeof candidate.version === "number") {
      return {
        incarnation: typeof candidate.incarnation === "number" ? candidate.incarnation : 0,
        version: candidate.version
      };
    }
  }
  return { incarnation: 0, version: 0 };
}
function toBytes(value) {
  return typeof value === "string" ? new TextEncoder().encode(value) : value;
}
var DataApi = class {
  http;
  cache;
  dispatch;
  inflight = /* @__PURE__ */ new Map();
  constructor(http, cache, dispatch) {
    this.http = http;
    this.cache = cache;
    this.dispatch = dispatch;
  }
  /**
   * Stale-while-revalidate: a cached value is returned immediately and the
   * network refresh runs in the background (fresh values arrive via subscribe).
   */
  async get(sid) {
    const cached = await this.readCache(sid);
    if (cached) {
      void this.refreshSlot(sid).catch(() => {
      });
      return cached.value;
    }
    const entry = await this.refreshSlot(sid);
    return entry ? entry.value : null;
  }
  async put(sid, value) {
    const bytes = toBytes(value);
    const previous = await this.readCache(sid);
    const version = await this.http.putSlot(sid, bytes);
    const entry = {
      sid,
      version,
      value: bytes,
      size: bytes.byteLength,
      updated_at: (/* @__PURE__ */ new Date()).toISOString(),
      // Keep the checkpoint we already hold; the next refresh fixes it if stale.
      checkpointVersion: previous?.checkpointVersion,
      checkpointValue: previous?.checkpointValue
    };
    await this.writeCache(entry);
    this.dispatch(sid, bytes);
  }
  async delete(sid) {
    const existed = await this.readCache(sid);
    await this.http.deleteSlot(sid);
    await this.deleteCache(sid);
    if (existed) this.dispatch(sid, null);
  }
  async list(range) {
    return this.http.listSlots(range);
  }
  /** Open the change stream (SSE); the sync engine consumes it. */
  openChangeStream() {
    return this.http.openChangeStream();
  }
  /** Locally cached version for a slot, or null when it is not cached. */
  async cachedVersion(sid) {
    const entry = await this.readCache(sid);
    return entry ? entry.version : null;
  }
  /**
   * Fetch one slot, update the cache, and notify subscribers on a version change.
   *
   * @param suppressDeletedCallback used for the first read of a fresh subscription:
   *   a slot that was deleted before the subscription produces no callback.
   */
  refreshSlot(sid, suppressDeletedCallback = false) {
    const existing = this.inflight.get(sid);
    if (existing) return existing;
    const pending = this.fetchAndCache(sid, suppressDeletedCallback).finally(() => {
      this.inflight.delete(sid);
    });
    this.inflight.set(sid, pending);
    return pending;
  }
  async localSlots() {
    try {
      return await this.cache.all();
    } catch {
      return [];
    }
  }
  async dropLocal(sid) {
    const existing = await this.readCache(sid);
    if (!existing) return;
    await this.deleteCache(sid);
    this.dispatch(sid, null);
  }
  async fetchAndCache(sid, suppressDeletedCallback) {
    const previous = await this.readCache(sid);
    const entry = await this.fetchEntry(sid, previous);
    if (!entry) {
      if (previous) {
        await this.deleteCache(sid);
        if (!suppressDeletedCallback) this.dispatch(sid, null);
      }
      return null;
    }
    await this.writeCache(entry);
    if (!previous || !versionEquals(previous.version, entry.version)) {
      this.dispatch(sid, entry.value);
    }
    return entry;
  }
  /** One network round: delta path when a checkpoint is held, full otherwise (issue #18). */
  async fetchEntry(sid, previous) {
    if (previous && previous.checkpointVersion !== void 0 && previous.checkpointValue) {
      const patch = await this.http.patchSlot(sid, previous.checkpointVersion, previous.version);
      if (patch.notModified) {
        return previous;
      }
      if (patch.encoding === "zstd-patch" && patch.body) {
        const value = await decompressPatch(patch.body, previous.checkpointValue);
        return {
          sid,
          version: patch.valueVersion ?? previous.version,
          value,
          size: value.byteLength,
          updated_at: (/* @__PURE__ */ new Date()).toISOString(),
          checkpointVersion: previous.checkpointVersion,
          checkpointValue: previous.checkpointValue
        };
      }
      if (patch.body) {
        return this.withCheckpoint(sid, patch.valueVersion ?? previous.version, patch.body);
      }
    }
    const fetched = await this.http.getSlot(
      sid,
      previous ? versionToken(previous.version) : void 0
    );
    if (!fetched) return null;
    if (fetched.notModified) return previous;
    return this.withCheckpoint(sid, fetched.version, fetched.value);
  }
  /** Full value + the current checkpoint, so the next refresh can use the delta path. */
  async withCheckpoint(sid, version, value) {
    let checkpoint = null;
    try {
      checkpoint = await this.http.checkpointSlot(sid);
    } catch {
    }
    return {
      sid,
      version,
      value,
      size: value.byteLength,
      updated_at: (/* @__PURE__ */ new Date()).toISOString(),
      checkpointVersion: checkpoint?.version,
      checkpointValue: checkpoint?.body
    };
  }
  async readCache(sid) {
    try {
      const entry = await this.cache.get(sid);
      if (!entry) return null;
      return {
        ...entry,
        version: normalizeVersion(entry.version),
        checkpointVersion: entry.checkpointVersion === void 0 ? void 0 : normalizeVersion(entry.checkpointVersion)
      };
    } catch {
      return null;
    }
  }
  async writeCache(entry) {
    try {
      await this.cache.put(entry);
    } catch {
    }
  }
  async deleteCache(sid) {
    try {
      await this.cache.delete(sid);
    } catch {
    }
  }
};

// src/events.ts
var EventBus = class {
  listeners = /* @__PURE__ */ new Map();
  on(event, listener) {
    let set = this.listeners.get(event);
    if (!set) {
      set = /* @__PURE__ */ new Set();
      this.listeners.set(event, set);
    }
    const wrapped = listener;
    set.add(wrapped);
    return () => {
      set?.delete(wrapped);
      if (set?.size === 0) this.listeners.delete(event);
    };
  }
  emit(event, payload) {
    const set = this.listeners.get(event);
    if (!set) return;
    for (const listener of [...set]) {
      try {
        listener(payload);
      } catch (error) {
        console.error(`[slotsyncjs] listener for "${event}" threw`, error);
      }
    }
  }
};

// src/http.ts
function encodeSegment(value) {
  return encodeURIComponent(value);
}
function parseRetryAfter(value) {
  if (!value) return 0;
  const seconds = Number(value);
  if (Number.isFinite(seconds) && seconds >= 0) return seconds;
  const date = Date.parse(value);
  if (!Number.isNaN(date)) return Math.max(0, (date - Date.now()) / 1e3);
  return 0;
}
async function parseErrorResponse(response) {
  let code;
  let message;
  try {
    const body = await response.json();
    if (typeof body.error === "string") code = body.error;
    if (typeof body.message === "string") message = body.message;
  } catch {
  }
  const text = message ?? response.statusText ?? "SlotSync request failed";
  if (response.status === 403) {
    return new ScopeDeniedError(text, { code: code ?? "insufficient_scope" });
  }
  if (response.status === 404 && code === "cid_not_found") {
    return new CidDeletedError(text);
  }
  if (response.status === 429) {
    return new RateLimitedError(parseRetryAfter(response.headers.get("Retry-After")), text);
  }
  return new SlotSyncError(text, { code, status: response.status });
}
var HttpClient = class {
  options;
  constructor(options) {
    this.options = options;
  }
  async getSlot(sid, etag) {
    const headers = {};
    if (etag) headers["If-None-Match"] = etag;
    const response = await this.request(
      `/dp/v1/clients/${encodeSegment(this.options.cid)}/slots/${encodeSegment(sid)}`,
      { method: "GET", headers },
      { allowSlotNotFound: true, allowNotModified: true }
    );
    if (!response) return null;
    if (response.status === 304) return { notModified: true };
    return {
      notModified: false,
      value: new Uint8Array(await response.arrayBuffer()),
      version: parseVersionToken(response.headers.get("ETag"))
    };
  }
  async putSlot(sid, value) {
    const payload = new ArrayBuffer(value.byteLength);
    new Uint8Array(payload).set(value);
    const response = await this.request(
      `/dp/v1/clients/${encodeSegment(this.options.cid)}/slots/${encodeSegment(sid)}`,
      {
        method: "PUT",
        headers: { "Content-Type": "application/octet-stream" },
        body: payload
      }
    );
    if (!response) throw new SlotSyncError("Unexpected empty response from PUT.", { code: "invalid_response" });
    const body = await response.json().catch(() => null);
    const version = body?.version;
    const incarnation = body?.incarnation;
    if (typeof version !== "number" || !Number.isInteger(version)) {
      throw new SlotSyncError("PUT response is missing a numeric version.", { code: "invalid_response" });
    }
    return {
      version,
      incarnation: typeof incarnation === "number" && Number.isInteger(incarnation) ? incarnation : 0
    };
  }
  async deleteSlot(sid) {
    await this.request(
      `/dp/v1/clients/${encodeSegment(this.options.cid)}/slots/${encodeSegment(sid)}`,
      { method: "DELETE" },
      // Deleting an already-deleted slot is a successful convergence.
      { allowSlotNotFound: true }
    );
  }
  async listSlots(range) {
    let path = `/dp/v1/clients/${encodeSegment(this.options.cid)}/slots`;
    if (range) {
      const query = new URLSearchParams({ start: String(range.start), end: String(range.end) });
      path += `?${query.toString()}`;
    }
    const response = await this.request(path, { method: "GET" });
    if (!response) throw new SlotSyncError("Unexpected empty list response.", { code: "invalid_response" });
    return await response.json();
  }
  async getPolicy() {
    const response = await this.request(
      `/dp/v1/clients/${encodeSegment(this.options.cid)}/policy`,
      { method: "GET" }
    );
    if (!response) throw new SlotSyncError("Unexpected empty policy response.", { code: "invalid_response" });
    return await response.json();
  }
  /** Open the metadata change stream (SSE). The caller owns the body reader. */
  async openChangeStream() {
    const response = await this.request(
      `/dp/v1/clients/${encodeSegment(this.options.cid)}/events`,
      { method: "GET", headers: { Accept: "text/event-stream" } }
    );
    if (!response) throw new SlotSyncError("Unexpected empty stream response.", { code: "invalid_response" });
    return response;
  }
  /** Delta read (issue #18). The caller applies a `zstd-patch` to its checkpoint. */
  async patchSlot(sid, base, current) {
    const path = `/dp/v1/clients/${encodeSegment(this.options.cid)}/slots/${encodeSegment(sid)}/patch?base=${encodeURIComponent(versionToken(base))}&current=${encodeURIComponent(versionToken(current))}`;
    const response = await this.request(path, { method: "GET" }, { allowNotModified: true });
    if (!response) throw new SlotSyncError("Unexpected empty patch response.", { code: "invalid_response" });
    if (response.status === 304) return { notModified: true };
    return {
      notModified: false,
      encoding: response.headers.get("X-Encoding") ?? "full",
      valueVersion: parseVersionToken(response.headers.get("X-Value-Version")),
      body: new Uint8Array(await response.arrayBuffer())
    };
  }
  /** Current base checkpoint (issue #18); null when the slot has none yet. */
  async checkpointSlot(sid) {
    const response = await this.request(
      `/dp/v1/clients/${encodeSegment(this.options.cid)}/slots/${encodeSegment(sid)}/checkpoint`,
      { method: "GET" }
    );
    if (!response) throw new SlotSyncError("Unexpected empty checkpoint response.", { code: "invalid_response" });
    if (response.status === 204) return null;
    return {
      version: parseVersionToken(response.headers.get("X-Version")),
      body: new Uint8Array(await response.arrayBuffer())
    };
  }
  async request(path, init, options = {}) {
    return this.execute(path, init, options, true);
  }
  async execute(path, init, options, retryOn401) {
    const token = await this.options.getAccessToken();
    if (!token) {
      throw new SlotSyncError("Not authenticated. Call auth.login() first.", {
        code: "not_authenticated",
        status: 401
      });
    }
    const headers = new Headers(init.headers);
    headers.set("Authorization", `Bearer ${token}`);
    let response;
    try {
      response = await fetch(this.options.baseUrl + path, {
        ...init,
        headers,
        cache: "no-store"
      });
    } catch (cause) {
      throw new NetworkError("Network request failed.", { cause });
    }
    if (response.status === 401) {
      if (this.options.isInjected) {
        const error2 = await parseErrorResponse(response);
        this.options.onInjectedAuthRejected?.(error2);
        throw error2;
      }
      if (retryOn401 && await this.options.refreshAccessToken()) {
        return this.execute(path, init, options, false);
      }
      throw await parseErrorResponse(response);
    }
    if (response.ok) return response;
    if (response.status === 304 && options.allowNotModified) return response;
    const error = await parseErrorResponse(response);
    if (error instanceof ScopeDeniedError) {
      this.options.onScopeDenied?.(error);
    } else if (error instanceof CidDeletedError) {
      this.options.onCidDeleted?.(error);
    } else if (response.status === 404 && error.code === "slot_not_found" && options.allowSlotNotFound) {
      return null;
    }
    throw error;
  }
};

// src/policy-config.ts
var DEFAULT_POLICY = {
  v: 1,
  retention: {
    window: "1w",
    min_age: 144e8,
    top: 5,
    rank: "age",
    expire_checkpoint: false,
    rescan_reclaimed: false
  }
};
function mergePolicy(config) {
  return {
    v: 1,
    retention: {
      ...DEFAULT_POLICY.retention,
      ...config?.retention ?? {}
    }
  };
}

// src/stream.ts
var ChangeStream = class {
  open;
  handlers;
  reader = null;
  closed = false;
  constructor(open, handlers) {
    this.open = open;
    this.handlers = handlers;
  }
  /** Connect and consume until the stream ends or close() is called. */
  async connect() {
    if (typeof ReadableStream === "undefined" || typeof TextDecoder === "undefined") {
      throw new SlotSyncError("This environment does not support streaming responses.", {
        code: "unsupported_environment"
      });
    }
    try {
      const response = await this.open();
      if (!response.body) return;
      this.reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";
      while (!this.closed) {
        const { done, value } = await this.reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let boundary = buffer.indexOf("\n\n");
        while (boundary >= 0) {
          this.dispatchFrame(buffer.slice(0, boundary));
          buffer = buffer.slice(boundary + 2);
          boundary = buffer.indexOf("\n\n");
        }
      }
    } catch {
    } finally {
      this.reader = null;
      if (!this.closed) this.handlers.onDisconnect();
    }
  }
  /** Stop consuming; the owning engine then decides whether to reconnect. */
  close() {
    this.closed = true;
    void this.reader?.cancel().catch(() => void 0);
  }
  dispatchFrame(frame) {
    let event = "message";
    let data = "";
    for (const line of frame.split("\n")) {
      if (line.startsWith("event:")) {
        event = line.slice(6).trim();
      } else if (line.startsWith("data:")) {
        data += line.slice(5).trim();
      }
    }
    if (event === "ready") {
      this.handlers.onReady();
      return;
    }
    if (event === "fatal") {
      this.handlers.onFatal(parseReason(data));
      return;
    }
    if (event !== "change") return;
    let parsed;
    try {
      parsed = JSON.parse(data);
    } catch {
      return;
    }
    if (typeof parsed.sid !== "string") return;
    if (parsed.op === "delete") {
      this.handlers.onDelete(parsed.sid);
    } else if (parsed.op === "upsert" && typeof parsed.version === "number") {
      this.handlers.onUpsert(parsed.sid, {
        version: parsed.version,
        incarnation: typeof parsed.incarnation === "number" ? parsed.incarnation : 0
      });
    }
  }
};
function parseReason(data) {
  try {
    const parsed = JSON.parse(data);
    return typeof parsed.reason === "string" ? parsed.reason : "unknown";
  } catch {
    return "unknown";
  }
}

// src/sync.ts
var MAX_BACKOFF_MS = 5 * 6e4;
var Subscriptions = class {
  listeners = /* @__PURE__ */ new Map();
  add(sid, listener) {
    let set = this.listeners.get(sid);
    if (!set) {
      set = /* @__PURE__ */ new Set();
      this.listeners.set(sid, set);
    }
    set.add(listener);
    return () => {
      set?.delete(listener);
      if (set?.size === 0) this.listeners.delete(sid);
    };
  }
  dispatch(sid, value) {
    const set = this.listeners.get(sid);
    if (!set) return;
    for (const listener of [...set]) {
      try {
        listener(value);
      } catch (error) {
        console.error("[slotsyncjs] subscriber threw", error);
      }
    }
  }
  has(sid) {
    return this.listeners.has(sid);
  }
  sids() {
    return [...this.listeners.keys()];
  }
  isEmpty() {
    return this.listeners.size === 0;
  }
};
var SyncEngine = class {
  options;
  stream = null;
  timer = null;
  stopped = true;
  connecting = false;
  failures = 0;
  /** Whether the current subscription generation has done its first per-slot refresh. */
  synced = false;
  constructor(options) {
    this.options = options;
    window.addEventListener("online", () => {
      this.options.events.emit("online", void 0);
      if (!this.stopped) this.scheduleReconnect(0);
    });
    window.addEventListener("offline", () => {
      this.options.events.emit("offline", void 0);
    });
    document.addEventListener("visibilitychange", () => {
      if (this.stopped) return;
      if (document.visibilityState === "visible" && this.stream === null) {
        this.scheduleReconnect(0);
      }
    });
  }
  subscribe(sid, listener) {
    const alreadySubscribed = this.options.subscriptions.has(sid);
    const remove = this.options.subscriptions.add(sid, listener);
    if (this.stopped) {
      this.start();
    } else if (!alreadySubscribed) {
      void this.options.data.refreshSlot(sid, true).catch(() => {
      });
    }
    return () => {
      remove();
      if (this.options.subscriptions.isEmpty()) this.stop();
    };
  }
  start() {
    if (!this.stopped) return;
    this.stopped = false;
    this.failures = 0;
    this.synced = false;
    void this.connect();
  }
  stop() {
    this.stopped = true;
    this.synced = false;
    if (this.timer !== null) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    this.stream?.close();
    this.stream = null;
  }
  /** Refresh every subscribed slot, then open the change stream (protocol §6.4). */
  async connect() {
    if (this.stopped || this.connecting || this.stream !== null) return;
    this.connecting = true;
    try {
      try {
        await this.refreshSubscribed(!this.synced);
        this.synced = true;
      } catch (error) {
        if (this.handleFatal(error)) return;
      }
      if (this.stopped) return;
      const stream = new ChangeStream(
        () => this.options.data.openChangeStream(),
        {
          onReady: () => {
            this.failures = 0;
          },
          onUpsert: (sid, version) => {
            if (!this.options.subscriptions.has(sid)) return;
            void this.onUpsert(sid, version);
          },
          onDelete: (sid) => {
            if (this.options.subscriptions.has(sid)) {
              void this.options.data.dropLocal(sid);
            }
          },
          onFatal: () => {
            this.options.events.emit("cid-deleted", new CidDeletedError("cid deleted"));
            this.stop();
          },
          onDisconnect: () => {
            this.onDisconnect();
          }
        }
      );
      this.stream = stream;
      await stream.connect();
    } finally {
      this.connecting = false;
    }
  }
  /** Skip frames whose version is not newer than the local cache (§6.5). */
  async onUpsert(sid, version) {
    const local = await this.options.data.cachedVersion(sid);
    if (local !== null && compareVersions(version, local) <= 0) {
      return;
    }
    await this.options.data.refreshSlot(sid);
  }
  onDisconnect() {
    if (this.stopped) return;
    this.stream = null;
    this.failures += 1;
    const exponential = Math.min(this.options.pollInterval * 2 ** this.failures, MAX_BACKOFF_MS);
    this.scheduleReconnect(Math.max(1e3, exponential));
  }
  scheduleReconnect(delayMs) {
    if (this.stopped) return;
    if (this.timer !== null) clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.connect();
    }, Math.max(0, delayMs));
  }
  /** Return true when the error is terminal or already scheduled a retry. */
  handleFatal(error) {
    if (error instanceof CidDeletedError || error instanceof ScopeDeniedError) {
      this.stop();
      return true;
    }
    if (error instanceof SlotSyncError && error.status === 401) {
      this.stop();
      return true;
    }
    if (error instanceof RateLimitedError) {
      this.failures += 1;
      const retryAfterMs = error.retryAfter > 0 ? error.retryAfter * 1e3 : 0;
      const exponential = Math.min(this.options.pollInterval * 2 ** this.failures, MAX_BACKOFF_MS);
      this.scheduleReconnect(Math.max(1e3, retryAfterMs || exponential));
      return true;
    }
    return false;
  }
  /**
   * Refresh exactly the subscribed slots, one conditional read each.
   *
   * @param suppressDeletedCallback first refresh of a subscription generation:
   *   slots already deleted when the subscription starts produce no callback.
   */
  async refreshSubscribed(suppressDeletedCallback) {
    for (const sid of this.options.subscriptions.sids()) {
      try {
        await this.options.data.refreshSlot(sid, suppressDeletedCallback);
      } catch (error) {
        if (this.handleFatal(error)) return;
      }
    }
  }
};

// src/index.ts
var DEFAULT_POLL_INTERVAL_MS = 3e4;
function resolveBaseUrl(gatewayUrl) {
  const origin = window.location.origin;
  if (!gatewayUrl) return origin.replace(/\/+$/, "");
  try {
    return new URL(gatewayUrl, origin).toString().replace(/\/+$/, "");
  } catch {
    throw new SlotSyncError("gatewayUrl is not a valid URL.", { code: "invalid_options" });
  }
}
function requireNonEmpty(value, name) {
  if (typeof value !== "string" || value.length === 0) {
    throw new SlotSyncError(`${name} is required.`, { code: "invalid_options" });
  }
}
function createSlotSync(options) {
  if (typeof window === "undefined" || typeof document === "undefined") {
    throw new SlotSyncError("slotsyncjs requires a browser environment.", {
      code: "unsupported_environment"
    });
  }
  if (options.clientId !== void 0) requireNonEmpty(options.clientId, "clientId");
  requireNonEmpty(options.redirectUri, "redirectUri");
  requireNonEmpty(options.cid, "cid");
  if (options.accessToken !== void 0 && options.accessToken.length === 0) {
    throw new SlotSyncError("accessToken must not be empty when injecting tokens.", {
      code: "invalid_options"
    });
  }
  if (!options.accessToken && (options.refreshToken !== void 0 || options.expiresAt !== void 0)) {
    throw new SlotSyncError("accessToken is required when injecting tokens.", {
      code: "invalid_options"
    });
  }
  const pollInterval = options.pollInterval ?? DEFAULT_POLL_INTERVAL_MS;
  if (!Number.isFinite(pollInterval) || pollInterval < 1e3) {
    throw new SlotSyncError("pollInterval must be at least 1000 ms.", {
      code: "invalid_options"
    });
  }
  const events = new EventBus();
  const policy = mergePolicy(options.policy);
  const baseUrl = resolveBaseUrl(options.gatewayUrl);
  const storageScope = clientStorageScope({
    baseUrl,
    clientId: options.clientId,
    cid: options.cid,
    redirectUri: options.redirectUri
  });
  const cache = new SlotCache(cacheDatabaseName(storageScope));
  const injected = options.accessToken !== void 0 ? {
    accessToken: options.accessToken,
    refreshToken: options.refreshToken,
    expiresAt: options.expiresAt
  } : void 0;
  const auth = new AuthManager({
    baseUrl,
    clientId: options.clientId,
    redirectUri: options.redirectUri,
    cid: options.cid,
    policy,
    cache,
    events,
    injected
  });
  const http = new HttpClient({
    baseUrl,
    cid: options.cid,
    getAccessToken: () => auth.getAccessToken(),
    refreshAccessToken: () => auth.refreshAccessToken(),
    isInjected: injected !== void 0,
    onScopeDenied: (error) => events.emit("scope-denied", error),
    onCidDeleted: (error) => events.emit("cid-deleted", error),
    onInjectedAuthRejected: (error) => events.emit("auth-expired", error)
  });
  const subscriptions = new Subscriptions();
  const data = new DataApi(http, cache, (sid, value) => subscriptions.dispatch(sid, value));
  const sync = new SyncEngine({ data, subscriptions, events, pollInterval });
  return {
    auth: {
      login: () => auth.login(),
      logout: () => auth.logout(),
      get status() {
        return auth.status;
      }
    },
    get: (sid) => data.get(sid),
    put: (sid, value) => data.put(sid, value),
    delete: (sid) => data.delete(sid),
    list: (range) => data.list(range),
    subscribe: (sid, listener) => sync.subscribe(sid, listener),
    policy: {
      get: () => http.getPolicy()
    },
    on: (event, listener) => events.on(event, listener)
  };
}

export { CidDeletedError, DEFAULT_POLICY, NetworkError, RateLimitedError, ScopeDeniedError, SlotSyncError, compareVersions, createSlotSync, parseVersionToken, versionEquals, versionToken };
//# sourceMappingURL=index.js.map
//# sourceMappingURL=index.js.map