import type {
	CorsOptions,
	CustomOrigin,
} from '@nestjs/common/interfaces/external/cors-options.interface'
import type { Context, Hono } from 'hono'
import type { RequestLayerControls } from '../request/request-layer'
import { getCurrentRequestHeader } from '../request/request-state-core'
import { requireVary, writeAdapterHeader } from '../response/context-tracking'
import { buildEmptyResponse } from '../response/direct-response'
import {
	createCorsMiddleware,
	type NestCorsOptions,
	normalizeCorsList,
} from './cors'

type StaticOrigin = Exclude<CorsOptions['origin'], CustomOrigin>

interface StaticCorsOptions extends CorsOptions {
	origin?: StaticOrigin
}

type OriginMatcher = (origin: string) => boolean

/** Hono's default `allowMethods`, which the dynamic CORS middleware uses too. */
const DEFAULT_METHODS = 'GET,HEAD,PUT,POST,DELETE,PATCH'
const ORIGIN_VARY = 'Origin'
const PREFLIGHT_VARY = 'Origin, Access-Control-Request-Headers'
const REQUEST_HEADERS_VARY = 'Access-Control-Request-Headers'
const LIST_SEPARATOR = /\s*,\s*/

function testPattern(pattern: RegExp, origin: string) {
	pattern.lastIndex = 0
	return pattern.test(origin)
}

/**
 * Compiles a static `origin` other than `*` and `false` into one test: `true`
 * allows every origin, an array becomes a set of exact origins and its
 * patterns.
 */
function createOriginMatcher(origin: Exclude<StaticOrigin, undefined>) {
	if (origin === true) return () => true
	if (typeof origin === 'string') return (value: string) => value === origin
	if (origin instanceof RegExp)
		return (value: string) => testPattern(origin, value)
	if (!Array.isArray(origin)) return () => false
	const exact = new Set<string>()
	const patterns: RegExp[] = []
	for (const item of origin)
		if (item instanceof RegExp) patterns.push(item)
		else if (typeof item === 'string') exact.add(item)
	return (value: string) =>
		exact.has(value) || patterns.some(pattern => testPattern(pattern, value))
}

function joinCorsList(value?: string | string[]) {
	const list = normalizeCorsList(value)
	return list?.length ? list.join(',') : undefined
}

/**
 * Whether CORS options are fixed for every request: an options object whose
 * `origin` is not a callback. Those run in the adapter's request layer.
 */
function isStaticCorsOptions(
	options: NestCorsOptions
): options is StaticCorsOptions {
	return typeof options !== 'function' && typeof options.origin !== 'function'
}

/**
 * Static Nest CORS options compiled once, with the behavior of the CORS
 * middleware (`createCorsMiddleware`) on Hono's `cors()`: the same headers,
 * default methods, reflected `Access-Control-Request-Headers`, merged
 * `Vary`, and preflight answers. It runs in the adapter's request layer and
 * writes into the adapter's header buffer, so `ctx.res` is not created, the
 * fast paths stay on, and every response, early ones such as `413` or the
 * shutdown `503` included, carries the headers.
 */
export class StaticCors {
	/** Whether every `OPTIONS` request is answered as a preflight. */
	readonly answersPreflight: boolean
	private readonly allowHeaders?: string
	private readonly allowMethods?: string
	private readonly credentials: boolean
	private readonly enabled: boolean
	private readonly exposeHeaders?: string
	/** `undefined` for a wildcard origin. */
	private readonly matchOrigin?: OriginMatcher
	private readonly maxAge?: string
	private readonly preflightStatus: number

	constructor(options: StaticCorsOptions) {
		const { origin } = options
		this.enabled = origin !== false
		this.answersPreflight = this.enabled && !options.preflightContinue
		this.allowHeaders = joinCorsList(options.allowedHeaders)
		const methods = normalizeCorsList(options.methods)
		this.allowMethods = methods
			? methods.join(',') || undefined
			: DEFAULT_METHODS
		this.credentials = Boolean(options.credentials)
		this.exposeHeaders = joinCorsList(options.exposedHeaders)
		if (!(origin === undefined || origin === '*' || origin === false))
			this.matchOrigin = createOriginMatcher(origin)
		this.maxAge = options.maxAge == null ? undefined : String(options.maxAge)
		this.preflightStatus = options.optionsSuccessStatus ?? 204
	}

	/**
	 * Writes the CORS headers of a request into the adapter's buffer. Returns
	 * whether it is a preflight to answer with `respondToPreflight()`.
	 */
	apply(ctx: Context) {
		if (!this.enabled) return false
		const allowOrigin = this.getAllowOrigin(ctx)
		if (allowOrigin)
			writeAdapterHeader(ctx, 'access-control-allow-origin', allowOrigin)
		if (this.credentials)
			writeAdapterHeader(ctx, 'access-control-allow-credentials', 'true')
		if (this.exposeHeaders)
			writeAdapterHeader(
				ctx,
				'access-control-expose-headers',
				this.exposeHeaders
			)
		if (ctx.req.method !== 'OPTIONS') {
			if (this.matchOrigin) requireVary(ctx, ORIGIN_VARY)
			return false
		}
		if (this.maxAge !== undefined)
			writeAdapterHeader(ctx, 'access-control-max-age', this.maxAge)
		if (this.allowMethods)
			writeAdapterHeader(ctx, 'access-control-allow-methods', this.allowMethods)
		const allowHeaders = this.allowHeaders ?? this.getRequestedHeaders(ctx)
		if (allowHeaders)
			writeAdapterHeader(ctx, 'access-control-allow-headers', allowHeaders)
		const vary = this.getPreflightVary(allowHeaders !== undefined)
		if (vary) requireVary(ctx, vary)
		if (this.answersPreflight) return true
		// A continued preflight drops earlier body headers, as Hono's `cors()`
		// does, so the next handler's reply gets its own.
		writeAdapterHeader(ctx, 'content-length', undefined)
		writeAdapterHeader(ctx, 'content-type', undefined)
		return false
	}

	/**
	 * The preflight answer: no body, Nest's `optionsSuccessStatus`, and Hono's
	 * `No Content` status text for the default `204`.
	 */
	respondToPreflight(ctx: Context) {
		return buildEmptyResponse(
			ctx,
			this.preflightStatus,
			this.preflightStatus === 204 ? 'No Content' : undefined
		)
	}

	private getAllowOrigin(ctx: Context) {
		if (!this.matchOrigin) return '*'
		const origin = getCurrentRequestHeader(ctx, 'origin')
		return origin && this.matchOrigin(origin) ? origin : undefined
	}

	/** `Access-Control-Request-Headers` as Hono's `cors()` reflects it. */
	private getRequestedHeaders(ctx: Context) {
		const requested = getCurrentRequestHeader(
			ctx,
			'access-control-request-headers'
		)
		return requested ? requested.split(LIST_SEPARATOR).join(',') : undefined
	}

	private getPreflightVary(hasAllowHeaders: boolean) {
		if (!hasAllowHeaders) return this.matchOrigin ? ORIGIN_VARY : undefined
		return this.matchOrigin ? PREFLIGHT_VARY : REQUEST_HEADERS_VARY
	}
}

/**
 * `enableCors()`: static options (no origin callback or per-request
 * delegate) in the first call are compiled once and run in the request
 * layer, ahead of every middleware, so early responses (`413`, `400`, the
 * shutdown `503`) carry the headers and the fast paths stay on. Dynamic
 * options, and every call after the first, add the CORS middleware at this
 * point of the middleware order, as before, so an earlier call still runs
 * first.
 */
export function registerCors(
	hono: Hono,
	controls: RequestLayerControls,
	options: NestCorsOptions
) {
	const isFirst = !controls.corsRegistered
	controls.corsRegistered = true
	if (isFirst && isStaticCorsOptions(options))
		controls.cors = new StaticCors(options)
	else hono.use(createCorsMiddleware(options))
}
