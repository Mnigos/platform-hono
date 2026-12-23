// Server child processes and load worker threads for bench/matrix.mjs. Every
// one started here is tracked, so an error or a signal tears all of them down.
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { Worker } from 'node:worker_threads'

const APP_FILE = fileURLToPath(new URL('matrix-app.mjs', import.meta.url))
const LOAD_FILE = fileURLToPath(new URL('matrix-load.mjs', import.meta.url))
const STOP_GRACE_MS = 2000

const servers = new Set()
const workers = new Set()
let stopping = false

// Whether a signal is tearing the run down, so its errors are expected.
export const isStopping = () => stopping

// Starts one scenario's app. `ready` resolves with its `READY` line; `ready`,
// `rss()` and any other pending wait reject as soon as the child fails to
// spawn or exits.
export function startServer(target, adapter, scenario, port) {
	const child = spawn(target, [APP_FILE], {
		env: {
			...process.env,
			ADAPTER: adapter,
			PORT: String(port),
			SCENARIO: scenario,
		},
		stdio: ['pipe', 'pipe', 'inherit'],
	})
	const waiters = []
	let failure
	const failAll = error => {
		failure ??= error
		for (const waiter of waiters.splice(0)) waiter.reject(failure)
	}
	const exited = new Promise(resolve => {
		child.once('error', error => {
			failAll(new Error(`${target} server failed to start: ${error.message}`))
			resolve()
		})
		child.once('exit', (code, signal) => {
			failAll(
				Object.assign(
					new Error(`${target} server exited with ${code ?? signal}`),
					{ code }
				)
			)
			resolve()
		})
	})
	child.stdin.on('error', () => undefined)
	child.stdout.setEncoding('utf8')
	// A write can end mid-line, so only complete lines are matched.
	let pending = ''
	child.stdout.on('data', data => {
		const lines = (pending + data).split('\n')
		pending = lines.pop()
		for (const line of lines.filter(Boolean)) {
			const index = waiters.findIndex(({ prefix }) => line.startsWith(prefix))
			if (index !== -1) waiters.splice(index, 1)[0].resolve(line)
		}
	})
	const next = prefix =>
		failure
			? Promise.reject(failure)
			: new Promise((resolve, reject) =>
					waiters.push({ prefix, reject, resolve })
				)
	const stop = async () => {
		if (child.exitCode === null && child.signalCode === null && child.pid) {
			child.stdin.end()
			setTimeout(() => child.kill('SIGKILL'), STOP_GRACE_MS).unref()
			await exited
		}
		servers.delete(server)
	}
	const server = {
		kill: () => child.kill('SIGKILL'),
		ready: next('READY'),
		rss: async () => {
			const line = next('RSS')
			child.stdin.write('rss\n')
			return Number((await line).slice(4)) / 1024 / 1024
		},
		stop,
	}
	// Callers await `ready`; this only keeps an early exit from being reported
	// as an unhandled rejection before they do.
	server.ready.catch(() => undefined)
	servers.add(server)
	return server
}

// Starts one load worker. `ready` resolves once it has loaded, `start(endTime)`
// begins its load, and `result` resolves with what it reports. Both reject when
// the worker throws or exits before reporting.
function startWorker(workerData) {
	const worker = new Worker(LOAD_FILE, { workerData })
	workers.add(worker)
	let ready
	const result = new Promise((resolve, reject) => {
		ready = new Promise((resolveReady, rejectReady) => {
			const fail = error => {
				rejectReady(error)
				reject(error)
			}
			worker.on('message', message => {
				if (message === 'ready') resolveReady()
				else resolve(message)
			})
			worker.once('error', fail)
			worker.once('exit', code => {
				workers.delete(worker)
				fail(new Error(`Load worker exited with code ${code} before reporting`))
			})
		})
	})
	// Callers may stop awaiting after another worker fails; this keeps the
	// leftover rejections from being reported as unhandled.
	ready.catch(() => undefined)
	result.catch(() => undefined)
	return {
		ready,
		result,
		start: endTime => worker.postMessage({ endTime }),
	}
}

// Runs `threads` workers over one shared window: waits until every one has
// loaded, then starts them at once with the same end time, so neither worker
// startup nor draining after the end is part of the measured time. Resolves
// with their results and the window's bounds, in ms since the Unix epoch
// because each thread's `performance.now()` can have its own origin. If one
// fails, the others are terminated.
export async function runWorkers(threads, durationMs, dataFor) {
	const started = Array.from({ length: threads }, (_, index) =>
		startWorker(dataFor(index))
	)
	try {
		await Promise.all(started.map(worker => worker.ready))
		const startedAt = performance.timeOrigin + performance.now()
		const endTime = startedAt + durationMs
		for (const worker of started) worker.start(endTime)
		const results = await Promise.all(started.map(worker => worker.result))
		return { results, startedAt, endTime }
	} catch (error) {
		await terminateWorkers()
		throw error
	}
}

async function terminateWorkers() {
	await Promise.all([...workers].map(worker => worker.terminate()))
	workers.clear()
}

// Stops every worker and server child still running.
export async function teardown() {
	await terminateWorkers()
	for (const server of servers) server.kill()
	await Promise.all([...servers].map(server => server.stop()))
}

for (const [signal, code] of [
	['SIGINT', 130],
	['SIGTERM', 143],
])
	process.once(signal, async () => {
		stopping = true
		console.error(`\nReceived ${signal}, stopping`)
		await teardown()
		process.exit(code)
	})
