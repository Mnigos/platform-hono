import { getRequestHostname } from './request'

const FALLBACK_URL = 'http://fallback.test/'

describe('getRequestHostname', () => {
	test.each([
		['example.test', 'example.test'],
		['Example.TEST:8080', 'example.test'],
		['[::1]:3000', '[::1]'],
	])('reads the host name of Host %s', (host, expected) => {
		expect(getRequestHostname(host, FALLBACK_URL)).toBe(expected)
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
		expect(getRequestHostname(host, FALLBACK_URL)).toBe('fallback.test')
	})

	test('returns an empty host name when neither can be parsed', () => {
		expect(getRequestHostname('[::1', '/relative')).toBe('')
	})
})
