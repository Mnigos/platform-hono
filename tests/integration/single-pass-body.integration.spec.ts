import 'reflect-metadata'
import {
	Agent,
	type IncomingHttpHeaders,
	request,
	type Server,
} from 'node:http'
import { connect } from 'node:net'
import type { NestApplicationOptions } from '@nestjs/common'
import {
	Body,
	Controller,
	Headers,
	Injectable,
	Ip,
	type MiddlewareConsumer,
	Module,
	type NestMiddleware,
	type NestModule,
	Post,
	Query,
	Req,
	RequestMethod,
} from '@nestjs/common'
import { NestFactory } from '@nestjs/core'
import type { Context } from 'hono'
import { HonoAdapter, type HonoAdapterOptions } from '../../src'
import { getNestHonoRequest } from '../../src/helpers/request'
import {
	REQUEST_STATE,
	type RequestState,
} from '../../src/request/request-state-core'

type StateRequest = Context['req'] & { [REQUEST_STATE]?: RequestState }

function isPending(req: StateRequest) {
	return req[REQUEST_STATE]?.pendingRawRequest !== undefined
}

let adapterRef: HonoAdapter | undefined
const exactDecoder = new TextDecoder('utf-8', { ignoreBOM: true })

@Injectable()
class MetadataMiddleware implements NestMiddleware {
	use(req: StateRequest, _ctx: Context, next: () => void) {
		getNestHonoRequest(req).middlewarePending = isPending(req)
		next()
	}
}

@Controller()
class LazyController {
	@Post('/echo')
	async echo(
		@Body() body: unknown,
		@Query() query: Record<string, string>,
		@Headers('x-test') header: string,
		@Ip() ip: string,
		@Req() req: StateRequest
	) {
		const adapter = adapterRef as HonoAdapter
		const metadata = {
			hostname: adapter.getRequestHostname(req),
			method: adapter.getRequestMethod(req),
			origin: getNestHonoRequest(req).headers?.origin,
			url: adapter.getRequestUrl(req),
		}
		const nestReq = getNestHonoRequest(req)
		const pendingInHandler = isPending(req)
		// Decoded without dropping a BOM, to show the exact bytes.
		const replayed = exactDecoder.decode(await req.raw.arrayBuffer())
		return {
			body,
			header,
			headers: nestReq.headers?.['x-test'],
			ip,
			metadata,
			middlewarePending: nestReq.middlewarePending,
			pendingAfterRead: isPending(req),
			pendingInHandler,
			query: { ...query },
			replayed,
		}
	}

	@Post('/stream')
	async stream(@Req() req: StateRequest) {
		const nestReq = getNestHonoRequest(req)
		return {
			parsed: nestReq.body !== undefined,
			text: await req.raw.text(),
		}
	}
}

@Module({ controllers: [LazyController] })
class LazyModule implements NestModule {
	configure(consumer: MiddlewareConsumer) {
		// An excluded route makes Nest read the request method and URL.
		consumer
			.apply(MetadataMiddleware)
			.exclude({ method: RequestMethod.GET, path: '/excluded' })
			.forRoutes('*path')
	}
}

async function startLazyApp(
	adapterOptions: HonoAdapterOptions = {},
	options: NestApplicationOptions = {},
	setup?: (app: Awaited<ReturnType<typeof NestFactory.create>>) => void
) {
	const adapter = new HonoAdapter(adapterOptions)
	adapterRef = adapter
	const app = await NestFactory.create(LazyModule, adapter, {
		logger: false,
		...options,
	})
	setup?.(app)
	await app.listen(0)
	const address = (adapter.getHttpServer() as Server).address()
	if (!address || typeof address === 'string')
		throw new Error('Could not resolve test server address')
	return {
		adapter,
		baseUrl: `http://127.0.0.1:${address.port}`,
		close: () => app.close(),
	}
}

interface RawResponse {
	body: string
	headers: IncomingHttpHeaders
	status?: number
}

const HEADER_BLOCK_END = '\r\n\r\n'

/**
 * The response in `raw` bytes read from a socket once all of it arrived
 * (framed by `Content-Length` or chunked), or `undefined` before that.
 */
function parseRawResponse(raw: Buffer): RawResponse | undefined {
	const end = raw.indexOf(HEADER_BLOCK_END)
	if (end === -1) return
	const [statusLine = '', ...lines] = raw
		.subarray(0, end)
		.toString('latin1')
		.split('\r\n')
	const headers: IncomingHttpHeaders = {}
	for (const line of lines) {
		const colon = line.indexOf(':')
		const name = line.slice(0, colon).trim().toLowerCase()
		const value = line.slice(colon + 1).trim()
		headers[name] = headers[name] ? `${headers[name]}, ${value}` : value
	}
	const body = raw.subarray(end + HEADER_BLOCK_END.length)
	const status = Number(statusLine.split(' ')[1])
	if (headers['transfer-encoding'] === 'chunked') {
		const decoded = decodeChunkedBody(body)
		return decoded === undefined
			? undefined
			: { body: decoded, headers, status }
	}
	const length = Number(headers['content-length'] ?? 0)
	if (body.length < length) return
	return { body: body.subarray(0, length).toString(), headers, status }
}

/** A complete chunked body as text, or `undefined` while it is incomplete. */
function decodeChunkedBody(body: Buffer) {
	const parts: Buffer[] = []
	let offset = 0
	for (;;) {
		const lineEnd = body.indexOf('\r\n', offset)
		if (lineEnd === -1) return
		const size = Number.parseInt(body.subarray(offset, lineEnd).toString(), 16)
		if (size === 0) return Buffer.concat(parts).toString()
		const start = lineEnd + 2
		if (body.length < start + size + 2) return
		parts.push(body.subarray(start, start + size))
		offset = start + size + 2
	}
}

/** Posts a body in chunks with `Transfer-Encoding: chunked`. */
function postChunked(
	url: string,
	chunks: (string | Uint8Array)[],
	headers: Record<string, string>
) {
	return new Promise<RawResponse>((resolve, reject) => {
		const client = request(
			url,
			{
				headers: { ...headers, 'transfer-encoding': 'chunked' },
				method: 'POST',
			},
			response => {
				const received: Buffer[] = []
				response.on('data', chunk => received.push(Buffer.from(chunk)))
				response.on('error', reject)
				response.on('end', () =>
					resolve({
						body: Buffer.concat(received).toString(),
						headers: response.headers,
						status: response.statusCode,
					})
				)
			}
		)
		client.on('error', reject)
		for (const chunk of chunks) client.write(chunk)
		client.end()
	})
}

const isBun = 'Bun' in globalThis
const BOUNDARY = 'single-pass'
const PAYLOAD_TOO_LARGE = /^HTTP\/1\.1 413 /
const STATUS_LINES = /HTTP\/1\.1 \d+/g
const multipart = `--${BOUNDARY}\r\nContent-Disposition: form-data; name="a"\r\n\r\none\r\n--${BOUNDARY}\r\nContent-Disposition: form-data; name="f"; filename="f.txt"\r\nContent-Type: text/plain\r\n\r\nfile\r\n--${BOUNDARY}--\r\n`

describe('single-pass request bodies', () => {
	afterEach(() => {
		adapterRef = undefined
	})

	test.each([
		['framed', 'static'],
		['chunked', 'static'],
		['framed', 'dynamic'],
		['chunked', 'dynamic'],
	] as const)('keeps a %s body unread through %s CORS and Nest metadata until ctx.req.raw is read', async (framing, cors) => {
		const app = await startLazyApp({ trustProxy: true }, {}, nestApp => {
			nestApp.enableCors(
				cors === 'static'
					? { origin: 'https://app.test' }
					: {
							origin: (
								origin: string | undefined,
								callback: (error: Error | null, allow?: boolean) => void
							) => callback(null, origin === 'https://app.test'),
						}
			)
		})
		const payload = '{"message":"żółw"}'
		const headers = {
			'content-type': 'application/json',
			host: 'api.test',
			origin: 'https://app.test',
			'x-forwarded-for': '203.0.113.7',
			'x-test': 'yes',
		}
		try {
			const url = `${app.baseUrl}/echo?a=1&a=2`
			const response =
				framing === 'framed'
					? await new Promise<RawResponse>((resolve, reject) => {
							const client = request(url, { headers, method: 'POST' }, res => {
								const received: Buffer[] = []
								res.on('data', chunk => received.push(Buffer.from(chunk)))
								res.on('end', () =>
									resolve({
										body: Buffer.concat(received).toString(),
										headers: res.headers,
										status: res.statusCode,
									})
								)
							})
							client.on('error', reject)
							client.end(payload)
						})
					: await postChunked(url, ['{"message":', '"żółw"}'], headers)
			expect(response.status).toBe(201)
			expect(response.headers['access-control-allow-origin']).toBe(
				'https://app.test'
			)
			expect(JSON.parse(response.body)).toEqual({
				body: { message: 'żółw' },
				header: 'yes',
				headers: 'yes',
				ip: '203.0.113.7',
				metadata: {
					hostname: 'api.test',
					method: 'POST',
					origin: 'https://app.test',
					url: '/echo?a=1&a=2',
				},
				middlewarePending: true,
				pendingAfterRead: false,
				pendingInHandler: true,
				query: { a: ['1', '2'] },
				replayed: payload,
			})
		} finally {
			await app.close()
		}
	})

	test.each([
		'framed',
		'chunked',
	])('parses BOM-prefixed JSON sent %s', async framing => {
		const app = await startLazyApp()
		const payload = '\uFEFF{"ok":true}'
		try {
			const response =
				framing === 'framed'
					? await fetch(`${app.baseUrl}/echo`, {
							body: payload,
							headers: { 'content-type': 'application/json' },
							method: 'POST',
						}).then(async res => ({
							body: await res.text(),
							status: res.status,
						}))
					: await postChunked(
							`${app.baseUrl}/echo`,
							['\uFEFF{"ok"', ':true}'],
							{
								'content-type': 'application/json',
							}
						)
			expect(response.status).toBe(201)
			const result = JSON.parse(response.body)
			expect(result.body).toEqual({ ok: true })
			// The unread copy keeps the exact bytes, BOM included.
			expect(result.replayed).toBe(payload)
		} finally {
			await app.close()
		}
	})

	test.each([
		['application/json', ['{"a":', '[1,2]}'], { a: [1, 2] }],
		['text/plain', ['hello ', 'world'], 'hello world'],
		[
			'application/x-www-form-urlencoded',
			['a=1&', 'b=2&b=3'],
			{ a: '1', b: ['2', '3'] },
		],
	] as const)('parses a chunked %s body read once', async (contentType, chunks, parsed) => {
		const app = await startLazyApp()
		try {
			const response = await postChunked(`${app.baseUrl}/echo`, [...chunks], {
				'content-type': contentType,
			})
			expect(response.status).toBe(201)
			const result = JSON.parse(response.body)
			expect(result.body).toEqual(parsed)
			expect(result.replayed).toBe(chunks.join(''))
		} finally {
			await app.close()
		}
	})

	test.each([
		['without multipartLimits', {}],
		['with multipartLimits', { multipartLimits: { fileSize: 100, files: 1 } }],
	] as const)('parses a chunked multipart body %s', async (_name, options) => {
		const app = await startLazyApp(options)
		try {
			const response = await postChunked(
				`${app.baseUrl}/echo`,
				[multipart.slice(0, 40), multipart.slice(40)],
				{ 'content-type': `multipart/form-data; boundary=${BOUNDARY}` }
			)
			expect(response.status).toBe(201)
			const result = JSON.parse(response.body)
			expect(result.body.a).toBe('one')
			expect(result.replayed).toBe(multipart)
		} finally {
			await app.close()
		}
	})

	test('rejects a chunked multipart body over multipartLimits', async () => {
		const app = await startLazyApp({ multipartLimits: { files: 0 } })
		try {
			const response = await postChunked(
				`${app.baseUrl}/echo`,
				[multipart.slice(0, 40), multipart.slice(40)],
				{ 'content-type': `multipart/form-data; boundary=${BOUNDARY}` }
			)
			expect(response.status).toBe(400)
		} finally {
			await app.close()
		}
	})

	test.each<[string, HonoAdapterOptions, NestApplicationOptions]>([
		['skipBodyParserFor', { skipBodyParserFor: ['/stream'] }, {}],
		['bodyParser: false', {}, { bodyParser: false }],
	])('replays a chunked body unread with %s', async (_name, adapterOptions, options) => {
		const app = await startLazyApp(adapterOptions, options)
		try {
			const response = await postChunked(
				`${app.baseUrl}/stream`,
				['{"raw":', 'true}'],
				{ 'content-type': 'application/json' }
			)
			expect(response.status).toBe(201)
			expect(JSON.parse(response.body)).toEqual({
				parsed: false,
				text: '{"raw":true}',
			})
		} finally {
			await app.close()
		}
	})

	/**
	 * Sends `writes` chunks of `chunk` on one connection, one after another,
	 * until the response arrives. Resolves with the response and whether the
	 * server closed the connection after it; a write failing after the
	 * response does not count. A raw socket, as Bun 1.3's `node:http` client
	 * hands out no response before the request body ends. `Bun.serve` keeps
	 * reading a rejected body's connection, which the adapter has no say over,
	 * so on Bun the client drops it once the response arrived.
	 */
	function postUntilAnswered(
		url: string,
		chunk: string,
		writes: number,
		headers: Record<string, string>
	) {
		const { host, hostname, pathname, port } = new URL(url)
		const chunked = headers['transfer-encoding'] === 'chunked'
		const frame = chunked
			? `${Buffer.byteLength(chunk).toString(16)}\r\n${chunk}\r\n`
			: chunk
		return new Promise<RawResponse & { closed: Promise<void> }>(
			(resolve, reject) => {
				let done = false
				let received: Buffer = Buffer.alloc(0)
				const socket = connect(Number(port), hostname)
				const closed = new Promise<void>(resolveClosed =>
					socket.once('close', () => resolveClosed())
				)
				socket.on('data', (data: Buffer) => {
					received = Buffer.concat([received, data])
					const response = parseRawResponse(received)
					if (!response || done) return
					done = true
					resolve({ ...response, closed })
					if (isBun) socket.destroy()
				})
				socket.on('error', error => {
					if (!done) reject(error)
				})
				const head = Object.entries(headers)
					.map(([name, value]) => `${name}: ${value}\r\n`)
					.join('')
				socket.write(
					`POST ${pathname} HTTP/1.1\r\nHost: ${host}\r\n${head}\r\n`
				)
				let written = 0
				const write = () => {
					if (done || socket.destroyed || written >= writes) return
					written += 1
					socket.write(frame, () => setTimeout(write, 1))
				}
				write()
			}
		)
	}

	test('answers a chunked body over the limit with 413 and Connection: close while the client keeps sending', async () => {
		const app = await startLazyApp({ bodyLimit: 1024 })
		try {
			const response = await postUntilAnswered(
				`${app.baseUrl}/echo`,
				'x'.repeat(16 * 1024),
				64,
				{ 'content-type': 'text/plain', 'transfer-encoding': 'chunked' }
			)
			expect(response.status).toBe(413)
			expect(JSON.parse(response.body)).toMatchObject({ statusCode: 413 })
			// The rest of the body was drained, and the connection ends with the
			// response, so the client never reuses it.
			if (!isBun) {
				expect(response.headers.connection).toBe('close')
				await response.closed
			}
		} finally {
			await app.close()
		}
	})

	test('closes the connection after the 413 when the client never ends the body', async () => {
		const app = await startLazyApp({ bodyLimit: 1024 })
		try {
			const response = await postUntilAnswered(
				`${app.baseUrl}/echo`,
				'x'.repeat(64 * 1024),
				64,
				{ 'content-type': 'text/plain', 'transfer-encoding': 'chunked' }
			)
			expect(response.status).toBe(413)
			expect(JSON.parse(response.body)).toMatchObject({ statusCode: 413 })
			if (!isBun) {
				expect(response.headers.connection).toBe('close')
				await response.closed
			}
		} finally {
			await app.close()
		}
	})

	test('refuses a declared length over the limit with 413 and Connection: close, and closes the connection', async () => {
		const app = await startLazyApp({ bodyLimit: 1024 })
		try {
			const response = await postUntilAnswered(
				`${app.baseUrl}/echo`,
				'x'.repeat(16 * 1024),
				4,
				{ 'content-length': String(1024 * 1024), 'content-type': 'text/plain' }
			)
			expect(response.status).toBe(413)
			expect(JSON.parse(response.body)).toMatchObject({ statusCode: 413 })
			if (!isBun) {
				expect(response.headers.connection).toBe('close')
				await response.closed
			}
		} finally {
			await app.close()
		}
	})

	test.each([
		1.5, 2.5, 10,
	])('answers a fetch() upload declaring %d MiB over the default limit with 413', async size => {
		// Bun's graceful stop can wait on for a connection whose upload was
		// refused unread.
		const app = await startLazyApp({}, { forceCloseConnections: true })
		try {
			const body = new Uint8Array(size * 1024 * 1024)
			// Bun 1.3's `fetch()` client reuses a keep-alive socket even after an
			// unread 413 response with `Connection: close`, so the trailing body
			// bytes from a large upload desync the next request into a 400 on
			// Bun.serve (fixed in Bun 1.4). Ask the client for a fresh connection
			// on Bun 1.3; Node tests the real default keep-alive client path.
			const headers: Record<string, string> = isBun
				? {
						connection: 'close',
						'content-type': 'application/octet-stream',
					}
				: { 'content-type': 'application/octet-stream' }
			// Several times: the lost response depended on timing.
			for (let attempt = 0; attempt < 5; attempt += 1) {
				const response = await fetch(`${app.baseUrl}/echo`, {
					body,
					headers,
					method: 'POST',
				})
				expect(response.status).toBe(413)
				await expect(response.json()).resolves.toMatchObject({
					statusCode: 413,
				})
			}
		} finally {
			await app.close()
		}
	})

	test('keeps the connection of a GET whose middleware replacement is over the limit', async () => {
		const app = await startLazyApp({ bodyLimit: 16 }, {}, nestApp => {
			nestApp.use(
				'/replaced',
				(_req: unknown, ctx: Context, next: () => void) => {
					ctx.req.raw = new Request(ctx.req.raw.url, {
						body: 'x'.repeat(100),
						headers: { 'content-type': 'text/plain' },
						method: 'POST',
					})
					next()
				}
			)
			const { hono } = nestApp.getHttpAdapter() as unknown as HonoAdapter
			hono.get('/port', ctx => ctx.text('ok'))
		})
		const agent = new Agent({ keepAlive: true, maxSockets: 1 })
		const send = (path: string) =>
			new Promise<{
				connection?: string
				port?: number
				status?: number
			}>((resolve, reject) => {
				const req = request(`${app.baseUrl}${path}`, { agent }, response => {
					const { port } = req.socket?.address() as { port?: number }
					response.resume()
					response.on('end', () =>
						resolve({
							connection: response.headers.connection,
							port,
							status: response.statusCode,
						})
					)
				})
				req.on('error', reject)
				req.end()
			})
		try {
			const rejected = await send('/replaced')
			const next = await send('/port')

			expect(rejected.status).toBe(413)
			expect(rejected.connection).not.toBe('close')
			expect(next.status).toBe(200)
			expect(next.port).toBe(rejected.port)
		} finally {
			agent.destroy()
			await app.close()
		}
	})

	/**
	 * Writes `writes` to one connection, 20 ms apart, and resolves with
	 * everything the server sent once it closed the connection.
	 */
	function sendPipelined(url: string, writes: string[]) {
		const { hostname, port } = new URL(url)
		return new Promise<string>((resolve, reject) => {
			let received = ''
			const socket = connect(Number(port), hostname)
			socket.setEncoding('latin1')
			socket.setTimeout(3000, () => {
				socket.destroy()
				reject(new Error(`The connection stayed open after: ${received}`))
			})
			socket.on('data', chunk => {
				received += chunk
			})
			socket.on('error', reject)
			socket.on('close', () => resolve(received))
			const write = (index: number) => {
				const data = writes[index]
				if (data === undefined || socket.destroyed) return
				socket.write(data, () => setTimeout(write, 20, index + 1))
			}
			write(0)
		})
	}

	const oversized = '12345678901234'
	const echoHead =
		'POST /echo HTTP/1.1\r\nHost: localhost\r\nContent-Type: text/plain\r\n'
	const pipelinedCases = [
		['a declared body', [`${echoHead}Content-Length: 14\r\n\r\n`, oversized]],
		[
			'a chunked body',
			[
				`${echoHead}Transfer-Encoding: chunked\r\n\r\n`,
				`e\r\n${oversized}\r\n0\r\n\r\n`,
			],
		],
	] as const

	// `Bun.serve` owns its connections and answers pipelined requests itself.
	describe.skipIf(isBun).each(pipelinedCases)(
		'requests pipelined behind %s over the limit',
		(_case, rejected) => {
			const side = 'POST /side HTTP/1.1\r\nHost: localhost\r\n'

			test.each([
				['in one write', [[...rejected, side, '\r\n'].join('')]],
				['with the body', [rejected[0], [rejected[1], side, '\r\n'].join('')]],
				['after the body', [...rejected, `${side}\r\n`]],
				[
					'with a body of their own',
					[[...rejected, side, 'Content-Length: 2\r\n\r\nok'].join('')],
				],
				[
					'as several requests',
					[[...rejected, side, '\r\n', side, '\r\n'].join('')],
				],
			])('never run when they arrive %s', async (_how, writes) => {
				const sideHandler = vi.fn((_req: unknown, ctx: Context) =>
					ctx.text('side')
				)
				const app = await startLazyApp({ bodyLimit: 4 }, {}, nestApp => {
					const adapter = nestApp.getHttpAdapter() as unknown as HonoAdapter
					adapter.post('/side', sideHandler)
				})
				try {
					const received = await sendPipelined(app.baseUrl, writes)

					expect(received).toMatch(PAYLOAD_TOO_LARGE)
					expect(received.toLowerCase()).toContain('\r\nconnection: close\r\n')
					expect(received.match(STATUS_LINES)).toHaveLength(1)
					expect(sideHandler).not.toHaveBeenCalled()
				} finally {
					await app.close()
				}
			})
		}
	)

	test.skipIf(isBun)(
		'drops a request pipelined behind a 413 whose Connection: close middleware replaced',
		async () => {
			const sideHandler = vi.fn((_req: unknown, ctx: Context) =>
				ctx.text('side')
			)
			const app = await startLazyApp({ bodyLimit: 4 }, {}, nestApp => {
				const adapter = nestApp.getHttpAdapter() as unknown as HonoAdapter
				adapter.post('/side', sideHandler)
			})
			const { adapter } = app
			// After listen(), as Nest installs its own error handler during init.
			adapter.setErrorHandler((_error, _req, ctx) => {
				adapter.setHeader(ctx, 'connection', 'keep-alive')
				adapter.reply(ctx, 'too large', 413)
			})
			try {
				const received = await sendPipelined(app.baseUrl, [
					`${echoHead}Content-Length: 14\r\n\r\n${oversized}POST /side HTTP/1.1\r\nHost: localhost\r\n\r\n`,
				])

				// Resolves only once the server closed the connection.
				expect(received).toMatch(PAYLOAD_TOO_LARGE)
				expect(received.toLowerCase()).toContain(
					'\r\nconnection: keep-alive\r\n'
				)
				expect(received.toLowerCase()).not.toContain('connection: close')
				expect(received).toContain('too large')
				expect(received.match(STATUS_LINES)).toHaveLength(1)
				expect(sideHandler).not.toHaveBeenCalled()
			} finally {
				await app.close()
			}
		}
	)

	test.skipIf(isBun)(
		'answers requests pipelined behind a chunked body within the limit in order',
		async () => {
			const app = await startLazyApp({}, {}, nestApp => {
				const adapter = nestApp.getHttpAdapter() as unknown as HonoAdapter
				adapter.post('/side', (_req, ctx) => ctx.text('side'))
			})
			try {
				const received = await sendPipelined(app.baseUrl, [
					`${echoHead}Transfer-Encoding: chunked\r\n\r\n2\r\nok\r\n0\r\n\r\nPOST /side HTTP/1.1\r\nHost: localhost\r\n\r\nPOST /side HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n`,
				])

				expect(received.match(STATUS_LINES)).toEqual([
					'HTTP/1.1 201',
					'HTTP/1.1 200',
					'HTTP/1.1 200',
				])
				expect(received.indexOf('"replayed":"ok"')).toBeLessThan(
					received.indexOf('side')
				)
			} finally {
				await app.close()
			}
		}
	)
})
