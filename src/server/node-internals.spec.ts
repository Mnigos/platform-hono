import { EventEmitter } from 'node:events'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { getRequestListener } from '@hono/node-server'
import { getNestHonoRequest } from '../helpers/request'
import { HonoAdapter } from '../hono-adapter'
import { createBridgedRequestPrototype } from '../request/request-state-core'
import {
	createAbortOnClose,
	getNodeServerInternals,
	hasFetchHeaders,
} from './node-internals'

function captureRequest() {
	let captured: Request | undefined
	getRequestListener(
		request => {
			captured = request
			return new Promise<Response>(() => undefined)
		},
		{ overrideGlobalObjects: false }
	)(
		{
			headers: { host: 'localhost' },
			method: 'GET',
			url: '/',
		} as IncomingMessage,
		{ on: () => undefined } as unknown as ServerResponse
	)
	if (!captured) throw new Error('node-server did not create a request')
	return captured
}

describe('Node request abort on close', () => {
	test('probes supported node-server once without replacing global classes', () => {
		const nativeRequest = globalThis.Request
		const nativeResponse = globalThis.Response
		const internals = getNodeServerInternals()

		expect(internals).toBeDefined()
		expect(getNodeServerInternals()).toBe(internals)
		expect(globalThis.Request).toBe(nativeRequest)
		expect(globalThis.Response).toBe(nativeResponse)
	})

	test.each([
		{
			name: 'premature disconnect',
			errored: null,
			finished: false,
			reason: 'Client connection prematurely closed.',
		},
		{
			name: 'request error',
			errored: new Error('socket failed'),
			finished: false,
			reason: 'Error: socket failed',
		},
		{
			name: 'request error after the response finished',
			errored: new Error('late failure'),
			finished: true,
			reason: 'Error: late failure',
		},
		{
			name: 'normal response completion',
			errored: null,
			finished: true,
			reason: undefined,
		},
	])('preserves the signal state and reason for $name', ({
		errored,
		finished,
		reason,
	}) => {
		const internals = getNodeServerInternals()
		if (!internals) throw new Error('Supported node-server must pass its probe')
		const request = captureRequest()
		const abortListener = vi.fn()
		request.signal.addEventListener('abort', abortListener)
		const onClose = createAbortOnClose(
			internals,
			request,
			{ errored } as IncomingMessage,
			{ writableFinished: finished } as ServerResponse
		)

		onClose()
		onClose()

		expect(request.signal.aborted).toBe(reason !== undefined)
		expect(request.signal.reason).toBe(reason)
		expect(abortListener).toHaveBeenCalledTimes(reason === undefined ? 0 : 1)
	})
})

describe('hasFetchHeaders', () => {
	test('is false for node-server and bridged requests until their headers exist', () => {
		const internals = getNodeServerInternals()
		if (!internals) throw new Error('Supported node-server must pass its probe')
		const request = captureRequest()
		const bridged = Object.create(
			createBridgedRequestPrototype(internals.requestPrototype)
		) as Request

		for (const candidate of [request, bridged]) {
			expect(
				Object.prototype.isPrototypeOf.call(
					internals.requestPrototype,
					candidate
				)
			).toBe(true)
			expect(hasFetchHeaders(candidate)).toBe(false)
		}
	})

	test('is true for a native request', () => {
		expect(hasFetchHeaders(new Request('http://localhost/'))).toBe(true)
	})

	test('shows edited headers of a native Request passed to hono.fetch with Node bindings', async () => {
		const adapter = new HonoAdapter()
		adapter.get('/headers', (req, ctx) =>
			ctx.json(getNestHonoRequest(req).headers)
		)
		const request = new Request('http://localhost/headers', {
			headers: { 'x-token': 'original' },
		})
		request.headers.set('x-token', 'edited')
		request.headers.set('x-added', 'yes')

		const response = await adapter.hono.fetch(request, {
			incoming: {
				headers: { 'x-token': 'original' },
				httpVersionMajor: 1,
				rawHeaders: ['X-Token', 'original'],
				socket: new EventEmitter(),
			},
			outgoing: new EventEmitter(),
		})

		expect(response.status).toBe(200)
		await expect(response.json()).resolves.toEqual({
			'x-added': 'yes',
			'x-token': 'edited',
		})
	})
})
