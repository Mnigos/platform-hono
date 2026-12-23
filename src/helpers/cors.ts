import type { NestApplicationOptions } from '@nestjs/common'
import type {
	CorsOptions,
	CorsOptionsDelegate,
	CustomOrigin,
} from '@nestjs/common/interfaces/external/cors-options.interface'
import type { Context } from 'hono'
import { cors } from 'hono/cors'
import { getNestRequest } from '../request/nest-request'
import {
	getCurrentRequestMethod,
	guardRequestMetadata,
	readContextRequestHeader,
} from '../request/request-metadata'
import { restoreVary } from '../response/adapter-headers'
import { mergeVary } from '../response/vary'

export type NestCorsOptions = Exclude<
	NestApplicationOptions['cors'],
	boolean | undefined
>
type StaticOrigin = Exclude<CorsOptions['origin'], CustomOrigin>

export function normalizeCorsList(value?: string | string[]) {
	if (!value) return
	return Array.isArray(value)
		? value
		: value
				.split(',')
				.map(item => item.trim())
				.filter(Boolean)
}

/** Whether a static `origin` option allows the request's origin. */
export function isAllowedOrigin(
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
 *
 * The delegate, the origin callback, and Hono's `cors()` read `ctx.req`,
 * which would create a lazy body copy: the request metadata is guarded while
 * they run, and unguarded before the next handler runs and on every exit, so
 * later middleware sees `ctx.req` as it was. A `header()` wrapper earlier
 * middleware defined on `ctx.req` is not guarded: the delegate and the
 * origin read go through it, at the cost of creating the lazy copy.
 */
export function createCorsMiddleware(options: NestCorsOptions = {}) {
	const isDynamic = isOriginDynamic(options)
	return async (ctx: Context, next: () => Promise<void>) => {
		const restore = guardRequestMetadata(ctx)
		if (!restore) return handleCors(ctx, next, options, isDynamic)
		const unguardedNext = () => {
			restore()
			return next()
		}
		try {
			return await handleCors(ctx, unguardedNext, options, isDynamic)
		} finally {
			restore()
		}
	}
}

async function handleCors(
	ctx: Context,
	next: () => Promise<void>,
	options: NestCorsOptions,
	isDynamic: boolean
) {
	const resolvedOptions =
		typeof options === 'function'
			? await resolveCorsOptions(options, getNestRequest(ctx.req))
			: options
	const origin = await resolveCorsOrigin(
		resolvedOptions.origin,
		readContextRequestHeader(ctx, 'origin')
	)
	const vary = varyOrigin(isDynamic, origin) ? 'Origin' : undefined
	if (origin === false) {
		await next()
		if (vary) setVary(ctx, ctx.res.headers.get('vary'), vary)
		return
	}
	const corsMiddleware = cors(normalizeCorsOptions(resolvedOptions, origin))
	if (getCurrentRequestMethod(ctx.req) !== 'OPTIONS') {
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
