import type { Hono } from 'hono'
import type { SecurityRequestHook } from '../helpers/nest-12'
import type { HonoAdapterOptions } from '../options'
import { BodyLayer } from '../request/body-limit-middleware'
import type { ParserRegistry } from '../request/parser-registry'
import {
	createRequestLayer,
	type RequestLayerControls,
} from '../request/request-layer'
import { RouteRegistry } from '../routing/route-registry'
import { createBunFastPath } from './bun-fast-path'
import type { FastPathOptions } from './fast-routes'
import { createNodeFastPath } from './node-fast-path'

interface AdapterLayerOptions {
	adapterOptions: HonoAdapterOptions
	controls: RequestLayerControls
	hono: Hono
	parsers: ParserRegistry
	securityHooks: readonly SecurityRequestHook[]
}

/**
 * Registers the adapter's request layer and body layer on a new Hono app,
 * and creates the route registry and the runtime's fast path, if any. The
 * body layer comes right after the request layer, before anything registered
 * later (`useBodyParser()` limits, mounted Hono apps, Nest middleware), so
 * body limits hold from the start.
 */
export function installAdapterLayers({
	adapterOptions,
	controls,
	hono,
	parsers,
	securityHooks,
}: AdapterLayerOptions) {
	const bodyLayer = new BodyLayer({ adapterOptions, parsers })
	const routes = new RouteRegistry(hono, adapterOptions, bodyLayer)
	const requestLayer = createRequestLayer(
		adapterOptions,
		securityHooks,
		controls
	)
	hono.use(requestLayer)
	hono.use(bodyLayer.handler)
	const fastPathOptions: FastPathOptions = {
		adapterOptions,
		controls,
		hono,
		requestLayer,
		routes,
		securityHooks,
	}
	const fastPath =
		createNodeFastPath(fastPathOptions) ?? createBunFastPath(fastPathOptions)
	return { bodyLayer, fastPath, routes }
}
