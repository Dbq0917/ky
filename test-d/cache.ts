import {expectTypeOf} from 'expect-type';
import {
	type DataCache,
	createDataCache,
	createCachedClient,
	cachedFetch,
	cachedJson,
	type MemoryCacheStorage,
	createLinkedMemoryStorages,
	type CachedClient,
	type CachedEntry,
	type CachedRequestOptions,
	type DataCacheOptions,
} from 'ky';

const cacheOptions: DataCacheOptions = {
	ttl: 60_000,
	maxEntries: 50,
	flushBatchSize: 10,
	now: () => Date.now(),
	onError(_error, context) {
		expectTypeOf(context.phase).toEqualTypeOf<
		'load' | 'storage-event' | 'write-body' | 'write-meta' | 'flush' | 'evict' | 'account-clear'
		>();
	},
};

const cache = createDataCache(cacheOptions);
expectTypeOf(cache).toEqualTypeOf<DataCache>();
expectTypeOf(cache.size).toEqualTypeOf<number>();
expectTypeOf(cache.ttl).toEqualTypeOf<number>();

const client = createCachedClient({cache, account: 'alice', baseUrl: 'https://api.example.com'});
expectTypeOf(client).toEqualTypeOf<CachedClient>();
expectTypeOf(client.account).toEqualTypeOf<string | undefined>();

const requestOptions: CachedRequestOptions = {
	account: 'bob',
	ttl: 1000,
	refresh: true,
	useCache: false,
	cacheKey: 'products',
	method: 'POST',
};
expectTypeOf(requestOptions.account).toEqualTypeOf<string | undefined>();

expectTypeOf(cachedFetch('https://example.com/products', requestOptions)).toEqualTypeOf<Promise<Response>>();
expectTypeOf(cachedJson<{total: number}>('https://example.com/products')).toEqualTypeOf<Promise<{total: number}>>();

const response = await client.get('/products');
expectTypeOf(response).toEqualTypeOf<Response>();
const products = await client.json<Array<{id: number}>>('/products');
expectTypeOf(products).toEqualTypeOf<Array<{id: number}>>();
await client.logout();

const storages = createLinkedMemoryStorages(2);
expectTypeOf(storages).toEqualTypeOf<MemoryCacheStorage[]>();

const entry: CachedEntry = {
	key: '["alice","GET","https://example.com/products"]',
	account: 'alice',
	method: 'GET',
	path: 'https://example.com/products',
	body: '{}',
	status: 200,
	statusText: 'OK',
	headers: {'content-type': 'application/json'},
	createdAt: 1,
	lastUsedAt: 1,
};
expectTypeOf(entry.status).toEqualTypeOf<number>();
expectTypeOf(entry.headers).toEqualTypeOf<Record<string, string>>();
