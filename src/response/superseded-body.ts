/**
 * Cancels the unread stream of a response another one replaced before it was
 * sent, so its source is released and its client-disconnect listeners on a
 * keep-alive socket are removed instead of waiting for the socket to close.
 * A body the new response reuses, or one something is reading (a stream the
 * new body was piped from), is kept.
 */
export function cancelSupersededBody(previous: Response, current: Response) {
	if (previous === current) return
	const { body } = previous
	if (!body || body === current.body || body.locked) return
	body.cancel().catch(() => undefined)
}
