import { getRequestListener } from '@hono/node-server'

type ResponseConstructor = typeof Response

let lightweightResponse: ResponseConstructor | undefined

function captureLightweightResponse() {
	const globals = globalThis as { Request: unknown; Response: unknown }
	const nativeRequest = globals.Request
	const nativeResponse = globals.Response
	getRequestListener(() => new Response(), { overrideGlobalObjects: true })
	const capturedResponse = globals.Response as ResponseConstructor
	Object.defineProperty(globalThis, 'Request', { value: nativeRequest })
	Object.defineProperty(globalThis, 'Response', { value: nativeResponse })
	return capturedResponse
}

/**
 * Returns `@hono/node-server`'s lightweight `Response` class, which the Node.js
 * server writes without reading a Fetch body stream. It is captured once by
 * letting the server install its globals and restoring the native ones right
 * away, so the process keeps its native `Request` and `Response`.
 */
export function getLightweightResponse() {
	lightweightResponse ??= captureLightweightResponse()
	return lightweightResponse
}

let responseCacheKey: symbol | undefined

function getResponseCacheKey(ResponseClass: ResponseConstructor) {
	responseCacheKey ??= Object.getOwnPropertySymbols(
		new ResponseClass('probe')
	).find(symbol => symbol.description === 'cache')
	return responseCacheKey
}

/**
 * A header (`name` in lowercase) of a lightweight response whose init headers
 * are still a plain object or pairs, read without converting them to
 * `Headers`. `undefined` for any other response or when the header is not
 * found there.
 */
export function getUnconvertedHeader(response: Response, name: string) {
	if (!lightweightResponse) return
	const cacheKey = getResponseCacheKey(lightweightResponse)
	if (!cacheKey) return
	const headers = (response as Response & Record<symbol, unknown[]>)[
		cacheKey
	]?.[2]
	if (!headers || headers instanceof Headers) return
	const value = Array.isArray(headers)
		? (headers as [string, string][]).find(([key]) => key === name)?.[1]
		: (headers as Record<string, unknown>)[name]
	return typeof value === 'string' ? value : undefined
}

/**
 * Runs `build` with the lightweight `Response` as the global constructor, so
 * Hono's `ctx.body()`/`ctx.newResponse()` create responses the Node.js server
 * can write directly. The swap is synchronous and restored before returning.
 */
export function withLightweightResponse<TResult>(build: () => TResult) {
	const globals = globalThis as { Response: ResponseConstructor }
	const nativeResponse = globals.Response
	const responseClass = getLightweightResponse()
	if (responseClass === nativeResponse) return build()
	globals.Response = responseClass
	try {
		return build()
	} finally {
		globals.Response = nativeResponse
	}
}
