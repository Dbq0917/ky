import type {CacheChecksum} from './checksum.js';

/**
 * Synchronous persistent key/value store used by {@link DataCache}.
 *
 * The browser implementation wraps `localStorage` (which is synchronous and
 * fires `storage` events in other tabs). Tests inject an in-memory adapter or
 * a linked broker that simulates a second tab.
 */
export type CacheStorageAdapter = {
	/** Returns `undefined` when the key is absent (DOM stores return `null`, which adapters normalize). */
	getItem(key: string): string | undefined;
	setItem(key: string, value: string): void;
	removeItem(key: string): void;
	/** Every key currently held by the backing store. */
	keys(): string[];
	/**
	 * Subscribe to writes/removals performed through other adapter instances.
	 * Equivalent to the browser `storage` event; the writing instance does not
	 * receive its own changes. Return an unsubscribe function.
	 */
	subscribe?(listener: CacheStorageChangeListener): () => void;
};

export type CacheStorageChange = {
	key: string;
	/** `undefined` when the key was removed. */
	value: string | undefined;
};

export type CacheStorageChangeListener = (change: CacheStorageChange) => void;

/** A verified cache entry. `body` is the raw response text. */
export type CachedEntry = {
	/** Composite identity: JSON of `[account, method, resolvedPath]`. */
	readonly key: string;
	readonly account: string;
	readonly method: string;
	/** Resolved request URL including query string. */
	readonly path: string;
	body: string;
	status: number;
	statusText: string;
	headers: Record<string, string>;
	/** Epoch milliseconds when the response was stored. */
	createdAt: number;
	/** Epoch milliseconds of the most recent read/write; drives LRU eviction. */
	lastUsedAt: number;
};

/** The durable summary record stored under the meta key, after the body. */
export type CacheMeta = {
	readonly key: string;
	readonly account: string;
	readonly method: string;
	readonly path: string;
	readonly status: number;
	readonly statusText: string;
	readonly headers: Record<string, string>;
	readonly createdAt: number;
	readonly lastUsedAt: number;
	readonly checksum: CacheChecksum;
};

export type CacheEntryInput = {
	account: string;
	method: string;
	path: string;
	body: string;
	status?: number;
	statusText?: string;
	headers?: Record<string, string>;
	/** Override the storage timestamp; mainly for deterministic tests. */
	createdAt?: number;
};

export type CacheEvictionReason = 'cap' | 'quota' | 'account-clear' | 'delete' | 'storage' | 'expire';

export type DataCacheEvent =
	| {readonly type: 'set'; readonly key: string; readonly entry: CachedEntry}
	| {readonly type: 'delete'; readonly key: string; readonly reason: CacheEvictionReason};

export type DataCacheListener = (event: DataCacheEvent) => void;

export type DataCacheErrorPhase =
	| 'load'
	| 'storage-event'
	| 'write-body'
	| 'write-meta'
	| 'flush'
	| 'evict'
	| 'account-clear';

export type DataCacheErrorContext = {
	phase: DataCacheErrorPhase;
	storageKey?: string | undefined;
	entryKey?: string | undefined;
};

export type DataCacheOptions = {
	/** Persistent backing store. Defaults to `localStorage` when available, else an in-memory store. */
	storage?: CacheStorageAdapter;
	/** Freshness window in milliseconds. Entries older than this are never served. Default: 5 minutes. */
	ttl?: number;
	/** Maximum number of entries; exceeding it evicts the least recently used first. Default: 100. */
	maxEntries?: number;
	/** Dirty entries written per flush batch. Default: 50. */
	flushBatchSize?: number;
	/** Clock used for timestamps and TTL checks. Default: `Date.now`. */
	now?: () => number;
	/** Observation hook for isolated failures; one bad path never blocks the others. */
	onError?: (error: unknown, context: DataCacheErrorContext) => void;
};

export type DataCacheStats = {
	/** Fresh entries handed out. */
	reads: number;
	/** Lookups without a usable fresh entry. */
	misses: number;
	/** Corrupt or incomplete pairs quarantined. */
	corrupt: number;
	/** Entries removed by count cap, quota recovery, account clear or explicit delete. */
	evicted: number;
	/** Coalesced flush passes completed. */
	flushes: number;
	/** Write batches attempted. */
	batches: number;
	/** Quota recovery rounds that evicted oldest entries and rewrote a batch. */
	quotaRecoveries: number;
	/** Concurrent calls coalesced onto one in-flight fetch (counted by the client). */
	deduped: number;
};
