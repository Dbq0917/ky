import {computeChecksum, matchesChecksum} from './checksum.js';
import {
	bodyStorageKey,
	metaStorageKey,
	bodyStorageKeyForId,
	metaStorageKeyForId,
	compositeCacheKey,
	isCacheStorageKey,
	parseStorageKey,
	normalizeMethod,
	storageId,
} from './key.js';
import {
	createDefaultCacheStorage,
} from './storage.js';
import type {
	CacheStorageAdapter,
	CacheStorageChange,
	CachedEntry,
	CacheEntryInput,
	CacheMeta,
	DataCacheErrorContext,
	DataCacheEvent,
	DataCacheListener,
	DataCacheOptions,
	DataCacheStats,
	CacheEvictionReason,
} from './types.js';

const DEFAULT_TTL_MS = 5 * 60 * 1000;
const DEFAULT_MAX_ENTRIES = 100;
const DEFAULT_FLUSH_BATCH_SIZE = 50;
const MAX_QUOTA_ROUNDS = 64;

function assertOptionNotNull(value: unknown, optionName: string, expected: string): void {
	if (value === null) {
		throw new TypeError(`The \`${optionName}\` option must be ${expected} or undefined; null is not accepted.`);
	}
}

function isQuotaExceededError(error: unknown): boolean {
	if (typeof error !== 'object' || error === null) {
		return false;
	}

	const named = error as {name?: unknown; code?: unknown};
	if (named.name === 'QuotaExceededError') {
		return true;
	}

	return named.code === 22 || named.code === 1014
		|| (typeof named.name === 'string' && named.name.includes('Quota'));
}

function compareByAge(a: CachedEntry, b: CachedEntry): number {
	if (a.lastUsedAt !== b.lastUsedAt) {
		return a.lastUsedAt - b.lastUsedAt;
	}

	return a.createdAt - b.createdAt;
}

/**
 * Account/method/path scoped response cache with a durable two-key layout
 * (body first, summary second), TTL freshness, a count cap with LRU eviction,
 * batched flush and quota recovery, per-entry corruption isolation and
 * cross-tab reconciliation through the storage adapter.
 *
 * All reads are synchronous against the in-memory index, which is hydrated from
 * the adapter in the constructor. Persistence writes are coalesced into
 * batches via {@link flush}; the fetch client awaits it after storing.
 */
export class DataCache {
	readonly stats: DataCacheStats = {
		reads: 0,
		misses: 0,
		corrupt: 0,
		evicted: 0,
		flushes: 0,
		batches: 0,
		quotaRecoveries: 0,
		deduped: 0,
	};

	readonly #storage: CacheStorageAdapter;
	readonly #ttl: number;
	readonly #maxEntries: number;
	readonly #flushBatchSize: number;
	readonly #now: () => number;
	readonly #onError: DataCacheOptions['onError'];

	readonly #entries = new Map<string, CachedEntry>();
	/** Maps durable suffix id to composite key for storage-event reconciliation. */
	readonly #idToKey = new Map<string, string>();
	readonly #dirty = new Set<string>();
	readonly #listeners = new Set<DataCacheListener>();

	#flushPromise: Promise<void> | undefined;
	#unsubscribeStorage: (() => void) | undefined;
	#removePageHideListener: (() => void) | undefined;
	#disposed = false;

	constructor(options: DataCacheOptions = {}) {
		assertOptionNotNull(options.storage, 'storage', 'a CacheStorageAdapter');
		assertOptionNotNull(options.ttl, 'ttl', 'a number');
		assertOptionNotNull(options.maxEntries, 'maxEntries', 'a number');
		assertOptionNotNull(options.flushBatchSize, 'flushBatchSize', 'a number');
		assertOptionNotNull(options.now, 'now', 'a function');

		this.#storage = options.storage ?? createDefaultCacheStorage();
		this.#ttl = options.ttl ?? DEFAULT_TTL_MS;
		this.#maxEntries = options.maxEntries ?? DEFAULT_MAX_ENTRIES;
		this.#flushBatchSize = options.flushBatchSize ?? DEFAULT_FLUSH_BATCH_SIZE;
		this.#now = options.now ?? (() => Date.now());
		this.#onError = options.onError;

		if (!Number.isFinite(this.#ttl) || this.#ttl < 0) {
			throw new TypeError('The `ttl` option must be a non-negative finite number of milliseconds.');
		}

		if (!Number.isSafeInteger(this.#maxEntries) || this.#maxEntries < 1) {
			throw new TypeError('The `maxEntries` option must be a positive safe integer.');
		}

		if (!Number.isSafeInteger(this.#flushBatchSize) || this.#flushBatchSize < 1) {
			throw new TypeError('The `flushBatchSize` option must be a positive safe integer.');
		}

		this.#hydrate();

		this.#unsubscribeStorage = this.#storage.subscribe?.((change: CacheStorageChange) => {
			this.#handleStorageChange(change);
		});

		if (typeof globalThis.addEventListener === 'function') {
			const onPageHide = (): void => {
				this.flushSync();
			};

			globalThis.addEventListener('pagehide', onPageHide);
			this.#removePageHideListener = () => {
				globalThis.removeEventListener('pagehide', onPageHide);
			};
		}
	}

	/** Configured freshness window in milliseconds. */
	get ttl(): number {
		return this.#ttl;
	}

	/** Number of live entries in the memory index. */
	get size(): number {
		return this.#entries.size;
	}

	/** Snapshot of live entries, oldest first by last-used time. */
	snapshot(): CachedEntry[] {
		return [...this.#entries.values()].sort(compareByAge);
	}

	subscribe(listener: DataCacheListener): () => void {
		this.#listeners.add(listener);
		return () => {
			this.#listeners.delete(listener);
		};
	}

	/**
	 * Return the entry when it exists and is still fresh. Expired entries are
	 * not served and are dropped from the memory index; the next fetch
	 * overwrites their durable pair.
	 */
	getFresh(keyOrParts: string | {account: string; method: string; path: string}, ttlOverride?: number): CachedEntry | undefined {
		const key = typeof keyOrParts === 'string' ? keyOrParts : compositeCacheKey(keyOrParts);
		const entry = this.#entries.get(key);
		if (entry === undefined) {
			this.stats.misses += 1;
			return undefined;
		}

		const ttl = ttlOverride ?? this.#ttl;
		if (this.#now() - entry.createdAt > ttl) {
			this.#entries.delete(key);
			this.#idToKey.delete(storageId(entry));
			this.#dirty.delete(key);
			this.#emit({type: 'delete', key, reason: 'expire'});
			this.stats.misses += 1;
			return undefined;
		}

		entry.lastUsedAt = this.#now();
		this.#dirty.add(key);
		this.stats.reads += 1;
		return entry;
	}

	/** Store a successful response and enforce the count cap. The durable write happens on {@link flush}. */
	set(input: CacheEntryInput): CachedEntry {
		assertOptionNotNull(input.account, 'account', 'a string');
		if (typeof input.account !== 'string' || input.account.length === 0) {
			throw new TypeError('The `account` value must be a non-empty string.');
		}

		const method = normalizeMethod(input.method);
		const key = compositeCacheKey({account: input.account, method, path: input.path});
		const timestamp = input.createdAt ?? this.#now();
		const existing = this.#entries.get(key);

		const entry: CachedEntry = {
			key,
			account: input.account,
			method,
			path: input.path,
			body: input.body,
			status: input.status ?? 200,
			statusText: input.statusText ?? '',
			headers: input.headers === undefined ? {} : {...input.headers},
			createdAt: timestamp,
			lastUsedAt: timestamp,
		};

		// Preserve LRU ordering for an overwrite of an existing key: Map#set
		// keeps the original insertion position, and lastUsedAt is refreshed.
		if (existing !== undefined) {
			entry.lastUsedAt = this.#now();
		}

		this.#entries.set(key, entry);
		this.#idToKey.set(storageId(entry), key);
		this.#dirty.add(key);
		this.#enforceCountCap();
		this.#emit({type: 'set', key, entry});
		return entry;
	}

	/** Remove one entry from memory and its durable body/meta pair. */
	delete(keyOrParts: string | {account: string; method: string; path: string}): void {
		const key = typeof keyOrParts === 'string' ? keyOrParts : compositeCacheKey(keyOrParts);
		const entry = this.#entries.get(key);
		if (entry === undefined) {
			return;
		}

		this.#removeEntry(entry, 'delete');
	}

	/** Remove every entry belonging to one account, in memory and on the adapter. Used on logout/account switch. */
	clearAccount(account: string): void {
		assertOptionNotNull(account, 'account', 'a string');
		if (typeof account !== 'string' || account.length === 0) {
			throw new TypeError('The `account` argument must be a non-empty string.');
		}

		for (const entry of this.#entries.values()) {
			if (entry.account === account) {
				this.#removeEntry(entry, 'account-clear');
			}
		}

		this.#sweepAccountFromStorage(account);
	}

	/** Remove every cache entry owned by this namespace. */
	clear(): void {
		for (const entry of this.#entries.values()) {
			this.#removeEntry(entry, 'delete');
		}

		let keys: string[];
		try {
			keys = this.#storage.keys();
		} catch (error) {
			this.#report(error, {phase: 'account-clear'});
			return;
		}

		for (const storageKey of keys) {
			if (isCacheStorageKey(storageKey)) {
				this.#safeRemove(storageKey);
			}
		}
	}

	/**
	 * Flush all dirty entries in batches. Concurrent calls coalesce onto one
	 * flush pass. Quota failures trigger oldest-first eviction in batches and a
	 * one-pass rewrite of the pending batch.
	 */
	async flush(): Promise<void> {
		if (this.#flushPromise !== undefined) {
			return this.#flushPromise;
		}

		this.#flushPromise = this.#runFlush().finally(() => {
			this.#flushPromise = undefined;
		});

		await this.#flushPromise;
	}

	/** Synchronous flush used by the `pagehide` handler where async work would be cut off. */
	flushSync(): void {
		const keys = [...this.#dirty];
		this.#dirty.clear();
		for (let index = 0; index < keys.length; index += this.#flushBatchSize) {
			this.#writeBatch(keys.slice(index, index + this.#flushBatchSize));
		}
	}

	/** Release the storage subscription and page-hide listener. */
	dispose(): void {
		if (this.#disposed) {
			return;
		}

		this.#disposed = true;
		this.#unsubscribeStorage?.();
		this.#unsubscribeStorage = undefined;
		this.#removePageHideListener?.();
		this.#removePageHideListener = undefined;
		this.#listeners.clear();
	}

	async #runFlush(): Promise<void> {
		if (this.#disposed) {
			return;
		}

		const keys = [...this.#dirty];
		this.#dirty.clear();

		for (let index = 0; index < keys.length; index += this.#flushBatchSize) {
			const batchKeys = keys.slice(index, index + this.#flushBatchSize);
			this.#writeBatch(batchKeys);
			this.stats.batches += 1;
		}

		this.stats.flushes += 1;
	}

	#writeBatch(keys: string[]): void {
		const entries = keys
			.map(key => this.#entries.get(key))
			.filter((entry): entry is CachedEntry => entry !== undefined);

		if (entries.length === 0) {
			return;
		}

		try {
			this.#writePairs(entries);
		} catch (error) {
			if (!isQuotaExceededError(error)) {
				this.#report(error, {phase: 'flush'});
				this.#requeue(entries);
				return;
			}

			this.#recoverQuota(entries, error);
		}
	}

	/** Write each entry as body first, then its summary (the commit marker). */
	#writePairs(entries: CachedEntry[]): void {
		for (const entry of entries) {
			const bodyKey = bodyStorageKey(entry);
			const metaKey = metaStorageKey(entry);

			try {
				this.#storage.setItem(bodyKey, entry.body);
			} catch (error) {
				this.#report(error, {phase: 'write-body', storageKey: bodyKey, entryKey: entry.key});
				throw error;
			}

			const meta = this.#toMeta(entry);
			try {
				this.#storage.setItem(metaKey, JSON.stringify(meta));
			} catch (error) {
				this.#report(error, {phase: 'write-meta', storageKey: metaKey, entryKey: entry.key});
				throw error;
			}
		}
	}

	#recoverQuota(batch: CachedEntry[], firstError: unknown): void {
		let pending = batch;
		let error: unknown = firstError;

		for (let round = 0; round < MAX_QUOTA_ROUNDS; round += 1) {
			try {
				this.#writePairs(pending);
				this.stats.quotaRecoveries += 1;
				return;
			} catch (retryError) {
				if (!isQuotaExceededError(retryError)) {
					this.#report(retryError, {phase: 'flush'});
					this.#requeue(pending);
					return;
				}

				error = retryError;

				// Byte quota is full: sacrifice the globally oldest live entry
				// first, whether it was already durable or belongs to this batch.
				const victim = this.#pickOldest();
				if (victim === undefined) {
					break;
				}

				const wasPending = pending.some(entry => entry.key === victim.key);
				this.#removeEntry(victim, 'quota');
				if (wasPending) {
					pending = pending.filter(entry => entry.key !== victim.key);
				}

				if (pending.length === 0) {
					break;
				}
			}
		}

		this.#report(error, {phase: 'flush'});
		this.#requeue(pending);
	}

	#requeue(entries: CachedEntry[]): void {
		for (const entry of entries) {
			if (this.#entries.has(entry.key)) {
				this.#dirty.add(entry.key);
			}
		}
	}

	#enforceCountCap(): void {
		while (this.#entries.size > this.#maxEntries) {
			const oldest = this.#pickOldest();
			if (oldest === undefined) {
				break;
			}

			this.#removeEntry(oldest, 'cap');
		}
	}

	#pickOldest(): CachedEntry | undefined {
		let candidate: CachedEntry | undefined;
		for (const entry of this.#entries.values()) {
			if (candidate === undefined || compareByAge(entry, candidate) < 0) {
				candidate = entry;
			}
		}

		return candidate;
	}

	#removeEntry(entry: CachedEntry, reason: CacheEvictionReason): void {
		this.#entries.delete(entry.key);
		this.#idToKey.delete(storageId(entry));
		this.#dirty.delete(entry.key);
		this.#safeRemove(bodyStorageKey(entry));
		this.#safeRemove(metaStorageKey(entry));
		this.stats.evicted += 1;
		this.#emit({type: 'delete', key: entry.key, reason});
	}

	#safeRemove(storageKey: string): void {
		try {
			this.#storage.removeItem(storageKey);
		} catch (error) {
			this.#report(error, {phase: 'evict', storageKey});
		}
	}

	#sweepAccountFromStorage(account: string): void {
		let keys: string[];
		try {
			keys = this.#storage.keys();
		} catch (error) {
			this.#report(error, {phase: 'account-clear'});
			return;
		}

		for (const storageKey of keys) {
			const parsed = parseStorageKey(storageKey);
			if (parsed === undefined) {
				continue;
			}

			if (parsed.account !== account || parsed.kind !== 'meta') {
				continue;
			}

			const meta = this.#readMeta(storageKey);
			if (meta !== undefined && meta.account !== account) {
				continue;
			}

			this.#safeRemove(bodyStorageKeyForId(parsed.id));
			this.#safeRemove(metaStorageKeyForId(parsed.id));
		}
	}

	#hydrate(): void {
		let keys: string[];
		try {
			keys = this.#storage.keys();
		} catch (error) {
			this.#report(error, {phase: 'load'});
			return;
		}

		// Group body/meta keys by their shared suffix id.
		const groups = new Map<string, {bodyKey?: string; metaKey?: string}>();
		for (const storageKey of keys) {
			const parsed = parseStorageKey(storageKey);
			if (parsed === undefined) {
				continue;
			}

			const group = groups.get(parsed.id) ?? {};
			if (parsed.kind === 'body') {
				group.bodyKey = storageKey;
			} else {
				group.metaKey = storageKey;
			}

			groups.set(parsed.id, group);
		}

		for (const [id, group] of groups) {
			try {
				const entry = this.#readPair(group.bodyKey, group.metaKey);
				if (entry === undefined) {
					// Incomplete pair, tampered body or bad summary: this path is
					// absent and its stale keys are quarantined; other ids keep loading.
					this.stats.corrupt += 1;
					this.#safeRemove(group.bodyKey ?? bodyStorageKeyForId(id));
					this.#safeRemove(group.metaKey ?? metaStorageKeyForId(id));
					continue;
				}

				this.#entries.set(entry.key, entry);
				this.#idToKey.set(id, entry.key);
			} catch (error) {
				this.stats.corrupt += 1;
				this.#report(error, {phase: 'load', storageKey: group.metaKey ?? group.bodyKey});
				this.#safeRemove(group.bodyKey ?? bodyStorageKeyForId(id));
				this.#safeRemove(group.metaKey ?? metaStorageKeyForId(id));
			}
		}

		this.#enforceCountCap();
	}

	#readPair(bodyKey: string | undefined, metaKey: string | undefined): CachedEntry | undefined {
		if (bodyKey === undefined || metaKey === undefined) {
			return undefined;
		}

		const body = this.#storage.getItem(bodyKey);
		const meta = this.#readMeta(metaKey);
		if (body === undefined || meta === undefined) {
			return undefined;
		}

		if (!matchesChecksum(body, meta.checksum)) {
			return undefined;
		}

		if (typeof meta.key !== 'string' || typeof meta.account !== 'string'
			|| typeof meta.method !== 'string' || typeof meta.path !== 'string'
			|| typeof meta.createdAt !== 'number' || !Number.isFinite(meta.createdAt)) {
			return undefined;
		}

		return {
			key: meta.key,
			account: meta.account,
			method: normalizeMethod(meta.method),
			path: meta.path,
			body,
			status: typeof meta.status === 'number' ? meta.status : 200,
			statusText: typeof meta.statusText === 'string' ? meta.statusText : '',
			headers: meta.headers ?? {},
			createdAt: meta.createdAt,
			lastUsedAt: typeof meta.lastUsedAt === 'number' && Number.isFinite(meta.lastUsedAt)
				? meta.lastUsedAt
				: meta.createdAt,
		};
	}

	#readMeta(metaKey: string): CacheMeta | undefined {
		const raw = this.#storage.getItem(metaKey);
		if (raw === undefined) {
			return undefined;
		}

		try {
			const parsed: unknown = JSON.parse(raw);
			if (typeof parsed !== 'object' || parsed === null) {
				return undefined;
			}

			return parsed as CacheMeta;
		} catch {
			return undefined;
		}
	}

	#handleStorageChange(change: CacheStorageChange): void {
		if (!isCacheStorageKey(change.key)) {
			return;
		}

		const parsed = parseStorageKey(change.key);
		if (parsed === undefined) {
			return;
		}

		try {
			if (change.value === undefined) {
				// A key was removed in another tab. The meta key is the commit
				// marker; its disappearance means the whole entry is gone.
				if (parsed.kind === 'meta') {
					const key = this.#idToKey.get(parsed.id);
					const entry = key === undefined ? undefined : this.#entries.get(key);
					if (entry !== undefined) {
						this.#entries.delete(entry.key);
						this.#idToKey.delete(parsed.id);
						this.#dirty.delete(entry.key);
						this.stats.evicted += 1;
						this.#emit({type: 'delete', key: entry.key, reason: 'storage'});
					}
				}

				return;
			}

			const entry = this.#readPair(bodyStorageKeyForId(parsed.id), metaStorageKeyForId(parsed.id));
			if (entry === undefined) {
				// During a synchronous linked-bus simulation the body event can
				// arrive before the meta write; the later meta event reconciles.
				return;
			}

			this.#entries.set(entry.key, entry);
			this.#idToKey.set(parsed.id, entry.key);
			this.#emit({type: 'set', key: entry.key, entry});
		} catch (error) {
			this.#report(error, {phase: 'storage-event', storageKey: change.key});
		}
	}

	#toMeta(entry: CachedEntry): CacheMeta {
		return {
			key: entry.key,
			account: entry.account,
			method: entry.method,
			path: entry.path,
			status: entry.status,
			statusText: entry.statusText,
			headers: {...entry.headers},
			createdAt: entry.createdAt,
			lastUsedAt: entry.lastUsedAt,
			checksum: computeChecksum(entry.body),
		};
	}

	#emit(event: DataCacheEvent): void {
		for (const listener of this.#listeners) {
			try {
				listener(event);
			} catch (error) {
				this.#report(error, {phase: 'load', entryKey: event.key});
			}
		}
	}

	#report(error: unknown, context: DataCacheErrorContext): void {
		if (this.#onError === undefined) {
			return;
		}

		try {
			this.#onError(error, context);
		} catch {
			// An error observer must not break the cache chain.
		}
	}
}
