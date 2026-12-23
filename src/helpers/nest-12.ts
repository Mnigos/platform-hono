import type { Context } from 'hono'
import {
	bufferAdapterHeader,
	drainAdapterHeaders,
} from '../response/context-tracking'

/**
 * Nest 12 security hook: sets or removes response headers and returns the
 * error to reject the request with, such as a CSRF `ForbiddenException`.
 */
export type SecurityRequestHook = (
	request: Context['req'],
	response: SecurityHookResponse
) => Error | undefined

interface SecurityHookResponse {
	removeHeader(name: string): unknown
	setHeader(name: string, value: string): unknown
}

/**
 * Nest 12 `NestApplicationOptions` fields the adapter reads. They are declared
 * here so the adapter also compiles against Nest 11 types.
 */
export interface Nest12ApplicationOptions {
	return503OnClosing?: boolean
}

/**
 * Writes a security hook header: buffered while the context is untouched (see
 * `bufferAdapterHeader`), so a plain reply can still be built directly,
 * otherwise through `ctx.header()`.
 */
function writeHookHeader(ctx: Context, name: string, value?: string) {
	if (!bufferAdapterHeader(ctx, name, value)) ctx.header(name, value)
}

/**
 * The `response` security hooks write to (see `createRequestOn` for why it is
 * built by a function).
 */
function createHookResponse(ctx: Context): SecurityHookResponse {
	return {
		removeHeader: name => writeHookHeader(ctx, name),
		setHeader: (name, value) => writeHookHeader(ctx, name, value),
	}
}

/**
 * Runs Nest 12 security hooks (`app.useSecurityHeaders()`,
 * `app.enableCsrfProtection()`) for a request: headers go onto the Hono
 * context, and the first returned error is thrown to Nest's exception layer
 * through Hono's error handler, with the headers already in Hono's store so
 * an error handler of its own sees them too. Hooks receive Nest's request
 * view, the same object Nest middleware and handlers get.
 */
export function runSecurityHooks(
	ctx: Context,
	request: Context['req'],
	hooks: readonly SecurityRequestHook[]
) {
	const response = createHookResponse(ctx)
	for (const hook of hooks) {
		let error: Error | undefined
		try {
			error = hook(request, response)
		} catch (thrown) {
			drainAdapterHeaders(ctx)
			throw thrown
		}
		if (error) {
			drainAdapterHeaders(ctx)
			throw error
		}
	}
}

/**
 * The response to a request that arrives once the application is shutting
 * down, for Nest 12's `return503OnClosing` option: `503` with
 * `Connection: close`.
 */
export function createShutdownResponse() {
	return new Response('Service Unavailable', {
		headers: { connection: 'close' },
		status: 503,
	})
}

interface Nest12Members {
	beforeClose: Function
	query: Function
	registerSecurityHook: Function
}

/**
 * Nest 12 adds `query()`, `registerSecurityHook()` and `beforeClose()` to
 * `AbstractHttpAdapter`. Declaring them in the adapter class would need
 * `override` on Nest 12 types and reject it on Nest 11 types, so the
 * implementations are installed under those names on the prototype instead,
 * and the class compiles against both versions.
 */
export function installNest12Members(
	prototype: object,
	members: Nest12Members
) {
	for (const [name, method] of Object.entries(members))
		Object.defineProperty(prototype, name, {
			configurable: true,
			value: method,
			writable: true,
		})
}
