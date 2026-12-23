// One benchmark scenario's Nest app, started by bench/matrix.mjs in its own
// process. Env: SCENARIO, ADAPTER (hono|node|fastify|express), PORT.
// Prints `READY <port> <runtime>` once listening (the bound port, for PORT=0) and answers `rss` on stdin with `RSS <bytes>`.
import 'reflect-metadata'
import {
	Body,
	Controller,
	Get,
	Injectable,
	Module,
	Param,
	Post,
	Req,
	UseGuards,
} from '@nestjs/common'
import { NestFactory } from '@nestjs/core'
import { NEST_12_SECURITY_OPTIONS, SECURITY_HEADERS } from './matrix-shared.mjs'

const scenario = process.env.SCENARIO ?? 'get-root'
const adapterName = process.env.ADAPTER ?? 'hono'
const port = Number(process.env.PORT ?? 3100)

const ADAPTER_PACKAGES = {
	express: ['@nestjs/platform-express', 'ExpressAdapter'],
	fastify: ['@nestjs/platform-fastify', 'FastifyAdapter'],
	node: ['@nestjs/platform-node', 'NodeAdapter'],
}

const GUARD_HEADERS = [
	'accept',
	'accept-encoding',
	'accept-language',
	'authorization',
	'cache-control',
	'cookie',
	'origin',
	'referer',
	'user-agent',
	'x-forwarded-for',
	'x-request-id',
	'x-tenant-id',
]

class AuthGuard {
	canActivate(context) {
		const { headers } = context.switchToHttp().getRequest()
		let present = 0
		for (const name of GUARD_HEADERS) if (headers[name] !== undefined) present++
		for (const name of GUARD_HEADERS) if (headers[name] !== undefined) present++
		return (
			present === GUARD_HEADERS.length * 2 &&
			headers.authorization === 'Bearer bench'
		)
	}
}
Injectable()(AuthGuard)

class ScopedMiddleware {
	use(req, _res, next) {
		req.scoped = true
		next()
	}
}
Injectable()(ScopedMiddleware)

async function readRawBody(req) {
	const source = req.raw ?? req
	if (typeof source.text === 'function') return await source.text()
	let text = ''
	for await (const chunk of source) text += chunk
	return text
}

class AppController {
	hello() {
		return 'Hello world!'
	}

	user(id) {
		return {
			id,
			name: 'John Doe',
			email: 'john@example.com',
			roles: ['admin', 'user'],
		}
	}

	guarded() {
		return { ok: true }
	}

	middleware(req) {
		// Fastify passes the raw Node request to middleware.
		const target = req.raw ?? req
		return {
			global: (req.global ?? target.global) === true,
			scoped: (req.scoped ?? target.scoped) === true,
		}
	}

	echo(body) {
		return body
	}

	async stream(req) {
		return { length: (await readRawBody(req)).length }
	}
}

function route(decorator, name, parameters = [], decorators = []) {
	const prototype = AppController.prototype
	const descriptor = Object.getOwnPropertyDescriptor(prototype, name)
	for (const applied of [decorator, ...decorators])
		applied(prototype, name, descriptor)
	for (const [index, parameter] of parameters.entries())
		parameter(prototype, name, index)
	Reflect.defineMetadata(
		'design:paramtypes',
		parameters.map(() => Object),
		prototype,
		name
	)
}

route(Get(), 'hello')
route(Get('users/:id'), 'user', [Param('id')])
route(Get('guarded'), 'guarded', [], [UseGuards(AuthGuard)])
route(Get('mw'), 'middleware', [Req()])
route(Post('echo'), 'echo', [Body()])
route(Post('stream'), 'stream', [Req()])
Controller()(AppController)

class AppModule {
	configure(consumer) {
		if (scenario === 'get-middleware')
			consumer.apply(ScopedMiddleware).forRoutes('mw')
	}
}
Module({
	controllers: [AppController],
	providers: [AuthGuard, ScopedMiddleware],
})(AppModule)

// Whether `error` says the package `name` itself cannot be resolved, not a
// package it imports or a failure while it initializes.
function isMissingPackage(error, name) {
	if (
		error?.code !== 'ERR_MODULE_NOT_FOUND' &&
		error?.name !== 'ResolveMessage'
	)
		return false
	// Bun's ResolveMessage names the unresolved specifier.
	if (typeof error.specifier === 'string') return error.specifier === name
	return String(error.message).includes(`Cannot find package '${name}'`)
}

async function createAdapter() {
	if (adapterName === 'hono') {
		const { HonoAdapter } = await import('../dist/index.js')
		return new HonoAdapter({ skipBodyParserFor: ['/stream'] })
	}
	const entry = ADAPTER_PACKAGES[adapterName]
	if (!entry)
		throw new Error(
			`Unknown adapter "${adapterName}" (hono|node|fastify|express)`
		)
	const [name, exportName] = entry
	let module
	try {
		module = await import(name)
	} catch (error) {
		if (!isMissingPackage(error, name)) throw error
		console.error(
			`${name} is not installed. Add it to a benchmark environment to compare it; it is not a dependency of this package.`
		)
		process.exit(2)
	}
	const Adapter =
		module[exportName] ??
		Object.values(module).find(
			value => typeof value === 'function' && value.name.endsWith('Adapter')
		)
	return new Adapter()
}

function useSecurityHeaders(app, adapter) {
	if (typeof app.useSecurityHeaders === 'function')
		return app.useSecurityHeaders(NEST_12_SECURITY_OPTIONS)
	// Nest 11 has no useSecurityHeaders(); register the same header set.
	if (typeof adapter.addSecurityHook === 'function')
		return adapter.addSecurityHook((_req, res) => {
			for (const [name, value] of Object.entries(SECURITY_HEADERS))
				res.setHeader(name, value)
		})
	app.use((_req, res, next) => {
		for (const [name, value] of Object.entries(SECURITY_HEADERS))
			res.setHeader(name, value)
		next()
	})
}

const adapter = await createAdapter()
const app = await NestFactory.create(AppModule, adapter, {
	bodyParser: adapterName === 'hono' || scenario !== 'post-skip-stream',
	logger: false,
})
if (scenario === 'get-cors' || scenario === 'options-cors')
	app.enableCors({ origin: 'https://app.example.com' })
if (scenario === 'get-security-headers') useSecurityHeaders(app, adapter)
// Fastify parses JSON itself even with Nest's bodyParser off; a pass-through
// parser leaves the stream for the handler to read from req.raw.
if (adapterName === 'fastify' && scenario === 'post-skip-stream') {
	const fastify = app.getHttpAdapter().getInstance()
	fastify.removeContentTypeParser('application/json')
	fastify.addContentTypeParser('application/json', (_req, payload, done) =>
		done(null, payload)
	)
}
if (scenario === 'get-middleware')
	app.use((req, _res, next) => {
		req.global = true
		next()
	})
await app.listen(port, '127.0.0.1')

process.stdin.setEncoding('utf8')
process.stdin.on('data', data => {
	if (data.includes('rss'))
		process.stdout.write(`RSS ${process.memoryUsage().rss}\n`)
})
process.stdin.on('end', () => process.exit(0))
const runtime =
	typeof Bun === 'undefined' ? `node ${process.version}` : `bun ${Bun.version}`
const listening = Number(new URL(await app.getUrl()).port)
process.stdout.write(`READY ${listening} ${runtime}\n`)
