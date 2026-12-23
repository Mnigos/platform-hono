import { EventEmitter } from 'node:events'
import { PassThrough, Readable } from 'node:stream'
import { StreamableFile } from '@nestjs/common'
import { Hono } from 'hono'
import { getRequestState } from '../request/request-state'
import {
	createResponse,
	finalizeResponse,
	getFinalizedResponse,
} from './response'

async function getContext(environment: object = {}) {
	const app = new Hono()
	let capturedContext: Parameters<typeof createResponse>[0] | undefined

	app.get('/', ctx => {
		capturedContext = ctx
		return ctx.text('ok')
	})

	await app.request('/', undefined, environment)

	if (!capturedContext) throw new Error('Context was not captured')
	return capturedContext
}

function delay(ms: number) {
	return new Promise(resolve => setTimeout(resolve, ms))
}

async function disconnectResponseStream(body: unknown) {
	const socket = new EventEmitter()
	const ctx = await getContext({ incoming: { socket } })
	const response = await createResponse(ctx, body)
	const reader = response.body?.getReader()

	if (!reader) throw new Error('Expected a response body reader')
	const pendingRead = reader.read()
	socket.emit('close')
	await expect(pendingRead).resolves.toMatchObject({ done: true })
}

describe('response helpers', () => {
	test('creates JSON responses for object bodies', async () => {
		const ctx = await getContext()

		const response = await createResponse(ctx, { ok: true })

		expect(response.headers.get('content-type')).toContain('application/json')
		await expect(response.json()).resolves.toEqual({ ok: true })
	})

	test('creates binary responses for buffer bodies', async () => {
		const ctx = await getContext()

		const response = await createResponse(ctx, Buffer.from('abc'))

		expect(response.headers.get('content-type')).toBe(
			'application/octet-stream'
		)
		await expect(response.text()).resolves.toBe('abc')
	})

	test('creates streamable file responses with file headers', async () => {
		const ctx = await getContext()
		const file = new StreamableFile(Readable.from(['abc']), {
			disposition: 'attachment; filename="file.txt"',
			length: 3,
			type: 'text/plain',
		})

		const response = await createResponse(ctx, file)

		expect(response.headers.get('content-type')).toBe('text/plain')
		expect(response.headers.get('content-disposition')).toBe(
			'attachment; filename="file.txt"'
		)
		expect(response.headers.get('content-length')).toBe('3')
		await expect(response.text()).resolves.toBe('abc')
	})

	test('creates direct Node readable stream responses', async () => {
		const ctx = await getContext()

		const response = await createResponse(ctx, Readable.from(['node stream']))

		expect(response.headers.get('content-type')).toBe(
			'application/octet-stream'
		)
		await expect(response.text()).resolves.toBe('node stream')
	})

	test('preserves explicit content types for direct streams', async () => {
		const ctx = await getContext()
		ctx.res.headers.set('Content-Type', 'text/plain; charset=utf-8')

		const response = await createResponse(ctx, Readable.from(['node stream']))

		expect(response.headers.get('content-type')).toBe(
			'text/plain; charset=utf-8'
		)
		await expect(response.text()).resolves.toBe('node stream')
	})

	test('creates direct Web readable stream responses', async () => {
		const ctx = await getContext()
		const stream = new ReadableStream({
			start(controller) {
				controller.enqueue(new TextEncoder().encode('web stream'))
				controller.close()
			},
		})

		const response = await createResponse(ctx, stream)

		expect(response.headers.get('content-type')).toBe(
			'application/octet-stream'
		)
		await expect(response.text()).resolves.toBe('web stream')
	})

	test('streams streamable file chunks as they become available', async () => {
		const ctx = await getContext()
		const stream = new PassThrough()
		const file = new StreamableFile(stream, {
			type: 'text/plain',
		})

		const response = await createResponse(ctx, file)
		const reader = response.body?.getReader()

		if (!reader) throw new Error('Expected a response body reader')

		stream.write('first')
		const firstChunk = await reader.read()
		expect(firstChunk.done).toBe(false)
		expect(new TextDecoder().decode(firstChunk.value)).toBe('first')

		const secondRead = reader.read()
		await expect(
			Promise.race([
				secondRead.then(() => 'resolved'),
				delay(10).then(() => 'pending'),
			])
		).resolves.toBe('pending')

		stream.end('second')
		const secondChunk = await secondRead
		expect(secondChunk.done).toBe(false)
		expect(new TextDecoder().decode(secondChunk.value)).toBe('second')
		await expect(reader.read()).resolves.toMatchObject({ done: true })
	})

	test('rejects unsupported streamable file chunk shapes', async () => {
		const ctx = await getContext()
		const file = new StreamableFile(
			Readable.from([{ unexpected: true }], { objectMode: true })
		)

		const response = await createResponse(ctx, file)

		await expect(response.text()).rejects.toThrow(
			'Unsupported response stream chunk type: object, constructor: Object'
		)
	})

	test('runs StreamableFile error handlers and loggers', async () => {
		const ctx = await getContext()
		const streamError = new Error('stream failed')
		const errorHandlerSpy = vi.fn()
		const errorLoggerSpy = vi.fn()
		const file = new StreamableFile(
			new Readable({
				read() {
					this.destroy(streamError)
				},
			})
		)
			.setErrorHandler(errorHandlerSpy)
			.setErrorLogger(errorLoggerSpy)

		const response = await createResponse(ctx, file)

		await expect(response.text()).rejects.toThrow('stream failed')
		expect(errorHandlerSpy).toHaveBeenCalledWith(
			streamError,
			expect.objectContaining({
				destroyed: false,
				headersSent: false,
				statusCode: 200,
			})
		)
		expect(errorLoggerSpy).toHaveBeenCalledWith(streamError)
	})

	test('preserves prebuilt responses', async () => {
		const ctx = await getContext()
		const response = new Response('created', {
			headers: { 'x-result': 'ok' },
			status: 201,
		})

		const createdResponse = await createResponse(ctx, response)

		expect(createdResponse.status).toBe(201)
		expect(createdResponse.headers.get('x-result')).toBe('ok')
		await expect(createdResponse.text()).resolves.toBe('created')
	})

	test('serializes objects for structured JSON content types', async () => {
		const ctx = await getContext()
		ctx.res.headers.set('Content-Type', 'application/problem+json')

		const response = await createResponse(ctx, { title: 'Bad request' })

		expect(response.headers.get('content-type')).toBe(
			'application/problem+json'
		)
		await expect(response.json()).resolves.toEqual({ title: 'Bad request' })
	})

	test('preserves existing non-empty context response for empty bodies', async () => {
		const ctx = await getContext()
		ctx.res = new Response('already done', { status: 202 })

		const response = await createResponse(ctx)

		expect(response.status).toBe(202)
		await expect(response.text()).resolves.toBe('already done')
	})

	test('creates empty responses for undefined bodies', async () => {
		const ctx = await getContext()

		const response = await createResponse(ctx)

		expect(response.body).toBeNull()
	})

	test('finalizes responses idempotently', async () => {
		const ctx = await getContext()
		const response = new Response('ok', {
			headers: { 'x-finalized': 'yes' },
			status: 201,
		})

		const finalized = finalizeResponse(ctx, response)

		expect(finalized).toBe(ctx.res)
		expect(finalizeResponse(ctx, response)).toBe(finalized)
		expect(ctx.res.status).toBe(201)
		expect(ctx.res.headers.get('x-finalized')).toBe('yes')
		await expect(finalized.text()).resolves.toBe('ok')
	})

	test('returns the stored finalized response without reading context response again', async () => {
		const ctx = await getContext()
		const response = getFinalizedResponse(ctx, { ok: true })
		const resSpy = vi.spyOn(ctx, 'res', 'get')

		try {
			expect(getFinalizedResponse(ctx)).toBe(response)
			expect(resSpy).not.toHaveBeenCalled()
			await expect(response.json()).resolves.toEqual({ ok: true })
		} finally {
			resSpy.mockRestore()
		}
	})

	test('rebuilds a stored response after context finalization is cleared', async () => {
		const ctx = await getContext()
		const stored = getFinalizedResponse(
			ctx,
			new Response('retained body', { status: 202 })
		)
		ctx.res = undefined
		ctx.finalized = false
		ctx.header('x-rebuilt', 'yes')

		const response = getFinalizedResponse(ctx)

		expect(response).not.toBe(stored)
		expect(response).toBe(ctx.res)
		expect(ctx.finalized).toBe(true)
		expect(response.status).toBe(202)
		expect(response.headers.get('x-rebuilt')).toBe('yes')
		await expect(response.text()).resolves.toBe('retained body')
	})

	test.each([
		false,
		true,
	])('isolates direct JSON response mutations from later shared header defaults, Node bindings=%s', async withNodeBindings => {
		const app = new Hono()
		app.get('/', ctx => {
			getRequestState(ctx, {})
			return getFinalizedResponse(ctx, { ok: true })
		})
		const environment = withNodeBindings
			? { incoming: { socket: new EventEmitter() } }
			: {}
		const first = await app.request('/', undefined, environment)
		first.headers.set('content-type', 'text/custom')
		first.headers.set('content-length', '999')
		first.headers.set('x-first', 'changed')

		const second = await app.request('/', undefined, environment)

		expect(second.headers).not.toBe(first.headers)
		expect(Object.fromEntries(second.headers)).toEqual({
			'content-type': 'application/json',
		})
		await expect(second.json()).resolves.toEqual({ ok: true })
	})

	test('propagates cancellation through finalized response streams', async () => {
		const app = new Hono()
		const cancelSpy = vi.fn()

		app.get('/', ctx =>
			getFinalizedResponse(
				ctx,
				new ReadableStream({
					cancel: cancelSpy,
					start(controller) {
						controller.enqueue(new TextEncoder().encode('chunk'))
					},
				})
			)
		)

		const response = await app.request('/')
		const reader = response.body?.getReader()

		if (!reader) throw new Error('Expected a response body reader')
		await reader.read()
		const cancellation = reader.cancel('done')

		await expect(
			Promise.race([
				cancellation.then(() => 'cancelled'),
				delay(25).then(() => 'pending'),
			])
		).resolves.toBe('cancelled')
		expect(cancelSpy).toHaveBeenCalledWith('done')
	})

	test('cancels Web response streams when the client disconnects', async () => {
		const cancelSpy = vi.fn()

		await disconnectResponseStream(new ReadableStream({ cancel: cancelSpy }))
		expect(cancelSpy).toHaveBeenCalledOnce()
	})

	test('cancels prebuilt Response streams when the client disconnects', async () => {
		const cancelSpy = vi.fn()

		await disconnectResponseStream(
			new Response(new ReadableStream({ cancel: cancelSpy }))
		)

		expect(cancelSpy).toHaveBeenCalledOnce()
	})

	test('reports Node stream errors emitted before the first read to the consumer', async () => {
		const readable = new Readable({
			read() {
				return
			},
		})
		const response = createResponse(await getContext(), readable)

		expect(() =>
			readable.emit('error', new Error('startup failed'))
		).not.toThrow()
		await expect(response.text()).rejects.toThrow('startup failed')
	})

	test('reports a failing Node stream construct() to the consumer', async () => {
		const readable = new Readable({
			construct(callback) {
				callback(new Error('construct failed'))
			},
			read() {
				return
			},
		})
		const response = createResponse(await getContext(), readable)
		await delay(10)

		await expect(response.text()).rejects.toThrow('construct failed')
	})

	test('ends the web stream with an error when a Node stream closes early', async () => {
		const readable = new PassThrough()
		const response = createResponse(await getContext(), readable)
		readable.write('partial')
		readable.destroy()

		await expect(response.text()).rejects.toThrow('Premature close')
	})

	test('destroys Node response streams when the client disconnects', async () => {
		const stream = new PassThrough()

		await disconnectResponseStream(stream)
		expect(stream.destroyed).toBe(true)
	})

	test('builds and finalizes responses in one step', async () => {
		const ctx = await getContext()

		const response = await getFinalizedResponse(ctx, 'hello')

		expect(ctx.res.status).toBe(response.status)
		await expect(response.text()).resolves.toBe('hello')
	})
	test('cancels an unread stream reply that a later reply replaced', async () => {
		const socket = new EventEmitter()
		const cancel = vi.fn()
		const ctx = await getContext({ incoming: { socket } })
		const before = socket.listenerCount('close')

		getFinalizedResponse(ctx, new ReadableStream({ cancel }))
		expect(socket.listenerCount('close')).toBe(before + 1)
		const replaced = getFinalizedResponse(ctx, 'replaced')
		await delay(0)

		expect(cancel).toHaveBeenCalledOnce()
		expect(socket.listenerCount('close')).toBe(before)
		await expect(replaced.text()).resolves.toBe('replaced')
	})

	test('keeps the stream of a reply that is finalized again', async () => {
		const cancel = vi.fn()
		const ctx = await getContext()

		const response = getFinalizedResponse(ctx, new ReadableStream({ cancel }))
		finalizeResponse(ctx, response)

		expect(cancel).not.toHaveBeenCalled()
	})
})
