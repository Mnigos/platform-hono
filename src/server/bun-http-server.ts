import { EventEmitter } from 'node:events'
import type { ServerOptions as HttpsServerOptions } from 'node:https'
import type { AddressInfo } from 'node:net'
import { Server as TlsServer } from 'node:tls'
import { markBunServerRequest, setBunIdleTimeout } from '../helpers/bun-server'
import { DEFAULT_BUN_IDLE_TIMEOUT } from '../options'

type FetchHandler = (
	request: Request,
	server: object
) => Response | Promise<Response>

type ListenCallback = () => void

export interface BunHttpServerOptions {
	forceCloseConnections?: boolean
	httpsOptions?: HttpsServerOptions
	idleTimeout?: number
	maxRequestBodySize?: number
}

const SUPPORTED_TLS_OPTIONS = new Set([
	'ca',
	'cert',
	'key',
	'passphrase',
	'rejectUnauthorized',
	'requestCert',
	'secureOptions',
])
const PORT_REGEX = /^\d+$/
/**
 * A URL authority of a DNS host name whose last label starts with a letter,
 * or a dotted IPv4 address with octets up to 255, with an optional port up to
 * 65535, which needs no URL parsing. Anything else (numeric or hexadecimal
 * last labels such as `999.999.999.999` or `0x1.2`, a trailing dot, userinfo,
 * leading zeros, bracketed IPv6) is checked by parsing `request.url`.
 */
const COMMON_AUTHORITY_REGEX =
	/^(?:(?:[a-z\d](?:[a-z\d-]{0,61}[a-z\d])?\.)*[a-z](?:[a-z\d-]{0,61}[a-z\d])?|(?:(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.){3}(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d))(?::(?:6553[0-5]|655[0-2]\d|65[0-4]\d{2}|6[0-4]\d{3}|[1-5]\d{4}|[1-9]\d{0,3}|0))?$/i

/**
 * A character that ends a URL authority or starts userinfo. A `Host` header
 * with one would move part of itself into the path, query, or fragment.
 */
const HOST_DELIMITER_REGEX = /[/?#@\\]/

/**
 * Answers a request `Bun.serve` could not give a valid absolute URL, such as
 * one with a malformed `Host` header or an HTTP/1.0 request without one. Bun
 * passes those on with a relative `request.url`, which Hono would route by a
 * truncated path, or, for some malformed hosts (`[::1`, `host:99999`), with
 * an `http://` URL no URL parser accepts.
 */
function rejectInvalidUrl() {
	return new Response('Bad Request', {
		headers: { 'content-type': 'text/plain' },
		status: 400,
	})
}

/**
 * Bun's `error` handler, for errors the `fetch` handler did not answer. It
 * never exposes the error, unlike Bun's development error page.
 */
function respondInternalServerError() {
	return new Response('Internal Server Error', {
		headers: { 'content-type': 'text/plain' },
		status: 500,
	})
}

/**
 * The authority of an absolute URL whose scheme ends at `schemeEnd`: the text
 * up to the first `/`, `?`, or `#`.
 */
function getUrlAuthority(url: string, schemeEnd: number) {
	let end = schemeEnd
	while (end < url.length) {
		const charCode = url.charCodeAt(end)
		if (charCode === 47 || charCode === 63 || charCode === 35) break
		end += 1
	}
	return url.slice(schemeEnd, end)
}

/**
 * Whether `request.url` is an absolute `http`/`https` URL with a valid
 * authority. A common authority (`localhost`, `example.com:3000`,
 * `127.0.0.1`) is checked by a regular expression alone; any other one is
 * checked by parsing the URL. The `Host` header is not consulted: the
 * authority Hono routes by is the one in `request.url`.
 */
export function hasValidHttpUrl(request: Request) {
	const { url } = request
	let schemeEnd: number
	if (url.startsWith('http://')) schemeEnd = 7
	else if (url.startsWith('https://')) schemeEnd = 8
	else return false
	// Bun 1.3 builds the URL from the raw `Host` header, so `Host: x/admin`
	// turns `GET /hello` into `http://x/admin/hello`. Newer Bun passes such a
	// request on with a relative URL, which the check above already rejects.
	const host = request.headers.get('host')
	if (host !== null && HOST_DELIMITER_REGEX.test(host)) return false
	const authority = getUrlAuthority(url, schemeEnd)
	// A URL parser reads `http:///a/b` as the host `a` and the path `/b`.
	if (!authority) return false
	return COMMON_AUTHORITY_REGEX.test(authority) || URL.canParse(url)
}

/**
 * Validates `bun.maxRequestBodySize`, which `Bun.serve` would otherwise
 * coerce silently.
 */
export function getMaxRequestBodySize(value: number | undefined) {
	if (value === undefined) return Number.MAX_SAFE_INTEGER
	// `0` is not a valid cap: Bun reads it as "unset" and applies its own
	// 128 MiB default.
	if (!(Number.isSafeInteger(value) && value > 0))
		throw new Error(
			`Invalid bun.maxRequestBodySize: ${value}. Use a positive safe integer.`
		)
	return value
}

/**
 * Maps Nest `httpsOptions` to `Bun.serve` TLS options and rejects Node-only
 * options, such as `pfx`, that Bun would otherwise ignore.
 */
export function toBunTlsOptions(httpsOptions: HttpsServerOptions) {
	const unsupportedOptions = Object.entries(httpsOptions)
		.filter(
			([name, value]) => value !== undefined && !SUPPORTED_TLS_OPTIONS.has(name)
		)
		.map(([name]) => name)
	if (unsupportedOptions.length > 0)
		throw new Error(
			`HonoAdapter runtime 'bun' does not support httpsOptions: ${unsupportedOptions.join(', ')}. Use ${[...SUPPORTED_TLS_OPTIONS].join(', ')}, or runtime 'node'.`
		)

	return Object.fromEntries(
		Object.entries(httpsOptions).filter(([, value]) => value !== undefined)
	) as Bun.TLSOptions
}

/**
 * Wraps `Bun.serve` in the subset of the Node.js `http.Server` API that Nest
 * and the adapter call: `listen`, `address`, `close`, and the `listening`,
 * `error`, and `close` events. Bun ignores a forced `stop(true)` once a
 * graceful stop has started, so `forceCloseConnections` is applied by `close`.
 * A forced stop closes every socket at once, but its promise still waits for
 * running handlers, so `close` completes without waiting for it, like
 * Node.js `server.close()` after `closeAllConnections()`. With `httpsOptions`
 * the server is also an `instanceof tls.Server`, like `https.Server`.
 */
export class BunHttpServer extends EventEmitter {
	private server?: Bun.Server<undefined>
	private unixSocketPath?: string
	private readonly fetch: FetchHandler
	private readonly forceCloseConnections: boolean
	private readonly idleTimeout: number
	private readonly maxRequestBodySize: number
	private readonly tls?: Bun.TLSOptions

	/**
	 * `fetch` is wrapped once here, so every request, whether the fast path
	 * or `hono.fetch()` (or its replacement) serves it, passes the URL check
	 * and is recorded as created by `Bun.serve`.
	 */
	constructor(fetch: FetchHandler, options: BunHttpServerOptions = {}) {
		super()
		this.fetch = (request, server) => {
			if (!hasValidHttpUrl(request)) return rejectInvalidUrl()
			markBunServerRequest(request)
			return fetch(request, server)
		}
		this.forceCloseConnections = options.forceCloseConnections ?? false
		this.idleTimeout = options.idleTimeout ?? DEFAULT_BUN_IDLE_TIMEOUT
		this.maxRequestBodySize = getMaxRequestBodySize(options.maxRequestBodySize)
		if (!options.httpsOptions) return
		this.tls = toBunTlsOptions(options.httpsOptions)
		Object.setPrototypeOf(this, BUN_HTTPS_SERVER_PROTOTYPE)
	}

	get listening() {
		return this.server !== undefined
	}

	listen(port?: number | string, ...args: unknown[]) {
		const hostname = args.find(arg => typeof arg === 'string') as
			| string
			| undefined
		const callback = args.find(arg => typeof arg === 'function') as
			| ListenCallback
			| undefined
		if (callback) this.once('listening', callback)

		try {
			this.server = Bun.serve(this.getServeOptions(port, hostname))
			// Bun applies no idle timeout to Unix socket connections.
			setBunIdleTimeout(this.server, this.unixSocketPath ? 0 : this.idleTimeout)
		} catch (error) {
			if (callback) this.removeListener('listening', callback)
			process.nextTick(() => this.emit('error', error))
			return this
		}

		process.nextTick(() => this.emit('listening'))
		return this
	}

	address(): AddressInfo | string | null {
		if (!this.server) return null
		if (this.unixSocketPath) return this.unixSocketPath

		const address = this.server.hostname ?? 'localhost'
		return {
			address,
			family: address.includes(':') ? 'IPv6' : 'IPv4',
			port: this.server.port ?? 0,
		}
	}

	close(callback?: (error?: Error) => void) {
		const server = this.server
		if (!server) {
			process.nextTick(() => callback?.(new Error('Server is not running.')))
			return this
		}

		this.server = undefined
		this.unixSocketPath = undefined
		const finish = () => {
			this.emit('close')
			callback?.()
		}
		const stopped = server.stop(this.forceCloseConnections)
		if (this.forceCloseConnections) {
			stopped.catch(() => undefined)
			process.nextTick(finish)
			return this
		}
		stopped.then(finish, (error: Error) => callback?.(error))
		return this
	}

	closeAllConnections() {
		this.server?.stop(true)
	}

	private getServeOptions(
		port: number | string | undefined,
		hostname: string | undefined
	): Bun.Serve.Options<undefined> {
		const serverOptions = {
			development: false,
			error: respondInternalServerError,
			fetch: this.fetch,
			maxRequestBodySize: this.maxRequestBodySize,
			...(this.tls ? { tls: this.tls } : {}),
		}
		if (typeof port === 'string' && !PORT_REGEX.test(port)) {
			this.unixSocketPath = port
			return { ...serverOptions, unix: port }
		}

		return {
			...serverOptions,
			...(hostname ? { hostname } : {}),
			idleTimeout: this.idleTimeout,
			port: Number(port ?? 0),
			// `development: false` (no Bun error page) would also turn
			// `reusePort` on, letting a second server bind a port in use
			// without `EADDRINUSE`, so it stays off as on Node.js.
			reusePort: false,
		}
	}
}

/**
 * Prototype of a `BunHttpServer` with `httpsOptions`: the class members on top
 * of `tls.Server.prototype`, which `https.Server` also extends. NestJS 12.3+
 * picks the `app.getUrl()` protocol with `httpServer instanceof tls.Server`
 * instead of reading `httpsOptions`. Only the prototype is borrowed: TLS is
 * served by `Bun.serve`, and the `BunHttpServer` members shadow the
 * `tls.Server` ones.
 */
const BUN_HTTPS_SERVER_PROTOTYPE = Object.create(
	TlsServer.prototype,
	Object.getOwnPropertyDescriptors(BunHttpServer.prototype)
) as BunHttpServer
