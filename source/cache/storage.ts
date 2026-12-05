import type {
	CacheStorageAdapter,
	CacheStorageChange,
	CacheStorageChangeListener,
} from './types.js';

/**
 * Browser-backed adapter. `localStorage` is persistent across tabs, restarts
 * and reconnects, and the `storage` event notifies every other tab of a change.
 * The DOM API returns `null` for missing keys; that boundary is normalized to
 * `undefined` so the cache itself only ever uses `undefined` for absence.
 */
export class LocalStorageCacheStorage implements CacheStorageAdapter {
	readonly #storage: Storage;
	readonly #listeners = new Set<CacheStorageChangeListener>();
	#unsubscribeDom: (() => void) | undefined;

	constructor(storage?: Storage) {
		const resolved = storage ?? globalThis.localStorage;
		if (resolved === undefined) {
			throw new TypeError('A `Storage` backing store is required; pass one or use the in-memory adapter outside the browser.');
		}

		this.#storage = resolved;
	}

	getItem(key: string): string | undefined {
		return this.#storage.getItem(key) ?? undefined;
	}

	setItem(key: string, value: string): void {
		this.#storage.setItem(key, value);
	}

	removeItem(key: string): void {
		this.#storage.removeItem(key);
	}

	keys(): string[] {
		const keys: string[] = [];
		for (let index = 0; index < this.#storage.length; index += 1) {
			const key = this.#storage.key(index);
			if (key !== null) {
				keys.push(key);
			}
		}

		return keys;
	}

	subscribe(listener: CacheStorageChangeListener): () => void {
		this.#listeners.add(listener);
		this.#ensureDomListener();

		return () => {
			this.#listeners.delete(listener);
			if (this.#listeners.size === 0) {
				this.#unsubscribeDom?.();
				this.#unsubscribeDom = undefined;
			}
		};
	}

	#ensureDomListener(): void {
		if (this.#unsubscribeDom !== undefined || typeof globalThis.addEventListener !== 'function') {
			return;
		}

		const handler = (event: StorageEvent): void => {
			if (event.key === null) {
				// `localStorage.clear()` has no single key; the cache never calls clear().
				return;
			}

			const change: CacheStorageChange = {key: event.key, value: event.newValue ?? undefined};
			for (const listener of this.#listeners) {
				listener(change);
			}
		};

		globalThis.addEventListener('storage', handler);
		this.#unsubscribeDom = () => {
			globalThis.removeEventListener('storage', handler);
		};
	}
}

/**
 * Shared bus for the in-memory adapter. Mutations through one adapter are
 * fanned out to every OTHER registered adapter, mirroring the browser rule
 * that a `storage` event is not delivered to the tab that performed the write.
 */
export class MemoryStorageBus {
	readonly #adapters = new Set<MemoryCacheStorage>();

	register(adapter: MemoryCacheStorage): void {
		this.#adapters.add(adapter);
	}

	unregister(adapter: MemoryCacheStorage): void {
		this.#adapters.delete(adapter);
	}

	publish(change: CacheStorageChange, sender: MemoryCacheStorage): void {
		for (const adapter of this.#adapters) {
			if (adapter !== sender) {
				adapter.receiveChange(change);
			}
		}
	}
}

export type MemoryCacheStorageOptions = {
	/** Shared backing map; adapters linked to the same map see each other's data. */
	items?: Map<string, string>;
	/** Optional cross-tab event bus. */
	bus?: MemoryStorageBus;
};

/**
 * In-memory adapter for Node tests and non-browser runtimes. Pass the same
 * `items` map (and optionally a {@link MemoryStorageBus}) to several
 * instances to simulate multiple tabs sharing persistent storage.
 */
export class MemoryCacheStorage implements CacheStorageAdapter {
	readonly #items: Map<string, string>;
	readonly #bus: MemoryStorageBus | undefined;
	readonly #listeners = new Set<CacheStorageChangeListener>();

	constructor(options: MemoryCacheStorageOptions = {}) {
		this.#items = options.items ?? new Map<string, string>();
		this.#bus = options.bus;
	}

	getItem(key: string): string | undefined {
		return this.#items.get(key);
	}

	setItem(key: string, value: string): void {
		this.#items.set(key, value);
		this.#bus?.publish({key, value}, this);
	}

	removeItem(key: string): void {
		this.#items.delete(key);
		this.#bus?.publish({key, value: undefined}, this);
	}

	keys(): string[] {
		return [...this.#items.keys()];
	}

	subscribe(listener: CacheStorageChangeListener): () => void {
		this.#listeners.add(listener);
		return () => {
			this.#listeners.delete(listener);
		};
	}

	/** Called by the bus for a change made through another adapter. */
	receiveChange(change: CacheStorageChange): void {
		for (const listener of this.#listeners) {
			listener(change);
		}
	}
}

/**
 * Create `count` adapters backed by one map and one event bus, ready to act as
 * several browser tabs against the same origin.
 */
export function createLinkedMemoryStorages(count = 2): MemoryCacheStorage[] {
	const items = new Map<string, string>();
	const bus = new MemoryStorageBus();
	const storages: MemoryCacheStorage[] = [];

	for (let index = 0; index < count; index += 1) {
		const storage = new MemoryCacheStorage({items, bus});
		bus.register(storage);
		storages.push(storage);
	}

	return storages;
}

/** Pick the durable adapter for the current runtime: `localStorage` in a browser, memory otherwise. */
export function createDefaultCacheStorage(): CacheStorageAdapter {
	if (typeof globalThis !== 'undefined' && globalThis.localStorage !== undefined) {
		return new LocalStorageCacheStorage(globalThis.localStorage);
	}

	return new MemoryCacheStorage();
}
