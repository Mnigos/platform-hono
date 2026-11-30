import { EventEmitter } from 'node:events'
import { Server as TlsServer } from 'node:tls'
import type { Context } from 'hono'
import {
	getBunFramingSnapshot,
	isBunServerRequest,
	suspendBunIdleTimeout,
} from '../helpers/bun-server'
import { BunHttpServer, toBunTlsOptions } from './bun-http-server'

interface FakeBunServer {
	hostname?: string
	port?: number
	stop: ReturnType<typeof vi.fn>
}

const fetchHandler = () => new Response('ok')

function stubBunServe(server: Partial<FakeBunServer> = {}) {
	const bunServer: FakeBunServer = {
		hostname: 'localhost',
		port: 4321,
		stop: vi.fn(() => Promise.resolve()),
		...server,
	}
	const serve = vi.fn(() => bunServer)
	vi.stubGlobal('Bun', { serve })
	return { bunServer, serve }
}

function waitForEvent(server: BunHttpServer, event: string) {
	return new Promise<unknown[]>(resolve => {
		server.once(event, (...args: unknown[]) => resolve(args))
	})
}

afterEach(() => {
	vi.unstubAllGlobals()
	vi.restoreAllMocks()
})

describe('BunHttpServer', () => {
	test('starts Bun.serve with the fetch handler, port, hostname, and defaults', async () => {
		const { serve } = stubBunServe()
		const server = new BunHttpServer(fetchHandler)
		const listeningCallback = vi.fn()

		expect(server.listening).toBe(false)
		expect(server.address()).toBeNull()
		expect(server.listen(4321, '127.0.0.1', listeningCallback)).toBe(server)
		expect(serve).toHaveBeenCalledWith({
			development: false,
			error: expect.any(Function),
			fetch: expect.any(Function),
			hostname: '127.0.0.1',
			idleTimeout: 255,
			maxRequestBodySize: Number.MAX_SAFE_INTEGER,
			reusePort: false,
			port: 4321,
		})
		expect(listeningCallback).not.toHaveBeenCalled()

		await waitForEvent(server, 'listening')

		expect(listeningCallback).toHaveBeenCalledOnce()
		expect(server.listening).toBe(true)
		expect(server.address()).toEqual({
			address: 'localhost',
			family: 'IPv4',
			port: 4321,
		})
	})

	test('accepts string ports, a custom idle timeout, and IPv6 hosts', () => {
		const { serve } = stubBunServe({ hostname: '::', port: 3000 })
		const server = new BunHttpServer(fetchHandler, { idleTimeout: 0 })

		server.listen('3000', '::')

		expect(serve).toHaveBeenCalledWith(
			expect.objectContaining({ hostname: '::', idleTimeout: 0, port: 3000 })
		)
		expect(server.address()).toEqual({
			address: '::',
			family: 'IPv6',
			port: 3000,
		})
	})

	test('listens on a unix socket when the port is a path', () => {
		const { serve } = stubBunServe({ hostname: undefined, port: undefined })
		const server = new BunHttpServer(fetchHandler)

		server.listen('/tmp/platform-hono.sock')

		expect(serve).toHaveBeenCalledWith({
			development: false,
			error: expect.any(Function),
			fetch: expect.any(Function),
			maxRequestBodySize: Number.MAX_SAFE_INTEGER,
			unix: '/tmp/platform-hono.sock',
		})
		expect(server.address()).toBe('/tmp/platform-hono.sock')
	})

	test.each([
		['a port', 4321, 45, 45],
		['a unix socket', '/tmp/platform-hono.sock', 45, 0],
	] as const)('records the idle timeout to restore after a stream on %s', (_name, port, idleTimeout, restored) => {
		const timeout = vi.fn()
		const { bunServer } = stubBunServe()
		Object.assign(bunServer, { requestIP: () => null, timeout })
		const raw = new Request('http://localhost/events')

		new BunHttpServer(fetchHandler, { idleTimeout }).listen(port)
		suspendBunIdleTimeout({
			env: bunServer,
			req: { raw },
		} as unknown as Context)?.()

		expect(timeout.mock.calls).toEqual([
			[raw, 0],
			[raw, restored],
		])
	})

	test('emits Bun.serve startup errors asynchronously', async () => {
		const error = Object.assign(new Error('Failed to start server'), {
			code: 'EADDRINUSE',
		})
		vi.stubGlobal('Bun', {
			serve: vi.fn(() => {
				throw error
			}),
		})
		const server = new BunHttpServer(fetchHandler)
		const listeningCallback = vi.fn()
		const errorEvent = waitForEvent(server, 'error')

		server.listen(3000, listeningCallback)

		expect(await errorEvent).toEqual([error])
		expect(listeningCallback).not.toHaveBeenCalled()
		expect(server.listening).toBe(false)
	})

	test('stops Bun.serve gracefully on close', async () => {
		const { bunServer } = stubBunServe()
		const server = new BunHttpServer(fetchHandler)
		const closeEvent = waitForEvent(server, 'close')
		server.listen(0)

		await new Promise<void>((resolve, reject) => {
			server.close(error => (error ? reject(error) : resolve()))
		})

		await closeEvent
		expect(bunServer.stop).toHaveBeenCalledExactlyOnceWith(false)
		expect(server.listening).toBe(false)
		expect(server.address()).toBeNull()
	})

	test('force stops Bun.serve when forceCloseConnections is enabled', async () => {
		const { bunServer } = stubBunServe()
		const server = new BunHttpServer(fetchHandler, {
			forceCloseConnections: true,
		})
		server.listen(0)

		await new Promise(resolve => server.close(resolve))

		expect(bunServer.stop).toHaveBeenCalledExactlyOnceWith(true)
	})

	test('closes all connections of a running server', () => {
		const { bunServer } = stubBunServe()
		const server = new BunHttpServer(fetchHandler)
		server.listen(0)

		server.closeAllConnections()

		expect(bunServer.stop).toHaveBeenCalledExactlyOnceWith(true)
	})

	test('reports an error when closing a server that is not running', async () => {
		stubBunServe()
		const server = new BunHttpServer(fetchHandler)

		const error = await new Promise<Error | undefined>(resolve => {
			server.close(resolve)
		})

		expect(error?.message).toBe('Server is not running.')
	})

	test('passes TLS options to Bun.serve', () => {
		const { serve } = stubBunServe()
		const server = new BunHttpServer(fetchHandler, {
			httpsOptions: { cert: 'cert', key: 'key', passphrase: undefined },
		})

		server.listen(443)

		expect(serve).toHaveBeenCalledWith(
			expect.objectContaining({ tls: { cert: 'cert', key: 'key' } })
		)
	})

	test('is a tls.Server only with httpsOptions, like https.Server', () => {
		const httpServer = new BunHttpServer(fetchHandler)
		const httpsServer = new BunHttpServer(fetchHandler, {
			httpsOptions: { cert: 'cert', key: 'key' },
		})

		expect(httpServer).not.toBeInstanceOf(TlsServer)
		expect(httpsServer).toBeInstanceOf(TlsServer)
		expect(httpsServer).toBeInstanceOf(EventEmitter)
		expect(httpsServer.constructor).toBe(BunHttpServer)
	})

	test('listens, reports its address, and closes with httpsOptions', async () => {
		const { bunServer, serve } = stubBunServe()
		const server = new BunHttpServer(fetchHandler, {
			forceCloseConnections: true,
			httpsOptions: { cert: 'cert', key: 'key' },
		})
		const listeningCallback = vi.fn()
		const closeEvent = waitForEvent(server, 'close')

		expect(server.listening).toBe(false)
		expect(server.address()).toBeNull()

		server.listen(8443, '127.0.0.1', listeningCallback)
		await waitForEvent(server, 'listening')

		expect(serve).toHaveBeenCalledExactlyOnceWith({
			development: false,
			error: expect.any(Function),
			fetch: expect.any(Function),
			hostname: '127.0.0.1',
			idleTimeout: 255,
			maxRequestBodySize: Number.MAX_SAFE_INTEGER,
			reusePort: false,
			port: 8443,
			tls: { cert: 'cert', key: 'key' },
		})
		expect(listeningCallback).toHaveBeenCalledOnce()
		expect(server.listening).toBe(true)
		expect(server.address()).toEqual({
			address: 'localhost',
			family: 'IPv4',
			port: 4321,
		})

		server.close()
		await closeEvent

		expect(bunServer.stop).toHaveBeenCalledExactlyOnceWith(true)
		expect(server.listening).toBe(false)
	})
})

describe('BunHttpServer request boundary', () => {
	function getServeOptions(
		options?: ConstructorParameters<typeof BunHttpServer>[1]
	) {
		const { serve } = stubBunServe()
		const handler = vi.fn(fetchHandler)
		new BunHttpServer(handler, options).listen(0)
		const [serveOptions] = serve.mock.calls[0] as unknown as [
			{
				error: () => Response
				fetch: (request: Request, server: object) => Response
				maxRequestBodySize: number
			},
		]
		return { handler, serveOptions }
	}

	/** A request as `Bun.serve` passes it on: its `url` and `Host` header. */
	function createRequest(url: string, host?: string) {
		return {
			headers: new Headers(host === undefined ? {} : { host }),
			url,
		} as Request
	}

	test.each([
		['http://localhost/a', 'localhost'],
		['https://example.com:3000/b', 'example.com:3000'],
		['http://127.0.0.1:65535/c', '127.0.0.1:65535'],
		['http://[::1]:3000/d', '[::1]:3000'],
		['http://localhost/e', undefined],
	])('passes the URL %s with Host %j to the handler', async (url, host) => {
		const { handler, serveOptions } = getServeOptions()
		const server = {}
		const request = createRequest(url, host)

		await expect(serveOptions.fetch(request, server).text()).resolves.toBe('ok')
		expect(handler).toHaveBeenLastCalledWith(request, server)
	})

	test.each([
		'http:///a/b',
		'https:///a/b',
	])('rejects %s, which has no authority', url => {
		const { handler, serveOptions } = getServeOptions()

		expect(serveOptions.fetch(createRequest(url), {}).status).toBe(400)
		expect(handler).not.toHaveBeenCalled()
	})

	test('records the requests Bun.serve created, not copies of them', () => {
		const { serveOptions } = getServeOptions()
		const request = new Request('http://localhost/a', {
			body: 'x',
			method: 'POST',
		})

		serveOptions.fetch(request, {})

		expect(isBunServerRequest(request)).toBe(true)
		expect(isBunServerRequest(new Request(request))).toBe(false)
	})

	test('keeps the framing headers a request arrived with', () => {
		const { serveOptions } = getServeOptions()
		const request = new Request('http://localhost/a', {
			body: '123456789',
			headers: { 'content-length': '9' },
			method: 'POST',
		})

		serveOptions.fetch(request, {})
		request.headers.set('content-length', '1')
		request.headers.set('transfer-encoding', 'chunked')

		expect(getBunFramingSnapshot(request)).toEqual({
			contentLength: '9',
			transferEncoding: null,
		})
	})

	test('checks a common Host without parsing the URL', () => {
		const { serveOptions } = getServeOptions()
		const canParse = vi.spyOn(URL, 'canParse')

		serveOptions.fetch(
			createRequest('http://example.com:3000/a', 'example.com:3000'),
			{}
		)

		expect(canParse).not.toHaveBeenCalled()
	})

	test.each([
		['http://[::1/p', 'example.com'],
		['http://host:99999/p', 'localhost:3000'],
		['http://[zz]/p', '127.0.0.1'],
	])('checks the authority of %j, not a common Host %j', (url, host) => {
		const { handler, serveOptions } = getServeOptions()

		const response = serveOptions.fetch(createRequest(url, host), {})

		expect(response.status).toBe(400)
		expect(handler).not.toHaveBeenCalled()
	})

	test.each([
		['http://x/admin/hello', 'x/admin'],
		['http://a/?b/hello', 'a?b'],
		['http://a/#b/hello', 'a#b'],
		['http://a@b/hello', 'a@b'],
		['http://a/b/hello', 'a\\b'],
	])('answers 400 for %j built from the Host %j', (url, host) => {
		const { handler, serveOptions } = getServeOptions()

		const response = serveOptions.fetch(createRequest(url, host), {})

		expect(response.status).toBe(400)
		expect(handler).not.toHaveBeenCalled()
	})

	test.each([
		'http://999.999.999.999/p',
		'http://1.2.3.256/p',
		'http://1.2.3.4.5/p',
	])('answers 400 for the invalid numeric host of %j', url => {
		const { handler, serveOptions } = getServeOptions()
		const host = url.slice(7, url.indexOf('/', 7))

		const response = serveOptions.fetch(createRequest(url, host), {})

		expect(response.status).toBe(400)
		expect(handler).not.toHaveBeenCalled()
	})

	test.each([
		'http://10.0.0.1:65535/p',
		'http://api.example.com/p',
		'http://localhost?x=1',
	])('serves the common authority of %j without parsing the URL', url => {
		const { handler, serveOptions } = getServeOptions()
		const canParse = vi.spyOn(URL, 'canParse')

		serveOptions.fetch(createRequest(url), {})

		expect(canParse).not.toHaveBeenCalled()
		expect(handler).toHaveBeenCalledOnce()
	})

	test.each([
		'http://1.2.3.4./p',
		'http://example.com./p',
		'http://0x1.2/p',
		'http://123/p',
	])('parses the URL for an uncommon numeric or trailing-dot authority %j', url => {
		const { serveOptions } = getServeOptions()
		const canParse = vi.spyOn(URL, 'canParse')

		serveOptions.fetch(createRequest(url), {})

		expect(canParse).toHaveBeenCalledWith(url)
	})

	test.each([
		['http://[::1/p', '[::1'],
		['http://host:99999/p', 'host:99999'],
		['http://[zz]/p', '[zz]'],
	])('answers 400 for the malformed Host %j that Bun gives an http URL', async (url, host) => {
		const { handler, serveOptions } = getServeOptions()

		const response = serveOptions.fetch(createRequest(url, host), {})

		expect(response.status).toBe(400)
		await expect(response.text()).resolves.toBe('Bad Request')
		expect(handler).not.toHaveBeenCalled()
	})

	test.each([
		'/users/42',
		'',
		'users',
		'ftp://example.com/a',
	])('answers 400 without calling the handler for the URL %j', async url => {
		const { handler, serveOptions } = getServeOptions()

		const response = serveOptions.fetch(createRequest(url, 'localhost'), {})

		expect(response.status).toBe(400)
		await expect(response.text()).resolves.toBe('Bad Request')
		expect(handler).not.toHaveBeenCalled()
	})

	test('answers errors with a generic 500 that exposes nothing', async () => {
		const { serveOptions } = getServeOptions()

		const response = serveOptions.error()

		expect(response.status).toBe(500)
		await expect(response.text()).resolves.toBe('Internal Server Error')
	})

	test('passes a configured maxRequestBodySize to Bun.serve', () => {
		expect(
			getServeOptions({ maxRequestBodySize: 1024 }).serveOptions
				.maxRequestBodySize
		).toBe(1024)
	})

	test.each([
		0,
		-1,
		1.5,
		Number.NaN,
		Number.POSITIVE_INFINITY,
		Number.MAX_SAFE_INTEGER + 1,
	])('rejects the invalid maxRequestBodySize %s', maxRequestBodySize => {
		expect(
			() => new BunHttpServer(fetchHandler, { maxRequestBodySize })
		).toThrow(`Invalid bun.maxRequestBodySize: ${maxRequestBodySize}`)
	})
})

describe('toBunTlsOptions', () => {
	test('keeps the TLS options Bun.serve supports', () => {
		expect(
			toBunTlsOptions({
				ca: 'ca',
				cert: 'cert',
				key: 'key',
				passphrase: 'secret',
				rejectUnauthorized: false,
				requestCert: true,
				secureOptions: 1,
			})
		).toEqual({
			ca: 'ca',
			cert: 'cert',
			key: 'key',
			passphrase: 'secret',
			rejectUnauthorized: false,
			requestCert: true,
			secureOptions: 1,
		})
	})

	test('rejects Node-only TLS options', () => {
		expect(() =>
			toBunTlsOptions({ ciphers: 'HIGH', pfx: Buffer.from('pfx') })
		).toThrow(
			"HonoAdapter runtime 'bun' does not support httpsOptions: ciphers, pfx"
		)
	})
})
