import type { NestApplicationOptions } from '@nestjs/common'
import type {
	CorsOptions,
	CorsOptionsDelegate,
	CustomOrigin,
} from '@nestjs/common/interfaces/external/cors-options.interface'
import type { Context } from 'hono'
import { cors } from 'hono/cors'
import { getNestRequest } from '../request/nest-request'
import { copyResponse, mergeVary } from '../response/vary'

export type NestCorsOptions = Exclude<
	NestApplicationOptions['cors'],
	boolean | undefined
>
type StaticOrigin = Exclude<CorsOptions['origin'], CustomOrigin>

function normalizeCorsList(value?: string | string[]) {
	if (!value) return
	return Array.isArray(value)
		? value
		: value
				.split(',')
				.map(item => item.trim())
				.filter(Boolean)
}

function isAllowedOrigin(
	requestOrigin: string,
	allowedOrigin: boolean | string | RegExp | (string | RegExp)[]
): boolean {
	if (allowedOrigin === true) return true
	if (!allowedOrigin) return false
	if (Array.isArray(allowedOrigin)) {
		return allowedOrigin.some(origin => isAllowedOrigin(requestOrigin, origin))
	}
	if (allowedOrigin instanceof RegExp) {
		allowedOrigin.lastIndex = 0
		return allowedOrigin.test(requestOrigin)
	}
	return allowedOrigin === requestOrigin
}

function normalizeCorsOrigin(origin: StaticOrigin | undefined) {
	if (origin === undefined || origin === '*') return '*'
	return (requestOrigin: string) =>
		isAllowedOrigin(requestOrigin, origin) ? requestOrigin : undefined
}

function resolveCorsOrigin(
	origin: CorsOptions['origin'],
	requestOrigin: string | undefined
) {
	if (typeof origin !== 'function') return origin
	const originCallback = origin as (
		requestOrigin: string | undefined,
		callback: Parameters<CustomOrigin>[1]
	) => void
	return new Promise<StaticOrigin | undefined>((resolve, reject) => {
		originCallback(requestOrigin || undefined, (error, allowedOrigin) => {
			if (error) reject(error)
			else resolve(allowedOrigin ?? false)
		})
	})
}

function normalizeCorsOptions(options: CorsOptions, origin?: StaticOrigin) {
	const allowHeaders = normalizeCorsList(options.allowedHeaders)
	const allowMethods = normalizeCorsList(options.methods)
	const exposeHeaders = normalizeCorsList(options.exposedHeaders)
	return {
		...(allowHeaders ? { allowHeaders } : {}),
		...(allowMethods ? { allowMethods } : {}),
		...(options.credentials === undefined
			? {}
			: { credentials: options.credentials }),
		...(exposeHeaders ? { exposeHeaders } : {}),
		...(options.maxAge === undefined ? {} : { maxAge: options.maxAge }),
		origin: normalizeCorsOrigin(origin),
	}
}

function resolveCorsOptions(
	delegate: CorsOptionsDelegate<Context['req']>,
	request: Context['req']
) {
	return new Promise<CorsOptions>((resolve, reject) => {
		delegate(request, (error, options) => {
			if (error) reject(error)
			else resolve(options)
		})
	})
}

/**
 * Whether the allowed origin depends on the request: an origin callback or a
 * per-request delegate, or a static origin other than `*`. Responses then
 * carry `Vary: Origin`, also when the origin is denied, so caches keep them
 * apart. A constant `origin: false` turns CORS off and adds nothing.
 */
function isOriginDynamic(options: NestCorsOptions) {
	return typeof options === 'function' || typeof options.origin === 'function'
}

function varyOrigin(isDynamic: boolean, origin: StaticOrigin | undefined) {
	return (
		isDynamic || !(origin === undefined || origin === '*' || origin === false)
	)
}

/**
 * Sets the merged `Vary` on the context: earlier tokens first, each token
 * once.
 */
function setVary(ctx: Context, ...values: (string | null | undefined)[]) {
	const vary = mergeVary(...values)
	if (vary) ctx.header('Vary', vary)
}

/**
 * Adds `Vary` tokens a handler after the middleware may have dropped to the
 * final response, keeping its own tokens first. The response is copied, not
 * changed in place, since it may be shared between requests.
 */
function restoreVary(ctx: Context, required: string) {
	const response = ctx.res
	const current = response.headers.get('vary')
	const merged = mergeVary(current, required)
	if (merged === current) return
	const headers = new Headers(response.headers)
	headers.set('vary', merged)
	ctx.res = undefined
	ctx.res = copyResponse(response, headers)
}

/**
 * A preflight passed on to the next handler (`preflightContinue`): the CORS
 * headers go into Hono's store, and every `Vary` token on the response once
 * the middleware ran (earlier ones such as `Cookie`, plus `Origin` and
 * `Access-Control-Request-Headers`) is recorded and added back to the
 * response the next handler produced, which may set its own `Vary`.
 */
async function continuePreflight(
	ctx: Context,
	next: () => Promise<void>,
	corsMiddleware: ReturnType<typeof cors>,
	earlierVary: string | null,
	vary: string | undefined
) {
	await corsMiddleware(ctx, async () => undefined)
	const preflightVary = mergeVary(
		earlierVary,
		vary,
		ctx.res.headers.get('vary')
	)
	setVary(ctx, preflightVary)
	await next()
	if (preflightVary) restoreVary(ctx, preflightVary)
}

/**
 * A preflight answered by Hono's middleware, with Nest's
 * `optionsSuccessStatus`. The merged `Vary` also goes into Hono's store,
 * which Hono's `res` setter copies over the returned response.
 */
function createPreflightResponse(
	ctx: Context,
	response: Response,
	options: CorsOptions,
	...vary: (string | null | undefined)[]
) {
	const headers = new Headers(response.headers)
	const merged = mergeVary(...vary, headers.get('vary'))
	if (merged) {
		headers.set('vary', merged)
		ctx.header('Vary', merged)
	}
	const status = options.optionsSuccessStatus
	return new Response(null, {
		headers,
		status: status ?? response.status,
		statusText: status ? undefined : response.statusText,
	})
}

/**
 * Translates Nest CORS options, including origin callbacks and per-request
 * delegates, into Hono's `cors` middleware. Hono's middleware overwrites
 * `Vary` on a preflight and appends `Origin` without checking for it, so
 * `Vary` is merged here: tokens already on the response (such as
 * `Accept-Encoding`) are kept, each token appears once, also on a continued
 * preflight (see `continuePreflight`).
 */
export function createCorsMiddleware(options: NestCorsOptions = {}) {
	const isDynamic = isOriginDynamic(options)
	return async (ctx: Context, next: () => Promise<void>) => {
		const resolvedOptions =
			typeof options === 'function'
				? await resolveCorsOptions(options, getNestRequest(ctx.req))
				: options
		const origin = await resolveCorsOrigin(
			resolvedOptions.origin,
			ctx.req.header('origin')
		)
		const vary = varyOrigin(isDynamic, origin) ? 'Origin' : undefined
		if (origin === false) {
			await next()
			if (vary) setVary(ctx, ctx.res.headers.get('vary'), vary)
			return
		}
		const corsMiddleware = cors(normalizeCorsOptions(resolvedOptions, origin))
		if (ctx.req.method !== 'OPTIONS') {
			await corsMiddleware(ctx, next)
			if (vary) setVary(ctx, ctx.res.headers.get('vary'), vary)
			return
		}

		const earlierVary = ctx.res.headers.get('vary')
		if (resolvedOptions.preflightContinue)
			return continuePreflight(ctx, next, corsMiddleware, earlierVary, vary)
		const response = await corsMiddleware(ctx, next)
		if (!(response instanceof Response)) return response
		return createPreflightResponse(
			ctx,
			response,
			resolvedOptions,
			earlierVary,
			vary
		)
	}
}
