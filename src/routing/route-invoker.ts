import type { RequestHandler } from '@nestjs/common/interfaces/http/http-server.interface'
import type { Context, MiddlewareHandler } from 'hono'
import { cancelBody } from '../helpers/body-reading'
import {
	finalizeResponse,
	getFinalizedResponse,
	onResponseFinalized,
} from '../helpers/response'
import type { HonoAdapterOptions } from '../options'
import type { BodyLayer } from '../request/body-limit-middleware'
import { getNestRequest } from '../request/nest-request'
import { getRequestState } from '../request/request-state'
import {
	type RequestState,
	syncRawRequest,
} from '../request/request-state-core'
import { setRouteParams } from '../request/route-params'
import type { OptionalParameterSuffix } from './route-paths'

const noop = () => undefined

function finalizeRouteResponse(
	ctx: Context,
	adapterOptions: HonoAdapterOptions,
	response?: Response
) {
	const finalized = getFinalizedResponse(ctx, response)
	const state = getRequestState(ctx, adapterOptions)
	if (state.method !== 'HEAD' || !finalized.body) return finalized
	return finalizeHeadResponse(ctx, state, finalized)
}

async function finalizeHeadResponse(
	ctx: Context,
	state: RequestState,
	finalized: Response
) {
	const sseStream = state.sse?.started ? state.sse.stream : undefined
	if (sseStream) {
		state.socketBridge?.signalClose()
		await new Promise<void>(resolve => {
			if (sseStream.closed) {
				resolve()
				return
			}
			sseStream.once('close', resolve)
			sseStream.destroy()
		})
	} else cancelBody(finalized.body)
	return finalizeResponse(
		ctx,
		new Response(null, {
			headers: finalized.headers,
			status: finalized.status,
			statusText: finalized.statusText,
		})
	)
}

type Settled = (value: unknown) => void

/**
 * Calls a Nest handler with Express-style `(req, res, next)` arguments and
 * reports its result through `onSettled` or `onError`, without an extra
 * promise. For middleware, waits until it calls `next()` or finalizes the
 * response.
 */
function callHandler(
	handler: RequestHandler | Function,
	ctx: Context,
	next: () => Promise<void>,
	waitForNext: boolean,
	onSettled: Settled,
	onError: Settled
) {
	let nextPromise: Promise<void> | undefined
	let notifyNextCall: () => void = noop
	const nestNext = (error?: unknown) => {
		nextPromise ??=
			error === undefined || error === null
				? next()
				: Promise.reject(
						error instanceof Error ? error : new Error(String(error))
					)
		notifyNextCall()
		return nextPromise
	}
	const afterNext = (response: unknown) => {
		if (nextPromise) nextPromise.then(() => onSettled(response), onError)
		else onSettled(response)
	}
	const settle = (response: unknown) => {
		if (
			nextPromise ||
			!waitForNext ||
			response instanceof Response ||
			ctx.finalized
		) {
			afterNext(response)
			return
		}
		let removeFinalizeListener: () => void = noop
		new Promise<void>(resolve => {
			notifyNextCall = resolve
			removeFinalizeListener = onResponseFinalized(ctx, resolve)
		}).then(() => {
			removeFinalizeListener()
			afterNext(response)
		})
	}
	try {
		Promise.resolve(handler(getNestRequest(ctx.req), ctx, nestNext)).then(
			settle,
			onError
		)
	} catch (error) {
		Promise.reject(error).catch(onError)
	}
}

/**
 * Calls a Nest handler with Express-style `(req, res, next)` arguments. For
 * middleware, waits until it calls `next()` or finalizes the response.
 */
export function invokeHandler(
	handler: RequestHandler | Function,
	ctx: Context,
	next: () => Promise<void>,
	waitForNext = false
) {
	return new Promise<unknown>((resolve, reject) =>
		callHandler(handler, ctx, next, waitForNext, resolve, reject)
	)
}

export interface RouteHandlerOptions {
	adapterOptions: HonoAdapterOptions
	/**
	 * Checks a `ctx.req.raw` that middleware replaced after the body layer
	 * ran, before the handler reads it.
	 */
	bodyLayer?: BodyLayer
	optionalParameterSuffixes?: OptionalParameterSuffix[]
	/** The route's only path when it has no params (see `setRouteParams`). */
	parameterlessPath?: string
	routeHandler: RequestHandler
	waitForNext?: boolean
}

type ResolveRoute = (response: Response | Promise<Response>) => void

type RejectRoute = (error: unknown) => void

const NO_SUFFIXES: OptionalParameterSuffix[] = []

/**
 * Runs a Nest route or middleware handler for a Hono context: sets request
 * params, calls the handler, and reports the finalized response through
 * `resolve` once the handler finishes or an SSE stream starts, or the error
 * through `reject`. `isLastLayer` tells that no later layer sets params. A
 * `ctx.req.raw` middleware replaced since the body layer ran has its body
 * limits enforced (and its body parsed) first, and a route registered ahead
 * of a deferred parse layer has its body parsed (`BodyLayer.prepare`).
 */
export function runRoute(
	ctx: Context,
	options: RouteHandlerOptions,
	next: () => Promise<void>,
	resolve: ResolveRoute,
	reject: RejectRoute,
	isLastLayer = false
) {
	const state = getRequestState(ctx, options.adapterOptions)
	syncRawRequest(state)
	const { bodyLayer } = options
	if (bodyLayer) {
		let pending: Promise<void> | undefined
		try {
			// Middleware (`waitForNext`) may still rewrite the request for the
			// parsers deferred to a later layer, so only routes run them here.
			pending = bodyLayer.prepare(ctx, state, !options.waitForNext)
		} catch (error) {
			reject(error)
			return
		}
		if (pending) {
			pending.then(
				() =>
					startRoute(ctx, state, options, next, resolve, reject, isLastLayer),
				reject
			)
			return
		}
	}
	startRoute(ctx, state, options, next, resolve, reject, isLastLayer)
}

function startRoute(
	ctx: Context,
	state: RequestState,
	options: RouteHandlerOptions,
	next: () => Promise<void>,
	resolve: ResolveRoute,
	reject: RejectRoute,
	isLastLayer: boolean
) {
	const { adapterOptions } = options
	setRouteParams(
		state,
		options.optionalParameterSuffixes ?? NO_SUFFIXES,
		isLastLayer,
		options.parameterlessPath
	)
	let settled = false
	let streaming = false
	const finish = (response: Response | undefined) => {
		if (settled) return
		settled = true
		try {
			resolve(finalizeRouteResponse(ctx, adapterOptions, response))
		} catch (error) {
			reject(error)
		}
	}
	const finishSse = (response: Response) => {
		streaming = true
		finish(response)
	}
	callHandler(
		options.routeHandler,
		ctx,
		next,
		options.waitForNext ?? false,
		response => finish(response instanceof Response ? response : undefined),
		error => {
			if (streaming) state.sse?.stream.destroy(error as Error)
			if (settled) return
			settled = true
			reject(error)
		}
	)
	const sseResponse = state.sse?.response
	if (sseResponse) {
		finishSse(sseResponse)
		return
	}
	const previousWaiter = state.sseWaiter
	state.sseWaiter = previousWaiter
		? response => {
				previousWaiter(response)
				finishSse(response)
			}
		: finishSse
}

/**
 * Wraps a Nest route or middleware handler as a Hono middleware that sets
 * request params, waits for the handler or the start of an SSE stream, and
 * finalizes the Hono response.
 */
export function createRouteHandler(
	options: RouteHandlerOptions
): MiddlewareHandler {
	return (ctx, next) =>
		new Promise<Response | undefined>((resolve, reject) =>
			runRoute(ctx, options, next, resolve, reject)
		)
}

/**
 * Runs Hono middleware handlers in order, then `next`.
 */
export function runHandlers(
	ctx: Context,
	handlers: MiddlewareHandler[],
	next: () => Promise<void>
) {
	const dispatch = async (index: number): Promise<Response | undefined> => {
		const handler = handlers[index]
		if (!handler) {
			await next()
			return
		}
		return (
			(await handler(ctx, async () => {
				await dispatch(index + 1)
			})) ?? undefined
		)
	}
	return dispatch(0)
}
