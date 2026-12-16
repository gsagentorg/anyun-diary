/**
 * A version is `(incarnation, version)`, not just a number.
 *
 * Versions restart at 1 whenever a slot is deleted and recreated in a fresh
 * incarnation (issue #12), so a bare number cannot tell "same value" from
 * "rebuilt slot that happens to be at version 1 again". The data plane returns
 * both numbers in responses and uses `"<incarnation>:<version>"` for ETags and
 * the `X-*-Version` headers.
 */
interface VersionRef {
    incarnation: number;
    version: number;
}
/** Wire token for ETag / `X-*-Version`: `"<incarnation>:<version>"`. */
declare function versionToken(ref: VersionRef): string;
/**
 * Parse an ETag-like value. Handles quoted / weak ETags and the pre-#12 numeric
 * form (treated as incarnation 0) so a mixed-version deployment still works.
 */
declare function parseVersionToken(raw: string | null | undefined): VersionRef;
declare function versionEquals(left: VersionRef, right: VersionRef): boolean;
/** `(incarnation, version)` lexicographic order. */
declare function compareVersions(left: VersionRef, right: VersionRef): number;

interface SlotSyncErrorOptions {
    code?: string;
    status?: number;
    cause?: unknown;
}
/** Base class for every error raised by the SDK. */
declare class SlotSyncError extends Error {
    readonly code: string | undefined;
    readonly status: number | undefined;
    constructor(message: string, options?: SlotSyncErrorOptions);
}
/** 403 insufficient_scope: the token is valid but does not grant this cid's scope. */
declare class ScopeDeniedError extends SlotSyncError {
    constructor(message?: string, options?: SlotSyncErrorOptions);
}
/** 404 cid_not_found: the cid was deleted; the user must authorize again. */
declare class CidDeletedError extends SlotSyncError {
    constructor(message?: string, options?: SlotSyncErrorOptions);
}
/** 429 rate_limited. retryAfter is in seconds (0 when the header is absent). */
declare class RateLimitedError extends SlotSyncError {
    readonly retryAfter: number;
    constructor(retryAfter: number, message?: string, options?: SlotSyncErrorOptions);
}
/** Fetch failed before a response was received (offline, DNS, TLS, CORS, ...). */
declare class NetworkError extends SlotSyncError {
    constructor(message?: string, options?: SlotSyncErrorOptions);
}

interface SlotSyncEventMap {
    offline: undefined;
    online: undefined;
    'scope-denied': ScopeDeniedError;
    'cid-deleted': CidDeletedError;
    /** Refresh was rejected; tokens and the value cache have been cleared. */
    'auth-expired': SlotSyncError;
}
type SlotSyncEventName = keyof SlotSyncEventMap;
type SlotSyncListener<K extends SlotSyncEventName> = (payload: SlotSyncEventMap[K]) => void;

type SlotValue = string | Uint8Array;
/** A slot as returned by the data-plane list endpoint. */
interface SlotMeta {
    sid: string;
    version: number;
    incarnation: number;
    size: number;
    updated_at: string;
}
interface SlotListResponse {
    slots: SlotMeta[];
    total: number;
}
interface PolicyRetention {
    window: string;
    min_age: number;
    top: number;
    rank: 'age' | 'recency';
    expire_checkpoint: boolean;
    rescan_reclaimed: boolean;
}
/** Policy spec v1 (backend/docs/api-reference/policy-spec-v1.md). */
interface Policy {
    v: 1;
    retention: PolicyRetention;
}
/**
 * Application-provided policy overrides. The SDK merges each section
 * shallowly into its built-in defaults; arrays (if added later) replace
 * instead of merging.
 */
interface PolicyConfig {
    retention?: Partial<PolicyRetention>;
}
interface SlotSyncOptions {
    /** Gateway origin; defaults to window.location.origin. */
    gatewayUrl?: string;
    /**
     * OAuth client_id. When supplied it is used verbatim (pre-registered
     * client). When omitted the SDK registers a public client via RFC 7591
     * `POST /oauth2/register` on first login and reuses the persisted id.
     */
    clientId?: string;
    /** Registered redirect URI. The SDK does not assume a callback path. */
    redirectUri: string;
    /** Client namespace; one SDK instance is bound to one cid. */
    cid: string;
    /** Policy overrides merged with SDK defaults before authorize. */
    policy?: PolicyConfig;
    /** Reconnect backoff base; subscriptions use conditional single-slot reads. */
    pollInterval?: number;
    /**
     * Token injection mode (e.g. WebUI). When accessToken is supplied, the SDK
     * does not run PKCE, persist tokens, or clear tokens on failure; a 401 is
     * reported to the host application.
     */
    accessToken?: string;
    refreshToken?: string;
    /** Epoch milliseconds. */
    expiresAt?: number;
}

type AuthStatus = 'authenticated' | 'expired' | 'anonymous';

/** Spec example values; applications override them per section. */
declare const DEFAULT_POLICY: Policy;

interface SlotSync {
    auth: {
        login(): Promise<void>;
        logout(): Promise<void>;
        readonly status: AuthStatus;
    };
    get(sid: string): Promise<Uint8Array | null>;
    put(sid: string, value: SlotValue): Promise<void>;
    delete(sid: string): Promise<void>;
    list(range?: {
        start: number;
        end: number;
    }): Promise<SlotListResponse>;
    subscribe(sid: string, listener: (value: Uint8Array | null) => void): () => void;
    policy: {
        get(): Promise<Policy>;
    };
    on<K extends SlotSyncEventName>(event: K, listener: SlotSyncListener<K>): () => void;
}
/**
 * Create one SlotSync client. The instance is bound to a single OAuth client
 * and a single cid; use separate instances for separate namespaces.
 */
declare function createSlotSync(options: SlotSyncOptions): SlotSync;

export { type AuthStatus, CidDeletedError, DEFAULT_POLICY, NetworkError, type Policy, type PolicyConfig, type PolicyRetention, RateLimitedError, ScopeDeniedError, type SlotListResponse, type SlotMeta, type SlotSync, SlotSyncError, type SlotSyncErrorOptions, type SlotSyncEventMap, type SlotSyncEventName, type SlotSyncListener, type SlotSyncOptions, type SlotValue, type VersionRef, compareVersions, createSlotSync, parseVersionToken, versionEquals, versionToken };
