import { EventEmitter } from 'node:events'
import { getRequestListener } from '@hono/node-server'

const noop = () => undefined

/**
 * The request `@hono/node-server` creates for `incoming`, captured from its
 * listener; the response it waits for never settles. `incoming` needs a
 * `method`, a `url` and a `host` header.
 */
export function createNodeServerRequest(
	incoming: object,
	outgoing: object = new EventEmitter()
) {
	let request: Request | undefined
	const listener = getRequestListener(
		created => {
			request = created
			return new Promise<Response>(noop)
		},
		{ overrideGlobalObjects: false }
	)
	listener(incoming as never, outgoing as never).catch(noop)
	if (!request) throw new Error('@hono/node-server created no request')
	return request
}
