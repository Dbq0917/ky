// Integrity summary for a cached body. The cache writes the body first and the
// summary second; on read the body is re-checksummed and the summary has to
// match byte-for-byte, otherwise the entry is treated as absent.
//
// This is a fast non-cryptographic checksum (FNV-1a over UTF-8 bytes plus the
// byte length). It detects truncated or half-written bodies; it is not a
// security signature.

/* eslint-disable no-bitwise -- FNV-1a is defined with 32-bit XOR and unsigned multiply wrap. */

export const CHECKSUM_ALGORITHM = 'fnv1a32+utf8-bytes-v1' as const;

export type ChecksumAlgorithm = typeof CHECKSUM_ALGORITHM;

export type CacheChecksum = {
	readonly algorithm: ChecksumAlgorithm;
	/** Lowercase hexadecimal FNV-1a 32-bit digest. */
	readonly hash: string;
	/** Length of the body encoded as UTF-8 bytes. */
	readonly size: number;
};

const FNV_OFFSET_BASIS = 0x81_1C_9D_C5;
const FNV_PRIME = 0x01_00_01_93;

export function computeChecksum(body: string): CacheChecksum {
	const bytes = new TextEncoder().encode(body);
	let hash = FNV_OFFSET_BASIS;

	for (const byte of bytes) {
		hash ^= byte;
		hash = Math.imul(hash, FNV_PRIME) >>> 0;
	}

	return {
		algorithm: CHECKSUM_ALGORITHM,
		hash: hash.toString(16).padStart(8, '0'),
		size: bytes.length,
	};
}

export function matchesChecksum(body: string, expected: CacheChecksum | undefined): boolean {
	if (expected?.algorithm !== CHECKSUM_ALGORITHM) {
		return false;
	}

	const actual = computeChecksum(body);
	return actual.hash === expected.hash && actual.size === expected.size;
}
