import {DataCache} from './data-cache.js';
import type {DataCacheOptions} from './types.js';

export {DataCache} from './data-cache.js';
export {
	createCachedClient, cachedFetch, cachedJson, resolveCachePath, ANONYMOUS_ACCOUNT,
} from './cached-client.js';
export type {CachedClient, CachedClientOptions, CachedRequestOptions} from './cached-client.js';
export {
	LocalStorageCacheStorage,
	MemoryCacheStorage,
	MemoryStorageBus,
	createLinkedMemoryStorages,
	createDefaultCacheStorage,
} from './storage.js';
export type {
	CacheStorageAdapter,
	CacheStorageChange,
	CacheStorageChangeListener,
} from './types.js';
export type {MemoryCacheStorageOptions} from './storage.js';
export {computeChecksum, matchesChecksum, CHECKSUM_ALGORITHM} from './checksum.js';
export type {CacheChecksum} from './checksum.js';
export {
	compositeCacheKey,
	normalizeMethod,
	bodyStorageKey,
	metaStorageKey,
	parseStorageKey,
	isCacheStorageKey,
	storageId,
	CACHE_KEY_PREFIX,
} from './key.js';
export type {CacheKeyParts, ParsedStorageKey} from './key.js';
export type {
	CachedEntry,
	CacheEntryInput,
	CacheMeta,
	DataCacheOptions,
	DataCacheStats,
	DataCacheEvent,
	DataCacheListener,
	DataCacheErrorContext,
	DataCacheErrorPhase,
	CacheEvictionReason,
} from './types.js';

/** Functional constructor for {@link DataCache}. */
export function createDataCache(options?: DataCacheOptions): DataCache {
	return new DataCache(options);
}
