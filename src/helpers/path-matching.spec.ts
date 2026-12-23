import type { RequestSizeLimit } from '../options'
import {
	getRequestSizeLimit,
	isAnyPathMatch,
	isPathMatch,
} from './path-matching'

describe('path matching helpers', () => {
	test('matches exact paths and segment descendants', () => {
		expect(isPathMatch('/api/auth', '/api/auth')).toBe(true)
		expect(isPathMatch('/api/auth/session', '/api/auth')).toBe(true)
		expect(isPathMatch('/api/authentication', '/api/auth')).toBe(false)
	})

	test('normalizes trailing slashes and root paths', () => {
		expect(isPathMatch('/api/auth/', '/api/auth')).toBe(true)
		expect(isPathMatch('/api/auth///', '/api/auth/')).toBe(true)
		expect(isPathMatch('/anything', '/')).toBe(true)
		expect(isPathMatch('/anything', '')).toBe(true)
	})

	test.each<[string, string, boolean]>([
		['/api/%75ploads/avatar', '/api/uploads', true],
		['/api/uploads/avatar', '/api/%75ploads', true],
		['/caf%C3%A9/menu', '/caf%C3%A9', true],
		['/api%2Fadmin/users', '/api/admin', false],
		['/api%2fadmin/users', '/api%2Fadmin', true],
		['/api/%zz/users', '/api/users', false],
		['/api/%75ploads/%zz', '/api/uploads', true],
		['/api/%2575ploads', '/api/uploads', false],
	])('matches encoded path %s against %s', (pathname, configuredPath, expected) => {
		expect(isPathMatch(pathname, configuredPath)).toBe(expected)
	})

	test('selects the longest matching request size limit', () => {
		const requestSizeLimits: RequestSizeLimit[] = [
			{ path: '/api', maxBytes: 100 },
			{ path: '/api/uploads/images', maxBytes: 10 },
			{ path: '/api/uploads', maxBytes: 50 },
		]

		expect(
			getRequestSizeLimit('/api/uploads/images/avatar', requestSizeLimits)
		).toEqual({ path: '/api/uploads/images', maxBytes: 10 })
	})

	test('does not match sibling path prefixes for request size limits', () => {
		expect(
			getRequestSizeLimit('/api/authentication', [
				{ path: '/api/auth', maxBytes: 10 },
			])
		).toBeUndefined()
	})

	test('selects limits for canonicalized request and configured paths', () => {
		const limits: RequestSizeLimit[] = [
			{ path: '/api', maxBytes: 100 },
			{ path: '/api/%75ploads', maxBytes: 10 },
		]

		expect(getRequestSizeLimit('/api/uplo%61ds/avatar', limits)).toEqual({
			path: '/api/%75ploads',
			maxBytes: 10,
		})
	})
	test('normalizes and sorts each configured limit list once while it is unchanged', () => {
		let pathReads = 0
		const broad: RequestSizeLimit = {
			maxBytes: 100,
			get path() {
				pathReads += 1
				return '/api'
			},
		}
		const nested: RequestSizeLimit = { maxBytes: 10, path: '/api/uploads/' }
		const limits = [broad, nested]
		const decodeSpy = vi.spyOn(globalThis, 'decodeURI')

		for (let index = 0; index < 3; index++) {
			expect(getRequestSizeLimit('/api/uploads/avatar', limits)).toBe(nested)
			expect(getRequestSizeLimit('/api/users', limits)).toBe(broad)
		}
		// One decode per looked-up pathname plus one per configured path, once.
		expect(decodeSpy).toHaveBeenCalledTimes(6 + 2)
		// The snapshot check reads each path once per lookup.
		expect(pathReads).toBe(6)
		expect(limits).toEqual([broad, nested])
		decodeSpy.mockRestore()
	})

	test('keeps the configured order for equally specific limits', () => {
		const first: RequestSizeLimit = { maxBytes: 1, path: '/api' }
		const second: RequestSizeLimit = { maxBytes: 2, path: '/api/' }

		expect(getRequestSizeLimit('/api/x', [first, second])).toBe(first)
		expect(getRequestSizeLimit('/api/x', [second, first])).toBe(second)
	})

	test('matches any of several configured paths', () => {
		const paths = ['/api/auth', '/webhooks/']

		expect(isAnyPathMatch('/webhooks/stripe', paths)).toBe(true)
		expect(isAnyPathMatch('/api/auth/session', paths)).toBe(true)
		expect(isAnyPathMatch('/api/authentication', paths)).toBe(false)
		expect(isAnyPathMatch('/anything', [])).toBe(false)
	})

	test('normalizes a request size limit array again after it changed in place', () => {
		const limits: RequestSizeLimit[] = [{ path: '/api', maxBytes: 100 }]

		expect(getRequestSizeLimit('/api/uploads/a', limits)?.maxBytes).toBe(100)

		limits.push({ path: '/api/%75ploads', maxBytes: 10 })
		expect(getRequestSizeLimit('/api/uploads/a', limits)?.maxBytes).toBe(10)

		;(limits[1] as RequestSizeLimit).path = '/api/other'
		expect(getRequestSizeLimit('/api/uploads/a', limits)?.maxBytes).toBe(100)

		limits.splice(0, 2, { path: '/api/uploads', maxBytes: 5 })
		expect(getRequestSizeLimit('/api/uploads/a', limits)?.maxBytes).toBe(5)
		expect(getRequestSizeLimit('/api/other', limits)).toBeUndefined()
	})

	test('normalizes a path array again after it changed in place', () => {
		const paths = ['/webhooks']

		expect(isAnyPathMatch('/api/raw', paths)).toBe(false)

		paths.push('/api/%72aw')
		expect(isAnyPathMatch('/api/raw', paths)).toBe(true)

		paths[1] = '/api/other'
		expect(isAnyPathMatch('/api/raw', paths)).toBe(false)

		paths.splice(0, 1)
		expect(isAnyPathMatch('/webhooks/stripe', paths)).toBe(false)
		expect(isAnyPathMatch('/api/other', paths)).toBe(true)
	})

	test('skips holes left by delete in a request size limit array', () => {
		const limits: RequestSizeLimit[] = [
			{ path: '/api/uploads', maxBytes: 5 },
			{ path: '/api', maxBytes: 100 },
		]

		expect(getRequestSizeLimit('/api/uploads/a', limits)?.maxBytes).toBe(5)

		// biome-ignore lint/performance/noDelete: only delete leaves a hole
		delete limits[0]
		expect(getRequestSizeLimit('/api/uploads/a', limits)?.maxBytes).toBe(100)
		expect(getRequestSizeLimit('/other', limits)).toBeUndefined()

		limits[0] = { path: '/api/uploads', maxBytes: 7 }
		expect(getRequestSizeLimit('/api/uploads/a', limits)?.maxBytes).toBe(7)
	})

	test('skips holes left by delete in a path array', () => {
		const skipPaths = ['/webhooks', '/api/raw']

		expect(isAnyPathMatch('/webhooks/stripe', skipPaths)).toBe(true)

		// biome-ignore lint/performance/noDelete: only delete leaves a hole
		delete skipPaths[0]
		expect(isAnyPathMatch('/webhooks/stripe', skipPaths)).toBe(false)
		expect(isAnyPathMatch('/api/raw', skipPaths)).toBe(true)

		skipPaths[0] = '/webhooks'
		expect(isAnyPathMatch('/webhooks/stripe', skipPaths)).toBe(true)
	})
})
