import type { Server, ServerResponse } from 'node:http'
import { connect } from 'node:net'
import type { NestApplicationOptions } from '@nestjs/common'
import type { CustomOrigin } from '@nestjs/common/interfaces/external/cors-options.interface'
import type { Context } from 'hono'
import { HonoAdapter } from '../../src'
import type { Nest12ApplicationOptions } from '../../src/helpers/nest-12'
import { getNestHonoRequest } from '../../src/helpers/request'
import { createRequestLayer } from '../../src/request/request-layer'
import { startApp } from './fixtures/minimal-nest-app'

// Only the Hono fallback invokes the request layer middleware; the fast paths
// run its work directly, so the spy tells which path served a request.
vi.mock('../../src/request/request-layer', async importOriginal => {
	const actual =
		await importOriginal<typeof import('../../src/request/request-layer')>()
	return {
		...actual,
		createRequestLayer: vi.fn(
			(...args: Parameters<typeof actual.createRequestLayer>) =>
				vi.fn(actual.createRequestLayer(...args))
		),
	}
})

function getRequestLayerSpy() {
	const result = vi.mocked(createRequestLayer).mock.results.at(-1)
	if (!result || result.type !== 'return')
		throw new Error('Missing request layer')
	return vi.mocked(result.value)
}

interface RawResponse {
	body: string
	headers: Map<string, string[]>
	status: number
}

const isBunRuntime = 'Bun' in globalThis
// Bun 1.3's server writes `Content-Length: 0` on every 204 and keeps only
// the last value of a repeated request header; Bun 1.4 does neither.
const isBun13 =
	isBunRuntime &&
	globalThis.Bun.semver.order(globalThis.Bun.version, '1.4.0') < 0
const ORIGIN = 'https://app.test'
const TRUSTED_ORIGIN = /\.trusted\.test$/
const HEADER_BLOCK_END = '\r\n\r\n'

function parseResponse(raw: string): RawResponse {
	const end = raw.indexOf(HEADER_BLOCK_END)
	const [statusLine = '', ...lines] = raw.slice(0, end).split('\r\n')
	const headers = new Map<string, string[]>()
	for (const line of lines) {
		const colon = line.indexOf(':')
		const name = line.slice(0, colon).toLowerCase()
		headers.set(name, [
			...(headers.get(name) ?? []),
			line.slice(colon + 1).trim(),
		])
	}
	const body = raw.slice(end + HEADER_BLOCK_END.length)
	return {
		body: headers.get('transfer-encoding')?.includes('chunked')
			? decodeChunked(body)
			: body,
		headers,
		status: Number(statusLine.split(' ')[1]),
	}
}

function decodeChunked(body: string) {
	let decoded = ''
	let offset = 0
	while (offset < body.length) {
		const lineEnd = body.indexOf('\r\n', offset)
		const size = Number.parseInt(body.slice(offset, lineEnd), 16)
		if (!size) break
		decoded += body.slice(lineEnd + 2, lineEnd + 2 + size)
		offset = lineEnd + 2 + size + 2
	}
	return decoded
}

/**
 * Sends a request with exactly the given header lines (no `Content-Length`
 * unless listed) and reads the response until the server closes.
 */
function send(
	baseUrl: string,
	method: string,
	path: string,
	headerLines: string[] = [],
	body = ''
) {
	const { port } = new URL(baseUrl)
	return new Promise<RawResponse>((resolve, reject) => {
		const socket = connect(Number(port), '127.0.0.1')
		let raw = ''
		socket.setEncoding('latin1')
		socket.on('data', chunk => {
			raw += chunk
		})
		socket.on('error', reject)
		socket.on('end', () => resolve(parseResponse(raw)))
		socket.write(
			[
				`${method} ${path} HTTP/1.1`,
				'Host: localhost',
				'Connection: close',
				...headerLines,
				'',
				body,
			].join('\r\n')
		)
	})
}

function header(response: RawResponse, name: string) {
	return response.headers.get(name)?.join(', ')
}

describe('production fast path', () => {
	test('keeps fast dispatch with static CORS and answers route-less preflights', async () => {
		const adapter = new HonoAdapter()
		const requestLayerSpy = getRequestLayerSpy()
		const app = await startApp(adapter, {}, nest => {
			nest.enableCors({ maxAge: 60, origin: [ORIGIN, TRUSTED_ORIGIN] })
		})
		try {
			const get = await send(app.baseUrl, 'GET', '/returns/string', [
				`Origin: ${ORIGIN}`,
			])
			expect(get.status).toBe(200)
			expect(get.body).toBe('plain string')
			expect(header(get, 'access-control-allow-origin')).toBe(ORIGIN)
			expect(header(get, 'vary')).toBe('Origin')

			const preflight = await send(app.baseUrl, 'OPTIONS', '/no/such/route', [
				'Origin: https://a.trusted.test',
				'Access-Control-Request-Method: PUT',
				'Access-Control-Request-Headers: x-token , authorization',
			])
			expect(preflight.status).toBe(204)
			expect(preflight.body).toBe('')
			expect(header(preflight, 'access-control-allow-origin')).toBe(
				'https://a.trusted.test'
			)
			expect(header(preflight, 'access-control-allow-methods')).toBe(
				'GET,HEAD,PUT,POST,DELETE,PATCH'
			)
			expect(header(preflight, 'access-control-allow-headers')).toBe(
				'x-token,authorization'
			)
			expect(header(preflight, 'access-control-max-age')).toBe('60')
			expect(header(preflight, 'vary')).toBe(
				'Origin, Access-Control-Request-Headers'
			)
			expect(preflight.headers.has('content-type')).toBe(false)
			expect(preflight.headers.get('content-length')).toEqual(
				isBun13 ? ['0'] : undefined
			)

			const denied = await send(app.baseUrl, 'GET', '/returns/string', [
				'Origin: https://attacker.test',
			])
			expect(denied.headers.has('access-control-allow-origin')).toBe(false)
			expect(header(denied, 'vary')).toBe('Origin')
			expect(requestLayerSpy).not.toHaveBeenCalled()
		} finally {
			await app.close()
		}
	})

	test('answers a preflight with optionsSuccessStatus before an OPTIONS route', async () => {
		const adapter = new HonoAdapter()
		const requestLayerSpy = getRequestLayerSpy()
		const app = await startApp(adapter, {}, nest => {
			nest.enableCors({ optionsSuccessStatus: 200, origin: ORIGIN })
		})
		try {
			const response = await send(app.baseUrl, 'OPTIONS', '/resource', [
				`Origin: ${ORIGIN}`,
			])
			expect(response.status).toBe(200)
			expect(response.body).toBe('')
			expect(header(response, 'access-control-allow-origin')).toBe(ORIGIN)
			expect(requestLayerSpy).not.toHaveBeenCalled()
		} finally {
			await app.close()
		}
	})

	test('falls back for dynamic CORS', async () => {
		const adapter = new HonoAdapter()
		const requestLayerSpy = getRequestLayerSpy()
		const app = await startApp(adapter, {}, nest => {
			const origin: CustomOrigin = (_origin, callback) => callback(null, true)
			nest.enableCors({ origin })
		})
		try {
			const response = await send(app.baseUrl, 'GET', '/returns/string', [
				`Origin: ${ORIGIN}`,
			])
			expect(header(response, 'access-control-allow-origin')).toBe(ORIGIN)
			expect(requestLayerSpy).toHaveBeenCalledOnce()
		} finally {
			await app.close()
		}
	})

	test('answers the shutdown 503 on the fast path with CORS headers', async () => {
		const adapter = new HonoAdapter()
		const requestLayerSpy = getRequestLayerSpy()
		const app = await startApp(
			adapter,
			{ return503OnClosing: true } as Nest12ApplicationOptions &
				NestApplicationOptions,
			nest => {
				nest.enableCors({ origin: ORIGIN })
			}
		)
		try {
			const before = await send(app.baseUrl, 'GET', '/returns/string')
			expect(before.status).toBe(200)
			adapter.prepareClose()
			const response = await send(app.baseUrl, 'GET', '/returns/string', [
				`Origin: ${ORIGIN}`,
			])
			expect(response.status).toBe(503)
			expect(header(response, 'connection')).toBe('close')
			expect(header(response, 'access-control-allow-origin')).toBe(ORIGIN)
			expect(requestLayerSpy).not.toHaveBeenCalled()
		} finally {
			await app.close()
		}
	})

	test('puts static CORS headers on a 413 from the body limits', async () => {
		const adapter = new HonoAdapter({ bodyLimit: 4 })
		const app = await startApp(adapter, {}, nest => {
			nest.enableCors({ origin: ORIGIN })
		})
		try {
			const body = JSON.stringify({ text: 'too long' })
			const response = await send(
				app.baseUrl,
				'POST',
				'/echo',
				[
					`Origin: ${ORIGIN}`,
					'Content-Type: application/json',
					`Content-Length: ${body.length}`,
				],
				body
			)
			expect(response.status).toBe(413)
			expect(header(response, 'access-control-allow-origin')).toBe(ORIGIN)
			expect(header(response, 'vary')).toBe('Origin')
		} finally {
			await app.close()
		}
	})

	test.each([
		'POST',
		'PUT',
		'PATCH',
		'DELETE',
	])('serves a bodyless %s without Content-Type on the fast path', async method => {
		const adapter = new HonoAdapter()
		const requestLayerSpy = getRequestLayerSpy()
		const app = await startApp(adapter, {}, () => {
			adapter.all('/bodyless', (req, ctx) =>
				ctx.json({
					body: getNestHonoRequest(req).body ?? null,
					method: req.method,
					params: getNestHonoRequest(req).params,
				})
			)
		})
		try {
			const response = await send(app.baseUrl, method, '/bodyless')
			expect(response.status).toBe(200)
			expect(JSON.parse(response.body)).toEqual({
				body: null,
				method,
				params: {},
			})
			expect(requestLayerSpy).not.toHaveBeenCalled()
		} finally {
			await app.close()
		}
	})

	test.each([
		['application/json', '{"body":{}}'],
		['text/plain', '{"body":""}'],
	])('keeps a bodyless POST with Content-Type %s on the Hono path, with direct dispatch parity', async (contentType, expected) => {
		const adapter = new HonoAdapter()
		const requestLayerSpy = getRequestLayerSpy()
		const app = await startApp(adapter)
		try {
			const response = await send(app.baseUrl, 'POST', '/echo', [
				`Content-Type: ${contentType}`,
			])
			const direct = await adapter.hono.request('/echo', {
				headers: { 'content-type': contentType },
				method: 'POST',
			})

			expect(response.status).toBe(201)
			expect(response.body).toBe(expected)
			expect(requestLayerSpy).toHaveBeenCalledTimes(2)
			await expect(direct.text()).resolves.toBe(expected)
		} finally {
			await app.close()
		}
	})

	test.skipIf(isBunRuntime).each([
		['no Content-Length', []],
		['a zero Content-Length', ['Content-Length: 0']],
	])(
		'limits a body a wrapper put on incoming.rawBody behind %s',
		async (_case, headerLines) => {
			const adapter = new HonoAdapter({ bodyLimit: 4 })
			const app = await startApp(adapter, {}, () => {
				adapter.post('/raw-body', async (_req, ctx) =>
					ctx.text(await ctx.req.text())
				)
			})
			let rawBody = Buffer.from('12345678901234')
			;(adapter.getHttpServer() as Server).prependListener(
				'request',
				incoming => Object.assign(incoming, { rawBody })
			)
			try {
				const large = await send(app.baseUrl, 'POST', '/raw-body', headerLines)
				rawBody = Buffer.from('1234')
				const small = await send(app.baseUrl, 'POST', '/raw-body', headerLines)

				expect(large.status).toBe(413)
				expect(small).toMatchObject({ body: '1234', status: 200 })
			} finally {
				await app.close()
			}
		}
	)

	test("builds req.headers like Object.fromEntries() of the request's Fetch headers", async () => {
		const adapter = new HonoAdapter()
		const requestLayerSpy = getRequestLayerSpy()
		const app = await startApp(adapter, {}, () => {
			adapter.get('/request-headers', (req, ctx) =>
				// `nest` first: reading the Fetch headers first creates them.
				ctx.json({
					nest: getNestHonoRequest(req).headers,
					fetch: Object.fromEntries(req.raw.headers),
				})
			)
		})
		try {
			const response = await send(app.baseUrl, 'GET', '/request-headers', [
				'Zed: last',
				'X-Dup: a',
				'X-Dup: b',
				'Cookie: a=1',
				'Cookie: b=2',
				'Authorization: Bearer one',
				'Accept:   */*  ',
			])
			const { fetch, nest } = JSON.parse(response.body) as Record<
				'fetch' | 'nest',
				Record<string, string>
			>

			expect(Object.keys(nest)).toEqual(Object.keys(fetch))
			expect(nest).toEqual(fetch)
			expect(nest).toMatchObject({
				accept: '*/*',
				cookie: 'a=1; b=2',
				'x-dup': isBun13 ? 'b' : 'a, b',
			})
			expect(requestLayerSpy).not.toHaveBeenCalled()
		} finally {
			await app.close()
		}
	})

	test.skipIf(isBunRuntime)(
		'builds req.headers without creating Fetch headers on Node',
		async () => {
			const adapter = new HonoAdapter()
			const requestLayerSpy = getRequestLayerSpy()
			const app = await startApp(adapter, {}, () => {
				adapter.get('/request-headers', (req, ctx) => {
					const token = getNestHonoRequest(req).headers?.['x-token']
					const created = Object.getOwnPropertySymbols(req.raw).some(
						symbol => symbol.description === 'headersKey'
					)
					return ctx.json({ created, token })
				})
			})
			try {
				const response = await send(app.baseUrl, 'GET', '/request-headers', [
					'X-Token: one',
				])

				expect(JSON.parse(response.body)).toEqual({
					created: false,
					token: 'one',
				})
				expect(requestLayerSpy).not.toHaveBeenCalled()
			} finally {
				await app.close()
			}
		}
	)

	test('shows headers middleware edited in place on ctx.req.raw in req.headers', async () => {
		const adapter = new HonoAdapter()
		const app = await startApp(adapter, {}, () => {
			adapter.hono.use(async (ctx, next) => {
				ctx.req.raw.headers.set('x-edited', 'yes')
				await next()
			})
			adapter.get('/edited', (req, ctx) =>
				ctx.json({ edited: getNestHonoRequest(req).headers?.['x-edited'] })
			)
		})
		try {
			const response = await send(app.baseUrl, 'GET', '/edited')

			expect(JSON.parse(response.body)).toEqual({ edited: 'yes' })
		} finally {
			await app.close()
		}
	})

	test('calls a detached ctx.getHeaders() on the fast path', async () => {
		const adapter = new HonoAdapter()
		const requestLayerSpy = getRequestLayerSpy()
		const app = await startApp(adapter, {}, () => {
			adapter.get('/detached', (_req, ctx) => {
				const { getHeaders } = ctx as Context & {
					getHeaders: () => Record<string, unknown>
				}
				ctx.header('x-own', 'yes')
				return ctx.json({ own: getHeaders()['x-own'] })
			})
		})
		try {
			const response = await send(app.baseUrl, 'GET', '/detached')

			expect(response.status).toBe(200)
			expect(JSON.parse(response.body)).toEqual({ own: 'yes' })
			expect(requestLayerSpy).not.toHaveBeenCalled()
		} finally {
			await app.close()
		}
	})

	test("gives a continued preflight the next handler's Content-Length", async () => {
		const adapter = new HonoAdapter()
		adapter.addSecurityHook((_request, response) => {
			response.setHeader('Content-Length', '12')
		})
		const app = await startApp(adapter, {}, nest => {
			nest.enableCors({ origin: ORIGIN, preflightContinue: true })
			adapter.options('/continued', (_req, ctx) => {
				adapter.reply(ctx, 'ok')
			})
		})
		try {
			const response = await send(app.baseUrl, 'OPTIONS', '/continued', [
				`Origin: ${ORIGIN}`,
			])

			expect(response.status).toBe(200)
			expect(response.body).toBe('ok')
			expect(header(response, 'content-length')).toBe('2')
			expect(header(response, 'access-control-allow-origin')).toBe(ORIGIN)
		} finally {
			await app.close()
		}
	})

	test.skipIf(isBunRuntime)(
		'writes the fast path shutdown 503 with one close listener on Node',
		async () => {
			const adapter = new HonoAdapter()
			const requestLayerSpy = getRequestLayerSpy()
			const app = await startApp(
				adapter,
				{ return503OnClosing: true } as Nest12ApplicationOptions &
					NestApplicationOptions,
				nest => {
					nest.enableCors({ origin: ORIGIN })
				}
			)
			const closeListeners: number[] = []
			const server = adapter.getHttpServer() as Server
			server.on('request', (_incoming, outgoing: ServerResponse) => {
				outgoing.once('finish', () => {
					closeListeners.push(outgoing.listenerCount('close'))
				})
			})
			try {
				adapter.prepareClose()
				const response = await send(app.baseUrl, 'GET', '/returns/string', [
					`Origin: ${ORIGIN}`,
				])

				expect(response.status).toBe(503)
				expect(response.body).toBe('Service Unavailable')
				expect(header(response, 'connection')).toBe('close')
				expect(header(response, 'content-type')).toBe(
					'text/plain; charset=UTF-8'
				)
				expect(header(response, 'access-control-allow-origin')).toBe(ORIGIN)
				expect(closeListeners).toEqual([1])
				expect(requestLayerSpy).not.toHaveBeenCalled()
			} finally {
				await app.close()
			}
		}
	)
})
