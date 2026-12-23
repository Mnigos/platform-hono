import { getPath } from 'hono/utils/url'
import {
	getRawTargetPath,
	getVerbatimPath,
	guardRequestTarget,
	isUnsafeRequestTarget,
	isVerbatimHost,
} from './node-request-target'

describe('verbatim Node request targets', () => {
	test.each([
		'/',
		'/users/42',
		'/Users',
		'/users/42?sort=asc&tags=a,b#top',
		'/a//b/',
		'/a.b/.../c',
		'/a#fragment',
		'/a+b;v=1',
	])('uses the same path as Hono for %s', target => {
		const request = { url: `http://localhost${target}` } as Request
		expect(getVerbatimPath(target)).toBe(getPath(request))
	})

	test.each([
		'http://example.com/users',
		'*',
		'users/42',
		'/caf%C3%A9',
		'/café',
		'/a\\b',
		'/a b',
		'/a/./b',
		'/a/../b',
		'/a/..',
		'/a/.?q=x',
		'/a?next=/../private',
	])('requires fallback for %s', target => {
		expect(getVerbatimPath(target)).toBeUndefined()
	})

	test.each([
		'localhost',
		'example.com',
		'127.0.0.1:3000',
		'api_test.local:59999',
	])('accepts host %s without URL normalization', host => {
		expect(isVerbatimHost(host)).toBe(true)
		expect(new URL(`http://${host}/`).host).toBe(host)
	})

	test.each([
		'',
		'LOCALHOST',
		'example.com:80',
		'example.com:999',
		'example.com:65536',
		'[::1]:3000',
		'user@example.com',
		'example.com/path',
		'example.com?query',
		'example.com#fragment',
		'example.com\\path',
	])('requires fallback for host %s', host => {
		expect(isVerbatimHost(host)).toBe(false)
	})
})

describe('request target guard', () => {
	test.each([
		['/a/b', '/a/b'],
		['/a/b?x=/../y#z', '/a/b'],
		['/a#/../b', '/a'],
		['http://host/a/b?x', '/a/b'],
		['HTTPS://host:8443/a', '/a'],
		['http://host?x=/../y', ''],
		['http://host', ''],
		['*', '*'],
	])('reads the path of %s as %s', (target, path) => {
		expect(getRawTargetPath(target)).toBe(path)
	})

	test.each([
		'/a\\b',
		'/a/../b',
		'/a/..',
		'..',
		'/a/./b',
		'/a/%2e%2e/b',
		'/a/.%2e/b',
		'/a/%2e./b',
		'/a/%2E%2E/b',
		'/a/%2e',
		'http://host/a/../b',
		'http://host/a\\b?x',
	])('rejects %s', target => {
		expect(isUnsafeRequestTarget('GET', target)).toBe(true)
	})

	test.each([
		'/',
		'/a?path=C:\\Users',
		'/a?next=/../b',
		'/.well-known/acme',
		'/file/.json',
		'/a/...',
		'/a/..b',
		'/a/.%2ex',
		'/a%5Cb',
		'/a/%2e%2fb',
		'http://host?x=/../y',
		undefined,
	])('allows %s', target => {
		expect(isUnsafeRequestTarget('GET', target)).toBe(false)
	})

	test('allows OPTIONS *', () => {
		expect(isUnsafeRequestTarget('OPTIONS', '*')).toBe(false)
	})

	test('answers an unsafe target with 400 without calling the listener', () => {
		const listener = vi.fn()
		const writeHead = vi.fn()
		const end = vi.fn()
		const guarded = guardRequestTarget(listener)

		guarded({ method: 'GET', url: '/a/../b' }, { end, writeHead })
		guarded({ method: 'GET', url: '/a/b' }, { end, writeHead })

		expect(writeHead).toHaveBeenCalledExactlyOnceWith(400, {
			'content-length': 11,
			'content-type': 'text/plain',
		})
		expect(end).toHaveBeenCalledExactlyOnceWith('Bad Request')
		expect(listener).toHaveBeenCalledExactlyOnceWith(
			{ method: 'GET', url: '/a/b' },
			{ end, writeHead }
		)
	})
})
