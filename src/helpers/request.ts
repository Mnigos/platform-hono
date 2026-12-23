import type { Context } from 'hono'

/**
 * Nest reads adapter request state from Express/Fastify-style properties.
 * Hono exposes most of the same data through methods, so the adapter attaches
 * these compatibility fields to the existing Hono request object.
 */
export interface NestHonoRequest extends Record<string, unknown> {
	baseUrl?: string
	body?: unknown
	headers?: Record<string, string>
	ip?: string
	params?: Record<string, string>
	query?:
		| (() => Record<string, string | string[]>)
		| Record<string, string | string[]>
	rawBody?: Buffer
}

export function getNestHonoRequest(req: Context['req']) {
	return req as unknown as NestHonoRequest
}

/**
 * Characters a `Host` header (`host[:port]`) cannot contain: userinfo, path,
 * query, or fragment delimiters, whitespace, and list commas. With them,
 * `new URL()` would read another host (`user@evil.test`) or throw.
 */
const INVALID_HOST_REGEX = /[\s#,/?@\\]/

function parseHostname(url: string) {
	try {
		return new URL(url).hostname
	} catch {
		return
	}
}

/**
 * Host name of a request, from the `Host` header or else the request URL.
 * A malformed `Host` falls back to the request URL's host name, and to `''`
 * when that cannot be parsed either; it never throws.
 */
export function getRequestHostname(request: Context['req']) {
	const host = request.header('host')
	const hostname =
		host && !INVALID_HOST_REGEX.test(host)
			? parseHostname(`http://${host}`)
			: undefined
	return hostname ?? parseHostname(request.url) ?? ''
}

/**
 * Path and query string of a request URL, as Express `req.originalUrl`.
 */
export function getRequestPathWithSearch(request: Context['req']) {
	const url = new URL(request.url)
	return `${url.pathname}${url.search}`
}
