import type { IncomingMessage, ServerResponse } from 'node:http'
import { getRequestListener } from '@hono/node-server'
import { getLightweightResponse } from './node-response'

/**
 * The parts of `@hono/node-server` the Node.js fast path reuses: the prototype
 * and symbol keys of its lightweight `Request`, the method that aborts the
 * request's signal, and the key of the lightweight `Response` body cache.
 */
export interface NodeServerInternals {
	abortRequest: symbol
	/** Where the request keeps its Fetch `Headers` once they are created. */
	headersKey: symbol
	incomingKey: symbol
	methodKey: symbol
	requestPrototype: object
	responseCacheKey: symbol
	urlKey: symbol
}

type InternalRequest = Request & Record<symbol, unknown>

interface ProbeIncoming {
	errored?: Error
	method?: string
	rawBody?: Buffer
	rawHeaders?: string[]
	socket?: { encrypted: boolean }
}

interface ProbeExchange {
	closeHandler?: () => void
	request?: InternalRequest
}

interface CloseCase {
	incoming: ProbeIncoming
	writableFinished: boolean
}

const PREMATURE_CLOSE = 'Client connection prematurely closed.'
const CLOSE_CASES: readonly CloseCase[] = [
	{ incoming: {}, writableFinished: false },
	{ incoming: { errored: new Error('probe') }, writableFinished: false },
	{ incoming: {}, writableFinished: true },
]
const PROBE_TARGETS = [
	['localhost', '/', undefined],
	['127.0.0.1:3000', '/users/42?sort=asc&tags=a,b#top', undefined],
	['example.com', '/a/b', { encrypted: true }],
] as const
const noop = () => undefined

function findSymbol(target: object, description: string) {
	return Object.getOwnPropertySymbols(target).find(
		symbol => symbol.description === description
	)
}

/**
 * Runs one synthetic `GET` request through a `@hono/node-server` listener and
 * returns the lightweight request it created and the `close` handler it
 * attached. The response never settles, so nothing is written.
 */
function runProbe(
	host: string,
	url: string,
	incoming: ProbeIncoming = {},
	writableFinished = false
) {
	const exchange: ProbeExchange = {}
	const listener = getRequestListener(
		request => {
			exchange.request = request as InternalRequest
			return new Promise<Response>(noop)
		},
		{ overrideGlobalObjects: false }
	)
	const outgoing = {
		on(event: string, handler: () => void) {
			if (event === 'close') exchange.closeHandler = handler
		},
		writableFinished,
	}
	listener(
		{ headers: { host }, method: 'GET', url, ...incoming } as never,
		outgoing as never
	).catch(noop)
	return exchange
}

/**
 * Aborts a fast path request when its connection closes before the response
 * finished, with the same reasons as `@hono/node-server`'s close handler.
 */
export function createAbortOnClose(
	internals: NodeServerInternals,
	request: Request,
	incoming: IncomingMessage,
	outgoing: ServerResponse
) {
	return () => {
		const abort = (request as InternalRequest)[internals.abortRequest] as (
			reason: string
		) => void
		if (incoming.errored) abort.call(request, incoming.errored.toString())
		else if (!outgoing.writableFinished) abort.call(request, PREMATURE_CLOSE)
	}
}

/**
 * Whether `createAbortOnClose()` aborts like the installed version's close
 * handler, compared by signal state: a client disconnect, a request error, and
 * a close after the response finished.
 */
function abortsLikeNodeServer(internals: NodeServerInternals) {
	return CLOSE_CASES.every(({ incoming, writableFinished }) => {
		const probe = runProbe('localhost', '/', incoming, writableFinished)
		const copy = runProbe('localhost', '/', incoming).request
		if (!(probe.request && probe.closeHandler && copy)) return false
		probe.closeHandler()
		createAbortOnClose(
			internals,
			copy,
			incoming as unknown as IncomingMessage,
			{ writableFinished } as ServerResponse
		)()
		return (
			probe.request.signal.aborted === copy.signal.aborted &&
			probe.request.signal.reason === copy.signal.reason
		)
	})
}

/**
 * Whether `@hono/node-server` builds requests the way the fast path does: an
 * object with the request prototype and exactly the incoming message, method,
 * and verbatim URL as own symbol properties.
 */
function buildsRequestsLikeFastPath(internals: NodeServerInternals) {
	const { incomingKey, methodKey, requestPrototype, urlKey } = internals
	return PROBE_TARGETS.every(([host, url, socket]) => {
		const request = runProbe(host, url, { socket }).request
		if (!request || Object.getPrototypeOf(request) !== requestPrototype)
			return false
		const keys = Reflect.ownKeys(request)
		const scheme = socket?.encrypted ? 'https' : 'http'
		return (
			keys.length === 3 &&
			keys[0] === incomingKey &&
			keys[1] === methodKey &&
			keys[2] === urlKey &&
			request.method === 'GET' &&
			request.url === `${scheme}://${host}${url}`
		)
	})
}

/**
 * The key a request keeps its Fetch `Headers` under: absent until
 * `request.headers` is read, then holding the same instance.
 */
function findHeadersKey() {
	const request = runProbe('localhost', '/', {
		rawHeaders: ['Host', 'localhost'],
	}).request
	if (!request || findSymbol(request, 'headersKey')) return
	const headers = request.headers
	const headersKey = findSymbol(request, 'headersKey')
	if (
		headersKey &&
		request[headersKey] === headers &&
		headers.get('host') === 'localhost'
	)
		return headersKey
}

function captureInternals() {
	const request = runProbe('localhost', '/').request
	if (!request) return
	const requestPrototype = Object.getPrototypeOf(request) as object
	const incomingKey = findSymbol(request, 'incomingKey')
	const methodKey = findSymbol(request, 'methodKey')
	const urlKey = findSymbol(request, 'urlKey')
	const abortRequest = findSymbol(requestPrototype, 'abortRequest')
	const responseCacheKey = findSymbol(
		new (getLightweightResponse())('probe'),
		'cache'
	)
	const headersKey = findHeadersKey()
	if (
		!(
			incomingKey &&
			methodKey &&
			urlKey &&
			abortRequest &&
			responseCacheKey &&
			headersKey
		)
	)
		return
	const internals = {
		abortRequest,
		headersKey,
		incomingKey,
		methodKey,
		requestPrototype,
		responseCacheKey,
		urlKey,
	}
	if (
		!(buildsRequestsLikeFastPath(internals) && abortsLikeNodeServer(internals))
	)
		return
	return internals
}

let internals: NodeServerInternals | null | undefined

/**
 * Captures the `@hono/node-server` internals once, by running synthetic
 * requests through its listener, and checks that they behave as the fast path
 * expects. Returns `undefined` when they do not, which turns the fast path
 * off.
 */
export function getNodeServerInternals() {
	if (internals === undefined) {
		try {
			internals = captureInternals() ?? null
		} catch {
			internals = null
		}
	}
	return internals ?? undefined
}

/**
 * The keys a `@hono/node-server` request sets once its Fetch request is
 * created (`requestCache`) or its body was read directly
 * (`bodyConsumedDirectly`), found by doing both on synthetic requests.
 */
interface BodyStateKeys {
	bodyConsumedKey: symbol
	requestCacheKey: symbol
}

function captureBodyStateKeys(incomingKey: symbol) {
	const cached = runProbe('localhost', '/', {
		rawHeaders: ['Host', 'localhost'],
	}).request
	const consumed = runProbe('localhost', '/', {
		method: 'POST',
		rawBody: Buffer.alloc(0),
		rawHeaders: ['Host', 'localhost'],
	}).request
	if (!(cached && consumed && cached[incomingKey])) return
	// Reading `body` creates the Fetch request.
	Reflect.get(cached, 'body')
	consumed.text().catch(noop)
	const requestCacheKey = findSymbol(cached, 'requestCache')
	const bodyConsumedKey = findSymbol(consumed, 'bodyConsumedDirectly')
	if (requestCacheKey && bodyConsumedKey)
		return { bodyConsumedKey, requestCacheKey }
}

let bodyStateKeys: BodyStateKeys | null | undefined

function getBodyStateKeys(incomingKey: symbol) {
	if (bodyStateKeys === undefined) {
		try {
			bodyStateKeys = captureBodyStateKeys(incomingKey) ?? null
		} catch {
			bodyStateKeys = null
		}
	}
	return bodyStateKeys ?? undefined
}

/**
 * Whether `request` is a `@hono/node-server` request (or a fast path one) of
 * exactly `incoming`, whose Fetch request was never created and whose body
 * was never read through it. Only then does nothing but `incoming` own the
 * body, so it can be read from `incoming` itself. `false` when the
 * `@hono/node-server` internals are unknown.
 */
export function ownsUnreadIncoming(request: Request, incoming: object) {
	const internals = getNodeServerInternals()
	if (!internals) return false
	const target = request as InternalRequest
	if (target[internals.incomingKey] !== incoming) return false
	const keys = getBodyStateKeys(internals.incomingKey)
	return (
		keys !== undefined &&
		target[keys.requestCacheKey] === undefined &&
		target[keys.bodyConsumedKey] === undefined
	)
}

/** Whether `request` is a `@hono/node-server` request of exactly `incoming`. */
export function ownsIncoming(request: Request, incoming: object) {
	const incomingKey = getNodeServerInternals()?.incomingKey
	return (
		incomingKey !== undefined &&
		(request as InternalRequest)[incomingKey] === incoming
	)
}

/**
 * Whether a request's Fetch `Headers` may differ from Node's raw headers:
 * they were created (and so may have been edited in place), the request is
 * not `@hono/node-server`'s (a native `Request` passed to `hono.fetch()` with
 * Node bindings), or the `@hono/node-server` internals are unknown.
 */
export function hasFetchHeaders(request: Request) {
	const internals = getNodeServerInternals()
	return (
		internals === undefined ||
		!Object.prototype.isPrototypeOf.call(internals.requestPrototype, request) ||
		(request as InternalRequest)[internals.headersKey] !== undefined
	)
}
