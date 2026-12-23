import type { Context } from 'hono'
import { getRequestHostname } from './request'

function createRequest(
	host: string | undefined,
	url = 'http://fallback.test/'
) {
	return { header: () => host, url } as unknown as Context['req']
}

describe('getRequestHostname', () => {
	test.each([
		['example.test', 'example.test'],
		['Example.TEST:8080', 'example.test'],
		['[::1]:3000', '[::1]'],
	])('reads the host name of Host %s', (host, expected) => {
		expect(getRequestHostname(createRequest(host))).toBe(expected)
	})

	test.each([
		'user@evil.test',
		'evil.test/path',
		'evil.test?x=1',
		'evil.test#x',
		'evil.test\\x',
		'bad host',
		'a.test, b.test',
		'[::1',
		'host:99999',
	])('falls back to the URL host name for a malformed Host %s', host => {
		expect(getRequestHostname(createRequest(host))).toBe('fallback.test')
	})

	test('returns an empty host name when neither can be parsed', () => {
		expect(getRequestHostname(createRequest('[::1', '/relative'))).toBe('')
	})
})
