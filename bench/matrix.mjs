// Benchmark matrix: starts bench/matrix-app.mjs per target and scenario in its
// own process and loads it from worker threads with raw keep-alive HTTP/1.1.
// Usage: bun run bench:matrix [--target bun,node] [--adapter hono]
//   [--scenario get-root,...] [--runs 3] [--duration 5000] [--warmup 1000]
//   [--connections 64] [--threads 2] [--port 3100] [--json]
import { BUCKET_US, BUCKETS, sendOnce } from './matrix-load.mjs'
import {
	isStopping,
	runWorkers,
	startServer,
	teardown,
} from './matrix-process.mjs'
import {
	EXCLUDED_SECURITY_HEADERS,
	SECURITY_HEADERS,
} from './matrix-shared.mjs'

const ADAPTERS = ['hono', 'node', 'fastify', 'express']
const FLAG_PREFIX = /^--/
const ORIGIN = 'https://app.example.com'
const JSON_BODY = JSON.stringify({
	name: 'Ada Lovelace',
	nested: { active: true, score: 42 },
	tags: ['admin', 'user'],
})
const GUARD_HEADERS = {
	accept: 'application/json',
	'accept-encoding': 'gzip, deflate, br',
	'accept-language': 'en-US,en;q=0.9',
	authorization: 'Bearer bench',
	'cache-control': 'no-cache',
	cookie: 'session=abc123; theme=dark',
	origin: ORIGIN,
	referer: `${ORIGIN}/dashboard`,
	'user-agent': 'bench-matrix/1.0',
	'x-forwarded-for': '203.0.113.7',
	'x-request-id': '8f14e45f-ceea-467f-a0e6-1d1c3b0a1f2e',
	'x-tenant-id': 'tenant-42',
}
const jsonHeaders = { 'content-type': 'application/json' }
const isJson = expected => response =>
	JSON.stringify(JSON.parse(response.body)) === JSON.stringify(expected)

const SCENARIOS = {
	'get-root': { path: '/', status: 200, check: r => r.body === 'Hello world!' },
	'get-param': {
		path: '/users/42',
		status: 200,
		check: r => JSON.parse(r.body).id === '42',
	},
	'get-cors': {
		headers: { origin: ORIGIN },
		path: '/',
		status: 200,
		check: r => r.headers['access-control-allow-origin'] === ORIGIN,
	},
	'options-cors': {
		headers: { 'access-control-request-method': 'GET', origin: ORIGIN },
		method: 'OPTIONS',
		path: '/',
		status: 204,
		check: r => r.headers['access-control-allow-origin'] === ORIGIN,
	},
	'get-security-headers': {
		path: '/',
		status: 200,
		check: r =>
			Object.entries(SECURITY_HEADERS).every(
				([name, value]) => r.headers[name] === value
			) && EXCLUDED_SECURITY_HEADERS.every(name => !(name in r.headers)),
	},
	'get-headers-guard': {
		headers: GUARD_HEADERS,
		path: '/guarded',
		status: 200,
		check: isJson({ ok: true }),
	},
	'get-middleware': {
		path: '/mw',
		status: 200,
		check: isJson({ global: true, scoped: true }),
	},
	'post-json': {
		body: JSON_BODY,
		headers: jsonHeaders,
		method: 'POST',
		path: '/echo',
		status: 201,
		check: isJson(JSON.parse(JSON_BODY)),
	},
	'post-chunked': {
		body: JSON_BODY,
		chunked: true,
		headers: jsonHeaders,
		method: 'POST',
		path: '/echo',
		status: 201,
		check: isJson(JSON.parse(JSON_BODY)),
	},
	'post-skip-stream': {
		body: JSON_BODY,
		headers: jsonHeaders,
		method: 'POST',
		path: '/stream',
		status: 201,
		check: isJson({ length: JSON_BODY.length }),
	},
	'not-found': {
		path: '/missing',
		status: 404,
		check: r => JSON.parse(r.body).statusCode === 404,
	},
}

// The socket connects to the bound port, but Host stays `localhost`: a Host with
// a port below 1000 or from 60000 up fails @hono/node-server's VALID_HOST check and sends
// every request down its slower fallback path.
function buildRequest(scenario) {
	const { body = '', chunked = false, method = 'GET', path } = scenario
	const headers = { host: 'localhost', ...scenario.headers }
	if (chunked) headers['transfer-encoding'] = 'chunked'
	else if (body) headers['content-length'] = Buffer.byteLength(body)
	const head = Object.entries(headers).map(
		([name, value]) => `${name}: ${value}\r\n`
	)
	const payload = chunked
		? `${Buffer.byteLength(body).toString(16)}\r\n${body}\r\n0\r\n\r\n`
		: body
	return Buffer.from(
		`${method} ${path} HTTP/1.1\r\n${head.join('')}\r\n${payload}`
	)
}

// Latency in ms at `fraction` of the recorded responses, from the histogram's
// own sample count (failed requests have no latency and are not in it).
// `null` without samples, OVERFLOW when it lies past the last bucket.
const OVERFLOW = `>${(BUCKETS * BUCKET_US) / 1000}`
function percentile(histogram, fraction) {
	const samples = histogram.reduce((sum, value) => sum + value, 0)
	if (samples === 0) return null
	const rank = Math.ceil(samples * fraction)
	let seen = 0
	for (let index = 0; index < BUCKETS; index++) {
		seen += histogram[index]
		if (seen >= rank) return ((index + 1) * BUCKET_US) / 1000
	}
	return OVERFLOW
}

// Median of sorted values; an even count averages the two middle ones.
function median(sorted) {
	const mid = Math.floor(sorted.length / 2)
	return sorted.length % 2 === 0
		? (sorted[mid - 1] + sorted[mid]) / 2
		: sorted[mid]
}

const formatLatency = (label, value) =>
	`${label} ${typeof value === 'number' ? value.toFixed(2) : (value ?? 'n/a')} ms`

async function measure(options, durationMs) {
	const threads = Math.max(1, Math.min(options.threads, options.connections))
	const { results, startedAt, endTime } = await runWorkers(
		threads,
		durationMs,
		index => ({
			...options.load,
			connections:
				Math.floor(options.connections / threads) +
				(index < options.connections % threads ? 1 : 0),
		})
	)
	const seconds = (endTime - startedAt) / 1000
	const histogram = new Uint32Array(BUCKETS + 1)
	let count = 0
	let errors = 0
	for (const result of results) {
		count += result.count
		errors += result.errors
		for (let index = 0; index < histogram.length; index++)
			histogram[index] += result.histogram[index]
	}
	return { count, errors, histogram, rps: count / seconds }
}

// `Number('')` is 0, so an empty value (`--port=`) becomes NaN and fails
// validation instead.
const toNumber = value => (value === '' ? Number.NaN : Number(value))

function parseArgs(argv) {
	const options = {
		adapter: 'hono',
		connections: 64,
		duration: 5000,
		json: false,
		port: 3100,
		runs: 3,
		scenario: Object.keys(SCENARIOS).join(','),
		target: 'bun,node',
		threads: 2,
		warmup: 1000,
	}
	const args = [...argv]
	while (args.length > 0) {
		const [flag, inline] = args.shift().replace(FLAG_PREFIX, '').split('=')
		if (!flag) continue
		if (!(flag in options)) throw new Error(`Unknown option --${flag}`)
		if (typeof options[flag] === 'boolean') options[flag] = true
		else {
			const value = inline ?? args.shift()
			options[flag] =
				typeof options[flag] === 'number' ? toNumber(value) : value
		}
	}
	validate(options)
	return options
}

const isCount = value => Number.isInteger(value) && value >= 1
// Numeric flags: what each one must be, and the check.
const NUMBER_RULES = {
	connections: ['an integer >= 1', isCount],
	duration: ['a number > 0', value => Number.isFinite(value) && value > 0],
	port: [
		'an integer from 0 to 65535',
		value => Number.isInteger(value) && value >= 0 && value <= 65_535,
	],
	runs: ['an integer >= 1', isCount],
	threads: ['an integer >= 1', isCount],
	warmup: ['a number >= 0', value => Number.isFinite(value) && value >= 0],
}

function validate(options) {
	for (const [flag, [expected, isValid]] of Object.entries(NUMBER_RULES))
		if (!isValid(options[flag]))
			throw new Error(
				`--${flag} must be ${expected}, received ${options[flag]}`
			)
	for (const target of options.target.split(','))
		if (target !== 'bun' && target !== 'node')
			throw new Error(`Unknown target ${target} (bun|node)`)
	for (const adapter of options.adapter.split(','))
		if (!ADAPTERS.includes(adapter))
			throw new Error(`Unknown adapter ${adapter} (${ADAPTERS.join('|')})`)
	for (const name of options.scenario.split(','))
		if (!Object.hasOwn(SCENARIOS, name))
			throw new Error(`Unknown scenario ${name}`)
}

async function runScenario(options, target, adapter, name) {
	const scenario = SCENARIOS[name]
	const method = scenario.method ?? 'GET'
	const server = startServer(target, adapter, name, options.port)
	try {
		const [, listening, ...runtimeParts] = (await server.ready).split(' ')
		const port = Number(listening)
		const runtime = runtimeParts.join(' ')
		const request = buildRequest(scenario)
		const sample = await sendOnce(port, request, method)
		if (sample.status !== scenario.status || !scenario.check(sample))
			throw new Error(
				`${target}/${adapter}/${name}: unexpected ${sample.status} ${sample.body}`
			)
		const run = {
			...options,
			load: { method, port, request, status: scenario.status },
		}
		if (options.warmup > 0) await measure(run, options.warmup)
		const measured = []
		for (let index = 0; index < options.runs; index++)
			measured.push(await measure(run, options.duration))
		const histogram = new Uint32Array(BUCKETS + 1)
		for (const result of measured)
			for (let index = 0; index < histogram.length; index++)
				histogram[index] += result.histogram[index]
		const rates = measured.map(result => result.rps).sort((a, b) => a - b)
		return {
			adapter,
			errors: measured.reduce((sum, result) => sum + result.errors, 0),
			p95: percentile(histogram, 0.95),
			p99: percentile(histogram, 0.99),
			rps: Math.round(median(rates)),
			rssMb: Math.round(await server.rss()),
			runtime,
			scenario: name,
			target,
		}
	} finally {
		await server.stop()
	}
}

let options
const results = []
try {
	options = parseArgs(process.argv.slice(2))
	for (const target of options.target.split(','))
		for (const adapter of options.adapter.split(','))
			for (const name of options.scenario.split(',')) {
				const result = await runScenario(options, target, adapter, name)
				results.push(result)
				if (!options.json)
					console.log(
						[
							result.target.padEnd(5),
							result.adapter.padEnd(8),
							result.scenario.padEnd(21),
							`${result.rps.toLocaleString('en-US')} req/s`.padStart(14),
							formatLatency('p95', result.p95).padStart(14),
							formatLatency('p99', result.p99).padStart(14),
							`${result.rssMb} MB`.padStart(7),
							result.errors ? `${result.errors} errors` : '',
						].join(' ')
					)
			}
} catch (error) {
	// The signal handler tears down and exits with the signal's code.
	if (isStopping()) await new Promise(() => undefined)
	console.error(error.message)
	await teardown()
	process.exit(error.code === 2 ? 2 : 1)
}
if (options.json)
	console.log(
		JSON.stringify(
			{ options: { ...options, load: undefined }, results },
			null,
			2
		)
	)
