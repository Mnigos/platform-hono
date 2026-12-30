import 'reflect-metadata'
import { connect } from 'node:net'
import { Readable } from 'node:stream'
import {
	Controller,
	Get,
	Header,
	type MessageEvent,
	type MiddlewareConsumer,
	Module,
	type NestModule,
	Post,
	Sse,
	StreamableFile,
} from '@nestjs/common'
import { NestFactory } from '@nestjs/core'
import { Observable } from 'rxjs'
import { HonoAdapter } from '../../src'

interface SseWritable {
	end(chunk: string): void
	write(chunk: string): void
	writeHead(statusCode: number, headers: Record<string, string>): void
}

interface HookResponse {
	setHeader(name: string, value: string): unknown
}

interface KeepAliveResult {
	closedBeforeDeadline: boolean
	response: string
}

const isBunRuntime = 'Bun' in globalThis
/** Bun checks idle sockets every few seconds, so a 1 s timeout fires within 8 s. */
const BUN_IDLE_SWEEP_MS = 8000
const KEEP_ALIVE_DEADLINE_MS = BUN_IDLE_SWEEP_MS + 4000
const ORIGIN = 'https://example.com'
const SUCCESS_STATUS_LINE_REGEX = /^HTTP\/1\.1 20[01] /
const encoder = new TextEncoder()

let silenceMs = BUN_IDLE_SWEEP_MS

function createSilentWebStream() {
	return new ReadableStream<Uint8Array>({
		start(controller) {
			controller.enqueue(encoder.encode('data: first\n\n'))
			setTimeout(() => {
				controller.enqueue(encoder.encode('data: late\n\n'))
				controller.close()
			}, silenceMs)
		},
	})
}

function createSilentNodeStream() {
	const readable = new Readable({ read: () => undefined })
	readable.push('data: first\n\n')
	setTimeout(() => {
		readable.push('data: late\n\n')
		readable.push(null)
	}, silenceMs)
	return readable
}

@Controller('silent')
class SilentStreamController {
	@Sse('sse')
	sse() {
		return new Observable<MessageEvent>(subscriber => {
			subscriber.next({ data: 'first' })
			const timeout = setTimeout(() => {
				subscriber.next({ data: 'late' })
				subscriber.complete()
			}, silenceMs)
			return () => clearTimeout(timeout)
		})
	}

	@Get('web')
	@Header('content-type', 'text/event-stream')
	web() {
		return createSilentWebStream()
	}

	/** Middleware copies this finished reply to add a header. */
	@Get('late-header')
	lateHeader() {
		return new Response(createSilentWebStream(), {
			headers: { 'content-type': 'text/event-stream', vary: 'Accept' },
		})
	}

	@Get('node')
	@Header('content-type', 'text/event-stream')
	node() {
		return createSilentNodeStream()
	}

	@Get('file')
	file() {
		return new StreamableFile(createSilentNodeStream())
	}

	@Get('response')
	response() {
		return new Response(createSilentWebStream(), {
			headers: { 'content-type': 'text/event-stream' },
		})
	}

	/** The parser read the body, so `ctx.req.raw` is a lazy copy of it. */
	@Post('parsed')
	@Header('content-type', 'text/event-stream')
	parsed() {
		return createSilentWebStream()
	}

	@Get('json')
	json() {
		return { ok: true }
	}
}

/** Writes a silent SSE stream from Nest middleware, outside any route. */
function writeSilentSse(_req: unknown, res: { raw: SseWritable }) {
	res.raw.writeHead(200, { 'content-type': 'text/event-stream' })
	res.raw.write('data: first\n\n')
	setTimeout(() => res.raw.end('data: late\n\n'), silenceMs)
}

@Module({ controllers: [SilentStreamController] })
class SilentStreamModule implements NestModule {
	configure(consumer: MiddlewareConsumer) {
		consumer.apply(writeSilentSse).forRoutes('silent/middleware-sse')
	}
}

async function startSilentApp() {
	const adapter = new HonoAdapter({ bun: { idleTimeout: 1 } })
	adapter.addSecurityHook((_request, response: HookResponse) => {
		response.setHeader('x-frame-options', 'DENY')
	})
	adapter.hono.use('/silent/late-header', async (ctx, next) => {
		await next()
		adapter.setHeader(ctx, 'x-late', 'yes')
	})
	adapter.hono.use('/silent/replaced-sse', async (ctx, next) => {
		await next()
		await adapter.reply(ctx, createSilentWebStream())
	})
	adapter.get('/silent/replaced-sse', (_req, ctx) => {
		const { raw } = ctx as unknown as { raw: SseWritable }
		raw.writeHead(200, { 'content-type': 'text/event-stream' })
	})
	const app = await NestFactory.create(SilentStreamModule, adapter, {
		logger: false,
	})
	app.enableCors({ origin: ORIGIN })
	await app.listen(0)
	const address = adapter.getHttpServer().address()
	if (!address || typeof address === 'string')
		throw new Error('Could not resolve test server address')
	return { app, port: address.port }
}

/**
 * Sends one keep-alive request over a raw socket and reports whether the
 * server closed the idle connection after the response, before the deadline.
 */
function requestOnKeepAliveSocket(port: number, path: string, method = 'GET') {
	return new Promise<KeepAliveResult>(resolve => {
		let response = ''
		const socket = connect(port, '127.0.0.1', () => {
			const body =
				method === 'POST'
					? 'Content-Type: application/json\r\nContent-Length: 2\r\n\r\n{}'
					: '\r\n'
			socket.write(`${method} ${path} HTTP/1.1\r\nHost: localhost\r\n${body}`)
		})
		const deadline = setTimeout(() => {
			socket.destroy()
			resolve({ closedBeforeDeadline: false, response })
		}, KEEP_ALIVE_DEADLINE_MS)
		socket.on('data', chunk => {
			response += String(chunk)
		})
		socket.on('close', () => {
			clearTimeout(deadline)
			resolve({ closedBeforeDeadline: true, response })
		})
	})
}

describe.runIf(isBunRuntime)('Bun idle timeout for streamed responses', () => {
	afterEach(() => {
		silenceMs = BUN_IDLE_SWEEP_MS
	})

	test('keeps every streamed reply open while it is silent past the idle timeout', async () => {
		const { app, port } = await startSilentApp()

		try {
			const bodies = await Promise.all(
				['sse', 'middleware-sse', 'web', 'node', 'file', 'response'].map(
					async path => {
						const response = await fetch(
							`http://127.0.0.1:${port}/silent/${path}`
						)
						return response.text()
					}
				)
			)

			for (const body of bodies) expect(body).toContain('late')
		} finally {
			await app.close()
		}
	}, 20_000)

	test('keeps a stream open past the idle timeout after a parsed body, copied headers, and a replaced SSE stream', async () => {
		const { app, port } = await startSilentApp()
		const baseUrl = `http://127.0.0.1:${port}/silent`
		const headers = { origin: ORIGIN }

		try {
			const [parsed, lateHeader, replacedSse] = await Promise.all([
				fetch(`${baseUrl}/parsed`, {
					body: JSON.stringify({ name: 'bun' }),
					headers: { ...headers, 'content-type': 'application/json' },
					method: 'POST',
				}),
				fetch(`${baseUrl}/late-header`, { headers }),
				fetch(`${baseUrl}/replaced-sse`, { headers }),
			])

			expect(lateHeader.headers.get('x-late')).toBe('yes')
			expect(
				lateHeader.headers
					.get('vary')
					?.split(',')
					.map(token => token.trim())
					.sort()
			).toEqual(['Accept', 'Origin'])
			for (const response of [parsed, lateHeader, replacedSse]) {
				expect(response.headers.get('x-frame-options')).toBe('DENY')
				expect(response.headers.get('access-control-allow-origin')).toBe(ORIGIN)
			}
			const bodies = await Promise.all(
				[parsed, lateHeader, replacedSse].map(response => response.text())
			)
			for (const body of bodies)
				expect(body).toBe('data: first\n\ndata: late\n\n')
		} finally {
			await app.close()
		}
	}, 20_000)

	test('closes idle keep-alive connections after streamed and plain replies', async () => {
		silenceMs = 50
		const { app, port } = await startSilentApp()

		try {
			const results = await Promise.all(
				[
					'/silent/sse',
					'/silent/middleware-sse',
					'/silent/web',
					'/silent/response',
					'/silent/late-header',
					'/silent/replaced-sse',
					'/silent/json',
				]
					.map(path => requestOnKeepAliveSocket(port, path))
					.concat(requestOnKeepAliveSocket(port, '/silent/parsed', 'POST'))
			)

			for (const { closedBeforeDeadline, response } of results) {
				expect(response).toMatch(SUCCESS_STATUS_LINE_REGEX)
				expect(closedBeforeDeadline).toBe(true)
			}
		} finally {
			await app.close()
		}
	}, 20_000)
})
