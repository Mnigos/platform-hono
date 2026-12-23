import type { RequestSizeLimit } from '../options'

interface NormalizedSizeLimit {
	limit: RequestSizeLimit
	path: string
}

/**
 * The normalization of a configured array and a snapshot of what it was
 * computed from: the entries and their raw paths. The arrays are adapter
 * options, read on every request with a body; one changed in place (`push`,
 * `splice`, a replaced entry or path, a `delete`d entry) is normalized again
 * on its next use. Holes of a sparse array are skipped, as `filter()` does.
 */
class NormalizedEntries<Source, Entry> {
	readonly normalized: Entry[]
	readonly paths: string[]
	readonly sources: Source[]

	constructor(
		sources: readonly Source[],
		paths: string[],
		normalized: Entry[]
	) {
		this.normalized = normalized
		this.paths = paths
		// `slice()` keeps holes, unlike a spread.
		this.sources = sources.slice()
	}

	/** Whether `sources` still holds the same entries with the same paths. */
	matches(sources: readonly Source[], getPath: (source: Source) => string) {
		const { length } = sources
		if (length !== this.sources.length) return false
		for (let index = 0; index < length; index++) {
			const present = index in sources
			if (present !== index in this.sources) return false
			if (!present) continue
			const source = sources[index] as Source
			if (source !== this.sources[index]) return false
			if (getPath(source) !== this.paths[index]) return false
		}
		return true
	}
}

const normalizedSizeLimits = new WeakMap<
	readonly RequestSizeLimit[],
	NormalizedEntries<RequestSizeLimit, NormalizedSizeLimit>
>()
const normalizedPaths = new WeakMap<
	readonly string[],
	NormalizedEntries<string, string>
>()

const getLimitPath = (limit: RequestSizeLimit) => limit.path
const getPath = (path: string) => path

/** Longest normalized path first; equal lengths keep the configured order. */
function getNormalizedSizeLimits(
	requestSizeLimits: readonly RequestSizeLimit[]
) {
	const cached = normalizedSizeLimits.get(requestSizeLimits)
	if (cached?.matches(requestSizeLimits, getLimitPath)) return cached.normalized
	const paths: string[] = []
	const normalized: NormalizedSizeLimit[] = []
	for (let index = 0; index < requestSizeLimits.length; index++) {
		if (!(index in requestSizeLimits)) continue
		const limit = requestSizeLimits[index] as RequestSizeLimit
		const path = getLimitPath(limit)
		paths[index] = path
		normalized.push({ limit, path: normalizeRoutePath(path) })
	}
	normalized.sort((left, right) => right.path.length - left.path.length)
	normalizedSizeLimits.set(
		requestSizeLimits,
		new NormalizedEntries(requestSizeLimits, paths, normalized)
	)
	return normalized
}

function getNormalizedPaths(paths: readonly string[]) {
	const cached = normalizedPaths.get(paths)
	if (cached?.matches(paths, getPath)) return cached.normalized
	const normalized: string[] = []
	for (let index = 0; index < paths.length; index++)
		if (index in paths)
			normalized.push(normalizeRoutePath(paths[index] as string))
	normalizedPaths.set(
		paths,
		new NormalizedEntries(paths, paths.slice(), normalized)
	)
	return normalized
}

function matchesNormalizedPath(pathname: string, configuredPath: string) {
	return (
		configuredPath === '/' ||
		pathname === configuredPath ||
		pathname.startsWith(`${configuredPath}/`)
	)
}

/**
 * Selects the most specific matching request size limit so broad upload limits
 * cannot shadow stricter nested route policies.
 */
export function getRequestSizeLimit(
	pathname: string,
	requestSizeLimits: readonly RequestSizeLimit[] = []
) {
	if (requestSizeLimits.length === 0) return
	const normalizedPathname = normalizeRoutePath(pathname)
	for (const { limit, path } of getNormalizedSizeLimits(requestSizeLimits))
		if (matchesNormalizedPath(normalizedPathname, path)) return limit
}

/**
 * Whether a path matches any of the configured paths (see `isPathMatch`).
 */
export function isAnyPathMatch(pathname: string, paths: readonly string[]) {
	if (paths.length === 0) return false
	const normalizedPathname = normalizeRoutePath(pathname)
	return getNormalizedPaths(paths).some(path =>
		matchesNormalizedPath(normalizedPathname, path)
	)
}

/**
 * Matches exact paths or segment descendants. For example, `/api/auth` matches
 * `/api/auth/session`, but not `/api/authentication`.
 */
export function isPathMatch(pathname: string, configuredPath: string) {
	return matchesNormalizedPath(
		normalizeRoutePath(pathname),
		normalizeRoutePath(configuredPath)
	)
}

function normalizeRoutePath(path: string) {
	if (!path || path === '/') return '/'

	const protectedPercentPath = path.replace(/%25/gi, '%2525')
	let normalizedPath = protectedPercentPath
	try {
		normalizedPath = decodeURI(protectedPercentPath)
	} catch {
		normalizedPath = protectedPercentPath.replace(
			/(?:%[\da-f]{2})+/gi,
			encodedValue => {
				try {
					return decodeURI(encodedValue)
				} catch {
					return encodedValue
				}
			}
		)
	}

	normalizedPath = normalizedPath.replace(/%[\da-f]{2}/gi, value =>
		value.toUpperCase()
	)
	while (normalizedPath.length > 1 && normalizedPath.endsWith('/'))
		normalizedPath = normalizedPath.slice(0, -1)

	return normalizedPath
}
