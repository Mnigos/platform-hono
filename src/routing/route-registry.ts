import { RequestMethod } from '@nestjs/common'
import type { RequestHandler } from '@nestjs/common/interfaces/http/http-server.interface'
import type { Context, Hono, MiddlewareHandler } from 'hono'
import type { HonoAdapterOptions } from '../options'
import type { BodyLayer } from '../request/body-limit-middleware'
import { getRequestState } from '../request/request-state'
import { syncRawRequest } from '../request/request-state-core'
import { setRouteParams } from '../request/route-params'
import {
	createRouteHandler,
	invokeHandler,
	type RouteHandlerOptions,
	runHandlers,
} from './route-invoker'
import {
	getOptionalParameterSuffixes,
	normalizeHonoMiddlewarePath,
	normalizeHonoPaths,
} from './route-paths'

export type RouteHandler = (
	req: Context['req'],
	res: Context,
	next: () => Promise<void>
) => Response | undefined | Promise<Response | undefined>

export type RouteArguments = [
	pathOrHandler: string | RouteHandler,
	handler?: RouteHandler,
]

export type HonoRouteMethod =
	| 'all'
	| 'copy'
	| 'delete'
	| 'get'
	| 'head'
	| 'lock'
	| 'mkcol'
	| 'move'
	| 'options'
	| 'patch'
	| 'post'
	| 'propfind'
	| 'proppatch'
	| 'put'
	| 'query'
	| 'search'
	| 'unlock'
	| 'use'

function getRouteAndHandler(
	pathOrHandler: string | RouteHandler,
	handler?: RouteHandler
): [string, RouteHandler] {
	const path = typeof pathOrHandler === 'function' ? '' : pathOrHandler
	const routeHandler =
		typeof pathOrHandler === 'function' ? pathOrHandler : handler
	if (!routeHandler) throw new Error('Route handler is required')
	return [path, routeHandler]
}

/**
 * Registers Nest routes and middleware on the Hono app, including HEAD
 * handling where explicit `@Head()` handlers take precedence over GET routes.
 */
export class RouteRegistry {
	private readonly headRouteHandlers = new Map<string, MiddlewareHandler[]>()
	private readonly getRoutes = new WeakMap<Function, RouteHandlerOptions>()
	private readonly triedHeadRoutes = new WeakMap<Context, Set<string>>()
	private readonly adapterOptions: HonoAdapterOptions
	private readonly bodyLayer?: BodyLayer
	private readonly hono: Hono

	constructor(
		hono: Hono,
		adapterOptions: HonoAdapterOptions,
		bodyLayer?: BodyLayer
	) {
		this.hono = hono
		this.adapterOptions = adapterOptions
		this.bodyLayer = bodyLayer
	}

	register(
		method: HonoRouteMethod,
		pathOrHandler: string | RouteHandler,
		handler?: RouteHandler
	) {
		const [routePath, routeHandler] = getRouteAndHandler(pathOrHandler, handler)
		const routeOptions: RouteHandlerOptions = {
			adapterOptions: this.adapterOptions,
			bodyLayer: this.bodyLayer,
			optionalParameterSuffixes: getOptionalParameterSuffixes(routePath),
			routeHandler: routeHandler as RequestHandler,
			waitForNext: method === 'use',
		}
		const wrappedHandler = createRouteHandler(routeOptions)

		if (method === 'use' && typeof pathOrHandler === 'function') {
			this.hono.use(wrappedHandler)
			return
		}

		const middlewareContexts = new WeakSet<Context>()
		const middlewareHandler: MiddlewareHandler = (ctx, next) => {
			if (middlewareContexts.has(ctx)) return next()
			middlewareContexts.add(ctx)
			return wrappedHandler(ctx, next)
		}

		for (const honoPath of new Set(normalizeHonoPaths(routePath))) {
			if (method === 'all') {
				this.getRoutes.set(wrappedHandler, routeOptions)
				this.hono.all(honoPath, wrappedHandler)
				continue
			}
			if (method === 'use') {
				this.hono.use(normalizeHonoMiddlewarePath(honoPath), middlewareHandler)
				continue
			}
			if (method === 'head') {
				const headHandlers = this.headRouteHandlers.get(honoPath) ?? []
				headHandlers.push(wrappedHandler)
				this.headRouteHandlers.set(honoPath, headHandlers)
				this.hono.on('GET', honoPath, (ctx, next) =>
					ctx.req.method === 'HEAD' && this.markHeadRouteTried(ctx, honoPath)
						? runHandlers(ctx, headHandlers, next)
						: next()
				)
				continue
			}

			const handlerForMethod: MiddlewareHandler =
				method === 'get'
					? (ctx, next) => {
							const headHandlers = this.headRouteHandlers.get(honoPath)
							return ctx.req.method === 'HEAD' &&
								headHandlers &&
								this.markHeadRouteTried(ctx, honoPath)
								? runHandlers(ctx, [...headHandlers, wrappedHandler], next)
								: wrappedHandler(ctx, next)
						}
					: wrappedHandler
			if (method === 'get') this.getRoutes.set(handlerForMethod, routeOptions)
			this.hono.on(method.toUpperCase(), honoPath, handlerForMethod)
		}
	}

	/**
	 * The Nest route a registered Hono handler runs for a `GET` request, when
	 * the handler is a Nest `GET` or `ALL` route.
	 */
	getRouteForGet(handler: unknown) {
		return typeof handler === 'function'
			? this.getRoutes.get(handler)
			: undefined
	}

	registerMiddleware(
		requestMethod: RequestMethod,
		path: string,
		callback: Function
	) {
		const isAllMethods =
			requestMethod === RequestMethod.ALL || (requestMethod as number) === -1
		const method = RequestMethod[requestMethod]
		const optionalParameterSuffixes = getOptionalParameterSuffixes(path)
		if (!(method || isAllMethods))
			throw new Error(`Unsupported request method: ${requestMethod}`)

		const invokedContexts = new WeakSet<Context>()
		const middleware: MiddlewareHandler = async (ctx, next) => {
			if (invokedContexts.has(ctx)) return next()
			invokedContexts.add(ctx)
			const state = getRequestState(ctx, this.adapterOptions)
			syncRawRequest(state)
			await this.bodyLayer?.prepare(ctx, state, false)
			setRouteParams(state, optionalParameterSuffixes)
			const response = await invokeHandler(callback, ctx, next, true)
			if (response instanceof Response) return response
		}

		for (const honoPath of new Set(normalizeHonoPaths(path))) {
			if (isAllMethods) {
				this.hono.all(honoPath, middleware)
				continue
			}
			if (requestMethod === RequestMethod.HEAD) {
				this.hono.on('GET', honoPath, (ctx, next) =>
					ctx.req.method === 'HEAD' ? middleware(ctx, next) : next()
				)
				continue
			}
			this.hono.on(method, honoPath, middleware)
		}
	}

	private markHeadRouteTried(ctx: Context, path: string) {
		const triedPaths = this.triedHeadRoutes.get(ctx) ?? new Set<string>()
		if (triedPaths.has(path)) return false
		triedPaths.add(path)
		this.triedHeadRoutes.set(ctx, triedPaths)
		return true
	}
}
