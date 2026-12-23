import { RESPONSE_ALREADY_SENT } from '@hono/node-server/utils/response'
import {
	HttpStatus,
	Logger,
	type NestApplicationOptions,
	type RequestMethod,
	type VersioningOptions,
} from '@nestjs/common'
import { AbstractHttpAdapter } from '@nestjs/core'
import { type Context, Hono } from 'hono'
import type { NestCorsOptions } from './helpers/cors'
import {
	installNest12Members,
	type Nest12ApplicationOptions,
	type SecurityRequestHook,
} from './helpers/nest-12'
import { getRequestHostname, getRequestPathWithSearch } from './helpers/request'
import {
	finalizeResponse,
	getFinalizedResponse,
	isJsonContentType,
	writeResponseHeader,
} from './helpers/response'
import {
	registerStaticAssets,
	type StaticAssetsOptions,
} from './helpers/static-assets'
import { registerCors } from './helpers/static-cors'
import type { HonoAdapterOptions } from './options'
import type { BodyLayer } from './request/body-limit-middleware'
import { getNestRequest } from './request/nest-request'
import { ParserRegistry } from './request/parser-registry'
import type { RequestLayerControls } from './request/request-layer'
import {
	getCurrentRequestMethod,
	getCurrentRequestUrl,
	readCurrentRequestHeader,
} from './request/request-metadata'
import { getRequestState } from './request/request-state'
import { getReplyContentType } from './response/adapter-headers'
import { bufferAdapterHeader } from './response/context-tracking'
import type { RouteArguments, RouteRegistry } from './routing/route-registry'
import { installAdapterLayers } from './server/adapter-layers'
import type { BunFastPath } from './server/bun-fast-path'
import { createServer, type HonoHttpServer } from './server/create-server'
import type { NodeFastPath } from './server/node-fast-path'

type VersionValue = Parameters<AbstractHttpAdapter['applyVersionFilter']>[1]

/** The request layer and the body layer the constructor registers. */
const ADAPTER_LAYER_COUNT = 2

export class HonoAdapter extends AbstractHttpAdapter<
	HonoHttpServer,
	Context['req'],
	Context
> {
	private readonly adapterOptions: HonoAdapterOptions
	/** Static CORS and the shutdown check, run by the request layer. */
	private readonly controls: RequestLayerControls = {}
	private readonly logger = new Logger('HonoAdapter')
	private forceCloseConnections = false
	private isShuttingDown = false
	private readonly securityHooks: SecurityRequestHook[] = []
	private readonly routes: RouteRegistry
	private readonly bodyLayer: BodyLayer
	private readonly parsers: ParserRegistry
	private readonly fastPath?: BunFastPath | NodeFastPath

	constructor(options: HonoAdapterOptions = {}) {
		super(new Hono())
		this.adapterOptions = options
		this.parsers = new ParserRegistry(this.logger)
		const layers = installAdapterLayers({
			adapterOptions: options,
			controls: this.controls,
			hono: this.hono,
			parsers: this.parsers,
			securityHooks: this.securityHooks,
		})
		this.bodyLayer = layers.bodyLayer
		this.fastPath = layers.fastPath
		this.routes = layers.routes
	}

	get hono() {
		return this.instance as Hono
	}

	get isParserRegistered() {
		return this.parsers.isRegistered
	}

	override all(...args: RouteArguments) {
		this.routes.register('all', ...args)
	}

	override get(...args: RouteArguments) {
		this.routes.register('get', ...args)
	}

	override post(...args: RouteArguments) {
		this.routes.register('post', ...args)
	}

	override put(...args: RouteArguments) {
		this.routes.register('put', ...args)
	}

	override delete(...args: RouteArguments) {
		this.routes.register('delete', ...args)
	}

	override use(...args: RouteArguments) {
		this.routes.register('use', ...args)
	}

	override patch(...args: RouteArguments) {
		this.routes.register('patch', ...args)
	}

	override options(...args: RouteArguments) {
		this.routes.register('options', ...args)
	}

	override head(...args: RouteArguments) {
		this.routes.register('head', ...args)
	}

	override search(...args: RouteArguments) {
		this.routes.register('search', ...args)
	}

	override propfind(...args: RouteArguments) {
		this.routes.register('propfind', ...args)
	}

	override proppatch(...args: RouteArguments) {
		this.routes.register('proppatch', ...args)
	}

	override mkcol(...args: RouteArguments) {
		this.routes.register('mkcol', ...args)
	}

	override copy(...args: RouteArguments) {
		this.routes.register('copy', ...args)
	}

	override move(...args: RouteArguments) {
		this.routes.register('move', ...args)
	}

	override lock(...args: RouteArguments) {
		this.routes.register('lock', ...args)
	}

	override unlock(...args: RouteArguments) {
		this.routes.register('unlock', ...args)
	}

	reply(ctx: Context, body: unknown, statusCode?: number) {
		if (statusCode) ctx.status(statusCode as Parameters<Context['status']>[0])

		if (body instanceof Response) {
			getFinalizedResponse(ctx, body)
			return
		}

		const bodyRecord = body as Record<string, unknown> | undefined
		const effectiveStatus =
			statusCode ??
			getRequestState(ctx, this.adapterOptions).statusCode ??
			(bodyRecord?.statusCode as number | undefined)

		if (effectiveStatus && effectiveStatus >= HttpStatus.BAD_REQUEST) {
			const contentType = getReplyContentType(ctx)
			if (contentType !== null && !isJsonContentType(contentType)) {
				this.logger.warn(
					"Content-Type doesn't match Reply body, you might need a custom ExceptionFilter for non-JSON responses"
				)
				this.setHeader(ctx, 'Content-Type', 'application/json')
			}
		}

		getFinalizedResponse(ctx, body)
	}

	status(ctx: Context, statusCode: number) {
		ctx.status(statusCode as Parameters<Context['status']>[0])
		const state = getRequestState(ctx, this.adapterOptions)
		state.statusCode = statusCode
		if (state.sse) state.sse.stream.statusCode = statusCode
	}

	end() {
		return RESPONSE_ALREADY_SENT
	}

	render() {
		throw new Error('Method not implemented.')
	}

	redirect(ctx: Context, statusCode: number, url: string) {
		finalizeResponse(
			ctx,
			ctx.redirect(url, statusCode as Parameters<Context['redirect']>[1])
		)
	}

	setErrorHandler(
		handler: (err: Error, req: Request, res: Context) => void | Promise<void>
	) {
		this.hono.onError(async (err, ctx) => {
			await handler(err, getNestRequest(ctx.req) as unknown as Request, ctx)
			return getFinalizedResponse(ctx)
		})
	}

	setNotFoundHandler(
		handler: (req: Request, res: Context) => void | Promise<void>
	) {
		this.hono.notFound(async ctx => {
			await handler(getNestRequest(ctx.req) as unknown as Request, ctx)
			if (!ctx.finalized) {
				this.status(ctx, HttpStatus.NOT_FOUND)
				return getFinalizedResponse(ctx, 'Not Found')
			}
			return getFinalizedResponse(ctx)
		})
	}

	useStaticAssets(rootPath: string, options: StaticAssetsOptions = {}) {
		this.logger.log('Registering static assets middleware')
		registerStaticAssets(this.hono, rootPath, options)
	}

	setViewEngine() {
		throw new Error('Method not implemented.')
	}

	isHeadersSent(ctx: Context) {
		return ctx.finalized
	}

	getHeader(ctx: Context, name: string) {
		return ctx.res.headers.get(name)
	}

	/** Buffered while the context is untouched (see `bufferAdapterHeader`). */
	setHeader(ctx: Context, name: string, value: string) {
		if (!bufferAdapterHeader(ctx, name, value))
			writeResponseHeader(ctx, name, value, false)
	}

	appendHeader(ctx: Context, name: string, value: string) {
		if (!bufferAdapterHeader(ctx, name, value, true))
			writeResponseHeader(ctx, name, value, true)
	}

	/**
	 * Request metadata Nest reads (host filters, middleware exclusions, the
	 * not-found handler), read without creating a lazy `ctx.req.raw`.
	 */
	getRequestHostname(requestOrContext: Context['req'] | Context) {
		const request =
			'req' in requestOrContext ? requestOrContext.req : requestOrContext
		return getRequestHostname(
			readCurrentRequestHeader(request, 'host'),
			getCurrentRequestUrl(request)
		)
	}

	getRequestMethod(request: Context['req']) {
		return getCurrentRequestMethod(request)
	}

	getRequestUrl(request: Context['req']) {
		return getRequestPathWithSearch(getCurrentRequestUrl(request))
	}

	/** Static options run in the request layer (see `registerCors`). */
	enableCors(options: NestCorsOptions = {}) {
		registerCors(this.hono, this.controls, options)
	}

	useBodyParser(
		type: string,
		rawBody: boolean,
		options?: number | { limit?: number | string }
	) {
		this.parsers.register(type, rawBody, options)
	}

	close(): Promise<void> {
		this.isShuttingDown = true
		return new Promise(resolve => {
			this.httpServer.close(() => resolve())
			if ('closeIdleConnections' in this.httpServer)
				this.httpServer.closeIdleConnections()
			if (this.forceCloseConnections) this.httpServer.closeAllConnections?.()
		})
	}

	initHttpServer(options: NestApplicationOptions) {
		this.forceCloseConnections = options.forceCloseConnections ?? false
		// The request layer answers 503, after the security hooks and static
		// CORS, before body limits and anything registered later.
		if ((options as Nest12ApplicationOptions).return503OnClosing)
			this.controls.isShuttingDown = () => this.isShuttingDown
		// Middleware registered before initHttpServer() (after the request and
		// body layers) may rewrite a request, such as its Content-Type, before
		// the default parsers read it, so they then run in a layer after it.
		// Without such middleware the body layer keeps parsing, which keeps the
		// three-layer fast path.
		if (this.hono.routes.length > ADAPTER_LAYER_COUNT)
			this.hono.use(this.bodyLayer.createParseLayer())
		if (options.rawBody) this.parsers.enableRawBodyForAll()
		if (options.bodyParser !== false)
			this.registerDefaultParsers(options.rawBody ?? false)

		this.httpServer = createServer(
			this.hono,
			options,
			this.adapterOptions,
			this.fastPath
		)
	}

	getType() {
		return 'hono'
	}

	/**
	 * Hono matches routes in registration order, so Nest keeps its
	 * declaration-order registration (Nest 12).
	 */
	isRouteOrderSensitive() {
		return true
	}

	/** Nest 12 `@QueryMethod()` routes; installed as `query` below. */
	registerQueryRoute(...args: RouteArguments) {
		this.routes.register('query', ...args)
	}

	/**
	 * Installed as `registerSecurityHook` below. Hooks run in the adapter's
	 * first Hono layer, before body limits and parsing, so early rejections
	 * also carry the security headers (like Express, where the hook is
	 * registered before Nest's body parsers).
	 */
	addSecurityHook(hook: SecurityRequestHook) {
		this.securityHooks.push(hook)
	}

	/**
	 * Installed as `beforeClose` on the prototype below; makes
	 * `return503OnClosing` answer requests that arrive during shutdown.
	 */
	prepareClose() {
		this.isShuttingDown = true
	}

	registerParserMiddleware(_prefix?: string, rawBody?: boolean) {
		this.registerDefaultParsers(rawBody ?? false)
	}

	private registerDefaultParsers(rawBody: boolean) {
		this.parsers.registerDefaults(rawBody, type =>
			this.useBodyParser(type, rawBody)
		)
	}

	createMiddlewareFactory(requestMethod: RequestMethod) {
		return Promise.resolve((path: string, callback: Function) => {
			this.routes.registerMiddleware(requestMethod, path, callback)
		})
	}

	applyVersionFilter(
		_handler: (...args: never) => unknown,
		_version: VersionValue,
		_versioningOptions: VersioningOptions
	): (
		req: Context['req'],
		res: Context,
		next: () => void
	) => (...args: never) => unknown {
		throw new Error('Versioning not yet supported in Hono')
	}

	override listen(port: number, ...args: unknown[]): HonoHttpServer {
		return this.httpServer.listen(port, ...(args as []))
	}
}

installNest12Members(HonoAdapter.prototype, {
	beforeClose: HonoAdapter.prototype.prepareClose,
	query: HonoAdapter.prototype.registerQueryRoute,
	registerSecurityHook: HonoAdapter.prototype.addSecurityHook,
})
