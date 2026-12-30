import { connect } from 'node:net'
import type { Hono } from 'hono'
import { HonoAdapter } from '../../src'
import { startApp } from './fixtures/minimal-nest-app'

const isBunRuntime = 'Bun' in globalThis
// Longest idle wait for a raw reply before the socket is torn down.
const RAW_TIMEOUT_MS = 5000

interface RawResponse {
	body: string
	headers: string
	status: number
}

/**
 * Sends a raw HTTP request over TCP, so request targets, `Host`, and
 * repeated headers reach the server exactly as written. Every request asks
 * the server to close the connection (`Connection: close`, or HTTP/1.0
 * without keep-alive), so the client never half-closes: Bun.serve can drop a
 * request whose FIN arrives with it before replying.
 */
function sendRaw(baseUrl: string, text: string) {
	const { hostname, port } = new URL(baseUrl)
	return new Promise<RawResponse>((resolve, reject) => {
		const socket = connect(Number(port), hostname, () => socket.write(text))
		let received = ''
		socket.setTimeout(RAW_TIMEOUT_MS, () =>
			socket.destroy(new Error('Raw request timed out'))
		)
		socket.setEncoding('utf8')
		socket.on('data', chunk => {
			received += chunk
		})
		socket.on('error', reject)
		socket.on('close', () => {
			const separator = received.indexOf('\r\n\r\n')
			resolve({
				body: received.slice(separator + 4),
				headers: received.slice(0, separator).toLowerCase(),
				status: Number(received.slice(9, 12)),
			})
		})
	})
}

function get(target: string, method = 'GET') {
	return `${method} ${target} HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n`
}

function post(path: string, headers: string[], body: string) {
	return `POST ${path} HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n${headers.join('\r\n')}\r\nContent-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`
}

describe.skipIf(isBunRuntime)('Node.js request target guard', () => {
	test.each([
		['/hello/a\\b', 400],
		['/hello/7?path=C:\\Users', 200],
		['/hello/.well-known', 200],
		['/hello/.json', 200],
		['/hello/a%5Cb', 200],
		['/hello/a.b..', 200],
		['/a/../hello/7', 400],
		['/hello/../hello/7', 400],
		['/hello/%2e%2e/7', 400],
		['/hello/.%2e/7', 400],
		['/hello/%2E./7', 400],
		['/hello/./7', 400],
		['/hello/7/..', 400],
		['/hello/7?next=/../private', 200],
		['http://localhost/hello/../hello/7', 400],
		['http://localhost/hello/7', 200],
		['HTTP://localhost/hello/a\\b', 400],
	])('answers %s with %i on the fast path', async (target, status) => {
		const app = await startApp()
		try {
			const response = await sendRaw(app.baseUrl, get(target))
			expect(response.status).toBe(status)
			if (status === 400) {
				expect(response.body).toBe('Bad Request')
				expect(response.headers).toContain('content-type: text/plain')
			}
		} finally {
			await app.close()
		}
	})

	test('leaves OPTIONS * to @hono/node-server', async () => {
		const app = await startApp()
		try {
			const response = await sendRaw(app.baseUrl, get('*', 'OPTIONS'))
			// @hono/node-server cannot build a URL for `*` and answers its own
			// empty 400; the guard's answer would carry a `Bad Request` body.
			expect(response.status).toBe(400)
			expect(response.body).not.toContain('Bad Request')
		} finally {
			await app.close()
		}
	})

	test('guards requests @hono/node-server serves when the fast path is off', async () => {
		const app = await startApp(new HonoAdapter(), {}, nestApp => {
			// Catch-all middleware keeps every request off the fast path.
			nestApp.enableCors()
		})
		try {
			expect((await sendRaw(app.baseUrl, get('/hello/7'))).status).toBe(200)
			expect((await sendRaw(app.baseUrl, get('/hello/%2e%2e/7'))).status).toBe(
				400
			)
			expect(
				(await sendRaw(app.baseUrl, post('/echo/../echo', [], ''))).status
			).toBe(400)
		} finally {
			await app.close()
		}
	})

	test('guards requests of a replaced hono.fetch', async () => {
		const adapter = new HonoAdapter()
		const { hono } = adapter
		const honoFetch = hono.fetch
		hono.fetch = ((request, env, executionCtx) =>
			honoFetch(request, env, executionCtx)) as Hono['fetch']
		const app = await startApp(adapter)
		try {
			expect((await sendRaw(app.baseUrl, get('/hello/7'))).status).toBe(200)
			expect((await sendRaw(app.baseUrl, get('/a/../hello/7'))).status).toBe(
				400
			)
		} finally {
			await app.close()
		}
	})
})

describe.runIf(isBunRuntime)('Bun.serve request boundary', () => {
	test.each([
		[
			'a malformed Host',
			'GET /hello/7 HTTP/1.1\r\nHost: bad host\r\nConnection: close\r\n\r\n',
		],
		[
			'a Host with a path',
			'GET /hello/7 HTTP/1.1\r\nHost: a/b\r\nConnection: close\r\n\r\n',
		],
		['HTTP/1.0 without Host', 'GET /hello/7 HTTP/1.0\r\n\r\n'],
		[
			'an unclosed IPv6 Host',
			'GET /hello/7 HTTP/1.1\r\nHost: [::1\r\nConnection: close\r\n\r\n',
		],
		[
			'a Host with an out-of-range port',
			'GET /hello/7 HTTP/1.1\r\nHost: localhost:99999\r\nConnection: close\r\n\r\n',
		],
		[
			'a POST with a malformed Host',
			'POST /echo HTTP/1.1\r\nHost: bad host\r\nConnection: close\r\nContent-Type: application/json\r\nContent-Length: 2\r\n\r\n{}',
		],
	])('answers %s with 400', async (_label, text) => {
		const app = await startApp()
		try {
			const response = await sendRaw(app.baseUrl, text)
			expect(response.status).toBe(400)
			expect(response.body).toBe('Bad Request')
		} finally {
			await app.close()
		}
	})

	test('answers a malformed Host with 400 off the fast path and for a replaced hono.fetch', async () => {
		const adapter = new HonoAdapter()
		const { hono } = adapter
		const honoFetch = hono.fetch
		const replacement = vi.fn(((request, env, executionCtx) =>
			honoFetch(request, env, executionCtx)) as Hono['fetch'])
		hono.fetch = replacement
		const app = await startApp(adapter, {}, nestApp => {
			nestApp.enableCors()
		})
		try {
			expect((await sendRaw(app.baseUrl, get('/hello/7'))).status).toBe(200)
			const calls = replacement.mock.calls.length
			expect(
				(
					await sendRaw(
						app.baseUrl,
						'GET /hello/7 HTTP/1.1\r\nHost: bad host\r\nConnection: close\r\n\r\n'
					)
				).status
			).toBe(400)
			expect(replacement).toHaveBeenCalledTimes(calls)
		} finally {
			await app.close()
		}
	})

	test('normalizes dot segments and backslashes before the app sees them', async () => {
		const app = await startApp()
		try {
			const response = await sendRaw(app.baseUrl, get('/a/../hello/7'))
			expect(response.status).toBe(200)
			expect(JSON.parse(response.body)).toMatchObject({ id: '7' })
		} finally {
			await app.close()
		}
	})

	test('answers errors the fetch handler leaves with a generic 500', async () => {
		const adapter = new HonoAdapter()
		adapter.hono.fetch = (() => {
			throw new Error('secret failure detail')
		}) as Hono['fetch']
		const app = await startApp(adapter)
		try {
			const response = await fetch(`${app.baseUrl}/hello/7`)
			expect(response.status).toBe(500)
			await expect(response.text()).resolves.toBe('Internal Server Error')
		} finally {
			await app.close()
		}
	})

	test('caps request bodies at an opt-in bun.maxRequestBodySize', async () => {
		const app = await startApp(
			new HonoAdapter({ bun: { maxRequestBodySize: 8 } })
		)
		try {
			const small = await fetch(`${app.baseUrl}/echo`, {
				body: '{}',
				headers: { 'content-type': 'application/json' },
				method: 'POST',
			})
			expect(small.status).toBe(201)
			const large = await fetch(`${app.baseUrl}/echo`, {
				body: JSON.stringify({ text: 'x'.repeat(100) }),
				headers: { 'content-type': 'application/json' },
				method: 'POST',
			})
			expect(large.status).toBe(413)
		} finally {
			await app.close()
		}
	})
})

describe('duplicate Content-Type', () => {
	test.each([
		[
			'two Content-Type headers',
			['Content-Type: application/json', 'Content-Type: text/plain'],
			400,
		],
		[
			'a comma-joined Content-Type',
			['Content-Type: application/json, text/plain'],
			400,
		],
		['a quoted comma', ['Content-Type: application/json; profile="a,b"'], 201],
		[
			'an escaped quote before a comma',
			['Content-Type: application/json; profile="a\\"b,c"'],
			201,
		],
		[
			'an unterminated quote',
			['Content-Type: application/json; profile="open'],
			201,
		],
		[
			'an unterminated quote before a second Content-Type',
			[
				'Content-Type: text/plain; profile="unterminated',
				'Content-Type: application/json',
			],
			400,
		],
		[
			'a second Content-Type whose quote closes an unterminated one',
			[
				'Content-Type: text/plain; profile="open',
				'Content-Type: multipart/form-data; boundary="abc"',
			],
			400,
		],
		[
			'two Content-Type headers whose open quotes close each other',
			['Content-Type: application/json; a="', 'Content-Type: text/plain; b="'],
			400,
		],
		['one Content-Type', ['Content-Type: application/json'], 201],
	] as const)('answers %s with %i', async (_label, headers, status) => {
		const app = await startApp()
		try {
			const response = await sendRaw(
				app.baseUrl,
				post('/echo', [...headers], '{"ok":true}')
			)
			expect(response.status).toBe(status)
			if (status === 201)
				expect(JSON.parse(response.body)).toMatchObject({ body: { ok: true } })
		} finally {
			await app.close()
		}
	})

	test('rejects a duplicate on a skipBodyParserFor route', async () => {
		const app = await startApp(
			new HonoAdapter({ skipBodyParserFor: ['/raw-upload'] })
		)
		try {
			const response = await sendRaw(
				app.baseUrl,
				post(
					'/raw-upload',
					['Content-Type: text/plain', 'Content-Type: application/json'],
					'{}'
				)
			)
			expect(response.status).toBe(400)
		} finally {
			await app.close()
		}
	})
})
