import test from 'ava';
import ky, {isSupersededError} from '../source/index.js';

const waitForAbort = async (request: Request): Promise<Response> => new Promise((resolve, reject) => {
	if (request.signal.aborted) {
		// eslint-disable-next-line @typescript-eslint/prefer-promise-reject-errors -- The signal's reason is the error the caller must see.
		reject(request.signal.reason);
		return;
	}

	request.signal.addEventListener('abort', () => {
		// eslint-disable-next-line @typescript-eslint/prefer-promise-reject-errors
		reject(request.signal.reason);
	}, {once: true});
});

const hangingFetch = async (request: Request): Promise<Response> =>
	waitForAbort(request);

test('a newer request supersedes the previous request in the same session', async t => {
	const first = ky('https://example.com/first', {
		session: 'superseded-request',
		retry: 0,
		fetch: hangingFetch,
	});
	const second = ky('https://example.com/second', {
		session: 'superseded-request',
		retry: 0,
		fetch: async () => new Response('new'),
	});

	const error = await t.throwsAsync(first);
	t.true(isSupersededError(error));
	t.is(error.name, 'SupersededError');
	t.is(error.session, 'superseded-request');
	t.is(error.request.url, 'https://example.com/first');
});

test('the newest request in a session returns normally', async t => {
	const first = ky('https://example.com/first', {
		session: 'latest-request',
		retry: 0,
		fetch: hangingFetch,
	});
	const second = ky('https://example.com/second', {
		session: 'latest-request',
		retry: 0,
		fetch: async () => new Response('new'),
	});

	const error = await t.throwsAsync(first);
	t.true(isSupersededError(error));
	t.is(await second.text(), 'new');

	// The newest request released the slot, so a later request in the same session starts fresh.
	t.is(await ky('https://example.com/third', {
		session: 'latest-request',
		retry: 0,
		fetch: async () => new Response('next'),
	}).text(), 'next');
});

test('a retry keeps the same session slot instead of superseding itself', async t => {
	let attempts = 0;

	const response = await ky('https://example.com/retry', {
		session: 'retrying-request',
		retry: {
			limit: 1,
			delay: () => 0,
		},
		async fetch() {
			attempts++;
			return attempts === 1
				? new Response('', {status: 500})
				: new Response('ok');
		},
	});

	t.is(await response.text(), 'ok');
	t.is(attempts, 2);
});

test('requests in different sessions do not supersede each other', async t => {
	const first = ky('https://example.com/first', {
		session: 'first-dashboard',
		retry: 0,
		fetch: async () => new Response('first'),
	});
	const second = ky('https://example.com/second', {
		session: 'second-dashboard',
		retry: 0,
		fetch: async () => new Response('second'),
	});

	t.is(await first.text(), 'first');
	t.is(await second.text(), 'second');
});
