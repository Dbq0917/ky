import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import test from 'ava';
import express from 'express';
import {chromium, type Browser, type Page} from 'playwright';
import type {CachedClient} from '../source/cache/index.js';
import {createHttpTestServer} from './helpers/create-http-test-server.js';

const DIST_DIR = new URL('../distribution', import.meta.url).toString().replace(/^file:\/\//, '');

type CacheBrowserApi = {
	createCachedClient: (options?: Record<string, unknown>) => CachedClient;
};

declare global {
	// The page script exposes the built cache API on the window.
	// eslint-disable-next-line @typescript-eslint/consistent-type-definitions
	interface Window {
		__cacheApi?: CacheBrowserApi;
		__clientA?: CachedClient;
		__clientB?: CachedClient;
		__clientC?: CachedClient;
	}
}

const CACHE_SCRIPT = {
	type: 'module' as const,
	content: `
		import * as cacheModule from '/distribution/index.js';
		globalThis.__cacheApi = {
			createCachedClient: cacheModule.createCachedClient,
		};
	`,
};

async function addCacheScript(page: Page): Promise<void> {
	await page.addScriptTag(CACHE_SCRIPT);
	await page.waitForFunction(() => typeof globalThis.window?.__cacheApi?.createCachedClient === 'function');
}

/**
 * Use the Playwright-managed Chromium when available; otherwise fall back to a
 * pre-installed Chromium in the shared cache (the task image ships one even
 * when the npm-installed Playwright revision differs).
 */
async function launchChromium(): Promise<Browser> {
	const managedBrowser = await chromium.launch({headless: true}).catch(() => undefined);
	if (managedBrowser !== undefined) {
		return managedBrowser;
	}

	const roots = [
		process.env.PLAYWRIGHT_BROWSERS_PATH,
		path.join(os.homedir(), '.cache', 'ms-playwright'),
		'/home/feedback/.cache/ms-playwright',
	].flatMap(root => (root === undefined ? [] : [root]));

	const executablePath = roots.flatMap(root => {
		if (!fs.existsSync(root)) {
			return [];
		}

		return fs.readdirSync(root)
			.filter(name => name.startsWith('chromium-'))
			.map(name => path.join(root, name, 'chrome-linux', 'chrome'));
	}).find(candidate => fs.existsSync(candidate));

	if (executablePath === undefined) {
		throw new Error('A Chromium browser is required for the cache browser test');
	}

	return chromium.launch({headless: true, executablePath, args: ['--no-sandbox']});
}

test('localStorage cache carries data across tabs and live storage events', async t => {
	t.timeout(60_000);

	const server = await createHttpTestServer(t);
	server.use('/distribution', express.static(DIST_DIR));

	let productsHits = 0;
	let detailHits = 0;

	server.get('/', (_request, response) => {
		response.type('html').end('<html><body>cache cross-tab test</body></html>');
	});

	server.get('/api/products', (_request, response) => {
		productsHits += 1;
		response.json({total: 1, products: [{id: 1, name: 'Widget'}]});
	});

	server.get('/api/detail/9', (_request, response) => {
		detailHits += 1;
		response.json({id: '9', name: 'Detail nine'});
	});

	server.get('/__hits', (_request, response) => {
		response.json({productsHits, detailHits});
	});

	const browser = await launchChromium();
	const context = await browser.newContext();

	try {
		const pageA = await context.newPage();
		const pageB = await context.newPage();
		await pageA.goto(server.url);
		await pageB.goto(server.url);
		await addCacheScript(pageA);
		await addCacheScript(pageB);

		// Tab A fetches the product list once; the successful response is persisted.
		const products = await pageA.evaluate(async (origin: string) => {
			const client = globalThis.window.__cacheApi!.createCachedClient({baseUrl: origin});
			globalThis.window.__clientA = client;
			return client.json<{total: number; products: Array<{id: number; name: string}>}>('/api/products');
		}, server.url);
		t.deepEqual(products, {total: 1, products: [{id: 1, name: 'Widget'}]});

		// Tab B is a second tab on the same origin: its new cache hydrates from
		// localStorage and serves the list without touching the server.
		const productsInTabB = await pageB.evaluate(async (origin: string) => {
			const client = globalThis.window.__cacheApi!.createCachedClient({baseUrl: origin});
			globalThis.window.__clientB = client;
			return client.json<{total: number; products: Array<{id: number; name: string}>}>('/api/products');
		}, server.url);
		t.deepEqual(productsInTabB, products);

		const hitsAfterOpenResponse = await fetch(`${server.url}/__hits`);
		const hitsAfterOpen = await hitsAfterOpenResponse.json() as {productsHits: number; detailHits: number};
		t.is(hitsAfterOpen.productsHits, 1, 'the second tab used the persisted copy');

		// Tab C is already open with a live subscription. Tab A fetches a detail
		// path; the storage event reconciles Tab C's cache without a refetch.
		const pageC = await context.newPage();
		await pageC.goto(server.url);
		await addCacheScript(pageC);
		await pageC.evaluate((origin: string) => {
			globalThis.window.__clientC = globalThis.window.__cacheApi!.createCachedClient({baseUrl: origin});
		}, server.url);

		const detailInA = await pageA.evaluate(async () => globalThis.window.__clientA!.json<{id: string; name: string}>('/api/detail/9'));
		t.deepEqual(detailInA, {id: '9', name: 'Detail nine'});

		await pageC.waitForFunction(() => (globalThis.window.__clientC?.cache.size ?? 0) >= 2, undefined, {timeout: 10_000});
		const detailInC = await pageC.evaluate(async () => globalThis.window.__clientC!.json<{id: string; name: string}>('/api/detail/9'));
		t.deepEqual(detailInC, {id: '9', name: 'Detail nine'});

		const hitsFinalResponse = await fetch(`${server.url}/__hits`);
		const hitsFinal = await hitsFinalResponse.json() as {productsHits: number; detailHits: number};
		t.is(hitsFinal.productsHits, 1);
		t.is(hitsFinal.detailHits, 1, 'Tab C received the detail through the cross-tab storage event');

		// The durable localStorage payload is actually present in the browser.
		const storedKeys = await pageA.evaluate(() => Object.keys(globalThis.window.localStorage).filter(key => key.startsWith('ky-cache:v1:')));
		t.true(storedKeys.length >= 4, 'body and summary keys for list and detail are stored');
	} finally {
		await context.close().catch(() => undefined);
		await browser.close().catch(() => undefined);
	}
});
