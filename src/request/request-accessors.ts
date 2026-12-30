import type { Context } from 'hono'
import { extractClientIp } from '../helpers/client-ip'
import { getNestHonoRequest, type NestHonoRequest } from '../helpers/request'
import {
	createResponseReadsDescriptor,
	observeResponseReads,
} from '../response/context-tracking'
import { getResponseHeaders, getSseBridge } from '../response/sse-bridge'
import { hasFetchHeaders, ownsIncoming } from '../server/node-internals'
import {
	defineValue,
	getCurrentRequest,
	ON_ACCESSOR,
	REQUEST_STATE,
	type RequestState,
	SOCKET_ACCESSOR,
	type StateCarrier,
} from './request-state-core'

type HeaderEntry = [string, string]

/** Bun's `Headers`: `toJSON()` returns repeated `set-cookie` as an array. */
interface JsonHeaders {
	toJSON?: () => Record<string, string | string[]>
}

const compareNames = (left: HeaderEntry, right: HeaderEntry) =>
	left[0] < right[0] ? -1 : 1

/**
 * `Object.fromEntries(headers)` of the Fetch headers `@hono/node-server`
 * builds from Node's `rawHeaders`, without building them: names lowercased
 * and sorted, HTTP/2 pseudo-headers skipped, repeated headers joined with
 * `, ` (`cookie` with `; `), and the last `set-cookie` kept.
 */
function fromRawHeaders(rawHeaders: readonly string[]) {
	const values = new Map<string, string>()
	for (let index = 0; index < rawHeaders.length; index += 2) {
		const key = rawHeaders[index] as string
		if (key.charCodeAt(0) === 58) continue
		const name = key.toLowerCase()
		const value = rawHeaders[index + 1] as string
		const previous = values.get(name)
		if (previous === undefined || name === 'set-cookie') values.set(name, value)
		else
			values.set(name, `${previous}${name === 'cookie' ? '; ' : ', '}${value}`)
	}
	return Object.fromEntries([...values].sort(compareNames))
}

/**
 * `Object.fromEntries(headers)` of Bun's request headers from their
 * `toJSON()`: names sorted, with `set-cookie` (an array there) last and its
 * last value, as Bun iterates them. `undefined` for a name a plain
 * assignment cannot create (`__proto__`).
 */
function fromHeaderJson(json: Record<string, string | string[]>) {
	const headers: Record<string, string> = {}
	let setCookie: string | string[] | undefined
	for (const name of Object.keys(json).sort()) {
		if (name === '__proto__') return
		const value = json[name] as string | string[]
		if (name === 'set-cookie') setCookie = value
		else headers[name] = value as string
	}
	if (setCookie !== undefined)
		headers['set-cookie'] = Array.isArray(setCookie)
			? (setCookie.at(-1) as string)
			: setCookie
	return headers
}

/**
 * `req.headers`: `Object.fromEntries()` of the current request's Fetch
 * headers. For the server's own request it is built from Node's raw headers
 * or Bun's header object instead, without creating Fetch headers (Node) or
 * iterating them (Bun). Node's raw headers are read only for the request
 * `@hono/node-server` created for this `incoming`, and only while its Fetch
 * headers do not exist yet, since middleware may edit those in place (see
 * `readCurrentHeader`).
 */
function readHeaderRecord(state: RequestState, source: Request) {
	if (source === state.rawRequest) {
		const { incoming } = state
		if (incoming?.rawHeaders) {
			if (ownsIncoming(source, incoming) && !hasFetchHeaders(source))
				return fromRawHeaders(incoming.rawHeaders)
			return Object.fromEntries(source.headers)
		}
		const headers = source.headers as JsonHeaders
		if (!incoming && typeof headers.toJSON === 'function') {
			const record = fromHeaderJson(headers.toJSON())
			if (record) return record
		}
	}
	return Object.fromEntries(source.headers)
}

const REQUEST_ACCESSORS = {
	headers: {
		configurable: true,
		enumerable: true,
		get(this: StateCarrier) {
			const state = this[REQUEST_STATE]
			const source = getCurrentRequest(state)
			if (!state.headers || state.headersSource !== source) {
				state.headers = readHeaderRecord(state, source)
				state.headersSource = source
			}
			return state.headers
		},
		set(this: StateCarrier, value: unknown) {
			defineValue(this, 'headers', value)
		},
	},
	ip: {
		configurable: true,
		enumerable: true,
		get(this: StateCarrier) {
			const state = this[REQUEST_STATE]
			if (state.ip === undefined)
				state.ip =
					extractClientIp(state.ctx, state.options, state.rawRequest) ?? null
			return state.ip ?? undefined
		},
		set(this: StateCarrier, value: unknown) {
			defineValue(this, 'ip', value)
		},
	},
} as const satisfies PropertyDescriptorMap

function getContextState(ctx: Context) {
	return (getNestHonoRequest(ctx.req) as NestHonoRequest & StateCarrier)[
		REQUEST_STATE
	]
}

const CONTEXT_RAW_ACCESSOR = {
	configurable: true,
	enumerable: true,
	get(this: Context) {
		return getSseBridge(getContextState(this)).stream
	},
	set(this: Context, value: unknown) {
		defineValue(this, 'raw', value)
	},
} as const satisfies PropertyDescriptor

/**
 * Attaches the request fields Nest reads (`ip`, `headers`, `socket`) and the
 * SSE facade `ctx.raw` as own accessors; `ip` and `headers` are computed only
 * when read.
 */
export function defineOwnAccessors(
	ctx: Context,
	req: NestHonoRequest,
	state: RequestState
) {
	if (req.ip === undefined) {
		if (state.incoming && !state.options.trustProxy)
			req.ip = state.incoming.socket?.remoteAddress || undefined
		else Object.defineProperty(req, 'ip', REQUEST_ACCESSORS.ip)
	}
	if (req.headers === undefined)
		Object.defineProperty(req, 'headers', REQUEST_ACCESSORS.headers)
	Object.defineProperty(ctx, 'raw', CONTEXT_RAW_ACCESSOR)
	observeResponseReads(ctx)
	if (state.incoming?.socket && !req.socket)
		Object.defineProperty(req, 'socket', SOCKET_ACCESSOR)
}

const ADAPTER_CONTEXT = Symbol('platformHonoAdapterContext')

interface MarkedContext extends Context {
	[ADAPTER_CONTEXT]?: true
}

/**
 * Whether a context was created from an adapter-owned Context class, whose
 * prototypes already carry the accessors `defineOwnAccessors()` defines.
 */
export function isAdapterContext(ctx: Context) {
	return (ctx as MarkedContext)[ADAPTER_CONTEXT] === true
}

/**
 * Members of an adapter-owned HonoRequest prototype: the accessors
 * `defineOwnAccessors()` defines on other requests, `on` (an own field
 * elsewhere), and `socket` on Node.js.
 */
export function getAdapterRequestMembers(withSocket: boolean) {
	const members = { ...REQUEST_ACCESSORS, on: ON_ACCESSOR }
	return withSocket ? { ...members, socket: SOCKET_ACCESSOR } : members
}

/** `ctx.getHeaders()` of a context, bound to it (see `createRequestOn`). */
export function createGetHeaders(ctx: Context) {
	return () => getResponseHeaders(ctx)
}

/**
 * `ctx.getHeaders` of an adapter-owned context (an own field elsewhere): the
 * bound function is created on first read and kept as an own field, so a
 * context that never reads it allocates nothing, and a detached
 * `const { getHeaders } = ctx` works too.
 */
const CONTEXT_GET_HEADERS_ACCESSOR = {
	configurable: true,
	enumerable: true,
	get(this: Context) {
		const getHeaders = createGetHeaders(this)
		defineValue(this, 'getHeaders', getHeaders)
		return getHeaders
	},
	set(this: Context, value: unknown) {
		defineValue(this, 'getHeaders', value)
	},
} as const satisfies PropertyDescriptor

/**
 * Members of an adapter-owned Context prototype: the SSE facade `ctx.raw`,
 * `ctx.res` recording reads, `ctx.getHeaders()`, and the mark
 * `isAdapterContext()` checks.
 */
export function getAdapterContextMembers(honoPrototype: object) {
	return {
		[ADAPTER_CONTEXT]: { value: true },
		getHeaders: CONTEXT_GET_HEADERS_ACCESSOR,
		raw: CONTEXT_RAW_ACCESSOR,
		res: createResponseReadsDescriptor(honoPrototype),
	} satisfies PropertyDescriptorMap
}
