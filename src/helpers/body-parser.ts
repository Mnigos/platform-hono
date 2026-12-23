import { BadRequestException } from '@nestjs/common'
import type { Context } from 'hono'
import type { MultipartLimits } from '../options'
import {
	getCurrentRequestHeader,
	getExistingState,
	replaceRawRequest,
} from '../request/request-state-core'
import { assertMultipartFormLimits } from './multipart-limits'
import { getNestHonoRequest } from './request'
import { createUnreadRequest } from './unread-request'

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
	const isJsonBody = !isRawParser && isJsonMediaType(mediaType)
	const isTextBody =
		!(isRawParser || isFormBody) && mediaType?.startsWith('text/')

	const bodyBytes = await readBodyBytes(ctx, isFormBody)
	if (rawBody || isRawParser) {
		// `bodyBytes` owns its whole buffer, so the view exposes nothing else.
		const bodyBuffer = Buffer.from(
			bodyBytes.buffer,
			bodyBytes.byteOffset,
			bodyBytes.byteLength
		)
		if (rawBody) req.rawBody = bodyBuffer
		if (isRawParser) req.body = bodyBuffer
	}

	if (isFormBody) {
		const formData = await new Response(bodyBytes, {
			headers: { 'content-type': contentType ?? '' },
		})
			.formData()
			.catch(() => {
				throw new BadRequestException('Malformed request body')
			})
		if (mediaType === 'multipart/form-data')
			assertMultipartFormLimits(formData, multipartLimits)
		req.body = convertFormData(formData)
	} else if (isJsonBody) req.body = parseJsonBody(textDecoder.decode(bodyBytes))
	else if (isTextBody) req.body = textDecoder.decode(bodyBytes)
}

/**
 * The request body bytes, read once. A body the body limits already read to
 * count it is taken from `state.bufferedBody`, with `ctx.req.raw` left as the
 * unread copy they installed (created again if something read it or locked
 * its body since);
 * other bodies are read here and `ctx.req.raw` becomes an unread copy, made
 * when something reads it.
 */
async function readBodyBytes(ctx: Context, isFormBody: boolean) {
	const state = getExistingState(ctx)
	const buffered = state?.bufferedBody
	if (buffered) {
		// The copy still waiting to be created is unread. One created earlier
		// is replaced once something read it or holds a reader on it.
		if (!state.pendingRawRequest) {
			const current = ctx.req.raw
			if (current.bodyUsed || current.body?.locked) {
				// The new copy is created from `current`, so its metadata (headers
				// middleware edited on it) describes the request until then.
				if (current !== state.rawRequest) state.currentRaw = current
				replaceRawRequest(ctx, () => createUnreadRequest(current, buffered))
			}
		}
		return buffered
	}
	const rawRequest = ctx.req.raw
	const bodyBytes = new Uint8Array(
		await rawRequest.arrayBuffer().catch(error => {
			if (isFormBody) throw new BadRequestException('Malformed request body')
			throw error
		})
	)
	replaceRawRequest(ctx, () => createUnreadRequest(rawRequest, bodyBytes))
	return bodyBytes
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
