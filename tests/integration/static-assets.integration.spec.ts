import {
	mkdir,
	mkdtemp,
	rename,
	rm,
	symlink,
	writeFile,
} from 'node:fs/promises'
import { request } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { HonoAdapter } from '../../src'
import type { StaticAssetsOptions } from '../../src/helpers/static-assets'
import { startApp } from './fixtures/minimal-nest-app'

const SECRET = 'outside secret'

interface RawResponse {
	body: string
	headers: Record<string, string | string[] | undefined>
	status: number | undefined
}

/** A request whose compressed body is read as sent, not decoded. */
function get(baseUrl: string, path: string, acceptEncoding?: string) {
	return new Promise<RawResponse>((resolve, reject) => {
		const req = request(
			baseUrl,
			{
				headers: acceptEncoding ? { 'accept-encoding': acceptEncoding } : {},
				path,
			},
			response => {
				const chunks: Buffer[] = []
				response.on('data', chunk => chunks.push(Buffer.from(chunk)))
				response.on('error', reject)
				response.on('end', () =>
					resolve({
						body: Buffer.concat(chunks).toString(),
						headers: response.headers,
						status: response.statusCode,
					})
				)
			}
		)
		req.on('error', reject)
		req.end()
	})
}

/**
 * A static root with regular files, dotfiles, and symlinks to files outside
 * it, next to the secret they point at.
 */
async function createAssets() {
	const directory = await mkdtemp(join(tmpdir(), 'hono-static-contain-'))
	const root = join(directory, 'public')
	const outside = join(directory, 'outside')
	await mkdir(join(root, '.well-known'), { recursive: true })
	await mkdir(join(root, 'docs'))
	await mkdir(join(outside, 'site'), { recursive: true })
	await writeFile(join(outside, 'secret.txt'), SECRET)
	await writeFile(join(outside, 'site', 'index.html'), SECRET)
	await writeFile(join(root, 'asset.txt'), 'public asset')
	await writeFile(join(root, '.env'), 'TOKEN=dotfile')
	await writeFile(join(root, '.well-known', 'security.txt'), 'Contact: x')
	await writeFile(join(root, 'docs', 'index.html'), 'docs index')
	await symlink(join(outside, 'secret.txt'), join(root, 'linked.txt'))
	await symlink(join(outside, 'site'), join(root, 'linked-site'))
	await mkdir(join(root, 'linked-index'))
	await symlink(
		join(outside, 'site', 'index.html'),
		join(root, 'linked-index', 'index.html')
	)
	for (const extension of ['.br', '.zst', '.gz']) {
		const name = extension.slice(1)
		await writeFile(join(root, `${name}.js`), 'plain script')
		await symlink(
			join(outside, 'secret.txt'),
			join(root, `${name}.js${extension}`)
		)
		await writeFile(join(root, `served-${name}.js`), 'plain script')
		await writeFile(join(root, `served-${name}.js${extension}`), `${name} body`)
	}
	await writeFile(join(root, '.well-known', '.secret'), 'TOKEN=well-known')
	await writeFile(join(root, 'photo.png'), 'png bytes')
	await symlink(join(outside, 'secret.txt'), join(root, 'photo.png.gz'))
	await writeFile(join(root, 'multi.js'), 'plain script')
	await writeFile(join(root, 'multi.js.br'), 'br body')
	await symlink(join(outside, 'secret.txt'), join(root, 'multi.js.gz'))
	await writeFile(join(root, 'inside.txt'), 'inside target')
	await symlink(join(root, 'inside.txt'), join(root, 'inside-link.txt'))
	return { directory, root }
}

type Registration = (
	root: string,
	options: StaticAssetsOptions
) => [path: string, options: StaticAssetsOptions]

const REGISTRATIONS: [string, string, Registration][] = [
	['a prefix', '/assets', root => [root, { prefix: '/assets' }]],
	['an explicit root', '/files', root => ['/files/*', { root }]],
]

describe.each(
	REGISTRATIONS
)('static asset containment with %s', (_case, base, register) => {
	let assets: Awaited<ReturnType<typeof createAssets>>

	beforeAll(async () => {
		assets = await createAssets()
	})

	afterAll(async () => {
		await rm(assets.directory, { force: true, recursive: true })
	})

	function start(options: StaticAssetsOptions = {}) {
		const [path, staticOptions] = register(assets.root, options)
		const rewrite =
			'root' in staticOptions
				? (requestPath: string) => requestPath.slice(base.length) || '/'
				: undefined
		return startApp(new HonoAdapter(), {}, nestApp => {
			nestApp.useStaticAssets(path, {
				...staticOptions,
				...(rewrite ? { rewriteRequestPath: rewrite } : {}),
				...options,
			})
		})
	}

	test('serves files and follows symlinks that stay inside the root', async () => {
		const app = await start()
		try {
			const asset = await get(app.baseUrl, `${base}/asset.txt`)
			const inside = await get(app.baseUrl, `${base}/inside-link.txt`)
			const index = await get(app.baseUrl, `${base}/docs`)

			expect(asset).toMatchObject({ body: 'public asset', status: 200 })
			expect(inside).toMatchObject({ body: 'inside target', status: 200 })
			expect(index).toMatchObject({ body: 'docs index', status: 200 })
		} finally {
			await app.close()
		}
	})

	test.each([
		['a symlinked file', '/linked.txt'],
		['a symlinked directory index', '/linked-site'],
		['a symlinked index file', '/linked-index'],
	])('does not serve %s that leads outside the root', async (_name, path) => {
		const app = await start()
		try {
			const response = await get(app.baseUrl, `${base}${path}`)

			expect(response.status).toBe(404)
			expect(response.body).not.toContain(SECRET)
		} finally {
			await app.close()
		}
	})

	test.each([
		['br', 'br'],
		['zstd', 'zst'],
		['gzip', 'gz'],
	])('checks the precompressed %s sidecar before serving it', async (encoding, name) => {
		const app = await start({ precompressed: true })
		try {
			const escaping = await get(app.baseUrl, `${base}/${name}.js`, encoding)
			const served = await get(
				app.baseUrl,
				`${base}/served-${name}.js`,
				encoding
			)
			const plain = await get(app.baseUrl, `${base}/${name}.js`)

			expect(escaping.status).toBe(404)
			expect(escaping.body).not.toContain(SECRET)
			expect(served.status).toBe(200)
			expect(served.headers['content-encoding']).toBe(encoding)
			expect(served.body).toBe(`${name} body`)
			expect(plain).toMatchObject({ body: 'plain script', status: 200 })
		} finally {
			await app.close()
		}
	})

	test.each([
		['ignore', undefined, 404],
		['ignore', 'ignore', 404],
		['deny', 'deny', 403],
		['allow', 'allow', 200],
	] as const)('handles dotfiles with %s', async (_name, dotfiles, status) => {
		const app = await start(dotfiles ? { dotfiles } : {})
		try {
			const dotfile = await get(app.baseUrl, `${base}/.env`)
			const wellKnown = await get(
				app.baseUrl,
				`${base}/.well-known/security.txt`
			)
			const wellKnownDotfile = await get(
				app.baseUrl,
				`${base}/.well-known/.secret`
			)

			expect(dotfile.status).toBe(status)
			expect(wellKnownDotfile.status).toBe(status)
			if (status !== 200) {
				expect(dotfile.body).not.toContain('TOKEN')
				expect(wellKnownDotfile.body).not.toContain('TOKEN')
			}
			expect(wellKnown).toMatchObject({ body: 'Contact: x', status: 200 })
		} finally {
			await app.close()
		}
	})

	test.each([
		['ignore', undefined, 404],
		['deny', 'deny', 403],
		['allow', 'allow', 200],
	] as const)('applies dotfiles %s to a configured path and index file', async (_name, dotfiles, status) => {
		const withPath = await start({
			...(dotfiles ? { dotfiles } : {}),
			path: '.env',
		})
		const withIndex = await start({
			...(dotfiles ? { dotfiles } : {}),
			index: '.env',
		})
		try {
			const path = await get(withPath.baseUrl, `${base}/asset.txt`)
			const index = await get(withIndex.baseUrl, `${base}/`)

			expect(path.status).toBe(status)
			expect(index.status).toBe(status)
			if (status === 200) expect(index.body).toBe('TOKEN=dotfile')
			else expect(index.body).not.toContain('TOKEN')
		} finally {
			await withPath.close()
			await withIndex.close()
		}
	})

	test('treats an empty configured path as the request path', async () => {
		const app = await start({ path: '' })
		try {
			const asset = await get(app.baseUrl, `${base}/asset.txt`)
			const linked = await get(app.baseUrl, `${base}/linked.txt`)

			expect(asset).toMatchObject({ body: 'public asset', status: 200 })
			expect(linked.status).toBe(404)
			expect(linked.body).not.toContain(SECRET)
		} finally {
			await app.close()
		}
	})

	test('checks and serves the same path for a stateful rewriteRequestPath', async () => {
		let calls = 0
		const app = await start({
			rewriteRequestPath: () =>
				calls++ % 2 === 0 ? '/asset.txt' : '/linked.txt',
		})
		try {
			const first = await get(app.baseUrl, `${base}/anything`)
			const second = await get(app.baseUrl, `${base}/anything`)

			expect(first).toMatchObject({ body: 'public asset', status: 200 })
			expect(second.status).toBe(404)
			expect(second.body).not.toContain(SECRET)
			expect(calls).toBe(2)
		} finally {
			await app.close()
		}
	})

	test('serves a file serveStatic() never compresses next to an escaping sidecar', async () => {
		const app = await start({ precompressed: true })
		try {
			const response = await get(app.baseUrl, `${base}/photo.png`, 'gzip')

			expect(response).toMatchObject({ body: 'png bytes', status: 200 })
			expect(response.headers['content-encoding']).toBeUndefined()
		} finally {
			await app.close()
		}
	})

	test('checks every accepted precompressed sidecar, not only the first one', async () => {
		const app = await start({ precompressed: true })
		try {
			const both = await get(app.baseUrl, `${base}/multi.js`, 'br, gzip')
			const brotli = await get(app.baseUrl, `${base}/multi.js`, 'br')

			expect(both.status).toBe(404)
			expect(both.body).not.toContain(SECRET)
			expect(brotli).toMatchObject({ body: 'br body', status: 200 })
			expect(brotli.headers['content-encoding']).toBe('br')
		} finally {
			await app.close()
		}
	})
})

describe('static assets with an empty root', () => {
	let assets: Awaited<ReturnType<typeof createAssets>>
	let workingDirectory: string

	beforeAll(async () => {
		assets = await createAssets()
		workingDirectory = process.cwd()
		process.chdir(assets.root)
	})

	afterAll(async () => {
		process.chdir(workingDirectory)
		await rm(assets.directory, { force: true, recursive: true })
	})

	test('serves a file of the working directory and keeps symlinks inside it', async () => {
		const app = await startApp(new HonoAdapter(), {}, nestApp => {
			nestApp.useStaticAssets('/asset', { path: 'asset.txt', root: '' })
			nestApp.useStaticAssets('/linked', { path: 'linked.txt', root: '' })
		})
		try {
			const asset = await get(app.baseUrl, '/asset')
			const linked = await get(app.baseUrl, '/linked')

			expect(asset).toMatchObject({ body: 'public asset', status: 200 })
			expect(linked.status).toBe(404)
			expect(linked.body).not.toContain(SECRET)
		} finally {
			await app.close()
		}
	})
})

describe('static assets with a symlinked root', () => {
	test('block a link back to the previous release from the first request after a switch', async () => {
		const directory = await mkdtemp(join(tmpdir(), 'hono-static-previous-'))
		const current = join(directory, 'current')
		for (const release of ['r1', 'r2']) {
			await mkdir(join(directory, release))
			await writeFile(join(directory, release, 'file.txt'), release)
			await writeFile(join(directory, release, 'app.js'), release)
		}
		await symlink(
			join(directory, 'r1', 'file.txt'),
			join(directory, 'r2', 'previous.txt')
		)
		await symlink(
			join(directory, 'r1', 'app.js'),
			join(directory, 'r2', 'app.js.gz')
		)
		await symlink(join(directory, 'r1'), current)
		const app = await startApp(new HonoAdapter(), {}, nestApp => {
			nestApp.useStaticAssets(current, { precompressed: true })
		})
		try {
			expect(await get(app.baseUrl, '/file.txt')).toMatchObject({
				body: 'r1',
				status: 200,
			})

			await symlink(join(directory, 'r2'), join(directory, 'next'))
			await rename(join(directory, 'next'), current)

			// Nothing else may be requested before this one.
			expect(await get(app.baseUrl, '/previous.txt')).toMatchObject({
				status: 404,
			})
			expect(await get(app.baseUrl, '/app.js', 'gzip')).toMatchObject({
				status: 404,
			})
			expect(await get(app.baseUrl, '/file.txt')).toMatchObject({
				body: 'r2',
				status: 200,
			})
		} finally {
			await app.close()
			await rm(directory, { force: true, recursive: true })
		}
	})

	test('follow the root to another release, and still block links out of it', async () => {
		const directory = await mkdtemp(join(tmpdir(), 'hono-static-release-'))
		const current = join(directory, 'current')
		await writeFile(join(directory, 'secret.txt'), SECRET)
		for (const release of ['r1', 'r2']) {
			await mkdir(join(directory, release))
			await writeFile(join(directory, release, 'file.txt'), release)
			await symlink(
				join(directory, 'secret.txt'),
				join(directory, release, 'escape.txt')
			)
		}
		await symlink(join(directory, 'r1'), current)
		const app = await startApp(new HonoAdapter(), {}, nestApp => {
			nestApp.useStaticAssets(current)
		})
		try {
			const readRelease = async () => [
				await get(app.baseUrl, '/file.txt'),
				await get(app.baseUrl, '/escape.txt'),
			]
			expect(await readRelease()).toMatchObject([
				{ body: 'r1', status: 200 },
				{ status: 404 },
			])

			// As a deploy does: a new link renamed over the old one.
			await symlink(join(directory, 'r2'), join(directory, 'next'))
			await rename(join(directory, 'next'), current)

			expect(await readRelease()).toMatchObject([
				{ body: 'r2', status: 200 },
				{ status: 404 },
			])
		} finally {
			await app.close()
			await rm(directory, { force: true, recursive: true })
		}
	})
})
