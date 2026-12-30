import { Hono } from 'hono'
import { HonoAdapter } from '../../src'
import { startApp } from './fixtures/minimal-nest-app'

function postJson(baseUrl: string, path: string, body: string) {
	return fetch(`${baseUrl}${path}`, {
		body,
		headers: { 'content-type': 'application/json' },
		method: 'POST',
	})
}

const largeJson = JSON.stringify({ text: 'x'.repeat(200) })

/** `body` in two chunks, the second one later, so no client knows its length. */
function streamInTwo(body: string) {
	const chunks = [body.slice(0, 1), body.slice(1)]
	return new ReadableStream<Uint8Array>({
		async pull(controller) {
			const chunk = chunks.shift()
			if (chunk === undefined) return controller.close()
			await new Promise(resolve => setTimeout(resolve, 5))
			controller.enqueue(new TextEncoder().encode(chunk))
		},
	})
}

describe('body layer over HTTP', () => {
	test('applies a useBodyParser() limit registered before NestFactory.create()', async () => {
		const adapter = new HonoAdapter()
		adapter.useBodyParser('json', false, { limit: '32b' })
		const app = await startApp(adapter)
		try {
			expect((await postJson(app.baseUrl, '/echo', largeJson)).status).toBe(413)
			const small = await postJson(app.baseUrl, '/echo', '{"ok":true}')
			expect(small.status).toBe(201)
			await expect(small.json()).resolves.toMatchObject({ body: { ok: true } })
		} finally {
			await app.close()
		}
	})

	test('rejects oversized malformed JSON with 413 under app.useBodyParser() after NestFactory.create()', async () => {
		const app = await startApp(new HonoAdapter(), {}, nestApp => {
			nestApp.useBodyParser('json', { limit: '10kb' })
		})
		try {
			const response = await postJson(
				app.baseUrl,
				'/echo',
				`{${'x'.repeat(20 * 1024)}`
			)
			expect(response.status).toBe(413)
			const small = await postJson(app.baseUrl, '/echo', '{"ok":true}')
			expect(small.status).toBe(201)
		} finally {
			await app.close()
		}
	})

	test('merges application/json into the json parser', async () => {
		const adapter = new HonoAdapter()
		adapter.useBodyParser('application/json', true, { limit: '32b' })
		const app = await startApp(adapter)
		try {
			expect((await postJson(app.baseUrl, '/echo', largeJson)).status).toBe(413)
			const small = await postJson(app.baseUrl, '/echo', '{"ok":true}')
			await expect(small.json()).resolves.toEqual({
				body: { ok: true },
				rawBody: '{"ok":true}',
			})
		} finally {
			await app.close()
		}
	})

	test('enforces bodyLimit for a Hono app mounted before NestFactory.create()', async () => {
		const adapter = new HonoAdapter({ bodyLimit: 16 })
		const subApp = new Hono()
		subApp.post('/', async ctx => ctx.text(await ctx.req.text()))
		adapter.hono.route('/mounted', subApp)
		const app = await startApp(adapter)
		try {
			const large = await fetch(`${app.baseUrl}/mounted`, {
				body: 'x'.repeat(100),
				method: 'POST',
			})
			expect(large.status).toBe(413)
			const small = await fetch(`${app.baseUrl}/mounted`, {
				body: 'small',
				method: 'POST',
			})
			await expect(small.text()).resolves.toBe('small')
		} finally {
			await app.close()
		}
	})

	test('applies an explicit parser limit with bodyParser: false', async () => {
		const app = await startApp(
			new HonoAdapter(),
			{ bodyParser: false },
			nestApp => {
				nestApp.useBodyParser('text', { limit: '4b' })
			}
		)
		try {
			const large = await fetch(`${app.baseUrl}/echo`, {
				body: 'x'.repeat(10),
				headers: { 'content-type': 'text/plain' },
				method: 'POST',
			})
			expect(large.status).toBe(413)
			const json = await postJson(app.baseUrl, '/echo', '{"ok":true}')
			await expect(json.json()).resolves.toEqual({})
		} finally {
			await app.close()
		}
	})

	test('parses the body of a request Hono middleware replaced', async () => {
		const adapter = new HonoAdapter()
		adapter.hono.use('/echo', async (ctx, next) => {
			const original = ctx.req.raw
			ctx.req.raw = new Request(original.url, {
				body: '{"replaced":true}',
				headers: original.headers,
				method: original.method,
			})
			await next()
		})
		const app = await startApp(adapter)
		try {
			const response = await postJson(app.baseUrl, '/echo', '{"original":1}')
			await expect(response.json()).resolves.toMatchObject({
				body: { replaced: true },
			})
		} finally {
			await app.close()
		}
	})

	test('counts the larger body of a request a wrapped hono.fetch built under the original headers', async () => {
		const adapter = new HonoAdapter({ bodyLimit: 32 })
		const { hono } = adapter
		const honoFetch = hono.fetch
		// As a wrapper that decompresses bodies: the headers stay the client's.
		hono.fetch = ((request, env, executionCtx) =>
			honoFetch(
				new Request(request.url, {
					body: largeJson,
					headers: request.headers,
					method: request.method,
				}),
				env,
				executionCtx
			)) as Hono['fetch']
		const app = await startApp(adapter)
		try {
			const response = await postJson(app.baseUrl, '/echo', '{"a":1}')
			expect(response.status).toBe(413)
		} finally {
			await app.close()
		}
	})

	test.each([
		['application/json', largeJson, 413],
		['application/json', '{"ok":true}', 201],
		[
			'multipart/form-data; boundary=b',
			'--b\r\nContent-Disposition: form-data; name="f"; filename="a.txt"\r\n\r\nx\r\n--b--\r\n',
			400,
		],
	])('enforces the limits of a Content-Type rewritten in place to %s', async (contentType, body, status) => {
		const adapter = new HonoAdapter({ multipartLimits: { files: 0 } })
		adapter.hono.use('/echo', async (ctx, next) => {
			ctx.req.raw.headers.set('content-type', contentType)
			await next()
		})
		adapter.useBodyParser('json', false, { limit: 32 })
		const app = await startApp(adapter)
		try {
			const response = await fetch(`${app.baseUrl}/echo`, {
				body,
				headers: { 'content-type': 'text/plain' },
				method: 'POST',
			})
			expect(response.status).toBe(status)
		} finally {
			await app.close()
		}
	})

	test.each([
		'framed',
		'chunked',
	])('enforces the limits of a Content-Type rewritten after middleware read a parsed %s body', async framing => {
		const multipart =
			'--b\r\nContent-Disposition: form-data; name="f"; filename="a.txt"\r\n\r\nx\r\n--b--\r\n'
		const adapter = new HonoAdapter({ multipartLimits: { files: 0 } })
		adapter.useBodyParser('json', false, { limit: 100 })
		adapter.useBodyParser('text', false, { limit: 4 })
		adapter.useBodyParser('application/vnd.test+json', false, { limit: 200 })
		adapter.useBodyParser('urlencoded', false, { limit: 200 })
		const framings: string[] = []
		adapter.hono.use('/echo', async (ctx, next) => {
			await ctx.req.raw.text()
			framings.push(
				ctx.req.raw.headers.has('transfer-encoding') ? 'chunked' : 'framed'
			)
			const rewritten = ctx.req.raw.headers.get('x-rewrite')
			if (rewritten) ctx.req.raw.headers.set('content-type', rewritten)
			await next()
		})
		const app = await startApp(adapter)
		const post = async (body: string, contentType: string, rewrite: string) => {
			const response = await fetch(`${app.baseUrl}/echo`, {
				body: framing === 'framed' ? body : streamInTwo(body),
				duplex: 'half',
				headers: { 'content-type': contentType, 'x-rewrite': rewrite },
				method: 'POST',
			} as RequestInit)
			return { body: await response.text(), status: response.status }
		}
		try {
			const large = await post(
				'{"a":12345678}',
				'application/json',
				'text/plain'
			)
			const small = await post('{}', 'application/json', 'text/plain')
			const files = await post(
				multipart,
				'application/x-www-form-urlencoded',
				'multipart/form-data; boundary=b'
			)

			expect(framings).toEqual([framing, framing, framing])
			expect(large.status).toBe(413)
			expect(large.body).toContain('Size: 14 bytes')
			expect(small.status).toBe(201)
			expect(files.status).toBe(400)
			expect(files.body).toContain('Too many files')
		} finally {
			await app.close()
		}
	})

	test('enforces the parser limit of a request a wrapped hono.fetch built with another Content-Type', async () => {
		const adapter = new HonoAdapter()
		adapter.useBodyParser('json', false, { limit: 4 })
		const { hono } = adapter
		const honoFetch = hono.fetch
		hono.fetch = ((request, env, executionCtx) =>
			honoFetch(
				new Request(request.url, {
					body: '{"a":123}',
					headers: { 'content-type': 'application/json' },
					method: request.method,
				}),
				env,
				executionCtx
			)) as Hono['fetch']
		const app = await startApp(adapter)
		try {
			const response = await fetch(`${app.baseUrl}/echo`, {
				body: 'x',
				headers: { 'content-type': 'text/plain' },
				method: 'POST',
			})
			expect(response.status).toBe(413)
		} finally {
			await app.close()
		}
	})

	test.each([
		['{"a":123}', 413],
		['{}', 201],
	])('ignores a Content-Length middleware edited when limiting %s', async (body, status) => {
		const adapter = new HonoAdapter()
		adapter.hono.use('/echo', async (ctx, next) => {
			ctx.req.raw.headers.set('content-type', 'application/json')
			ctx.req.raw.headers.set('content-length', '1')
			await next()
		})
		adapter.useBodyParser('json', false, { limit: 4 })
		const app = await startApp(adapter)
		try {
			const response = await fetch(`${app.baseUrl}/echo`, {
				body,
				headers: { 'content-type': 'text/plain' },
				method: 'POST',
			})
			expect(response.status).toBe(status)
		} finally {
			await app.close()
		}
	})

	test.each([
		[4, '1', 413],
		[false, '9007199254740993', 201],
	] as const)('limits a body by its own length with bodyLimit: %s when a wrapped hono.fetch sets Content-Length: %s', async (bodyLimit, contentLength, status) => {
		const adapter = new HonoAdapter({ bodyLimit })
		const { hono } = adapter
		const honoFetch = hono.fetch
		hono.fetch = ((request, env, executionCtx) => {
			request.headers.set('content-length', contentLength)
			return honoFetch(request, env, executionCtx)
		}) as Hono['fetch']
		const app = await startApp(adapter)
		try {
			const response = await postJson(app.baseUrl, '/echo', '{"a":123}')
			expect(response.status).toBe(status)
		} finally {
			await app.close()
		}
	})
})
