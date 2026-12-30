import { realpath, stat } from 'node:fs/promises'
import { join, resolve, sep } from 'node:path'
import {
	type ServeStaticOptions,
	serveStatic,
} from '@hono/node-server/serve-static'
import type { Context, Hono } from 'hono'
import { getMimeType } from 'hono/utils/mime'
import { createResponse, finalizeResponse } from './response'

/**
 * How requests for dotfiles (a path segment starting with `.`) are handled,
 * as in Express `serve-static`: `'ignore'` passes them on as not found,
 * `'deny'` answers `403`, `'allow'` serves them. The policy covers the
 * request path, a configured `path`, and the directory `index` file. Only a
 * leading `.well-known` segment is exempt: `/.well-known/security.txt` is
 * always served, `/.well-known/.secret` follows the policy.
 */
export type StaticDotfiles = 'allow' | 'deny' | 'ignore'

export interface StaticAssetsOptions extends ServeStaticOptions {
	/** Defaults to `'ignore'`. */
	dotfiles?: StaticDotfiles
	prefix?: string
}

/** `serveStatic()`'s precompressed sidecars, in the order it picks them. */
const PRECOMPRESSED_FILES = [
	['br', '.br'],
	['zstd', '.zst'],
	['gzip', '.gz'],
] as const

/**
 * The types `serveStatic()` looks up precompressed sidecars for, copied from
 * `@hono/node-server/serve-static`, which does not export it.
 */
const COMPRESSIBLE_CONTENT_TYPE_REGEX =
	/^\s*(?:text\/[^;\s]+|application\/(?:javascript|json|xml|xml-dtd|ecmascript|dart|postscript|rtf|tar|toml|vnd\.dart|vnd\.ms-fontobject|vnd\.ms-opentype|wasm|x-httpd-php|x-javascript|x-ns-proxy-autoconfig|x-sh|x-tar|x-virtualbox-hdd|x-virtualbox-ova|x-virtualbox-ovf|x-virtualbox-vbox|x-virtualbox-vdi|x-virtualbox-vhd|x-virtualbox-vmdk|x-www-form-urlencoded)|font\/(?:otf|ttf)|image\/(?:bmp|vnd\.adobe\.photoshop|vnd\.microsoft\.icon|vnd\.ms-dds|x-icon|x-ms-bmp)|message\/rfc822|model\/gltf-binary|x-shader\/x-fragment|x-shader\/x-vertex|[^;\s]+?\+(?:json|text|xml|yaml))(?:[;\s]|$)/i

/** Paths `serveStatic()` rejects itself before touching the file system. */
const UNSAFE_PATH_REGEX = /(?:^|[/\\])\.{1,2}(?:$|[/\\])|[/\\]{2,}|\\/
const SEGMENT_SEPARATOR_REGEX = /[/\\]/
const WELL_KNOWN = '.well-known'

/** What to do with a request: answer `403`, let `serveStatic()` run, or pass it on. */
type Verdict = 'deny' | 'serve' | 'skip'

/** `serveStatic()`'s `decodeURI()` that keeps undecodable sequences. */
function tryDecodeURI(path: string) {
	try {
		return decodeURI(path)
	} catch {
		return path.replace(/(?:%[\da-f]{2})+/gi, encoded => {
			try {
				return decodeURI(encoded)
			} catch {
				return encoded
			}
		})
	}
}

/**
 * Whether a path has a dotfile segment. A leading `.well-known` segment is
 * exempt where `allowWellKnown` is set (a request or configured path, not an
 * index file name).
 */
function hasDotfileSegment(path: string, allowWellKnown = true) {
	const segments = path.split(SEGMENT_SEPARATOR_REGEX).filter(Boolean)
	return segments.some(
		(segment, index) =>
			segment.length > 1 &&
			segment.startsWith('.') &&
			!(allowWellKnown && index === 0 && segment === WELL_KNOWN)
	)
}

/** The verdict for a dotfile under the policy; `undefined` serves it on. */
function checkDotfiles(
	path: string,
	dotfiles: StaticDotfiles,
	allowWellKnown?: boolean
): Verdict | undefined {
	if (dotfiles === 'allow' || !hasDotfileSegment(path, allowWellKnown)) return
	return dotfiles === 'deny' ? 'deny' : 'skip'
}

async function getStats(path: string) {
	try {
		return await stat(path)
	} catch {
		return
	}
}

function isInside(path: string, root: string) {
	return (
		path === root || path.startsWith(root.endsWith(sep) ? root : root + sep)
	)
}

/** A path after following symlinks; `undefined` when it does not exist. */
async function getRealPath(path: string) {
	try {
		return await realpath(path)
	} catch {
		return
	}
}

/** Whether a file, after following symlinks, is inside the real root. */
async function containsFile(realRoot: string, path: string) {
	const file = await getRealPath(path)
	return file !== undefined && isInside(file, realRoot)
}

/**
 * The asset root, resolved lexically once, and through symlinks for every
 * request: a deploy may point a symlinked root (`/app/current`) at another
 * directory, whose links back to the previous one lead outside the root.
 */
class StaticRoot {
	readonly path: string
	private readonly resolvedPath: string

	constructor(path: string) {
		this.path = path
		this.resolvedPath = resolve(path)
	}

	containsLexically(path: string) {
		return isInside(resolve(path), this.resolvedPath)
	}

	/** The directory the root points at now, for one request's checks. */
	getRealRoot() {
		// The resolved root: `realpath('')` fails, while `''` means the
		// working directory.
		return getRealPath(this.resolvedPath)
	}
}

function getAcceptedEncodings(ctx: Context) {
	return new Set(
		ctx.req
			.header('accept-encoding')
			?.split(',')
			.map(encoding => encoding.trim())
	)
}

/** Whether `serveStatic()` looks for precompressed sidecars of a file. */
function isCompressible(file: string) {
	const mimeType = getMimeType(file)
	return (
		!mimeType ||
		mimeType === 'application/octet-stream' ||
		COMPRESSIBLE_CONTENT_TYPE_REGEX.test(mimeType)
	)
}

/**
 * Whether every precompressed sidecar `serveStatic()` could send stays
 * inside the root: each existing one of an encoding the client accepts, not
 * only the first, so a sidecar that appears between the check and the read
 * was checked too. Files `serveStatic()` sends uncompressed have none.
 */
async function containsPrecompressedFiles(
	ctx: Context,
	file: string,
	realRoot: string
) {
	if (!isCompressible(file)) return true
	const accepted = getAcceptedEncodings(ctx)
	for (const [encoding, extension] of PRECOMPRESSED_FILES) {
		if (!accepted.has(encoding)) continue
		const sidecar = file + extension
		if ((await getStats(sidecar)) && !(await containsFile(realRoot, sidecar)))
			return false
	}
	return true
}

/**
 * The request path `serveStatic()` resolves, as it does: a configured `path`
 * (when not empty), or the decoded request path through `rewriteRequestPath`.
 * `undefined` for a path `serveStatic()` rejects itself.
 */
function getRequestPath(ctx: Context, options: ServeStaticOptions) {
	if (options.path) return options.path
	const filename = tryDecodeURI(ctx.req.path)
	if (UNSAFE_PATH_REGEX.test(filename)) return
	return options.rewriteRequestPath
		? options.rewriteRequestPath(filename, ctx)
		: filename
}

/**
 * Checks the file `serveStatic()` would send for a request before it opens
 * it, resolving the path as it does: the dotfiles policy, then lexical
 * containment, then, for an existing file, the directory index file (also
 * under the dotfiles policy), and every precompressed sidecar it could pick,
 * containment after following symlinks. All of them are compared with the root
 * as it was resolved once for this request. A file that does not exist is left
 * to `serveStatic()`, which answers not found.
 */
async function checkStaticFile(
	ctx: Context,
	options: ServeStaticOptions,
	dotfiles: StaticDotfiles,
	root: StaticRoot
): Promise<Verdict> {
	const requestPath = getRequestPath(ctx, options)
	if (requestPath === undefined) return 'serve'
	const dotfile = checkDotfiles(requestPath, dotfiles)
	if (dotfile) return dotfile
	let file = join(root.path, requestPath)
	if (!root.containsLexically(file)) return 'skip'
	let stats = await getStats(file)
	if (stats?.isDirectory()) {
		const index = options.index ?? 'index.html'
		const indexDotfile = checkDotfiles(index, dotfiles, false)
		if (indexDotfile) return indexDotfile
		file = join(file, index)
		stats = await getStats(file)
	}
	if (!stats) return 'serve'
	const realRoot = await root.getRealRoot()
	if (realRoot === undefined || !(await containsFile(realRoot, file)))
		return 'skip'
	if (
		options.precompressed &&
		!(await containsPrecompressedFiles(ctx, file, realRoot))
	)
		return 'skip'
	return 'serve'
}

/**
 * Makes `rewriteRequestPath` run at most once per request, so the check and
 * `serveStatic()` resolve the same path even for a rewrite that answers
 * differently on a second call. Options without one are kept as they are.
 */
function memoizeRewrite(options: ServeStaticOptions) {
	const rewrite = options.rewriteRequestPath
	if (!rewrite) return options
	const rewritten = new WeakMap<Context, string>()
	return {
		...options,
		rewriteRequestPath: (path: string, ctx: Context) => {
			let result = rewritten.get(ctx)
			if (result === undefined) {
				result = rewrite(path, ctx)
				rewritten.set(ctx, result)
			}
			return result
		},
	}
}

function createStaticMiddleware(
	options: ServeStaticOptions,
	dotfiles: StaticDotfiles
) {
	const staticOptions = memoizeRewrite(options)
	const middleware = serveStatic(staticOptions)
	const root = new StaticRoot(options.root || '')
	return async (ctx: Context, next: () => Promise<void>) => {
		if (ctx.req.method !== 'GET' && ctx.req.method !== 'HEAD') return next()
		if (!ctx.finalized) {
			const verdict = await checkStaticFile(ctx, staticOptions, dotfiles, root)
			if (verdict === 'skip') return next()
			if (verdict === 'deny')
				return finalizeResponse(ctx, new Response('Forbidden', { status: 403 }))
		}
		let continued = false
		const response = await middleware(ctx, async () => {
			continued = true
			await next()
		})
		if (continued || !(response instanceof Response)) return response

		return finalizeResponse(ctx, createResponse(ctx, response))
	}
}

/**
 * Registers Nest `useStaticAssets()` on Hono. Without an explicit `root`, the
 * asset directory is `rootPath` and requests are matched under `prefix`.
 * Every file is checked before it is served (see `checkStaticFile`): a file
 * outside the root, also through a symlink, is not served.
 */
export function registerStaticAssets(
	hono: Hono,
	rootPath: string,
	options: StaticAssetsOptions = {}
) {
	const { dotfiles = 'ignore', prefix, ...staticOptions } = options
	if (staticOptions.root !== undefined) {
		hono.use(rootPath, createStaticMiddleware(staticOptions, dotfiles))
		return
	}

	const staticPrefix = normalizeStaticPrefix(prefix ?? '')
	const rewriteRequestPath = staticOptions.rewriteRequestPath
	const middleware = createStaticMiddleware(
		{
			...staticOptions,
			rewriteRequestPath: (requestPath, ctx) => {
				const pathWithoutPrefix = staticPrefix
					? requestPath.slice(staticPrefix.length) || '/'
					: requestPath
				return rewriteRequestPath
					? rewriteRequestPath(pathWithoutPrefix, ctx)
					: pathWithoutPrefix
			},
			root: rootPath,
		},
		dotfiles
	)

	if (staticPrefix) hono.use(`${staticPrefix}/*`, middleware)
	else hono.use(middleware)
}

function normalizeStaticPrefix(prefix: string) {
	const normalized = `/${prefix.replace(/^\/+|\/+$/g, '')}`
	return normalized === '/' ? '' : normalized
}
