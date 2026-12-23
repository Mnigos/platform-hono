import type { Context } from 'hono'
import { getCurrentRequestUrl, readLazyRequestHeader } from './request-metadata'
import {
	NEST_QUERY,
	REQUEST_STATE,
	type RequestState,
} from './request-state-core'

type HonoRequest = Context['req']

const NEST_REQUEST = Symbol('platformHonoNestRequest')

interface NestQueryCarrier {
	[NEST_QUERY]?: Record<string, string | string[]>
	[NEST_REQUEST]?: HonoRequest
	[REQUEST_STATE]?: RequestState
}

/**
 * Builds Express-style `req.query` on an object without a prototype, so keys
 * such as `__proto__` or `toString` cannot shadow `Object.prototype` members.
 * It reads the raw URL with `URLSearchParams` instead of Hono's `queries()`,
 * whose result is a plain object on older Hono versions and drops `__proto__`.
 * A repeated key becomes an array; keys without a name are skipped, like Hono.
 * The URL is read without creating the adapter's lazy `ctx.req.raw`.
 */
function createQuery(request: HonoRequest) {
	const query: Record<string, string | string[]> = Object.create(null)
	const url = getCurrentRequestUrl(request)
	const searchStart = url.indexOf('?')
	if (searchStart === -1) return query
	const hashStart = url.indexOf('#', searchStart)
	const search = url.slice(
		searchStart + 1,
		hashStart === -1 ? undefined : hashStart
	)
	for (const [key, value] of new URLSearchParams(search)) {
		if (key === '') continue
		const current = query[key]
		if (current === undefined) query[key] = value
		else if (Array.isArray(current)) current.push(value)
		else query[key] = [current, value]
	}
	return query
}

/**
 * `req.query`, computed from the URL on first read. The state records the
 * computed one, so a replaced request computes it again (see
 * `adoptReplacedRequest`).
 */
function getNestQuery(target: HonoRequest & NestQueryCarrier) {
	let query = target[NEST_QUERY]
	if (query === undefined) {
		query = createQuery(target)
		target[NEST_QUERY] = query
		const state = target[REQUEST_STATE]
		if (state) state.adapterQuery = query
	}
	return query
}

// `ctx.req.header()` of a request with a lazy `ctx.req.raw` is bound too.
const honoRequestMethods = new WeakSet<Function>([readLazyRequestHeader])

function isHonoRequestMethod(value: unknown): value is Function {
	return typeof value === 'function' && honoRequestMethods.has(value)
}

/**
 * Collects the methods of Hono's request class once, from every prototype
 * above the request (requests created by the fast paths have an
 * adapter-owned prototype in front of `HonoRequest.prototype`).
 */
function rememberHonoRequestMethods(request: HonoRequest) {
	let prototype = Object.getPrototypeOf(request) as HonoRequest | null
	if (prototype && honoRequestMethods.has(prototype.header)) return
	while (prototype && prototype !== Object.prototype) {
		for (const name of Object.getOwnPropertyNames(prototype)) {
			const descriptor = Object.getOwnPropertyDescriptor(prototype, name)
			if (typeof descriptor?.value === 'function' && name !== 'constructor')
				honoRequestMethods.add(descriptor.value)
		}
		prototype = Object.getPrototypeOf(prototype) as HonoRequest | null
	}
}

const NEST_REQUEST_HANDLER = {
	get(target, property) {
		if (property === 'query') return getNestQuery(target)
		const value = Reflect.get(target, property, target)
		return isHonoRequestMethod(value) ? value.bind(target) : value
	},
	set(target, property, value) {
		if (property === 'query') {
			target[NEST_QUERY] = value
			const state = target[REQUEST_STATE]
			if (state) state.adapterQuery = undefined
			return true
		}
		return Reflect.set(target, property, value, target)
	},
	has(target, property) {
		return property === 'query' || Reflect.has(target, property)
	},
} as const satisfies ProxyHandler<HonoRequest & NestQueryCarrier>

/**
 * Returns the request object Nest middleware, guards, pipes, and handlers
 * receive. It is a view over Hono's request: `query` is Express-style (a
 * parsed object), everything else reads and writes through to `ctx.req`, and
 * Hono request methods stay bound to it. Hono's own `ctx.req` keeps its
 * `query()` method, so Hono routes mounted on the same app keep working.
 */
export function getNestRequest(request: HonoRequest) {
	const carrier = request as HonoRequest & NestQueryCarrier
	if (carrier[NEST_REQUEST]) return carrier[NEST_REQUEST]
	rememberHonoRequestMethods(request)
	const nestRequest = new Proxy(carrier, NEST_REQUEST_HANDLER) as HonoRequest
	carrier[NEST_REQUEST] = nestRequest
	return nestRequest
}
