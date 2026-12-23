import { BadRequestException } from '@nestjs/common'
import type { Context } from 'hono'
import type { MultipartLimits } from '../options'
import { getCurrentRequestHeader } from '../request/request-state'
import { replaceRawRequest } from '../request/request-state-core'
import { assertMultipartFormLimits } from './multipart-limits'
import { getNestHonoRequest } from './request'

const textDecoder = new TextDecoder()

/**
 * Reads the request body once, parses it into `req.body` (and `req.rawBody`),
 * and replaces `ctx.req.raw` with an unread copy for downstream consumers.
 */
export async function parseRequestBody(
	ctx: Context,
	rawBody: boolean,
	parserType?: string,
	contentType = getCurrentRequestHeader(ctx, 'content-type'),
	multipartLimits?: MultipartLimits
) {
	if (!shouldParseRequestBody(ctx, parserType, contentType)) return
	await parseSupportedRequestBody(ctx, {
		contentType,
		isRawParser: parserType?.toLowerCase() === 'raw',
		multipartLimits,
		rawBody,
	})
}

/**
 * Whether a parser for `parserType` applies to the request, so callers can skip
 * the asynchronous parse step synchronously.
 */
export function shouldParseRequestBody(
	ctx: Context,
	parserType: string | undefined,
	contentType: string | undefined
) {
	const isRawParser = parserType?.toLowerCase() === 'raw'
	if (parserType && !matchesParserType(contentType, parserType)) return false
	if (!(isParsableContentType(contentType) || isRawParser)) return false
	return getNestHonoRequest(ctx.req).body === undefined
}

function createUnreadRequest(rawRequest: Request, body: ArrayBuffer) {
	const { method } = rawRequest
	return new Request(rawRequest.url, {
		body: method === 'GET' || method === 'HEAD' ? undefined : body,
		headers: rawRequest.headers,
		method,
		signal: rawRequest.signal,
	})
}

function isParsableContentType(contentType: string | undefined) {
	const mediaType = getMediaType(contentType)

	return (
		mediaType === 'multipart/form-data' ||
		mediaType === 'application/x-www-form-urlencoded' ||
		isJsonMediaType(mediaType) ||
		mediaType?.startsWith('text/')
	)
}

let lastContentType: string | undefined
let lastMediaType: string | undefined

function getMediaType(contentType: string | undefined) {
	if (contentType === lastContentType) return lastMediaType
	lastContentType = contentType
	lastMediaType = contentType?.split(';', 1)[0]?.trim().toLowerCase()
	return lastMediaType
}

function isJsonMediaType(mediaType: string | undefined) {
	return (
		mediaType === 'application/json' ||
		(mediaType?.startsWith('application/') && mediaType.endsWith('+json'))
	)
}

/**
 * Whether a body parser registered for `parserType` (`json`, `raw`, `text`,
 * `urlencoded`, or a media type) applies to `contentType`.
 */
export function matchesParserType(
	contentType: string | undefined,
	parserType: string
) {
	const mediaType = getMediaType(contentType)
	if (!mediaType) return false

	switch (parserType.toLowerCase()) {
		case 'json':
			return isJsonMediaType(mediaType)
		case 'raw':
			return mediaType === 'application/octet-stream'
		case 'text':
			return mediaType.startsWith('text/')
		case 'urlencoded':
			return mediaType === 'application/x-www-form-urlencoded'
		default:
			return mediaType === getMediaType(parserType)
	}
}

interface ParseBodyOptions {
	contentType: string | undefined
	isRawParser: boolean
	multipartLimits?: MultipartLimits
	rawBody: boolean
}

async function parseSupportedRequestBody(
	ctx: Context,
	{ contentType, isRawParser, multipartLimits, rawBody }: ParseBodyOptions
) {
	const req = getNestHonoRequest(ctx.req)
	const mediaType = getMediaType(contentType)
	const isFormBody =
		!isRawParser &&
		(mediaType === 'multipart/form-data' ||
			mediaType === 'application/x-www-form-urlencoded')
	const rawRequest = ctx.req.raw
	const isJsonBody = !isRawParser && isJsonMediaType(mediaType)
	const isTextBody =
		!(isRawParser || isFormBody) && mediaType?.startsWith('text/')

	const bodyBuffer = await rawRequest.arrayBuffer().catch(error => {
		if (isFormBody) throw new BadRequestException('Malformed request body')
		throw error
	})
	replaceRawRequest(ctx, () => createUnreadRequest(rawRequest, bodyBuffer))
	if (rawBody || isRawParser) {
		const bodyBytes = Buffer.from(bodyBuffer)
		if (rawBody) req.rawBody = bodyBytes
		if (isRawParser) req.body = bodyBytes
	}

	if (isFormBody) {
		const formData = await new Response(bodyBuffer, {
			headers: { 'content-type': contentType ?? '' },
		})
			.formData()
			.catch(() => {
				throw new BadRequestException('Malformed request body')
			})
		if (mediaType === 'multipart/form-data')
			assertMultipartFormLimits(formData, multipartLimits)
		req.body = convertFormData(formData)
	} else if (isJsonBody)
		req.body = parseJsonBody(textDecoder.decode(bodyBuffer))
	else if (isTextBody) req.body = textDecoder.decode(bodyBuffer)
}

function parseJsonBody(bodyText: string) {
	try {
		return bodyText ? JSON.parse(bodyText) : {}
	} catch {
		throw new BadRequestException('Malformed JSON body')
	}
}

interface FormDataLike {
	forEach(callback: (value: unknown, key: string) => void): void
}

function convertFormData(formData: FormDataLike) {
	const body: Record<string, unknown | unknown[]> = Object.create(null)

	formData.forEach((value, key) => {
		const currentValue = body[key]
		if (currentValue === undefined) {
			body[key] = key.endsWith('[]') ? [value] : value
		} else if (Array.isArray(currentValue)) currentValue.push(value)
		else body[key] = [currentValue, value]
	})

	return body
}
