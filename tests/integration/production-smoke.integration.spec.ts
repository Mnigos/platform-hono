import 'reflect-metadata'
import { request } from 'node:http'
import {
	Body,
	type CanActivate,
	Controller,
	type ExecutionContext,
	Get,
	Injectable,
	type MiddlewareConsumer,
	Module,
	type NestMiddleware,
	type NestModule,
	Param,
	Post,
	Req,
	Res,
	UnauthorizedException,
	UseGuards,
} from '@nestjs/common'
import { NestFactory } from '@nestjs/core'
import type { Context } from 'hono'
import { HonoAdapter, type HonoAdapterOptions } from '../../src'
import { getNestHonoRequest } from '../../src/helpers/request'
import { createRequestLayer } from '../../src/request/request-layer'
import { getAdapterContextClass } from '../../src/server/hono-context'
import { getNodeServerInternals } from '../../src/server/node-internals'

vi.mock('../../src/server/hono-context', async importOriginal => {
	const actual =
		await importOriginal<typeof import('../../src/server/hono-context')>()
	return {
		...actual,
		getAdapterContextClass: vi.fn(actual.getAdapterContextClass),
	}
})

vi.mock('../../src/server/node-internals', async importOriginal => {
	const actual =
		await importOriginal<typeof import('../../src/server/node-internals')>()
	return {
		...actual,
		getNodeServerInternals: vi.fn(actual.getNodeServerInternals),
	}
})

// Only the Hono fallback invokes this layer, so its calls show which path ran.
vi.mock('../../src/request/request-layer', async importOriginal => {
	const actual =
		await importOriginal<typeof import('../../src/request/request-layer')>()
	return {
		...actual,
		createRequestLayer: vi.fn(
			(...args: Parameters<typeof actual.createRequestLayer>) =>
				vi.fn(actual.createRequestLayer(...args))
		),
	}
})

const SESSION_COOKIE = /(?:^|; )session=([^;]+)/

interface Session {
	include?: string
	token: string
	user: string
}

interface SmokeRequest {
	body?: unknown
	headers: Record<string, string | undefined>
	middlewareBody?: unknown
	query: Record<string, string | string[]>
	session?: Session
}

@Injectable()
class SessionGuard implements CanActivate {
	canActivate(context: ExecutionContext) {
		const req = context.switchToHttp().getRequest<SmokeRequest>()
		const token =
			req.headers.authorization?.replace('Bearer ', '') ??
			req.headers.cookie?.match(SESSION_COOKIE)?.[1]
		if (!token) throw new UnauthorizedException()
		const include = req.query.include
		req.session = {
			include: typeof include === 'string' ? include : undefined,
			token,
			user: 'ada',
		}
		return true
	}
}

@Injectable()
class RpcBodyMiddleware implements NestMiddleware {
	use(req: SmokeRequest, _res: unknown, next: () => void) {
		req.middlewareBody = req.body
		next()
	}
}

@Controller()
class SmokeController {
	@Get('/')
	hello() {
		return 'Hello world!'
	}

	@Get('/users/:id')
	user(@Param('id') id: string) {
		return { id, name: 'John Doe' }
	}

	@Post('/echo')
	echo(@Body() body: unknown) {
		return body
	}

	@Get('/me')
	@UseGuards(SessionGuard)
	me(@Req() req: SmokeRequest) {
		return req.session
	}

	@Post('/me/profile')
	@UseGuards(SessionGuard)
	profile(@Req() req: SmokeRequest, @Body() body: unknown) {
		return { body, session: req.session }
	}
}

@Controller('rpc')
class RpcController {
	@Post(':procedure')
	async call(
		@Param('procedure') procedure: string,
		@Req() req: SmokeRequest,
		@Res({ passthrough: true }) ctx: Context
	) {
		return {
			body: req.body,
			middlewareBody: req.middlewareBody,
			procedure,
			raw: await ctx.req.raw.json(),
		}
	}
}

@Module({
	controllers: [SmokeController, RpcController],
	providers: [RpcBodyMiddleware, SessionGuard],
})
class SmokeModule implements NestModule {
	configure(consumer: MiddlewareConsumer) {
		consumer.apply(RpcBodyMiddleware).forRoutes(RpcController)
	}
}

// better-auth's `auth.handler`: a Fetch handler that owns the raw body.
async function authHandler(raw: Request) {
	if (raw.method === 'GET')
		return Response.json({ cookie: raw.headers.get('cookie') })
	const { email } = (await raw.json()) as { email: string }
	const headers = new Headers({ location: '/dashboard', 'x-auth': 'raw' })
	headers.append('set-cookie', `session=token-${email}; Path=/; HttpOnly`)
	headers.append('set-cookie', 'csrf=abc; Path=/; SameSite=Lax')
	return new Response(null, { headers, status: 302 })
}

interface StartOptions {
	adapterOptions?: HonoAdapterOptions
	forceFallback?: boolean
	securityHeaders?: boolean
}

async function startSmokeApp(options: StartOptions = {}) {
	if (options.forceFallback) {
		vi.mocked(getAdapterContextClass).mockReturnValue(undefined)
		vi.mocked(getNodeServerInternals).mockReturnValue(undefined)
	}
	const adapter = new HonoAdapter(options.adapterOptions)
	const requestLayer = vi.mocked(createRequestLayer).mock.results.at(-1)
	if (requestLayer?.type !== 'return') throw new Error('Missing request layer')
	const authBodies: unknown[] = []
	const app = await NestFactory.create(SmokeModule, adapter, { logger: false })
	if (options.securityHeaders)
		adapter.addSecurityHook((_req, res) => {
			res.setHeader('x-content-type-options', 'nosniff')
			res.setHeader('x-frame-options', 'SAMEORIGIN')
			return
		})
	adapter.hono.on(['GET', 'POST'], '/api/auth/*', ctx => {
		// Recorded before the raw read: a parsed body here means the parser ran.
		authBodies.push(getNestHonoRequest(ctx.req).body)
		return authHandler(ctx.req.raw)
	})
	await app.listen(0, '127.0.0.1')
	vi.mocked(getAdapterContextClass).mockRestore()
	vi.mocked(getNodeServerInternals).mockRestore()
	return {
		authBodies,
		baseUrl: await app.getUrl(),
		close: () => app.close(),
		fallbackCalls: () => vi.mocked(requestLayer.value).mock.calls.length,
	}
}

interface SendOptions {
	body?: string
	headers?: Record<string, string>
	method?: string
}

// A fixed Host keeps ephemeral ports eligible for the Node fast path.
function send(
	url: string,
	{ body, headers, method = 'GET' }: SendOptions = {}
) {
	return new Promise<{
		body: string
		headers: Record<string, string | string[] | undefined>
		status: number | undefined
	}>((resolve, reject) => {
		const client = request(
			url,
			{
				headers: {
					host: 'localhost',
					...(body === undefined ? {} : { 'content-type': 'application/json' }),
					...headers,
				},
				method,
			},
			incoming => {
				let text = ''
				incoming.setEncoding('utf8')
				incoming.on('data', chunk => {
					text += chunk
				})
				incoming.on('end', () =>
					resolve({
						body: text,
						headers: incoming.headers,
						status: incoming.statusCode,
					})
				)
			}
		)
		client.on('error', reject)
		client.end(body)
	})
}

const ECHO = JSON.stringify({ name: 'Ada', tags: ['a', 'b'] })
const parityCases: [string, string, SendOptions, StartOptions, boolean][] = [
	['GET /', '/', {}, {}, true],
	['GET /users/:id', '/users/42', {}, {}, true],
	['POST /echo', '/echo', { body: ECHO, method: 'POST' }, {}, false],
	['security headers', '/', {}, { securityHeaders: true }, true],
	['404', '/missing', {}, {}, false],
]

afterEach(() => {
	vi.clearAllMocks()
})

describe('forced-fallback parity', () => {
	test.each(
		parityCases
	)('%s matches between the fast path and Hono fallback', async (_name, path, init, startOptions, fastEligible) => {
		const responses: Awaited<ReturnType<typeof send>>[] = []
		for (const forceFallback of [false, true]) {
			const app = await startSmokeApp({ ...startOptions, forceFallback })
			try {
				const { headers, ...rest } = await send(`${app.baseUrl}${path}`, init)
				const { date: _date, ...stable } = headers
				responses.push({ ...rest, headers: stable })
				expect(app.fallbackCalls()).toBe(forceFallback || !fastEligible ? 1 : 0)
			} finally {
				await app.close()
			}
		}
		expect(responses[1]).toEqual(responses[0])
		if (startOptions.securityHeaders)
			expect(responses[0]?.headers['x-content-type-options']).toBe('nosniff')
	})
})

describe('production integration patterns', () => {
	test('oRPC: middleware and handler read req.body, downstream reads unread ctx.req.raw', async () => {
		const app = await startSmokeApp()
		try {
			const response = await send(`${app.baseUrl}/rpc/planet.list`, {
				body: ECHO,
				method: 'POST',
			})
			expect(response.status).toBe(201)
			expect(JSON.parse(response.body)).toEqual({
				body: JSON.parse(ECHO),
				middlewareBody: JSON.parse(ECHO),
				procedure: 'planet.list',
				raw: JSON.parse(ECHO),
			})
		} finally {
			await app.close()
		}
	})

	test('better-auth: a raw handler under skipBodyParserFor reads the stream and sets cookies', async () => {
		const app = await startSmokeApp({
			adapterOptions: { skipBodyParserFor: ['/api/auth'] },
		})
		try {
			const signIn = await send(`${app.baseUrl}/api/auth/sign-in/email`, {
				body: JSON.stringify({ email: 'ada@example.com' }),
				method: 'POST',
			})
			expect(signIn.status).toBe(302)
			expect(app.authBodies).toStrictEqual([undefined])
			expect(signIn.headers.location).toBe('/dashboard')
			expect(signIn.headers['x-auth']).toBe('raw')
			expect(signIn.headers['set-cookie']).toEqual([
				'session=token-ada@example.com; Path=/; HttpOnly',
				'csrf=abc; Path=/; SameSite=Lax',
			])
			const session = await send(`${app.baseUrl}/api/auth/get-session`, {
				headers: { cookie: 'session=token-ada' },
			})
			expect(session.status).toBe(200)
			expect(app.authBodies).toStrictEqual([undefined, undefined])
			expect(JSON.parse(session.body)).toEqual({ cookie: 'session=token-ada' })
			const echo = await send(`${app.baseUrl}/echo`, {
				body: ECHO,
				method: 'POST',
			})
			expect(JSON.parse(echo.body)).toEqual(JSON.parse(ECHO))
		} finally {
			await app.close()
		}
	})

	test('nestjs-better-auth: a guard reads headers and query, attaches req.session', async () => {
		const app = await startSmokeApp()
		try {
			const me = await send(`${app.baseUrl}/me?include=org`, {
				headers: { cookie: 'theme=dark; session=cookie-token' },
			})
			expect(me.status).toBe(200)
			expect(JSON.parse(me.body)).toEqual({
				include: 'org',
				token: 'cookie-token',
				user: 'ada',
			})
			const profile = await send(`${app.baseUrl}/me/profile`, {
				body: ECHO,
				headers: { authorization: 'Bearer header-token' },
				method: 'POST',
			})
			expect(profile.status).toBe(201)
			expect(JSON.parse(profile.body)).toEqual({
				body: JSON.parse(ECHO),
				session: { token: 'header-token', user: 'ada' },
			})
			const anonymous = await send(`${app.baseUrl}/me`)
			expect(anonymous.status).toBe(401)
		} finally {
			await app.close()
		}
	})
})
