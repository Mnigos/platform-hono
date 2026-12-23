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
type GuardedMetadata = (typeof GUARDED_METADATA)[number]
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
 * Only Hono's own metadata is covered: an own property other middleware
 * defined (such as a `header()` wrapper) stays in place and is read as it
 * is, even when it creates the lazy copy. A request that cannot take the
 * definitions (not extensible, or with a non-configurable one of these
 * properties) is left untouched.
 *
 * Returns the function that takes the definitions off again, or `undefined`
 * when nothing was defined. A property something redefined since is left as
 * it is.
 */
export function guardRequestMetadata(ctx: Context) {
	if (!getExistingState(ctx)?.pendingRawRequest) return
	const request = ctx.req as Context['req'] & Record<string, unknown>
	if (!Object.isExtensible(request)) return
	const guarded: GuardedMetadata[] = []
	for (const name of GUARDED_METADATA) {
		const descriptor = Object.getOwnPropertyDescriptor(request, name)
		if (descriptor?.configurable === false) return
		if (!descriptor) guarded.push(name)
	}
	if (guarded.length === 0) return
	for (const name of guarded)
		Object.defineProperty(request, name, REQUEST_METADATA_DESCRIPTORS[name])
	let restored = false
	return () => {
		if (restored) return
		restored = true
		for (const name of guarded) {
			const current = Object.getOwnPropertyDescriptor(request, name)
			if (GUARD_FUNCTIONS.has(current?.value ?? current?.get))
				delete request[name]
		}
	}
}

/**
 * A header of `ctx.req`: through a `header()` other middleware defined on
 * it (which can create a lazy `ctx.req.raw`), or without creating one, as
 * `getCurrentRequestHeader()` reads it. `name` is lowercase.
 */
export function readContextRequestHeader(ctx: Context, name: string) {
	const request = ctx.req
	if (Object.hasOwn(request, 'header')) {
		const header = Object.getOwnPropertyDescriptor(request, 'header')
		if (!GUARD_FUNCTIONS.has(header?.value ?? header?.get))
			return request.header(name)
	}
	return getCurrentRequestHeader(ctx, name)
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
