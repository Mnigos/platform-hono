// Shared by bench/matrix.mjs and bench/matrix-app.mjs.

// The `get-security-headers` scenario's response headers, the same on Nest 11
// (a hook) and Nest 12 (`useSecurityHeaders(NEST_12_SECURITY_OPTIONS)`).
export const SECURITY_HEADERS = {
	'cross-origin-opener-policy': 'same-origin',
	'referrer-policy': 'no-referrer',
	'strict-transport-security': 'max-age=31536000; includeSubDomains',
	'x-content-type-options': 'nosniff',
	'x-dns-prefetch-control': 'off',
	'x-frame-options': 'SAMEORIGIN',
}

// Nest 12 `useSecurityHeaders()` options that emit exactly SECURITY_HEADERS:
// the six defaults above stay on, every other helmet default is turned off.
export const NEST_12_SECURITY_OPTIONS = {
	contentSecurityPolicy: false,
	crossOriginEmbedderPolicy: false,
	crossOriginOpenerPolicy: { policy: 'same-origin' },
	crossOriginResourcePolicy: false,
	originAgentCluster: false,
	referrerPolicy: { policy: 'no-referrer' },
	strictTransportSecurity: { includeSubDomains: true, maxAge: 31_536_000 },
	xContentTypeOptions: true,
	xDnsPrefetchControl: { allow: false },
	xDownloadOptions: false,
	xFrameOptions: { action: 'sameorigin' },
	xPermittedCrossDomainPolicies: false,
	xPoweredBy: false,
	xXssProtection: false,
}

// Headers Nest 12's defaults add that the scenario must not send.
export const EXCLUDED_SECURITY_HEADERS = [
	'content-security-policy',
	'cross-origin-resource-policy',
	'origin-agent-cluster',
	'x-download-options',
	'x-permitted-cross-domain-policies',
	'x-xss-protection',
]
