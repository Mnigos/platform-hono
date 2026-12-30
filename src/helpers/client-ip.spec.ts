import type { Context } from 'hono'
import { extractClientIp } from './client-ip'

function createContext(
	headers: Record<string, string>,
	remoteAddress?: string
) {
	return {
		env: remoteAddress
			? {
					incoming: {
						socket: {
							remoteAddress,
							remoteFamily: remoteAddress.includes(':') ? 'IPv6' : 'IPv4',
							remotePort: 4321,
						},
					},
				}
			: {},
		req: { raw: new Request('http://localhost/', { headers }) },
	} as unknown as Context
}

describe('client IP extraction', () => {
	test('does not trust forwarded headers by default', () => {
		const ctx = createContext(
			{ 'x-forwarded-for': '203.0.113.10' },
			'198.51.100.20'
		)

		expect(extractClientIp(ctx, {})).toBe('198.51.100.20')
	})

	test('selects proxy addresses from the trusted edge', () => {
		const ctx = createContext({
			'x-forwarded-for': '203.0.113.10, 10.0.0.1',
		})

		expect(extractClientIp(ctx, { trustProxy: true })).toBe('10.0.0.1')
		expect(extractClientIp(ctx, { trustProxy: { trustedHops: 2 } })).toBe(
			'203.0.113.10'
		)
	})

	test('uses and normalizes configured trusted proxy headers', () => {
		const ctx = createContext({
			'cf-connecting-ip': '203.0.113.10',
			'x-real-ip': '198.51.100.2:443',
		})

		expect(
			extractClientIp(ctx, { trustProxy: { headers: ['x-real-ip'] } })
		).toBe('198.51.100.2')
	})

	test('limits which proxy headers are trusted', () => {
		const directIp = '198.51.100.20'

		expect(
			extractClientIp(
				createContext({ 'cf-connecting-ip': '203.0.113.10' }, directIp),
				{ trustProxy: true }
			)
		).toBe(directIp)
		expect(
			extractClientIp(
				createContext({ 'x-forwarded-for': '203.0.113.10' }, directIp),
				{ trustProxy: { headers: [] } }
			)
		).toBe(directIp)
	})

	test('parses Forwarded header values safely', () => {
		const ctx = createContext({
			forwarded: 'for="[2001:db8::1]:443";proto=https, for=198.51.100.1',
		})

		expect(
			extractClientIp(ctx, {
				trustProxy: { headers: ['forwarded'], trustedHops: 2 },
			})
		).toBe('2001:db8::1')
	})

	test('ignores malformed forwarded IP values', () => {
		const ctx = createContext(
			{ 'x-forwarded-for': '203.0.113.10, not-an-ip' },
			'198.51.100.20'
		)

		expect(extractClientIp(ctx, { trustProxy: true })).toBe('198.51.100.20')
	})

	test('ignores empty forwarded IP values', () => {
		const ctx = createContext({ forwarded: 'for=' })

		expect(
			extractClientIp(ctx, { trustProxy: { headers: ['forwarded'] } })
		).toBeUndefined()
	})

	test('reads the direct client address from the Bun server', () => {
		const requestIP = vi.fn(() => ({ address: '::ffff:198.51.100.20' }))
		const raw = new Request('http://localhost/')
		const ctx = {
			env: { requestIP, timeout: vi.fn() },
			req: { header: () => undefined, raw },
		} as unknown as Context

		expect(extractClientIp(ctx, {})).toBe('::ffff:198.51.100.20')
		expect(requestIP).toHaveBeenCalledWith(raw)
	})
	test('splits Forwarded elements and parameters outside quoted strings', () => {
		const ctx = createContext({
			forwarded:
				'for="[2001:db8::1]:443";proto=https;by="a,b;c", for=198.51.100.1',
		})

		expect(
			extractClientIp(ctx, {
				trustProxy: { headers: ['Forwarded'], trustedHops: 2 },
			})
		).toBe('2001:db8::1')
	})

	test('keeps escaped quotes inside a quoted Forwarded value', () => {
		const ctx = createContext(
			{
				forwarded: 'for="\\", for=203.0.113.9", for=198.51.100.1',
			},
			'192.0.2.20'
		)

		expect(
			extractClientIp(ctx, { trustProxy: { headers: ['forwarded'] } })
		).toBe('198.51.100.1')
		expect(
			extractClientIp(ctx, {
				trustProxy: { headers: ['forwarded'], trustedHops: 2 },
			})
		).toBe('192.0.2.20')
	})

	test.each([
		['forwarded', 'for=203.0.113.9, , for=198.51.100.1'],
		['forwarded', 'for=203.0.113.9, proto=https, for=198.51.100.1'],
		['x-forwarded-for', '203.0.113.9, , 198.51.100.1'],
	])('uses the direct peer when the trusted %s hop slot is empty', (header, value) => {
		const ctx = createContext({ [header]: value }, '192.0.2.20')

		expect(
			extractClientIp(ctx, {
				trustProxy: { headers: [header], trustedHops: 2 },
			})
		).toBe('192.0.2.20')
	})

	test.each([
		['x-forwarded-for', '", 203.0.113.7'],
		['forwarded', 'for=", for=203.0.113.7'],
		['forwarded', 'for=", for="203.0.113.7:4711";by="203.0.113.8"'],
		['forwarded', 'for="a\\, for=203.0.113.7;proto=https'],
	])('reads the entry the proxy appended to a client %s with an unterminated quote: %s', (header, value) => {
		const ctx = createContext({ [header]: value }, '127.0.0.1')

		expect(extractClientIp(ctx, { trustProxy: { headers: [header] } })).toBe(
			'203.0.113.7'
		)
	})

	test('does not fall back to a client X-Forwarded-For for a Forwarded with an unterminated quote', () => {
		const ctx = createContext(
			{
				forwarded: 'for=", for=203.0.113.7',
				'x-forwarded-for': '10.9.9.9',
			},
			'127.0.0.1'
		)

		expect(
			extractClientIp(ctx, {
				trustProxy: { headers: ['forwarded', 'x-forwarded-for'] },
			})
		).toBe('203.0.113.7')
	})

	test('skips a Forwarded entry whose own value has an unterminated quote', () => {
		const forwarded = 'for=203.0.113.9, for="198.51.100.1, for=192.0.2.5'
		const ctx = createContext({ forwarded }, '192.0.2.20')
		const withFallback = createContext(
			{ forwarded, 'x-forwarded-for': '203.0.113.50, 198.51.100.7' },
			'192.0.2.20'
		)

		expect(
			extractClientIp(ctx, {
				trustProxy: { headers: ['forwarded'], trustedHops: 2 },
			})
		).toBe('192.0.2.20')
		expect(
			extractClientIp(withFallback, {
				trustProxy: {
					headers: ['forwarded', 'x-forwarded-for'],
					trustedHops: 2,
				},
			})
		).toBe('203.0.113.50')
	})

	test('reads proxy headers from Node headers without Fetch headers', () => {
		const ctx = {
			env: {
				incoming: {
					headers: { 'x-forwarded-for': '203.0.113.10' },
					socket: { remoteAddress: '198.51.100.20', remotePort: 4321 },
				},
			},
			req: {
				raw: {
					get headers(): never {
						throw new Error('Fetch headers read')
					},
				},
			},
		} as unknown as Context

		expect(
			extractClientIp(ctx, { trustProxy: true }, new Request('http://x/'))
		).toBe('203.0.113.10')
	})
})
