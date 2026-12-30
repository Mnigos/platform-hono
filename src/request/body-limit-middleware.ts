import { BadRequestException } from '@nestjs/common'
import type { Context, MiddlewareHandler } from 'hono'
import {
	enforceConsumedBodyLimit,
	enforceRequestBodyLimit,
} from '../helpers/body-limit'
import { parseRequestBody } from '../helpers/body-parser'
import { createShutdownResponse } from '../helpers/nest-12'
import { getRequestSizeLimit } from '../helpers/path-matching'
import { getNestHonoRequest } from '../helpers/request'
import type { HonoAdapterOptions } from '../options'
import type { ParserMatch, ParserRegistry } from './parser-registry'
import {
	getContentType,
	hasDuplicateContentType,
	mayHaveRequestBody,
	readCurrentHeader,
} from './request-headers'
import { getRequestState, shouldSkipBodyParser } from './request-state'
import {
	hasUncheckedRawRequest,
	type RequestState,
	syncRawRequest,
} from './request-state-core'

interface BodyLayerOptions {
	adapterOptions: HonoAdapterOptions
	parsers?: ParserRegistry
}

const NO_PARSER: ParserMatch = {}

const bodyLimitLayers = new WeakSet<Function>()

/**
 * Whether a Hono handler is one of the adapter's body layers
 * (`BodyLayer.handler`, or the layer `createParseLayer()` returns). For a
 * `GET` request without a body they only pass on to `next()`, except during
 * a `return503OnClosing` shutdown, when the fast paths are off.
 */
export function isBodyLimitLayer(handler: unknown) {
	return typeof handler === 'function' && bodyLimitLayers.has(handler)
}

/**
 * The adapter's second Hono layer, registered when the adapter is created so
 * every later middleware, route, and mounted Hono app runs behind it. During
 * a `return503OnClosing` shutdown it answers `503` before anything else. It
 * rejects a duplicated `Content-Type`, enforces the body limits, and runs the
 * body parser registered for the request's `Content-Type`, if any. Route
 * layers call `prepare()` when middleware replaced `ctx.req.raw` since.
 */
export class BodyLayer {
	readonly handler: MiddlewareHandler
	/**
	 * Set for `return503OnClosing`: while it returns `true`, this layer
	 * answers `503` with `Connection: close` without reading the body.
	 */
	isShuttingDown?: () => boolean
	private readonly adapterOptions: HonoAdapterOptions
	/**
	 * Whether the default parsers run in a later layer (`createParseLayer()`),
	 * so this one only runs the parsers registered before it was created.
	 */
	private defersLateParsers = false
	private readonly parsers?: ParserRegistry

	constructor({ adapterOptions, parsers }: BodyLayerOptions) {
		this.adapterOptions = adapterOptions
		this.parsers = parsers
		const handler: MiddlewareHandler = (ctx, next) => {
			if (this.isShuttingDown?.())
				return Promise.resolve(createShutdownResponse())
			const state = getRequestState(ctx, adapterOptions)
			syncRawRequest(state)
			const pending = this.process(ctx, state, this.defersLateParsers)
			return pending ? pending.then(() => next()) : next()
		}
		bodyLimitLayers.add(handler)
		this.handler = handler
	}

	/**
	 * Moves the default parsers, and every parser registered from now on,
	 * into a second layer the caller registers next. This layer keeps the
	 * body limits and the parsers registered so far, and middleware between
	 * the two (registered before `initHttpServer()`) can still rewrite a
	 * request before the default parsers read it.
	 */
	createParseLayer() {
		this.defersLateParsers = true
		this.parsers?.markEarly()
		const handler: MiddlewareHandler = (ctx, next) => {
			const state = getRequestState(ctx, this.adapterOptions)
			syncRawRequest(state)
			const pending = this.prepare(ctx, state, true)
			state.deferredParseReached = true
			return pending ? pending.then(() => next()) : next()
		}
		bodyLimitLayers.add(handler)
		return handler
	}

	/**
	 * Run by route and middleware layers before their handler. For a
	 * `ctx.req.raw` that middleware installed after the body layer ran, it
	 * enforces the body limits again and parses the body when no parsed body
	 * is left. With `parseDeferred`, it also runs the parsers the body layer
	 * left to `createParseLayer()`, for a route registered ahead of that
	 * layer; they run once, so a route behind that layer does not repeat
	 * them. Without it (middleware), a request that has not reached that
	 * layer yet keeps those parsers deferred: only the early ones run, so
	 * later middleware can still rewrite it. Returns `undefined` when nothing
	 * has to be awaited.
	 */
	prepare(ctx: Context, state: RequestState, parseDeferred: boolean) {
		if (hasUncheckedRawRequest(state))
			return this.process(
				ctx,
				state,
				this.defersLateParsers && !parseDeferred && !state.deferredParseReached
			)
		if (parseDeferred && this.defersLateParsers && !state.deferredParseReached)
			return this.parseMatching(ctx, state)
	}

	private process(ctx: Context, state: RequestState, earlyParsersOnly = false) {
		const hasBody = mayHaveRequestBody(state)
		if (!hasBody && state.method === 'GET') {
			state.limitCheckedRaw = ctx.req.raw
			return
		}
		const contentType = getContentType(state)
		const match =
			this.parsers?.match(ctx, contentType, earlyParsersOnly) ?? NO_PARSER
		// A request without a body has no Content-Type to misread, unless a
		// parser still runs for it (a `HEAD` request with a JSON type).
		if (
			contentType !== undefined &&
			(hasBody || match.parser !== undefined) &&
			hasDuplicateContentType(state, contentType)
		)
			throw new BadRequestException('Duplicate Content-Type header')
		if (hasBody) return this.limitAndParse(ctx, state, match, contentType)
		state.limitCheckedRaw = ctx.req.raw
		return this.parse(ctx, state, match, contentType)
	}

	/** Enforces the body limits for `contentType`, then parses the body. */
	private limitAndParse(
		ctx: Context,
		state: RequestState,
		match: ParserMatch,
		contentType: string | undefined
	) {
		const { adapterOptions } = this
		const pendingLimit = enforceRequestBodyLimit(
			ctx,
			adapterOptions,
			getRequestSizeLimit(state.pathname, adapterOptions.requestSizeLimits),
			contentType,
			match.limit
		)
		if (pendingLimit)
			return pendingLimit.then(() => {
				syncRawRequest(state)
				state.limitCheckedRaw = ctx.req.raw
				return this.parse(ctx, state, match, contentType)
			})
		state.limitCheckedRaw = ctx.req.raw
		return this.parse(ctx, state, match, contentType)
	}

	/**
	 * The parse step of `createParseLayer()` for a request whose limits the
	 * body layer already enforced: every registered parser, defaults
	 * included. The `Content-Type` is read again, as middleware may have
	 * rewritten it in place since, and checked for duplicates when a parser
	 * runs, also for a request without a body (`HEAD`). The body layer
	 * enforced the limits of the earlier type, so a rewritten one gets its own
	 * parser limit and `multipartLimits` before the body is parsed. A body
	 * middleware already read only gets the parser limit, by its declared length.
	 */
	private parseMatching(ctx: Context, state: RequestState) {
		const { multipartLimits } = this.adapterOptions
		if (
			state.method === 'GET' ||
			!(this.parsers?.isRegistered || multipartLimits)
		)
			return
		const contentType = readCurrentHeader(state, 'content-type')
		const isRewritten = (contentType ?? null) !== state.contentType
		state.contentType = contentType ?? null
		const match = this.parsers?.match(ctx, contentType) ?? NO_PARSER
		if (
			contentType !== undefined &&
			match.parser !== undefined &&
			hasDuplicateContentType(state, contentType)
		)
			throw new BadRequestException('Duplicate Content-Type header')
		if (isRewritten && (match.limit !== undefined || multipartLimits)) {
			if (mayHaveRequestBody(state) && !ctx.req.raw.bodyUsed)
				return this.limitAndParse(ctx, state, match, contentType)
			if (match.limit !== undefined) {
				const rejection = enforceConsumedBodyLimit(
					ctx,
					this.adapterOptions,
					getRequestSizeLimit(
						state.pathname,
						this.adapterOptions.requestSizeLimits
					),
					match.limit
				)
				if (rejection) return rejection
			}
		}
		return this.parse(ctx, state, match, contentType)
	}

	/**
	 * `GET` requests are never parsed, without reading their body: neither
	 * `Bun.serve` nor `@hono/node-server` exposes a `GET` body, and a Fetch
	 * `Request` cannot carry one, so a parser would only read an empty body.
	 */
	private parse(
		ctx: Context,
		state: RequestState,
		{ parser }: ParserMatch,
		contentType: string | undefined
	) {
		if (!parser || state.method === 'GET' || shouldSkipBodyParser(state)) return
		return parseRequestBody(
			ctx,
			parser.rawBody,
			parser.type,
			contentType,
			this.adapterOptions.multipartLimits
		).then(() => {
			const req = getNestHonoRequest(ctx.req)
			state.adapterBody = req.body
			state.adapterRawBody = req.rawBody
			syncRawRequest(state)
		})
	}
}
