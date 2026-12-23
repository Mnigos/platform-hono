import type { Hono, MiddlewareHandler, NotFoundHandler } from 'hono'
import type { SecurityRequestHook } from '../helpers/nest-12'
import type { HonoAdapterOptions } from '../options'
import { isBodyLimitLayer } from '../request/body-limit-middleware'
import type { RequestLayerControls } from '../request/request-layer'
import type { RouteHandlerOptions } from '../routing/route-invoker'
import type { RouteRegistry } from '../routing/route-registry'

type MatchedHandlers = [[Function, unknown], unknown][]

type MatchResult = ReturnType<Hono['router']['match']>

export interface FastPathOptions {
	adapterOptions: HonoAdapterOptions
	/** Static CORS and the shutdown check the request layer runs. */
	controls?: RequestLayerControls
	hono: Hono
	requestLayer: MiddlewareHandler
	routes: RouteRegistry
	securityHooks: readonly SecurityRequestHook[]
}

/**
 * Methods besides `GET` the fast paths serve, for requests without a body
 * and without `Content-Type`, which the body layer only passes on.
 */
const BODYLESS_METHODS = new Set(['DELETE', 'PATCH', 'POST', 'PUT', 'QUERY'])

/** A match that starts with the adapter's request and body layers. */
const ADAPTER_LAYERS = Symbol('adapterLayers')
/** A match the fast paths do not serve. */
const NOT_SERVED = Symbol('notServed')

type RouteShape =
	| RouteHandlerOptions
	| typeof ADAPTER_LAYERS
	| typeof NOT_SERVED

const NO_CONTROLS: RequestLayerControls = {}

/**
 * Decides which requests the runtime fast paths may serve: `GET` requests and
 * bodyless requests of other methods without `Content-Type` whose matched
 * handlers are exactly the adapter's request layer, its body layer, and a
 * Nest route, plus `OPTIONS` requests static CORS answers in the request
 * layer, while the app has a known not-found handler, Hono's default
 * `getPath`, and no catch-all middleware of its own.
 */
export class FastRoutes {
	private catchAllMiddleware = false
	private readonly controls: RequestLayerControls
	private readonly honoFetch: Hono['fetch']
	private readonly honoGetPath: Hono['getPath']
	private readonly hono: Hono
	private notFound?: NotFoundHandler
	private readonly requestLayer: MiddlewareHandler
	private routeCount = 0
	private readonly routes: RouteRegistry
	/**
	 * Verdicts per matched handler list. Hono's `RegExpRouter` returns the
	 * same list for every request to a route, so a route is checked once;
	 * routers that build a new list per request only leave entries that are
	 * collected with it.
	 */
	private readonly shapes = new WeakMap<object, RouteShape>()

	constructor({ controls, hono, requestLayer, routes }: FastPathOptions) {
		this.controls = controls ?? NO_CONTROLS
		this.honoFetch = hono.fetch
		this.honoGetPath = hono.getPath
		this.hono = hono
		this.requestLayer = requestLayer
		this.routes = routes
		const setNotFoundHandler = hono.notFound
		const notFound: Hono['notFound'] = handler => {
			this.notFound = handler
			return setNotFoundHandler(handler)
		}
		hono.notFound = notFound
	}

	/**
	 * Whether a server's `fetch` is Hono's own. A fast path only stands in for
	 * Hono's own `fetch`; an app that replaced `hono.fetch` before the server
	 * was created keeps every request on its replacement.
	 */
	isHonoFetch(fetch: Hono['fetch']) {
		return fetch === this.honoFetch
	}

	/** The not-found handler `hono.fetch()` would pass to the context. */
	get notFoundHandler() {
		return this.notFound
	}

	/**
	 * Whether a request of `method` without a body can be served: `GET`, a
	 * bodyless method without `Content-Type` (the body layer would parse an
	 * empty JSON or text body, or reject an empty multipart one), or an
	 * `OPTIONS` preflight static CORS answers.
	 */
	servesMethod(method: string, hasContentType: boolean) {
		if (method !== 'GET') {
			if (hasContentType) return false
			if (method === 'OPTIONS') {
				if (!this.controls.cors?.answersPreflight) return false
			} else if (!BODYLESS_METHODS.has(method)) return false
		}
		return this.isEnabled()
	}

	/**
	 * Whether any request can be served: the not-found handler is known,
	 * `hono.getPath` is Hono's own, and no middleware other than the adapter's
	 * layers runs for every request (such as dynamic CORS or Nest's
	 * `app.use()`).
	 */
	isEnabled() {
		return (
			this.notFound !== undefined &&
			this.hono.getPath === this.honoGetPath &&
			!this.hasCatchAllMiddleware()
		)
	}

	/**
	 * The path `hono.fetch()` routes a request by. While `isEnabled()`, this is
	 * Hono's default `getPath`, which only reads the request URL.
	 */
	getPath(request: Request) {
		return this.honoGetPath(request)
	}

	/**
	 * Matches a path with Hono's router. A router error is left to
	 * `hono.fetch()`, which reports it as on the Hono path.
	 */
	match(method: string, path: string) {
		try {
			return this.hono.router.match(method, path)
		} catch {
			return
		}
	}

	/**
	 * The Nest route of a match whose handlers are exactly the adapter's
	 * request layer, its body layer, and a Nest route; `null` for an
	 * `OPTIONS` preflight, which the request layer answers before any later
	 * handler; `undefined` for a match the fast paths leave to Hono.
	 */
	getRoute(method: string, matchResult: MatchResult) {
		const handlers = matchResult[0] as unknown as MatchedHandlers
		let shape = this.shapes.get(handlers)
		if (shape === undefined) {
			shape = this.getShape(handlers)
			this.shapes.set(handlers, shape)
		}
		if (shape === NOT_SERVED) return
		if (method === 'OPTIONS') return null
		return shape === ADAPTER_LAYERS ? undefined : shape
	}

	private getShape(handlers: MatchedHandlers): RouteShape {
		if (
			handlers.length < 2 ||
			handlers[0]?.[0][0] !== this.requestLayer ||
			!isBodyLimitLayer(handlers[1]?.[0][0])
		)
			return NOT_SERVED
		if (handlers.length !== 3) return ADAPTER_LAYERS
		return this.routes.getRoute(handlers[2]?.[0][0]) ?? ADAPTER_LAYERS
	}

	/** Checked again only when routes were added. */
	private hasCatchAllMiddleware() {
		const { routes } = this.hono
		if (routes.length === this.routeCount) return this.catchAllMiddleware
		this.routeCount = routes.length
		this.catchAllMiddleware = routes.some(
			({ handler, method, path }) =>
				method === 'ALL' &&
				path === '/*' &&
				handler !== this.requestLayer &&
				!isBodyLimitLayer(handler)
		)
		return this.catchAllMiddleware
	}
}
