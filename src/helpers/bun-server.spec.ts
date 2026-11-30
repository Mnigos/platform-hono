import type { Context } from 'hono'
import { setBunIdleTimeout, suspendBunIdleTimeout } from './bun-server'

function createBunContext(env: object | undefined) {
	const raw = new Request('http://localhost/events')
	return { ctx: { env, req: { raw } } as unknown as Context, raw }
}

function createBunServer() {
	return { requestIP: vi.fn(() => null), timeout: vi.fn() }
}

describe('suspendBunIdleTimeout', () => {
	test('lifts the idle timeout and restores the server value once', () => {
		const server = createBunServer()
		const { ctx, raw } = createBunContext(server)
		setBunIdleTimeout(server, 30)

		const restore = suspendBunIdleTimeout(ctx)
		restore?.()
		restore?.()

		expect(server.timeout.mock.calls).toEqual([
			[raw, 0],
			[raw, 30],
		])
	})

	test('leaves the restore to the first caller for the same request', () => {
		const server = createBunServer()
		const { ctx, raw } = createBunContext(server)
		setBunIdleTimeout(server, 30)

		const restore = suspendBunIdleTimeout(ctx)

		expect(suspendBunIdleTimeout(ctx)).toBeUndefined()
		restore?.()
		expect(server.timeout.mock.calls).toEqual([
			[raw, 0],
			[raw, 30],
		])
	})

	test('lifts again for a stream sent after the restore', () => {
		const server = createBunServer()
		const { ctx, raw } = createBunContext(server)
		setBunIdleTimeout(server, 30)

		const restoreFirst = suspendBunIdleTimeout(ctx)
		restoreFirst?.()
		suspendBunIdleTimeout(ctx)
		restoreFirst?.()

		expect(server.timeout.mock.calls).toEqual([
			[raw, 0],
			[raw, 30],
			[raw, 0],
		])
	})

	test('uses the given request instead of ctx.req.raw', () => {
		const server = createBunServer()
		const { ctx } = createBunContext(server)
		const request = new Request('http://localhost/original')
		setBunIdleTimeout(server, 0)

		suspendBunIdleTimeout(ctx, request)?.()

		expect(server.timeout.mock.calls).toEqual([
			[request, 0],
			[request, 0],
		])
	})

	test('lifts without a restore when the server timeout is unknown', () => {
		const server = createBunServer()
		const { ctx, raw } = createBunContext(server)

		expect(suspendBunIdleTimeout(ctx)).toBeUndefined()
		expect(server.timeout).toHaveBeenCalledExactlyOnceWith(raw, 0)
	})

	test('does nothing outside Bun', () => {
		expect(
			suspendBunIdleTimeout(createBunContext(undefined).ctx)
		).toBeUndefined()
		expect(
			suspendBunIdleTimeout(createBunContext({ incoming: {} }).ctx)
		).toBeUndefined()
	})
})
