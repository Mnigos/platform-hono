import { mkdir, writeFile } from 'node:fs/promises'
import { Agent, request, type Server } from 'node:http'
import { Server as HttpsServer, get as httpsGet } from 'node:https'
import type { Socket } from 'node:net'
import { join } from 'node:path'
import { RouterResponseController } from '@nestjs/core/router/router-response-controller'
import { HonoAdapter } from '../../src'
import {
	getActiveSseSubscriptions,
	getRequestCloseCalls,
	startApp,
} from './fixtures/minimal-nest-app'
import { createSelfSignedCertificate } from './fixtures/self-signed-certificate'

const isBunRuntime = 'Bun' in globalThis

/**
 * NestJS 12.6 streams a returned Node.js stream through its router and infers
 * the content type from the first chunk, `text/plain` for a string. Earlier
 * versions pass the stream to the adapter, which sends `application/octet-stream`.
 */
const directStringStreamContentType =
	typeof (RouterResponseController.prototype as { stream?: unknown }).stream ===
	'function'
		? 'text/plain; charset=utf-8'
		: 'application/octet-stream'

function delay(ms: number) {
	return new Promise(resolve => setTimeout(resolve, ms))
}

function getWithHost(url: string, host: string) {
	return new Promise<{ body: string; statusCode?: number }>(
		(resolve, reject) => {
			const clientRequest = request(url, { headers: { host } }, response => {
				const chunks: Buffer[] = []
				response.on('data', chunk => chunks.push(Buffer.from(chunk)))
				response.on('error', reject)
				response.on('end', () => {
					resolve({
						body: Buffer.concat(chunks).toString('utf8'),
						statusCode: response.statusCode,
					})
				})
			})
			clientRequest.on('error', reject)
			clientRequest.end()
		}
	)
}

function abortAfterFirstChunk(url: string) {
	return new Promise<void>((resolve, reject) => {
		const clientRequest = request(url, response => {
			response.on('error', reject)
			response.once('end', () =>
				reject(
					new Error(`Response ended without data (${response.statusCode})`)
				)
			)
			response.once('data', () => {
				response.destroy()
				clientRequest.destroy()
				resolve()
			})
		})
		clientRequest.on('error', reject)
		clientRequest.end()
	})
}

function getOverTls(url: string) {
	return new Promise<string>((resolve, reject) => {
		const clientRequest = httpsGet(
			url,
			{ rejectUnauthorized: false },
			response => {
				const chunks: Buffer[] = []
				response.on('data', chunk => chunks.push(Buffer.from(chunk)))
				response.on('error', reject)
				response.on('end', () =>
					resolve(Buffer.concat(chunks).toString('utf8'))
				)
			}
		)
		clientRequest.on('error', reject)
	})
}

function getWithAgent(url: string, agent: Agent) {
	return new Promise<number | undefined>((resolve, reject) => {
		const clientRequest = request(url, { agent }, response => {
			response.resume()
			response.on('error', reject)
			response.on('end', () => resolve(response.statusCode))
		})
		clientRequest.on('error', reject)
		clientRequest.end()
	})
}

function getWithChunkedBody(url: string, chunks: string[]) {
	return new Promise<number | undefined>((resolve, reject) => {
		const clientRequest = request(
			url,
			{ headers: { 'transfer-encoding': 'chunked' }, method: 'GET' },
			response => {
				response.resume()
				response.on('error', reject)
				response.on('end', () => resolve(response.statusCode))
			}
		)
		clientRequest.on('error', reject)
		for (const chunk of chunks) clientRequest.write(chunk)
		clientRequest.end()
	})
}

async function postWithoutEnd(
	url: string,
	headers: Record<string, string>,
	chunk: string
) {
	const abortController = new AbortController()
	const body = new ReadableStream({
		start(controller) {
			controller.enqueue(new TextEncoder().encode(chunk))
		},
	})
	try {
		const response = await fetch(url, {
			body,
			duplex: 'half',
			headers,
			method: 'POST',
			signal: abortController.signal,
		} as RequestInit & { duplex: 'half' })
		await response.body?.cancel()
		return response.status
	} finally {
		abortController.abort()
	}
}

function createMultipartForm(fileContents: string[], fieldCount = 1) {
	const formData = new FormData()
	for (let index = 0; index < fieldCount; index += 1)
		formData.append(`field${index}`, 'value')
	for (const [index, content] of fileContents.entries())
		formData.append('upload', new Blob([content]), `file-${index}.txt`)
	return formData
}

describe('minimal Nest integration', () => {
	test('boots a Nest app and serves controller params, query strings, headers, and metadata over HTTP', async () => {
		const app = await startApp()

		try {
			const response = await fetch(`${app.baseUrl}/hello/42?q=search`, {
				headers: { 'x-test': 'from-client' },
			})

			expect(response.status).toBe(200)
			await expect(response.json()).resolves.toEqual({
				baseUrl: '/hello/42',
				header: 'from-client',
				id: '42',
				query: 'search',
			})
		} finally {
			await app.close()
		}
	})

	test('supports host-scoped controllers and optional Nest routes', async () => {
		const app = await startApp()

		try {
			const hostResponse = await getWithHost(
				`${app.baseUrl}/hosted`,
				'example.test'
			)
			expect(hostResponse.statusCode).toBe(200)
			expect(JSON.parse(hostResponse.body)).toEqual({ hosted: true })

			await expect(
				(await fetch(`${app.baseUrl}/optional`)).json()
			).resolves.toEqual({ id: null })
			await expect(
				(await fetch(`${app.baseUrl}/optional/42`)).json()
			).resolves.toEqual({ id: '42' })
		} finally {
			await app.close()
		}
	})

	test('parses JSON request bodies and exposes raw bodies when Nest rawBody is enabled', async () => {
		const app = await startApp(new HonoAdapter())

		try {
			const response = await fetch(`${app.baseUrl}/echo`, {
				body: JSON.stringify({ ok: true }),
				headers: { 'content-type': 'application/json' },
				method: 'POST',
			})

			expect(response.status).toBe(201)
			await expect(response.json()).resolves.toEqual({
				body: { ok: true },
			})
		} finally {
			await app.close()
		}

		const rawBodyApp = await startApp(new HonoAdapter(), { rawBody: true })

		try {
			const response = await fetch(`${rawBodyApp.baseUrl}/echo`, {
				body: JSON.stringify({ raw: true }),
				headers: { 'content-type': 'application/json' },
				method: 'POST',
			})

			expect(response.status).toBe(201)
			await expect(response.json()).resolves.toEqual({
				body: { raw: true },
				rawBody: JSON.stringify({ raw: true }),
			})
		} finally {
			await rawBodyApp.close()
		}
	})

	test('supports Nest useBodyParser after disabling default parsers', async () => {
		const app = await startApp(
			new HonoAdapter(),
			{ bodyParser: false },
			nestApp => {
				nestApp.useBodyParser('json', { limit: '10kb' })
			}
		)

		try {
			const response = await fetch(`${app.baseUrl}/echo`, {
				body: JSON.stringify({ custom: true }),
				headers: { 'content-type': 'application/json' },
				method: 'POST',
			})

			expect(response.status).toBe(201)
			await expect(response.json()).resolves.toEqual({
				body: { custom: true },
			})
		} finally {
			await app.close()
		}
	})

	test('keeps default parsers when a custom parser is registered before Nest boots', async () => {
		const adapter = new HonoAdapter()
		adapter.useBodyParser('text', false)
		const app = await startApp(adapter)

		try {
			const jsonResponse = await fetch(`${app.baseUrl}/echo`, {
				body: JSON.stringify({ ok: true }),
				headers: { 'content-type': 'application/json' },
				method: 'POST',
			})
			expect(jsonResponse.status).toBe(201)
			await expect(jsonResponse.json()).resolves.toEqual({ body: { ok: true } })

			const formResponse = await fetch(`${app.baseUrl}/echo`, {
				body: new URLSearchParams({ name: 'rigtch' }),
				method: 'POST',
			})
			expect(formResponse.status).toBe(201)
			await expect(formResponse.json()).resolves.toEqual({
				body: { name: 'rigtch' },
			})
		} finally {
			await app.close()
		}
	})

	test('keeps request.body available for guards while preserving the raw request body', async () => {
		const app = await startApp(new HonoAdapter())

		try {
			const response = await fetch(`${app.baseUrl}/compatibility`, {
				body: JSON.stringify({ ok: true }),
				headers: { 'content-type': 'application/json' },
				method: 'POST',
			})

			expect(response.status).toBe(201)
			await expect(response.json()).resolves.toEqual({
				body: { ok: true },
				guardBody: { ok: true },
				rawBody: { ok: true },
			})
		} finally {
			await app.close()
		}
	})

	test('serves PUT, PATCH, DELETE, HEAD, and OPTIONS routes over HTTP', async () => {
		const app = await startApp()

		try {
			const putResponse = await fetch(`${app.baseUrl}/echo`, {
				body: JSON.stringify({ put: true }),
				headers: { 'content-type': 'application/json' },
				method: 'PUT',
			})
			expect(putResponse.status).toBe(200)
			await expect(putResponse.json()).resolves.toEqual({
				body: { put: true },
				method: 'PUT',
			})

			const patchResponse = await fetch(`${app.baseUrl}/echo`, {
				body: JSON.stringify({ patch: true }),
				headers: { 'content-type': 'application/json' },
				method: 'PATCH',
			})
			expect(patchResponse.status).toBe(200)
			await expect(patchResponse.json()).resolves.toEqual({
				body: { patch: true },
				method: 'PATCH',
			})

			const deleteResponse = await fetch(`${app.baseUrl}/resource/abc`, {
				method: 'DELETE',
			})
			expect(deleteResponse.status).toBe(200)
			await expect(deleteResponse.json()).resolves.toEqual({ deleted: 'abc' })

			const optionsResponse = await fetch(`${app.baseUrl}/resource`, {
				method: 'OPTIONS',
			})
			expect(optionsResponse.status).toBe(204)

			const headResponse = await fetch(`${app.baseUrl}/resource/head`, {
				method: 'HEAD',
			})
			expect(headResponse.status).toBe(200)
			expect(headResponse.headers.get('x-head-handler')).toBe('yes')
		} finally {
			await app.close()
		}
	})

	test('parses text, form, and multipart bodies over HTTP', async () => {
		const app = await startApp()

		try {
			const textResponse = await fetch(`${app.baseUrl}/echo`, {
				body: 'hello',
				headers: { 'content-type': 'text/plain' },
				method: 'POST',
			})
			expect(textResponse.status).toBe(201)
			await expect(textResponse.json()).resolves.toEqual({ body: 'hello' })

			const formResponse = await fetch(`${app.baseUrl}/echo`, {
				body: new URLSearchParams({ name: 'Ada' }),
				headers: { 'content-type': 'application/x-www-form-urlencoded' },
				method: 'POST',
			})
			expect(formResponse.status).toBe(201)
			await expect(formResponse.json()).resolves.toEqual({
				body: { name: 'Ada' },
			})

			const formData = new FormData()
			formData.append('name', 'Ada')
			formData.append('file', new Blob(['abc']), 'avatar.txt')

			const multipartResponse = await fetch(`${app.baseUrl}/echo`, {
				body: formData,
				method: 'POST',
			})
			expect(multipartResponse.status).toBe(201)
			await expect(multipartResponse.json()).resolves.toMatchObject({
				body: { name: 'Ada' },
			})
		} finally {
			await app.close()
		}
	})

	test('parses structured JSON request and response media types', async () => {
		const app = await startApp()

		try {
			const requestResponse = await fetch(`${app.baseUrl}/echo`, {
				body: JSON.stringify({ structured: true }),
				headers: { 'content-type': 'application/problem+json' },
				method: 'POST',
			})
			expect(requestResponse.status).toBe(201)
			await expect(requestResponse.json()).resolves.toEqual({
				body: { structured: true },
			})

			const response = await fetch(`${app.baseUrl}/returns/problem`)
			expect(response.headers.get('content-type')).toContain(
				'application/problem+json'
			)
			await expect(response.json()).resolves.toEqual({ detail: 'problem' })
		} finally {
			await app.close()
		}
	})

	test('returns bad request responses for malformed JSON and form bodies over HTTP', async () => {
		const app = await startApp()

		try {
			const jsonResponse = await fetch(`${app.baseUrl}/echo`, {
				body: '{',
				headers: { 'content-type': 'application/json' },
				method: 'POST',
			})
			expect(jsonResponse.status).toBe(400)
			await expect(jsonResponse.json()).resolves.toMatchObject({
				message: 'Malformed JSON body',
				statusCode: 400,
			})

			const formResponse = await fetch(`${app.baseUrl}/echo`, {
				body: 'bad-form',
				headers: { 'content-type': 'multipart/form-data; boundary=missing' },
				method: 'POST',
			})
			expect(formResponse.status).toBe(400)
			await expect(formResponse.json()).resolves.toMatchObject({
				message: 'Malformed request body',
				statusCode: 400,
			})
		} finally {
			await app.close()
		}
	})

	test('skips parser routes without applying sibling prefix matches', async () => {
		const app = await startApp(
			new HonoAdapter({ skipBodyParserFor: ['/auth/session'] })
		)

		try {
			const response = await fetch(`${app.baseUrl}/auth/session`, {
				body: JSON.stringify({ shouldStayRaw: true }),
				headers: { 'content-type': 'application/json' },
				method: 'POST',
			})

			expect(response.status).toBe(201)
			await expect(response.json()).resolves.toEqual({ bodyWasParsed: false })

			const siblingResponse = await fetch(`${app.baseUrl}/auth-sibling`, {
				body: JSON.stringify({ parsed: true }),
				headers: { 'content-type': 'application/json' },
				method: 'POST',
			})
			expect(siblingResponse.status).toBe(201)
			await expect(siblingResponse.json()).resolves.toEqual({
				body: { parsed: true },
			})
		} finally {
			await app.close()
		}
	})

	test('enforces route limits when parsing is skipped', async () => {
		const app = await startApp(
			new HonoAdapter({
				requestSizeLimits: [{ maxBytes: 3, path: '/raw-upload' }],
				skipBodyParserFor: ['/raw-upload'],
			})
		)

		try {
			const response = await fetch(`${app.baseUrl}/raw-upload`, {
				body: 'hello',
				headers: { 'content-type': 'application/octet-stream' },
				method: 'POST',
			})
			expect(response.status).toBe(413)
		} finally {
			await app.close()
		}
	})

	test.skipIf(isBunRuntime)(
		'rejects chunked GET bodies that exceed the global limit',
		async () => {
			const app = await startApp(new HonoAdapter({ bodyLimit: 3 }))

			try {
				await expect(
					getWithChunkedBody(`${app.baseUrl}/hello/42`, ['h', 'i'])
				).resolves.toBe(200)
				await expect(
					getWithChunkedBody(`${app.baseUrl}/hello/42`, ['he', 'll', 'o'])
				).rejects.toMatchObject({ code: 'ECONNRESET' })
			} finally {
				await app.close()
			}
		}
	)

	test('enforces multipart part limits over HTTP', async () => {
		const app = await startApp(
			new HonoAdapter({
				bodyLimit: 2048,
				multipartLimits: { fields: 2, fileSize: 8, files: 2 },
			})
		)
		const postForm = async (formData: FormData) =>
			(await fetch(`${app.baseUrl}/echo`, { body: formData, method: 'POST' }))
				.status

		try {
			expect(await postForm(createMultipartForm(['12345678', 'abc'], 2))).toBe(
				201
			)
			expect(await postForm(createMultipartForm(['123456789']))).toBe(413)
			expect(await postForm(createMultipartForm(['a', 'b', 'c']))).toBe(400)
			expect(await postForm(createMultipartForm([], 3))).toBe(400)

			const oversizedForm = new FormData()
			oversizedForm.append('field', 'x'.repeat(4096))
			expect(await postForm(oversizedForm)).toBe(413)

			expect(
				await postWithoutEnd(
					`${app.baseUrl}/echo`,
					{ 'content-type': 'multipart/form-data; boundary=edge' },
					`--edge\r\nContent-Disposition: form-data; name="f"; filename="a"\r\n\r\n${'x'.repeat(64)}`
				)
			).toBe(413)
		} finally {
			await app.close()
		}
	})

	test('awaits Nest middleware and honors route exclusions', async () => {
		const app = await startApp()

		try {
			await expect(
				(await fetch(`${app.baseUrl}/middleware/included`)).json()
			).resolves.toEqual({ middlewareRan: true })
			await expect(
				(await fetch(`${app.baseUrl}/middleware/excluded`)).json()
			).resolves.toEqual({ middlewareRan: false })
		} finally {
			await app.close()
		}
	})

	test('returns Nest exception and custom exception filter responses over HTTP', async () => {
		const app = await startApp()

		try {
			const response = await fetch(`${app.baseUrl}/fail`)

			expect(response.status).toBe(400)
			await expect(response.json()).resolves.toMatchObject({
				error: 'Bad Request',
				message: 'Nope',
				statusCode: 400,
			})

			const filteredResponse = await fetch(`${app.baseUrl}/filtered-fail`)
			expect(filteredResponse.status).toBe(422)
			await expect(filteredResponse.json()).resolves.toEqual({
				filtered: true,
				message: 'Filtered nope',
			})
		} finally {
			await app.close()
		}
	})

	test('handles redirects, cookies, and not found responses over HTTP', async () => {
		const app = await startApp()

		try {
			const redirectResponse = await fetch(`${app.baseUrl}/redirect`, {
				redirect: 'manual',
			})
			expect(redirectResponse.status).toBe(302)
			expect(redirectResponse.headers.get('location')).toBe(
				'/hello/redirected?q=yes'
			)

			const headersResponse = await fetch(`${app.baseUrl}/headers`)
			expect(headersResponse.status).toBe(200)
			expect(headersResponse.headers.get('set-cookie')).toContain('session=abc')

			const notFoundResponse = await fetch(`${app.baseUrl}/missing`)
			expect(notFoundResponse.status).toBe(404)
			await expect(notFoundResponse.json()).resolves.toEqual({
				error: 'Not Found',
				message: 'Cannot GET /missing',
				statusCode: 404,
			})
		} finally {
			await app.close()
		}
	})

	test('returns supported plain Nest controller values over HTTP', async () => {
		const app = await startApp()

		try {
			const arrayResponse = await fetch(`${app.baseUrl}/returns/array`)
			expect(arrayResponse.status).toBe(200)
			await expect(arrayResponse.json()).resolves.toEqual(['one', 'two'])

			await expect(
				(await fetch(`${app.baseUrl}/returns/string`)).text()
			).resolves.toBe('plain string')

			await expect(
				(await fetch(`${app.baseUrl}/returns/number`)).text()
			).resolves.toBe('42')

			await expect(
				(await fetch(`${app.baseUrl}/returns/boolean`)).text()
			).resolves.toBe('true')

			const bufferResponse = await fetch(`${app.baseUrl}/returns/buffer`)
			expect(bufferResponse.headers.get('content-type')).toBe(
				'application/octet-stream'
			)
			await expect(bufferResponse.text()).resolves.toBe('direct buffer')

			const fetchResponse = await fetch(`${app.baseUrl}/returns/response`)
			expect(fetchResponse.status).toBe(202)
			expect(fetchResponse.headers.get('x-fetch-response')).toBe('yes')
			await expect(fetchResponse.text()).resolves.toBe('fetch response')

			await expect(
				(await fetch(`${app.baseUrl}/returns/promise`)).json()
			).resolves.toEqual({ resolved: true })

			await expect(
				(await fetch(`${app.baseUrl}/returns/observable`)).json()
			).resolves.toEqual({ resolved: 'observable' })
		} finally {
			await app.close()
		}
	})

	test('streams Nest StreamableFile responses over HTTP', async () => {
		const app = await startApp()

		try {
			const bufferResponse = await fetch(`${app.baseUrl}/download/buffer`)
			expect(bufferResponse.status).toBe(200)
			expect(bufferResponse.headers.get('content-type')).toBe('text/plain')
			expect(bufferResponse.headers.get('content-disposition')).toBe(
				'attachment; filename="buffer.txt"'
			)
			expect(bufferResponse.headers.get('content-length')).toBe('11')
			await expect(bufferResponse.text()).resolves.toBe('buffer file')

			const streamResponse = await fetch(`${app.baseUrl}/download/stream`)
			expect(streamResponse.status).toBe(200)
			expect(streamResponse.headers.get('content-type')).toBe('text/plain')
			expect(streamResponse.headers.get('content-disposition')).toBe(
				'attachment; filename="stream.txt"'
			)
			expect(streamResponse.headers.get('content-length')).toBe('13')
			await expect(streamResponse.text()).resolves.toBe('streamed file')

			const chunkedResponse = await fetch(`${app.baseUrl}/download/chunked`)
			expect(chunkedResponse.status).toBe(200)
			expect(chunkedResponse.headers.get('content-type')).toBe('text/plain')
			expect(chunkedResponse.headers.get('content-disposition')).toBe(
				'attachment; filename="chunked.txt"'
			)

			const reader = chunkedResponse.body?.getReader()
			if (!reader) throw new Error('Expected a chunked response body reader')

			const firstChunk = await reader.read()
			expect(firstChunk.done).toBe(false)
			expect(new TextDecoder().decode(firstChunk.value)).toBe('chunk-one\n')

			const secondRead = reader.read()
			await expect(
				Promise.race([
					secondRead.then(() => 'resolved'),
					delay(25).then(() => 'pending'),
				])
			).resolves.toBe('pending')

			const secondChunk = await secondRead
			expect(secondChunk.done).toBe(false)
			expect(new TextDecoder().decode(secondChunk.value)).toBe('chunk-two\n')
			await expect(reader.read()).resolves.toMatchObject({ done: true })

			const directNodeResponse = await fetch(
				`${app.baseUrl}/download/direct-node-stream`
			)
			expect(directNodeResponse.status).toBe(200)
			expect(directNodeResponse.headers.get('content-type')).toBe(
				directStringStreamContentType
			)
			await expect(directNodeResponse.text()).resolves.toBe(
				'direct node stream'
			)

			const directWebResponse = await fetch(
				`${app.baseUrl}/download/direct-web-stream`
			)
			expect(directWebResponse.status).toBe(200)
			expect(directWebResponse.headers.get('content-type')).toBe(
				'application/octet-stream'
			)
			await expect(directWebResponse.text()).resolves.toBe('direct web stream')
		} finally {
			await app.close()
		}
	})

	test('serves Nest server-sent event streams over HTTP', async () => {
		const app = await startApp()

		try {
			const response = await fetch(`${app.baseUrl}/events`)

			expect(response.status).toBe(200)
			expect(response.headers.get('content-type')).toContain(
				'text/event-stream'
			)
			expect(response.headers.get('cache-control')).toContain('no-cache')
			expect(response.headers.get('x-sse-test')).toBe('yes')
			const body = await response.text()
			expect(body).toContain('event: message')
			expect(body).toContain('data: {"hello":"one"}')
			expect(body).toContain('id: custom')
			expect(body).toContain('data: two')
		} finally {
			await app.close()
		}
	})

	test('tears down Nest SSE subscriptions after client cancellation', async () => {
		const app = await startApp()

		try {
			await abortAfterFirstChunk(`${app.baseUrl}/events/infinite`)
			await delay(30)
			expect(getActiveSseSubscriptions()).toBe(0)
		} finally {
			await app.close()
		}
	})

	test.skipIf(isBunRuntime)(
		'releases request close listeners on keep-alive sockets after each response',
		async () => {
			const app = await startApp()
			const agent = new Agent({ keepAlive: true, maxSockets: 1 })
			const sockets: Socket[] = []
			;(app.adapter.getHttpServer() as Server).on('connection', socket => {
				sockets.push(socket)
			})
			const initialCloseCalls = getRequestCloseCalls()

			try {
				await expect(
					getWithAgent(`${app.baseUrl}/request-close`, agent)
				).resolves.toBe(200)
				const [socket] = sockets
				if (!socket) throw new Error('Expected a server socket')
				const closeListenerCount = socket.listenerCount('close')

				for (let index = 0; index < 11; index += 1) {
					await expect(
						getWithAgent(`${app.baseUrl}/request-close`, agent)
					).resolves.toBe(200)
				}
				await delay(10)

				expect(sockets).toHaveLength(1)
				expect(socket.listenerCount('close')).toBeLessThanOrEqual(
					closeListenerCount
				)
				expect(getRequestCloseCalls() - initialCloseCalls).toBe(12)
			} finally {
				agent.destroy()
				await app.close()
			}
		}
	)

	test('tears down GET SSE streams used for HEAD fallback', async () => {
		const app = await startApp()

		try {
			const response = await fetch(`${app.baseUrl}/events/infinite`, {
				method: 'HEAD',
			})
			expect(response.status).toBe(200)
			await delay(30)
			expect(getActiveSseSubscriptions()).toBe(0)
		} finally {
			await app.close()
		}
	})

	test('serves CORS preflight and static assets over HTTP', async () => {
		const staticRoot = join(process.cwd(), '.cache', 'integration-static')
		await mkdir(staticRoot, { recursive: true })
		await writeFile(join(staticRoot, 'asset.txt'), 'asset-body')

		const app = await startApp(new HonoAdapter(), {}, nestApp => {
			nestApp.enableCors({
				allowedHeaders: ['content-type'],
				methods: ['POST'],
				origin: 'https://example.test',
			})
			nestApp.useStaticAssets(staticRoot, { prefix: '/assets' })
		})

		try {
			const corsResponse = await fetch(`${app.baseUrl}/echo`, {
				headers: {
					'access-control-request-method': 'POST',
					origin: 'https://example.test',
				},
				method: 'OPTIONS',
			})
			expect(corsResponse.status).toBe(204)
			expect(corsResponse.headers.get('access-control-allow-origin')).toBe(
				'https://example.test'
			)
			expect(corsResponse.headers.get('access-control-allow-methods')).toBe(
				'POST'
			)
			expect(corsResponse.headers.get('access-control-allow-headers')).toBe(
				'content-type'
			)

			const staticResponse = await fetch(`${app.baseUrl}/assets/asset.txt`)
			expect(staticResponse.status).toBe(200)
			await expect(staticResponse.text()).resolves.toBe('asset-body')

			const postStaticResponse = await fetch(
				`${app.baseUrl}/assets/asset.txt`,
				{ method: 'POST' }
			)
			expect(postStaticResponse.status).toBe(404)
		} finally {
			await app.close()
		}
	})

	test('matches a literal wildcard in a credentialed CORS origin list exactly over HTTP', async () => {
		const app = await startApp(new HonoAdapter(), {}, nestApp => {
			nestApp.enableCors({
				credentials: true,
				origin: ['https://app.example.test', '*'],
			})
		})

		try {
			const preflight = (origin: string) =>
				fetch(`${app.baseUrl}/echo`, {
					headers: { 'access-control-request-method': 'POST', origin },
					method: 'OPTIONS',
				})
			const [attackerResponse, appResponse] = await Promise.all([
				preflight('https://attacker.test'),
				preflight('https://app.example.test'),
			])

			expect(attackerResponse.headers.has('access-control-allow-origin')).toBe(
				false
			)
			expect(appResponse.headers.get('access-control-allow-origin')).toBe(
				'https://app.example.test'
			)
			expect(appResponse.headers.get('access-control-allow-credentials')).toBe(
				'true'
			)
		} finally {
			await app.close()
		}
	})

	test('applies proxy trust settings over HTTP', async () => {
		const untrustedApp = await startApp()

		try {
			const response = await fetch(`${untrustedApp.baseUrl}/ip`, {
				headers: { 'x-forwarded-for': '203.0.113.10' },
			})
			expect(response.status).toBe(200)
			await expect(response.json()).resolves.toMatchObject({
				ip: expect.stringMatching('127\\.0\\.0\\.1$'),
			})
		} finally {
			await untrustedApp.close()
		}

		const trustedApp = await startApp(new HonoAdapter({ trustProxy: true }))

		try {
			const response = await fetch(`${trustedApp.baseUrl}/ip`, {
				headers: { 'x-forwarded-for': '203.0.113.10, 10.0.0.1' },
			})
			expect(response.status).toBe(200)
			await expect(response.json()).resolves.toEqual({ ip: '10.0.0.1' })
		} finally {
			await trustedApp.close()
		}
	})

	test('rejects oversized payloads and chooses the most specific route limit over HTTP', async () => {
		const app = await startApp(
			new HonoAdapter({
				requestSizeLimits: [
					{
						errorMessage: 'Payload is too large for this route',
						maxBytes: 3,
						path: '/echo',
					},
					{
						maxBytes: 20,
						path: '/echo/nested',
					},
				],
			})
		)

		try {
			const response = await fetch(`${app.baseUrl}/echo`, {
				body: 'hello',
				headers: { 'content-type': 'text/plain' },
				method: 'POST',
			})

			expect(response.status).toBe(413)
			expect(response.headers.get('content-type')).toContain('application/json')

			const nestedResponse = await fetch(`${app.baseUrl}/echo/nested`, {
				body: JSON.stringify({ ok: true }),
				headers: { 'content-type': 'application/json' },
				method: 'POST',
			})
			expect(nestedResponse.status).toBe(201)
			await expect(nestedResponse.json()).resolves.toEqual({
				body: { ok: true },
			})
		} finally {
			await app.close()
		}
	})

	test.skipIf(isBunRuntime)(
		'serves HTTPS with Nest httpsOptions and reports an https URL',
		async () => {
			const app = await startApp(new HonoAdapter(), {
				httpsOptions: createSelfSignedCertificate(),
			})

			try {
				const url = await app.getUrl()

				expect(app.adapter.getHttpServer()).toBeInstanceOf(HttpsServer)
				expect(new URL(url).protocol).toBe('https:')
				expect(
					JSON.parse(await getOverTls(`${url}/hello/tls?q=secure`))
				).toMatchObject({ id: 'tls', query: 'secure' })
			} finally {
				await app.close()
			}
		}
	)
})
