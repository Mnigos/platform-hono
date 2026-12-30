import { isIP } from 'node:net'
import { getConnInfo } from '@hono/node-server/conninfo'
import type { Context } from 'hono'
import {
	DEFAULT_TRUSTED_PROXY_HEADERS,
	type HonoAdapterOptions,
} from '../options'
import { getCurrentRequestHeader } from '../request/request-state-core'
import { getBunServer } from './bun-server'

const QUOTE = 34
const BACKSLASH = 92
const BRACKETED_IP_WITH_OPTIONAL_PORT_REGEX = /^\[(.*)](?::\d+)?$/
const IPV4_WITH_PORT_REGEX = /^(.*):(\d+)$/

/**
 * Returns the direct socket peer unless explicitly configured to trust a proxy
 * header. Direct client-supplied forwarding headers are ignored by default.
 * The configured headers are tried in order: one that is missing or malformed
 * at the trusted hop (an empty or invalid entry) is skipped for the next one,
 * and the direct peer is used when none yields an address.
 */
export function extractClientIp(
	ctx: Context,
	options: HonoAdapterOptions,
	rawRequest: Request = ctx.req.raw
) {
	const trustProxy = options.trustProxy
	const directClientIp = getDirectClientIp(ctx, rawRequest)
	if (!trustProxy) return directClientIp

	const trustedHeaders =
		typeof trustProxy === 'object' && trustProxy.headers !== undefined
			? trustProxy.headers
			: DEFAULT_TRUSTED_PROXY_HEADERS
	const configuredHops =
		typeof trustProxy === 'object' ? trustProxy.trustedHops : undefined
	const trustedHops =
		configuredHops && Number.isInteger(configuredHops) && configuredHops > 0
			? configuredHops
			: 1

	for (const headerName of trustedHeaders) {
		const name = headerName.toLowerCase()
		const headerValue = getCurrentRequestHeader(ctx, name)
		const clientIp = parseClientIpHeader(name, headerValue, trustedHops)
		if (clientIp) return clientIp
	}

	return directClientIp
}

function getDirectClientIp(ctx: Context, rawRequest: Request) {
	try {
		const bunServer = getBunServer(ctx)
		if (bunServer) return bunServer.requestIP(rawRequest)?.address || undefined
		return getConnInfo(ctx).remote.address || undefined
	} catch {
		return
	}
}

/** Splits at every `separator`, keeping empty parts, which take a hop slot. */
function splitPlainList(value: string, separator: ',' | ';') {
	return value.split(separator).map(part => part.trim())
}

/**
 * Splits a `Forwarded` value at `separator` outside quoted strings (RFC 9110
 * `quoted-string`, with `\` escapes), trimming each part. Empty parts are
 * kept, so they still take their hop slot. When a quoted string is left open
 * at the end, quotes do not count: a client can send a lone `"`, and the
 * entries trusted proxies appended after it must stay entries of their own.
 */
function splitQuotedList(value: string, separator: ',' | ';') {
	const parts: string[] = []
	const separatorCode = separator.charCodeAt(0)
	let start = 0
	let quoted = false
	for (let index = 0; index < value.length; index++) {
		const code = value.charCodeAt(index)
		if (quoted) {
			if (code === BACKSLASH) index++
			else if (code === QUOTE) quoted = false
		} else if (code === QUOTE) quoted = true
		else if (code === separatorCode) {
			parts.push(value.slice(start, index).trim())
			start = index + 1
		}
	}
	if (quoted) return splitPlainList(value, separator)
	parts.push(value.slice(start).trim())
	return parts
}

/** A `quoted-string` without its quotes and escapes; other values as they are. */
function unquote(value: string) {
	if (value.length < 2 || value.charCodeAt(0) !== QUOTE) return value
	if (value.charCodeAt(value.length - 1) !== QUOTE) return
	return value.slice(1, -1).replace(/\\(.)/g, '$1')
}

/** The `for=` parameter of one RFC 7239 `Forwarded` element. */
function getForwardedFor(element: string) {
	for (const pair of splitQuotedList(element, ';')) {
		const equals = pair.indexOf('=')
		if (equals === -1 || pair.slice(0, equals).trim().toLowerCase() !== 'for')
			continue
		return unquote(pair.slice(equals + 1).trim())
	}
}

/**
 * The client address `trustedHops` from the end of a proxy header. The hop
 * slot is taken as it is: an empty or malformed slot yields no address, so
 * the next configured header or the direct peer is used instead of a
 * client-supplied value further left. Only `Forwarded` has quoted strings;
 * every other header, such as `X-Forwarded-For`, is a plain comma list.
 */
function parseClientIpHeader(
	headerName: string,
	headerValue: string | undefined,
	trustedHops: number
) {
	if (!headerValue) return
	if (headerName === 'forwarded') {
		const element = splitQuotedList(headerValue, ',').at(-trustedHops)
		return element ? normalizeIpAddress(getForwardedFor(element)) : undefined
	}
	const entry = splitPlainList(headerValue, ',').at(-trustedHops)
	return entry ? normalizeIpAddress(unquote(entry)) : undefined
}

function normalizeIpAddress(value?: string) {
	if (!value) return

	const normalizedValue = value.trim()
	const bracketedAddress = normalizedValue.match(
		BRACKETED_IP_WITH_OPTIONAL_PORT_REGEX
	)?.[1]
	if (bracketedAddress && isIP(bracketedAddress)) return bracketedAddress
	if (isIP(normalizedValue)) return normalizedValue

	const ipv4WithPort = normalizedValue.match(IPV4_WITH_PORT_REGEX)?.[1]
	if (ipv4WithPort && isIP(ipv4WithPort) === 4) return ipv4WithPort

	return
}
