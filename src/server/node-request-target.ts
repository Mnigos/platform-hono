const VALID_HOST = /^[a-z0-9._-]+(?::(?:[1-5]\d{3,4}|[6-9]\d{3}))?$/
const VALID_REQUEST_URL = /^\/[!#$&-;=?-[\]_a-z~]*$/
const DOT_SEGMENT = /\/\.\.?(?:[/?#]|$)/

/**
 * Whether `@hono/node-server`'s `buildUrl()` uses this `Host` header verbatim
 * in the request URL instead of normalizing it with `new URL()`. The pattern
 * is the same in every 2.x release.
 */
export function isVerbatimHost(host: string) {
	return VALID_HOST.test(host)
}

/**
 * Returns the path of an origin-form request target `@hono/node-server`'s
 * `buildUrl()` uses verbatim (the same patterns in every 2.x release), which
 * is also the path Hono's `getPath()` reads from it (no `%` to decode), or
 * `undefined` for any other target.
 */
export function getVerbatimPath(url: string) {
	if (!VALID_REQUEST_URL.test(url) || DOT_SEGMENT.test(url)) return
	let end = 0
	while (end < url.length) {
		const charCode = url.charCodeAt(end)
		if (charCode === 63 || charCode === 35) break
		end += 1
	}
	return end === url.length ? url : url.slice(0, end)
}

/** A whole `.` or `..` path segment, raw, percent-encoded, or mixed. */
const UNSAFE_DOT_SEGMENT = /(?:^|\/)(?:\.|%2e){1,2}(?=\/|$)/i
const BAD_REQUEST_HEADERS = {
	'content-length': 11,
	'content-type': 'text/plain',
} as const

interface RequestTargetIncoming {
	method?: string
	url?: string
}

interface RequestTargetOutgoing {
	end: (body: string) => unknown
	writeHead: (status: number, headers: typeof BAD_REQUEST_HEADERS) => unknown
}

/**
 * The path of a raw request target, before its query or fragment: the
 * origin-form target itself, or the part of an absolute-form target
 * (`http://host/path`) after its authority.
 */
export function getRawTargetPath(url: string) {
	const start = getPathStart(url)
	let end = start
	while (end < url.length) {
		const charCode = url.charCodeAt(end)
		if (charCode === 63 || charCode === 35) break
		end += 1
	}
	return url.slice(start, end)
}

/** Where the path starts: after the scheme and authority of an absolute URL. */
function getPathStart(url: string) {
	const prefix = url.slice(0, 8).toLowerCase()
	let index = 0
	if (prefix.startsWith('http://')) index = 7
	else if (prefix.startsWith('https://')) index = 8
	else return 0
	while (index < url.length) {
		const charCode = url.charCodeAt(index)
		if (charCode === 47 || charCode === 63 || charCode === 35) break
		index += 1
	}
	return index
}

/**
 * Whether a raw request target has a path `@hono/node-server` and Hono
 * would resolve differently than a file server or proxy behind the app: a
 * raw `\` or a `.`/`..` segment (raw, `%2e`-encoded, or mixed). Queries,
 * dotted names such as `/.well-known/`, and `%5C` are allowed, and so is
 * `OPTIONS *`.
 */
export function isUnsafeRequestTarget(
	method: string | undefined,
	url: string | undefined
) {
	if (url === undefined || (url === '*' && method === 'OPTIONS')) return false
	const path = getRawTargetPath(url)
	return path.includes('\\') || UNSAFE_DOT_SEGMENT.test(path)
}

/**
 * Puts the request target check in front of a Node.js request listener and
 * answers an unsafe target with `400 Bad Request` before any Hono context
 * exists, so no middleware or security hook runs for it.
 */
export function guardRequestTarget<
	TIncoming extends RequestTargetIncoming,
	TOutgoing extends RequestTargetOutgoing,
>(listener: (incoming: TIncoming, outgoing: TOutgoing) => unknown) {
	return (incoming: TIncoming, outgoing: TOutgoing) => {
		if (!isUnsafeRequestTarget(incoming.method, incoming.url))
			return listener(incoming, outgoing)
		outgoing.writeHead(400, BAD_REQUEST_HEADERS)
		outgoing.end('Bad Request')
	}
}
