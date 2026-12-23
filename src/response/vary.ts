import { getUnconvertedHeader } from '../server/node-response'

/**
 * Merges `Vary` values into one, keeping each token once (compared without
 * case) in first-seen order. `*` absorbs every other token.
 */
export function mergeVary(...values: (string | null | undefined)[]) {
	const tokens: string[] = []
	const seen = new Set<string>()
	for (const value of values) {
		if (!value) continue
		for (const part of value.split(',')) {
			const token = part.trim()
			if (!token) continue
			if (token === '*') return '*'
			const key = token.toLowerCase()
			if (seen.has(key)) continue
			seen.add(key)
			tokens.push(token)
		}
	}
	return tokens.join(', ')
}

/**
 * Merges the headers of the context (`ctx.header()`, an earlier `ctx.res`)
 * into a response assigned to `ctx.res`, as defaults: a header the response
 * sets itself wins, `Content-Type` stays the response's, `Vary` tokens are
 * merged (the context's first), and the context's cookies come first, followed
 * by the response's own ones it does not repeat.
 */
export function mergeContextHeaders(headers: Headers, context: Headers) {
	let cookies: string[] | undefined
	for (const [name, value] of context) {
		if (name === 'content-type') continue
		if (name === 'set-cookie') cookies ??= context.getSetCookie()
		else if (name === 'vary')
			headers.set(name, mergeVary(value, headers.get(name)))
		else if (!headers.has(name)) headers.set(name, value)
	}
	if (!cookies) return
	const own = headers.getSetCookie()
	headers.delete('set-cookie')
	for (const cookie of cookies) headers.append('set-cookie', cookie)
	for (const cookie of own)
		if (!cookies.includes(cookie)) headers.append('set-cookie', cookie)
}

/** A header the adapter buffered (see `AdapterHeader`). */
interface BufferedHeader {
	append: boolean
	name: string
	value: string
}

/**
 * Applies headers the adapter buffered to a response's headers as defaults:
 * a header the response sets itself wins, `Vary` tokens are merged, and
 * cookies are added to the response's own.
 */
export function applyBufferedDefaults(
	headers: Headers,
	buffered: readonly BufferedHeader[]
) {
	const written: string[] = []
	for (const { append, name, value } of buffered) {
		if (name === 'vary') headers.set(name, mergeVary(headers.get(name), value))
		else if (name === 'set-cookie') headers.append(name, value)
		else if (written.includes(name)) {
			if (append) headers.append(name, value)
			else headers.set(name, value)
		} else if (!headers.has(name)) {
			written.push(name)
			headers.set(name, value)
		}
	}
}

/**
 * A new response with the body, status and `headers` given. Headers are never
 * merged into a response the adapter did not create, because it may be
 * shared between requests (a module-level `new Response(null, { status: 204 })`)
 * and would keep one request's headers for the next.
 */
export function copyResponse(response: Response, headers: Headers) {
	return new Response(response.body, {
		headers,
		status: response.status,
		statusText: response.statusText,
	})
}

/**
 * Adds `Vary` tokens a later handler may have dropped back to the context's
 * final response, keeping its own tokens first. The response is copied, not
 * changed in place, since it may be shared between requests. A lightweight
 * response that already has them is not converted to `Headers`, which would
 * keep the Node.js fast path from writing it directly.
 */
export function restoreVary(
	ctx: { res: Response | undefined },
	required: string
) {
	const response = ctx.res as Response
	const unconverted = getUnconvertedHeader(response, 'vary')
	if (unconverted && mergeVary(unconverted, required) === unconverted) return
	const current = response.headers.get('vary')
	const merged = mergeVary(current, required)
	if (merged === current) return
	const headers = new Headers(response.headers)
	headers.set('vary', merged)
	ctx.res = undefined
	ctx.res = copyResponse(response, headers)
}
