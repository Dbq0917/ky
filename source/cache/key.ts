import {computeChecksum} from './checksum.js';
import type {CachedEntry} from './types.js';

// Durable keys are laid out so entries are visibly separated by account,
// method and path. Each entry owns a body key (the response text) and a meta
// key (the summary plus timestamps and response metadata); the meta key is the
// commit marker written after the body.

export const CACHE_KEY_PREFIX = 'ky-cache:v1:';
const BODY_KIND = 'body';
const META_KIND = 'meta';

export type CacheKeyParts = {
	account: string;
	method: string;
	/** Resolved request URL (path plus query). */
	path: string;
};

export type ParsedStorageKey = {
	kind: typeof BODY_KIND | typeof META_KIND;
	account: string;
	method: string;
	/** Stable hash of the full composite key (account + method + path). */
	hash: string;
	/** Suffix shared by the body and meta keys of one entry. */
	id: string;
};

/**
 * The in-memory identity of an entry. JSON array keeps the three dimensions
 * unambiguous even when a path contains separators or unicode.
 */
export function compositeCacheKey(parts: CacheKeyParts): string {
	return JSON.stringify([parts.account, normalizeMethod(parts.method), parts.path]);
}

export function normalizeMethod(method: string | undefined): string {
	return (method ?? 'GET').toUpperCase();
}

function entryHash(compositeKey: string): string {
	return computeChecksum(compositeKey).hash;
}

function storageSuffix(entry: Pick<CachedEntry, 'account' | 'method' | 'key'>): string {
	// EncodeURIComponent turns ':' and '/' into percent escapes, so the colon
	// separators below stay structural.
	return `${encodeURIComponent(entry.account)}:${normalizeMethod(entry.method)}:${entryHash(entry.key)}`;
}

/** Shared suffix id of an entry's body/meta key pair. */
export function storageId(entry: Pick<CachedEntry, 'account' | 'method' | 'key'>): string {
	return storageSuffix(entry);
}

export function bodyStorageKey(entry: Pick<CachedEntry, 'account' | 'method' | 'key'>): string {
	return `${CACHE_KEY_PREFIX}${BODY_KIND}:${storageSuffix(entry)}`;
}

export function metaStorageKey(entry: Pick<CachedEntry, 'account' | 'method' | 'key'>): string {
	return `${CACHE_KEY_PREFIX}${META_KIND}:${storageSuffix(entry)}`;
}

export function bodyStorageKeyForId(id: string): string {
	return `${CACHE_KEY_PREFIX}${BODY_KIND}:${id}`;
}

export function metaStorageKeyForId(id: string): string {
	return `${CACHE_KEY_PREFIX}${META_KIND}:${id}`;
}

export function isCacheStorageKey(key: string): boolean {
	return key.startsWith(CACHE_KEY_PREFIX);
}

export function parseStorageKey(key: string): ParsedStorageKey | undefined {
	if (!isCacheStorageKey(key)) {
		return undefined;
	}

	const rest = key.slice(CACHE_KEY_PREFIX.length);
	const separatorIndex = rest.indexOf(':');
	if (separatorIndex === -1) {
		return undefined;
	}

	const kind = rest.slice(0, separatorIndex);
	if (kind !== BODY_KIND && kind !== META_KIND) {
		return undefined;
	}

	const id = rest.slice(separatorIndex + 1);
	const parts = id.split(':');
	if (parts.length !== 3) {
		return undefined;
	}

	const [encodedAccount, method, hash] = parts as [string, string, string];
	if (!encodedAccount || !method || !hash) {
		return undefined;
	}

	let account: string;
	try {
		account = decodeURIComponent(encodedAccount);
	} catch {
		return undefined;
	}

	return {
		kind, account, method: normalizeMethod(method), hash, id,
	};
}
