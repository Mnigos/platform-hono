/**
 * An unread copy of a request whose body was already read, with the same
 * metadata and the exact body bytes.
 */
export function createUnreadRequest(
	rawRequest: Request,
	body: Uint8Array<ArrayBuffer>
) {
	const { method } = rawRequest
	return new Request(rawRequest.url, {
		body: method === 'GET' || method === 'HEAD' ? undefined : body,
		headers: rawRequest.headers,
		method,
		signal: rawRequest.signal,
	})
}
