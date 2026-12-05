import ky from '../index.js';
import type {KyInstance} from '../types/ky.js';
import type {Input, Options as KyOptions, SearchParamsOption} from '../types/options.js';
import {DataCache} from './data-cache.js';
import {compositeCacheKey, normalizeMethod} from './key.js';
import type {CachedEntry, DataCacheOptions} from './types.js';

/** Scope used when no account is configured; real callers should pass a user/tenant id. */
export const ANONYMOUS_ACCOUNT = 'anonymous';

/** Cache-specific options accepted alongside ordinary ky options. */
export type CachedRequestOptions = {
	/** Account/tenant scope for this call; overrides the client default. */
	account?: string;
	/** Freshness window in milliseconds for this lookup; overrides the cache TTL. */
	ttl?: number;
	/** Bypass the fresh cache read, fetch from network and overwrite the entry. */
	refresh?: boolean;
	/** Set to `false` to skip the cache for this call (always hits the network). */
	useCache?: boolean;
	/** Override the path identity used in the cache key (defaults to the resolved URL). */
	cacheKey?: string;
} & KyOptions;

export type CachedClientOptions = {
	/** Shared cache engine. A private one is created when omitted. */
	cache?: DataCache;
	/** Default account scope for calls that do not specify `account`. */
	account?: string;
	/** Default freshness window; also used by the auto-created cache. */
	ttl?: number;
	/** Entry cap for the auto-created cache. */
	maxEntries?: number;
	/** Storage for the auto-created cache. */
	storage?: DataCacheOptions['storage'];
	/** Clock for the auto-created cache. */
	now?: DataCacheOptions['now'];
	/** Existing ky instance to wrap. When omitted the client builds its own. */
	ky?: KyInstance;
	/** Default ky options for the client-built instance. */
	kyOptions?: Partial<KyOptions>;
	/** Default `baseUrl` for the client-built ky instance and cache key resolution. */
	baseUrl?: string | URL;
	/** Default `prefix` for the client-built ky instance and cache key resolution. */
	prefix?: string;
};

export type CachedClient = {
	readonly cache: DataCache;
	readonly account: string | undefined;
	/** Fetch with cache-first semantics; resolves to a fresh `Response` the caller may consume once. */
	request(input: Input, options?: CachedRequestOptions): Promise<Response>;
	get(input: Input, options?: CachedRequestOptions): Promise<Response>;
	post(input: Input, options?: CachedRequestOptions): Promise<Response>;
	put(input: Input, options?: CachedRequestOptions): Promise<Response>;
	patch(input: Input, options?: CachedRequestOptions): Promise<Response>;
	delete(input: Input, options?: CachedRequestOptions): Promise<Response>;
	head(input: Input, options?: CachedRequestOptions): Promise<Response>;
	/** Fetch and parse JSON, mirroring `ky(url).json()`. */
	json<T = unknown>(input: Input, options?: CachedRequestOptions): Promise<T>;
	/** Fetch and read the body as text. */
	text(input: Input, options?: CachedRequestOptions): Promise<string>;
	/** Change the default account scope (e.g. after login). Pass `undefined` for the anonymous scope. */
	setAccount(account: string | undefined): void;
	/** Delete every cached entry of one account (defaults to the active account). */
	clearAccount(account?: string): void;
	/** Log out: wipe the active account's cached data and drop the active scope. */
	logout(): void;
	/** Wait for all pending durable writes to finish. */
	flush(): Promise<void>;
};

type FetchOutcome =
	| {readonly kind: 'entry'; readonly entry: CachedEntry}
	| {readonly kind: 'response'; readonly response: Response};

type ResolvedKeyContext = {
	baseUrl?: string | URL | undefined;
	prefix?: string | URL | undefined;
};

function assertAccount(value: string | undefined): asserts value is string | undefined {
	if (value === null) {
		throw new TypeError('The `account` option must be a string or undefined; null is not accepted.');
	}

	if (value !== undefined && (typeof value !== 'string' || value.length === 0)) {
		throw new TypeError('The `account` option must be a non-empty string or undefined.');
	}
}

function applySearchParameters(href: string, search: SearchParamsOption | undefined): string {
	if (search === undefined) {
		return href;
	}

	const url = new URL(href);
	if (typeof search === 'string') {
		const query = search.replace(/^\?/, '');
		if (query !== '') {
			url.search = url.search ? `${url.search}&${query}` : `?${query}`;
		}

		return url.href;
	}

	if (search instanceof URLSearchParams) {
		for (const [key, value] of search.entries()) {
			url.searchParams.append(key, value);
		}

		return url.href;
	}

	if (Array.isArray(search)) {
		for (const pair of search) {
			const [key, value] = pair as ReadonlyArray<string | number | boolean>;
			url.searchParams.append(String(key ?? ''), String(value ?? ''));
		}

		return url.href;
	}

	for (const [key, value] of Object.entries(search)) {
		if (value === undefined) {
			continue;
		}

		if (Array.isArray(value)) {
			for (const item of value) {
				url.searchParams.append(key, String(item));
			}
		} else {
			url.searchParams.append(key, String(value));
		}
	}

	return url.href;
}

/**
 * Resolve the path identity for the cache key using the same prefix/baseUrl
 * rules as ky v2. A caller can always pass `cacheKey` to override it.
 */
export function resolveCachePath(input: Input, options: CachedRequestOptions = {}, clientDefaults: ResolvedKeyContext = {}): string {
	const prefix = options.prefix ?? clientDefaults.prefix;
	const baseUrl = options.baseUrl ?? clientDefaults.baseUrl;
	const prefixText = typeof prefix === 'string' ? prefix : prefix?.href;

	if (typeof input === 'string') {
		let resolved = input;
		if (prefixText !== undefined && prefixText !== '') {
			const normalizedPrefix = prefixText.replace(/\/+$/, '');
			resolved = `${normalizedPrefix}/${resolved.replace(/^\/+/, '')}`;
		}

		if (baseUrl !== undefined) {
			const isAbsolute = /^[a-z][\d+.a-z-]*:/i.test(resolved) || resolved.startsWith('//');
			if (!isAbsolute) {
				const base = typeof baseUrl === 'string' ? baseUrl : baseUrl.href;
				resolved = new URL(resolved, base).href;
			}
		}

		return applySearchParameters(resolved, options.searchParams);
	}

	if (input instanceof URL) {
		return applySearchParameters(input.href, options.searchParams);
	}

	return applySearchParameters(input.url, options.searchParams);
}

function headersToRecord(headers: Headers): Record<string, string> {
	const record: Record<string, string> = {};
	for (const [key, value] of headers.entries()) {
		record[key] = value;
	}

	return record;
}

function responseFromEntry(entry: CachedEntry): Response {
	return new Response(entry.body, {
		status: entry.status,
		statusText: entry.statusText,
		headers: new Headers(entry.headers),
	});
}

class CachedClientImpl implements CachedClient {
	readonly cache: DataCache;
	readonly #ky: KyInstance;
	readonly #ttl: number;
	readonly #defaults: ResolvedKeyContext;
	#activeAccount: string | undefined;
	readonly #inflight = new Map<string, Promise<FetchOutcome>>();

	constructor(options: Required<Pick<CachedClientOptions, 'cache' | 'ky'>> & CachedClientOptions) {
		this.cache = options.cache;
		this.#ky = options.ky;
		this.#ttl = options.ttl ?? this.cache.ttl;
		this.#activeAccount = options.account;
		this.#defaults = {baseUrl: options.baseUrl, prefix: options.prefix};
	}

	get account(): string | undefined {
		return this.#activeAccount;
	}

	setAccount(account: string | undefined): void {
		assertAccount(account);
		this.#activeAccount = account;
	}

	clearAccount(account?: string): void {
		const scope = account ?? this.#activeAccount ?? ANONYMOUS_ACCOUNT;
		assertAccount(scope);
		this.cache.clearAccount(scope);
	}

	logout(): void {
		this.cache.clearAccount(this.#activeAccount ?? ANONYMOUS_ACCOUNT);
		this.#activeAccount = undefined;
	}

	async flush(): Promise<void> {
		await this.cache.flush();
	}

	async request(input: Input, options: CachedRequestOptions = {}): Promise<Response> {
		return this.#request(input, options);
	}

	async get(input: Input, options: CachedRequestOptions = {}): Promise<Response> {
		return this.#request(input, {...options, method: 'GET'});
	}

	async post(input: Input, options: CachedRequestOptions = {}): Promise<Response> {
		return this.#request(input, {...options, method: 'POST'});
	}

	async put(input: Input, options: CachedRequestOptions = {}): Promise<Response> {
		return this.#request(input, {...options, method: 'PUT'});
	}

	async patch(input: Input, options: CachedRequestOptions = {}): Promise<Response> {
		return this.#request(input, {...options, method: 'PATCH'});
	}

	async delete(input: Input, options: CachedRequestOptions = {}): Promise<Response> {
		return this.#request(input, {...options, method: 'DELETE'});
	}

	async head(input: Input, options: CachedRequestOptions = {}): Promise<Response> {
		return this.#request(input, {...options, method: 'HEAD'});
	}

	async json<T = unknown>(input: Input, options: CachedRequestOptions = {}): Promise<T> {
		const response = await this.#request(input, options);
		return await response.json() as T;
	}

	async text(input: Input, options: CachedRequestOptions = {}): Promise<string> {
		const response = await this.#request(input, options);
		return response.text();
	}

	async #request(input: Input, options: CachedRequestOptions): Promise<Response> {
		assertAccount(options.account);

		const account = options.account ?? this.#activeAccount ?? ANONYMOUS_ACCOUNT;
		const method = normalizeMethod(options.method ?? (input instanceof Request ? input.method : 'GET'));
		const path = options.cacheKey ?? resolveCachePath(input, options, this.#defaults);
		const key = compositeCacheKey({account, method, path});
		const cacheEnabled = options.useCache !== false;
		const ttl = options.ttl ?? this.#ttl;

		if (cacheEnabled && options.refresh !== true) {
			const fresh = this.cache.getFresh(key, ttl);
			if (fresh !== undefined) {
				return responseFromEntry(fresh);
			}
		}

		if (cacheEnabled) {
			const pending = this.#inflight.get(key);
			if (pending !== undefined) {
				this.cache.stats.deduped += 1;
				const outcome = await pending;
				return outcome.kind === 'entry'
					? responseFromEntry(outcome.entry)
					: outcome.response;
			}
		}

		const kyOptions: KyOptions = {...options};
		delete (kyOptions as Partial<CachedRequestOptions>).account;
		delete (kyOptions as Partial<CachedRequestOptions>).ttl;
		delete (kyOptions as Partial<CachedRequestOptions>).refresh;
		delete (kyOptions as Partial<CachedRequestOptions>).useCache;
		delete (kyOptions as Partial<CachedRequestOptions>).cacheKey;

		const operation = this.#fetchAndStore(input, kyOptions, {
			account, method, path, cacheEnabled,
		});
		if (cacheEnabled) {
			this.#inflight.set(key, operation);
		}

		try {
			const outcome = await operation;
			return outcome.kind === 'entry'
				? responseFromEntry(outcome.entry)
				: outcome.response;
		} finally {
			if (cacheEnabled) {
				this.#inflight.delete(key);
			}
		}
	}

	async #fetchAndStore(
		input: Input,
		kyOptions: KyOptions,
		identity: {account: string; method: string; path: string; cacheEnabled: boolean},
	): Promise<FetchOutcome> {
		const response = await this.#ky(input, kyOptions);

		if (!identity.cacheEnabled || !response.ok) {
			return {kind: 'response', response};
		}

		const body = await response.text();
		const entry = this.cache.set({
			account: identity.account,
			method: identity.method,
			path: identity.path,
			body,
			status: response.status,
			statusText: response.statusText,
			headers: headersToRecord(response.headers),
		});

		await this.cache.flush();
		return {kind: 'entry', entry};
	}
}

/** Create a cache-first fetch client built on top of ky. */
export function createCachedClient(options: CachedClientOptions = {}): CachedClient {
	const cache = options.cache ?? new DataCache({
		...(options.storage === undefined ? {} : {storage: options.storage}),
		...(options.ttl === undefined ? {} : {ttl: options.ttl}),
		...(options.maxEntries === undefined ? {} : {maxEntries: options.maxEntries}),
		...(options.now === undefined ? {} : {now: options.now}),
	});

	const kyInstance = options.ky ?? ky.create({
		...options.kyOptions,
		...(options.baseUrl === undefined ? {} : {baseUrl: options.baseUrl}),
		...(options.prefix === undefined ? {} : {prefix: options.prefix}),
	});

	return new CachedClientImpl({
		cache,
		ky: kyInstance,
		...(options.account === undefined ? {} : {account: options.account}),
		...(options.ttl === undefined ? {} : {ttl: options.ttl}),
		...(options.baseUrl === undefined ? {} : {baseUrl: options.baseUrl}),
		...(options.prefix === undefined ? {} : {prefix: options.prefix}),
	});
}

let defaultClient: CachedClient | undefined;

function getDefaultClient(): CachedClient {
	defaultClient ??= createCachedClient();
	return defaultClient;
}

/** Convenience cache-first fetch using a process-wide default cache. */
export async function cachedFetch(input: Input, options?: CachedRequestOptions): Promise<Response> {
	return getDefaultClient().request(input, options);
}

/** Convenience cache-first JSON fetch using a process-wide default cache. */
export async function cachedJson<T = unknown>(input: Input, options?: CachedRequestOptions): Promise<T> {
	return getDefaultClient().json<T>(input, options);
}
