import type { Context } from 'hono'
import {
	getCurrentRequest,
	getCurrentRequestHeader,
	getExistingState,
	REQUEST_STATE,
	type StateCarrier,
} from './request-state-core'

/**
 * Hono's `ctx.req.header()` for a request with a lazy `ctx.req.raw`: the
 * headers of the request the lazy copy is created from, the same ones.
 */
export function readLazyRequestHeader(this: StateCarrier, name?: string) {
	const { headers } = getCurrentRequest(this[REQUEST_STATE])
	if (name) return headers.get(name) ?? undefined
	const record: Record<string, string> = Object.create(null)
	headers.forEach((value, key) => {
		record[key] = value
	})
	return record
}

/**
 * `ctx.req.url`, `ctx.req.method`, and `ctx.req.header()` that read the
 * request a lazy `ctx.req.raw` is created from (see `guardRequestMetadata`).
 * After it is created or replaced they read `ctx.req.raw`, as Hono's do.
 */
const REQUEST_METADATA_DESCRIPTORS = {
	header: {
		configurable: true,
		value: readLazyRequestHeader,
		writable: true,
	},
	method: {
		configurable: true,
		get(this: StateCarrier) {
			return getCurrentRequest(this[REQUEST_STATE]).method
		},
	},
	url: {
		configurable: true,
		get(this: StateCarrier) {
			return getCurrentRequest(this[REQUEST_STATE]).url
		},
	},
} as const satisfies PropertyDescriptorMap

const GUARDED_METADATA = ['header', 'method', 'url'] as const
const GUARD_FUNCTIONS = new Set<unknown>([
	REQUEST_METADATA_DESCRIPTORS.header.value,
	REQUEST_METADATA_DESCRIPTORS.method.get,
	REQUEST_METADATA_DESCRIPTORS.url.get,
])

/**
 * Lets Hono code that reads request metadata from `ctx.req` (Hono's
 * `cors()`, for dynamic CORS) run without creating a lazy `ctx.req.raw`.
 * Hono's `ctx.req.url`, `ctx.req.method`, and `ctx.req.header()` read
 * `ctx.req.raw`; this defines them on the request while it is lazy. Not done
 * for every request, as the definitions cost more than they save when
 * nothing reads them.
 *
 * Returns the function that takes the definitions off again and puts back
 * the request's own properties they covered (such as a `header()` wrapper
 * other middleware defined), or `undefined` when nothing was defined. A
 * property something redefined since is left as it is.
 */
export function guardRequestMetadata(ctx: Context) {
	if (!getExistingState(ctx)?.pendingRawRequest) return
	const request = ctx.req as Context['req'] & Record<string, unknown>
	const previous = GUARDED_METADATA.map(name =>
		Object.getOwnPropertyDescriptor(request, name)
	)
	Object.defineProperties(request, REQUEST_METADATA_DESCRIPTORS)
	let restored = false
	return () => {
		if (restored) return
		restored = true
		GUARDED_METADATA.forEach((name, index) => {
			const current = Object.getOwnPropertyDescriptor(request, name)
			if (!GUARD_FUNCTIONS.has(current?.value ?? current?.get)) return
			const descriptor = previous[index]
			if (descriptor) Object.defineProperty(request, name, descriptor)
			else delete request[name]
		})
	}
}

function getStateOf(request: Context['req']) {
	return (request as Context['req'] & Partial<StateCarrier>)[REQUEST_STATE]
}

/**
 * The URL of the request Nest-facing metadata describes, without creating
 * a lazy `ctx.req.raw`.
 */
export function getCurrentRequestUrl(request: Context['req']) {
	const state = getStateOf(request)
	return state ? getCurrentRequest(state).url : request.url
}

/** The method of the request, as `getCurrentRequestUrl()` reads its URL. */
export function getCurrentRequestMethod(request: Context['req']) {
	const state = getStateOf(request)
	return state ? getCurrentRequest(state).method : request.method
}

/**
 * A header of the request, as `getCurrentRequestUrl()` reads its URL. `name`
 * is lowercase.
 */
export function readCurrentRequestHeader(
	request: Context['req'],
	name: string
) {
	const state = getStateOf(request)
	return state ? getCurrentRequestHeader(state.ctx, name) : request.header(name)
}
