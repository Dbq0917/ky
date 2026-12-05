import {Buffer} from 'node:buffer';
import test, {type ExecutionContext} from 'ava';
import ky from '../source/index.js';
import {
	DataCache,
	createCachedClient,
	MemoryCacheStorage,
	MemoryStorageBus,
	createLinkedMemoryStorages,
	computeChecksum,
	matchesChecksum,
	compositeCacheKey,
	parseStorageKey,
	bodyStorageKey,
	metaStorageKey,
	resolveCachePath, type CacheStorageAdapter,
} from '../source/cache/index.js';
import {createHttpTestServer} from './helpers/create-http-test-server.js';

type Clock = {
	now: () => number;
	advance: (milliseconds: number) => void;
};

function createClock(start = 1_700_000_000_000): Clock {
	let current = start;
	return {
		now: () => current,
		advance(milliseconds) {
			current += milliseconds;
		},
	};
}

type ProductServer = {
	server: Awaited<ReturnType<typeof createHttpTestServer>>;
	hits: {
		products: number;
		productById: Map<string, number>;
		permissions: number;
		orders: number;
		postProducts: number;
	};
};

async function createProductServer(t: ExecutionContext): Promise<ProductServer> {
	const server = await createHttpTestServer(t);
	const hits: ProductServer['hits'] = {
		products: 0,
		productById: new Map(),
		permissions: 0,
		orders: 0,
		postProducts: 0,
	};

	server.get('/api/products', (_request, response) => {
		hits.products += 1;
		response.json({
			total: 2,
			products: [
				{id: 1, name: 'Widget'},
				{id: 2, name: 'Gadget'},
			],
		});
	});

	server.get('/api/products/:id', (request, response) => {
		const id = String(request.params.id);
		hits.productById.set(id, (hits.productById.get(id) ?? 0) + 1);
		response.json({id, name: `Product ${id}`});
	});

	server.get('/api/permissions', (_request, response) => {
		hits.permissions += 1;
		response.json({roles: ['admin', 'viewer']});
	});

	server.get('/api/orders', (_request, response) => {
		hits.orders += 1;
		response.json({orders: [{id: 'o1'}]});
	});

	server.post('/api/products', (request, response) => {
		hits.postProducts += 1;
		response.status(201).json({created: true, body: request.body});
	});

	return {server, hits};
}

function createClientWithStorage(storage: CacheStorageAdapter, options: {
	ttl?: number;
	maxEntries?: number;
	now?: () => number;
	baseUrl?: string;
	flushBatchSize?: number;
} = {}) {
	const cache = new DataCache({
		storage,
		...(options.ttl === undefined ? {} : {ttl: options.ttl}),
		...(options.maxEntries === undefined ? {} : {maxEntries: options.maxEntries}),
		...(options.now === undefined ? {} : {now: options.now}),
		...(options.flushBatchSize === undefined ? {} : {flushBatchSize: options.flushBatchSize}),
	});
	const client = createCachedClient({
		cache,
		...(options.baseUrl === undefined ? {} : {baseUrl: options.baseUrl}),
	});
	return {cache, client};
}

function metaRecords(storage: CacheStorageAdapter): Array<Record<string, unknown>> {
	return storage.keys()
		.filter(key => parseStorageKey(key)?.kind === 'meta')
		.map(key => JSON.parse(storage.getItem(key) ?? '{}') as Record<string, unknown>);
}

test('fresh response is served from the local cache and the address is hit once', async t => {
	const {server, hits} = await createProductServer(t);
	const storage = new MemoryCacheStorage();
	const {cache, client} = createClientWithStorage(storage, {baseUrl: server.url});
	t.teardown(() => {
		cache.dispose();
	});

	const first = await client.json<{total: number; products: Array<{id: number}>}>('/api/products');
	const second = await client.json<{total: number; products: Array<{id: number}>}>('/api/products');

	t.deepEqual(first, {total: 2, products: [{id: 1, name: 'Widget'}, {id: 2, name: 'Gadget'}]});
	t.deepEqual(second, first);
	t.is(hits.products, 1);
	t.is(cache.size, 1);
	t.is(cache.stats.reads, 1);
	t.is(storage.keys().length, 2, 'one body key and one summary key');
});

test('entries are separated by account, method and path', async t => {
	const {server, hits} = await createProductServer(t);
	const storage = new MemoryCacheStorage();
	const {cache, client} = createClientWithStorage(storage, {baseUrl: server.url});
	t.teardown(() => {
		cache.dispose();
	});

	await client.json('/api/products', {account: 'alice'});
	await client.json('/api/products/1', {account: 'alice'});
	await client.json('/api/products', {account: 'bob'});
	await client.json('/api/products', {account: 'alice', method: 'POST'});
	// Repeat the first call: must stay cached for alice/GET.
	await client.json('/api/products', {account: 'alice'});

	t.is(cache.size, 4);
	t.is(hits.products, 2, 'alice GET list and bob GET list are different entries');
	t.is(hits.productById.get('1'), 1);
	t.is(hits.postProducts, 1);

	const triples = metaRecords(storage)
		.map(meta => [meta.account, meta.method, meta.path] as const)
		.sort((left, right) => JSON.stringify(left).localeCompare(JSON.stringify(right)));
	t.deepEqual(triples, [
		['alice', 'GET', `${server.url}/api/products`],
		['alice', 'GET', `${server.url}/api/products/1`],
		['alice', 'POST', `${server.url}/api/products`],
		['bob', 'GET', `${server.url}/api/products`],
	]);
});

test('concurrent identical calls share one in-flight request', async t => {
	const {server, hits} = await createProductServer(t);
	const storage = new MemoryCacheStorage();
	const {cache, client} = createClientWithStorage(storage, {baseUrl: server.url});
	t.teardown(() => {
		cache.dispose();
	});

	const results = await Promise.all(
		Array.from({length: 10}, async () => client.json<{total: number}>('/api/products')),
	);

	t.is(hits.products, 1);
	t.is(cache.stats.deduped, 9);
	t.true(results.every(result => result.total === 2));
});

test('interleaved list and detail clicks never repeat the same address', async t => {
	const {server, hits} = await createProductServer(t);
	const storage = new MemoryCacheStorage();
	const {cache, client} = createClientWithStorage(storage, {baseUrl: server.url});
	t.teardown(() => {
		cache.dispose();
	});

	await Promise.all([
		...Array.from({length: 6}, async () => client.json('/api/products')),
		...Array.from({length: 6}, async () => client.json('/api/products/7')),
	]);
	// A second round after the concurrent burst is served from cache.
	await Promise.all([
		client.json('/api/products'),
		client.json('/api/products/7'),
	]);

	t.is(hits.products, 1);
	t.is(hits.productById.get('7'), 1);
	t.is(cache.size, 2);
});

test('entries past their timestamp are not served and trigger a refetch', async t => {
	const {server, hits} = await createProductServer(t);
	const clock = createClock();
	const storage = new MemoryCacheStorage();
	const {cache, client} = createClientWithStorage(storage, {baseUrl: server.url, ttl: 1000, now: clock.now});
	t.teardown(() => {
		cache.dispose();
	});

	const key = compositeCacheKey({account: 'anonymous', method: 'GET', path: `${server.url}/api/products`});

	await client.json('/api/products');
	t.is(hits.products, 1);
	const firstCreatedAt = cache.getFresh(key)?.createdAt;
	t.is(firstCreatedAt, clock.now());

	clock.advance(999);
	await client.json('/api/products');
	t.is(hits.products, 1, 'still fresh at 999ms');

	clock.advance(2);
	const refreshed = await client.json<{total: number}>('/api/products');
	t.is(refreshed.total, 2);
	t.is(hits.products, 2, 'expired entry is not given out; network refetch happens');
	const secondCreatedAt = cache.getFresh(key)?.createdAt;
	t.not(secondCreatedAt, firstCreatedAt);
	t.is(secondCreatedAt, clock.now());
	t.true(cache.stats.misses >= 1);
});

test('a freshly opened instance reads durable data while the network is unavailable', async t => {
	const {server} = await createProductServer(t);
	const storage = new MemoryCacheStorage();
	const first = createClientWithStorage(storage, {baseUrl: server.url});
	t.teardown(() => {
		first.cache.dispose();
	});

	const payload = await first.client.json<{total: number}>('/api/products');
	t.is(payload.total, 2);

	// Simulate a restart / reopened tab with a brand-new cache hydrated from
	// the same persistent store, against a fetch that has no network.
	const restartedCache = new DataCache({storage});
	t.teardown(() => {
		restartedCache.dispose();
	});
	const offlineKy = ky.create({
		async fetch() {
			throw new TypeError('fetch failed: network disconnected');
		},
	});
	const restartedClient = createCachedClient({cache: restartedCache, ky: offlineKy});

	t.is(restartedCache.size, 1, 'entry was hydrated from the durable store');
	const cached = await restartedClient.json<{total: number; products: unknown[]}>(`${server.url}/api/products`);
	t.deepEqual(cached, payload);
});

test('other tabs receive live changes and a newly opened tab hydrates', async t => {
	const items = new Map<string, string>();
	const bus = new MemoryStorageBus();
	const storeA = new MemoryCacheStorage({items, bus});
	const storeB = new MemoryCacheStorage({items, bus});
	const storeC = new MemoryCacheStorage({items, bus});
	bus.register(storeA);
	bus.register(storeB);
	bus.register(storeC);

	const clock = createClock();
	const cacheA = new DataCache({storage: storeA, now: clock.now});
	const cacheB = new DataCache({storage: storeB, now: clock.now});
	t.teardown(() => {
		cacheA.dispose();
		cacheB.dispose();
	});

	const changes: string[] = [];
	cacheB.subscribe(event => {
		changes.push(event.type);
	});

	cacheA.set({
		account: 'alice', method: 'GET', path: 'https://example.com/api/products', body: '{"total":3}', createdAt: clock.now(),
	});
	await cacheA.flush();

	const key = compositeCacheKey({account: 'alice', method: 'GET', path: 'https://example.com/api/products'});
	t.is(cacheB.getFresh(key)?.body, '{"total":3}', 'already-open tab reconciles the storage event');
	t.true(changes.includes('set'));

	// Tab C opens after the write and reads the shared persistent store.
	const cacheC = new DataCache({storage: storeC, now: clock.now});
	t.teardown(() => {
		cacheC.dispose();
	});
	t.is(cacheC.size, 1);
	t.is(cacheC.getFresh(key)?.body, '{"total":3}');

	// CreateLinkedMemoryStorages gives the same two-tab setup out of the box.
	const [linkedA, linkedB] = createLinkedMemoryStorages(2);
	const linkedCacheA = new DataCache({storage: linkedA});
	const linkedCacheB = new DataCache({storage: linkedB});
	t.teardown(() => {
		linkedCacheA.dispose();
		linkedCacheB.dispose();
	});
	linkedCacheA.set({
		account: 'bob', method: 'GET', path: 'https://example.com/x', body: 'ok',
	});
	await linkedCacheA.flush();
	t.is(linkedCacheB.size, 1);
});

test('summary mismatch or malformed summary is treated as absent and does not affect other paths', async t => {
	const {server, hits} = await createProductServer(t);
	const storage = new MemoryCacheStorage();
	const writer = createClientWithStorage(storage, {baseUrl: server.url});
	t.teardown(() => {
		writer.cache.dispose();
	});

	await writer.client.json('/api/products');
	await writer.client.json('/api/permissions');

	const productEntry = writer.cache.snapshot().find(entry => entry.path.endsWith('/api/products'));
	const permissionsEntry = writer.cache.snapshot().find(entry => entry.path.endsWith('/api/permissions'));
	t.truthy(productEntry);
	t.truthy(permissionsEntry);

	// Corrupt the product body in place (a half-written response) while the
	// original summary still claims the old digest.
	storage.setItem(bodyStorageKey(productEntry!), '{"products":[{"id":1');
	// Plant a third path with a body but an unparseable summary.
	const ordersIdentity = {key: 'k-orders', account: 'anonymous', method: 'GET'};
	storage.setItem(bodyStorageKey(ordersIdentity), '{"orders":[]}');
	storage.setItem(metaStorageKey(ordersIdentity), '{not-json');

	const cache = new DataCache({storage});
	t.teardown(() => {
		cache.dispose();
	});

	t.is(cache.stats.corrupt, 2, 'tampered pair and broken summary pair are quarantined');
	t.is(cache.size, 1, 'only the untouched permissions path survives');
	t.is(cache.getFresh(compositeCacheKey({
		account: 'anonymous', method: 'GET', path: `${server.url}/api/permissions`,
	}))?.body, JSON.stringify({roles: ['admin', 'viewer']}));

	// The corrupt path is treated as absent: the client refetches and repairs it.
	const client = createCachedClient({cache, baseUrl: server.url});
	const repaired = await client.json<{total: number}>('/api/products');
	t.is(repaired.total, 2);
	t.is(hits.products, 2, 'corrupt product entry triggered a real refetch');
	t.is(hits.permissions, 1, 'healthy permissions path was never refetched');

	const repairedEntry = cache.snapshot().find(entry => entry.path.endsWith('/api/products'));
	t.truthy(repairedEntry);
	const metaRaw = storage.getItem(metaStorageKey(repairedEntry!));
	const meta = JSON.parse(metaRaw!) as {checksum: {hash: string; size: number}};
	t.true(matchesChecksum(repairedEntry!.body, meta.checksum));
	t.is(computeChecksum('half').size, Buffer.byteLength('half', 'utf8'));
	t.false(matchesChecksum('half-written', computeChecksum('other')));
});

test('count cap evicts the earliest entry and LRU touches change the order', async t => {
	const clock = createClock();
	const storage = new MemoryCacheStorage();
	const cache = new DataCache({storage, maxEntries: 3, now: clock.now});
	t.teardown(() => {
		cache.dispose();
	});

	for (let index = 0; index < 5; index += 1) {
		clock.advance(1000);
		cache.set({
			account: 'u', method: 'GET', path: `/p/${index}`, body: `body-${index}`,
		});
	}

	t.is(cache.size, 3);
	t.deepEqual(cache.snapshot().map(entry => entry.path), ['/p/2', '/p/3', '/p/4']);
	t.is(cache.stats.evicted, 2);
	await cache.flush();
	const durablePaths = metaRecords(storage).map(meta => meta.path);
	t.deepEqual(durablePaths.sort((left, right) => left.localeCompare(right)), ['/p/2', '/p/3', '/p/4']);

	// LRU touch: with a fresh cap-3 cache, reading /p/0 makes it newer than /p/1.
	const lruStorage = new MemoryCacheStorage();
	const lru = new DataCache({storage: lruStorage, maxEntries: 3, now: clock.now});
	t.teardown(() => {
		lru.dispose();
	});
	for (const path of ['/a', '/b', '/c']) {
		clock.advance(1000);
		lru.set({
			account: 'u', method: 'GET', path, body: path,
		});
	}

	clock.advance(1000);
	lru.getFresh(compositeCacheKey({account: 'u', method: 'GET', path: '/a'}));
	clock.advance(1000);
	lru.set({
		account: 'u', method: 'GET', path: '/d', body: '/d',
	});
	t.deepEqual(lru.snapshot().map(entry => entry.path).sort(), ['/a', '/c', '/d']);
});

test('dirty entries flush in batches and concurrent flushes coalesce', async t => {
	const storage = new MemoryCacheStorage();
	const cache = new DataCache({storage, flushBatchSize: 3});
	t.teardown(() => {
		cache.dispose();
	});

	for (let index = 0; index < 7; index += 1) {
		cache.set({
			account: 'u', method: 'GET', path: `/b/${index}`, body: `v${index}`,
		});
	}

	await cache.flush();
	t.is(cache.stats.batches, 3, 'seven entries with batch size 3 make three batches');
	t.is(storage.keys().length, 14);

	cache.set({
		account: 'u', method: 'GET', path: '/b/7', body: 'v7',
	});
	const firstFlush = cache.flush();
	const secondFlush = cache.flush();
	await Promise.all([firstFlush, secondFlush]);
	t.is(cache.stats.flushes, 2, 'the first flush pass plus the earlier completed pass');
});

class QuotaStorage implements CacheStorageAdapter {
	readonly items = new Map<string, string>();
	constructor(private readonly budgetBytes: number) {}

	getItem(key: string): string | undefined {
		return this.items.get(key);
	}

	setItem(key: string, value: string): void {
		let used = 0;
		for (const [existingKey, existingValue] of this.items) {
			if (existingKey !== key) {
				used += Buffer.byteLength(existingValue, 'utf8');
			}
		}

		const incoming = Buffer.byteLength(value, 'utf8');
		if (used + incoming > this.budgetBytes) {
			throw new DOMException('The quota has been exceeded.', 'QuotaExceededError');
		}

		this.items.set(key, value);
	}

	removeItem(key: string): void {
		this.items.delete(key);
	}

	keys(): string[] {
		return [...this.items.keys()];
	}
}

test('quota full: oldest entries are evicted and the newest batch is persisted', async t => {
	const clock = createClock();
	const storage = new QuotaStorage(700);
	const errors: unknown[] = [];
	const cache = new DataCache({
		storage,
		maxEntries: 50,
		now: clock.now,
		onError: error => errors.push(error),
	});
	t.teardown(() => {
		cache.dispose();
	});

	for (let index = 0; index < 8; index += 1) {
		clock.advance(1000);
		cache.set({
			account: 'u',
			method: 'GET',
			path: `/quota/${index}`,
			body: '{"ok":true}',
		});
		// Sequential durable writes are required to exercise quota eviction order.
		// eslint-disable-next-line no-await-in-loop
		await cache.flush();
	}

	t.true(errors.length > 0, 'the quota failure was observed at write time');
	t.true(
		errors.every(error => error instanceof DOMException && error.name === 'QuotaExceededError'),
		'all reported write errors are quota errors that recovery handles',
	);
	t.true(cache.stats.quotaRecoveries >= 1);

	const newestKey = compositeCacheKey({account: 'u', method: 'GET', path: '/quota/7'});
	t.truthy(cache.getFresh(newestKey), 'the newest entry survives and is served');
	t.is(cache.getFresh(compositeCacheKey({account: 'u', method: 'GET', path: '/quota/0'})), undefined);

	// A brand-new cache hydrates everything still on disk with valid summaries.
	const reopened = new DataCache({storage, now: clock.now});
	t.teardown(() => {
		reopened.dispose();
	});
	t.is(reopened.stats.corrupt, 0);
	t.true(reopened.size > 0);
	for (const entry of reopened.snapshot()) {
		const meta = JSON.parse(storage.getItem(metaStorageKey(entry)) ?? '{}') as {checksum?: unknown};
		t.truthy(meta.checksum);
	}
});

test('logout clears only the previous account while other accounts remain', async t => {
	const {server, hits} = await createProductServer(t);
	const storage = new MemoryCacheStorage();
	const {cache, client} = createClientWithStorage(storage, {baseUrl: server.url});
	t.teardown(() => {
		cache.dispose();
	});

	await client.json('/api/permissions', {account: 'alice'});
	await client.json('/api/permissions', {account: 'bob'});
	t.is(cache.size, 2);

	client.clearAccount('alice');
	t.is(cache.size, 1);
	const remaining = metaRecords(storage).map(meta => meta.account);
	t.deepEqual(remaining, ['bob']);

	// Alice's data is gone from the durable store; an offline fetch cannot resurrect it.
	const offlineKy = ky.create({
		async fetch() {
			throw new TypeError('offline');
		},
	});
	const aliceCache = new DataCache({storage});
	t.teardown(() => {
		aliceCache.dispose();
	});
	const aliceClient = createCachedClient({cache: aliceCache, ky: offlineKy});
	await t.throwsAsync(
		async () => aliceClient.json(`${server.url}/api/permissions`, {account: 'alice'}),
		{instanceOf: TypeError},
	);
	// Bob's scope still serves from the shared store without network.
	const bobClient = createCachedClient({cache: aliceCache, ky: offlineKy});
	const bobPermissions = await bobClient.json<{roles: string[]}>(`${server.url}/api/permissions`, {account: 'bob'});
	t.deepEqual(bobPermissions.roles, ['admin', 'viewer']);
	t.is(hits.permissions, 2, 'both accounts fetched once against the live server earlier');

	// Logout() wipes the active account and drops the scope.
	const carolStorage = new MemoryCacheStorage();
	const carolCache = new DataCache({storage: carolStorage});
	t.teardown(() => {
		carolCache.dispose();
	});
	carolCache.set({
		account: 'carol',
		method: 'GET',
		path: `${server.url}/api/permissions`,
		body: JSON.stringify({roles: ['carol-only']}),
	});
	await carolCache.flush();
	const accountClient = createCachedClient({cache: carolCache, account: 'carol'});
	t.is(carolCache.size, 1);
	accountClient.logout();
	t.is(accountClient.account, undefined);
	t.is(carolCache.size, 0);
	t.is(carolStorage.keys().length, 0, 'account data is removed from the durable store on logout');
});

test('null account or options are reported as named errors instead of falling back', t => {
	const storage = new MemoryCacheStorage();
	const cache = new DataCache({storage});
	t.teardown(() => {
		cache.dispose();
	});
	const client = createCachedClient({cache});

	t.throws(() => {
		client.setAccount(null as unknown as string);
	}, {message: /`account`/});
	t.throws(() => {
		cache.clearAccount(null as unknown as string);
	}, {message: /`account`/});
	t.throws(() => new DataCache({ttl: null} as unknown as Parameters<typeof DataCache>[0]), {message: /`ttl`/});
	t.throws(() => new DataCache({storage: null} as unknown as Parameters<typeof DataCache>[0]), {message: /`storage`/});

	return t.throwsAsync(
		async () => client.json('https://example.com/products', {account: null as unknown as string}),
		{message: /`account`/},
	);
});

test('cache key resolution follows baseUrl, prefix and search params', t => {
	t.is(
		resolveCachePath('products', {method: 'GET'}, {baseUrl: 'http://example.com/api/'}),
		'http://example.com/api/products',
	);
	t.is(
		resolveCachePath('/products', {searchParams: {page: 2, q: 'a b'}}, {baseUrl: 'http://example.com'}),
		'http://example.com/products?page=2&q=a+b',
	);
	t.is(
		resolveCachePath('users', {prefix: '/api/v1'}, {baseUrl: 'http://example.com'}),
		'http://example.com/api/v1/users',
	);
	t.is(
		resolveCachePath(new URL('http://example.com/absolute')),
		'http://example.com/absolute',
	);
});
