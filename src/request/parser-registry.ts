import type { Logger } from '@nestjs/common'
import type { Context } from 'hono'
import { parseBodyLimit } from '../helpers/body-limit'
import {
	matchesParserType,
	shouldParseRequestBody,
} from '../helpers/body-parser'

type BodyParserOptions = number | { limit?: number | string }

type UseBodyParser = (type: string, rawBody: boolean) => void

const DEFAULT_PARSER_TYPES = [
	'urlencoded',
	'json',
	'text',
	'multipart/form-data',
] as const

/** Media types registered under the name of the Nest parser they mean. */
const PARSER_TYPE_ALIASES: Record<string, string> = {
	'application/json': 'json',
	'application/octet-stream': 'raw',
	'application/x-www-form-urlencoded': 'urlencoded',
	'text/plain': 'text',
}

export interface ParserEntry {
	/**
	 * Registered before `markEarly()`: the body layer runs it even when a
	 * later layer runs the rest.
	 */
	isEarly?: boolean
	/** The latest explicit `useBodyParser()` limit for the type, in bytes. */
	limit?: number
	rawBody: boolean
	type: string
}

/**
 * The parser that reads a request's body, if one applies, and the lowest
 * `useBodyParser()` limit among the registered types its `Content-Type`
 * matches.
 */
export interface ParserMatch {
	limit?: number
	parser?: ParserEntry
}

const NO_MATCH: ParserMatch = {}

/**
 * The single name a parser type is registered under, so `json` and
 * `application/json` (and the other aliases) are one parser.
 */
export function getCanonicalParserType(type: string) {
	const lowerType = type.trim().toLowerCase()
	return PARSER_TYPE_ALIASES[lowerType] ?? lowerType
}

/**
 * The adapter's body parsers: Nest's `useBodyParser()` calls and the default
 * parsers for the types still missing. It installs no Hono middleware; the
 * body layer, registered when the adapter is created, reads it per request,
 * so parsers and their limits apply whenever they are registered.
 */
export class ParserRegistry {
	private readonly entries = new Map<string, ParserEntry>()
	private entryList: ParserEntry[] = []
	private readonly logger: Logger

	constructor(logger: Logger) {
		this.logger = logger
	}

	get isRegistered() {
		return this.entries.size > 0
	}

	/**
	 * Registers or updates a parser type. A repeated type keeps its place;
	 * the latest explicit limit wins, and `rawBody` stays on once requested.
	 */
	register(type: string, rawBody: boolean, options?: BodyParserOptions) {
		const configuredLimit = parseBodyLimit(
			typeof options === 'number' ? options : options?.limit
		)
		this.logger.log(
			`Registering body parser middleware for type: ${type}${configuredLimit === undefined ? '' : ` | bodyLimit: ${configuredLimit}`}`
		)
		const canonicalType = getCanonicalParserType(type)
		const entry = this.entries.get(canonicalType)
		if (entry) {
			if (configuredLimit !== undefined) entry.limit = configuredLimit
			entry.rawBody ||= rawBody
			return
		}
		this.entries.set(canonicalType, {
			limit: configuredLimit,
			rawBody,
			type: canonicalType,
		})
		this.entryList = [...this.entries.values()]
	}

	/**
	 * Registers the missing default parser types through `useBodyParser`
	 * (the adapter's method, so overrides and spies see every type).
	 */
	registerDefaults(rawBody: boolean, useBodyParser: UseBodyParser) {
		const missingTypes: string[] = []
		for (const type of DEFAULT_PARSER_TYPES) {
			const entry = this.entries.get(getCanonicalParserType(type))
			// An explicit registration keeps its limit, but the app-wide
			// `rawBody` still applies to it (and to the media types it covers).
			if (entry) entry.rawBody ||= rawBody
			else missingTypes.push(type)
		}
		if (missingTypes.length === 0) return
		this.logger.log('Registering parser middleware')
		for (const type of missingTypes) useBodyParser(type, rawBody)
	}

	/**
	 * Marks the parsers registered so far as early ones, which `match()` with
	 * `earlyOnly` still returns.
	 */
	markEarly() {
		for (const entry of this.entryList) entry.isEarly = true
	}

	/**
	 * The parser for a request's `Content-Type`, in registration order, and
	 * the lowest limit among the matching types. With `earlyOnly`, the parser
	 * is one marked early, while the limit still counts every type.
	 */
	match(ctx: Context, contentType: string | undefined, earlyOnly = false) {
		const entries = this.entryList
		if (contentType === undefined || entries.length === 0) return NO_MATCH
		let limit: number | undefined
		let parser: ParserEntry | undefined
		for (const entry of entries) {
			if (!matchesParserType(contentType, entry.type)) continue
			if (
				entry.limit !== undefined &&
				(limit === undefined || entry.limit < limit)
			)
				limit = entry.limit
			if (
				!(parser || (earlyOnly && !entry.isEarly)) &&
				shouldParseRequestBody(ctx, entry.type, contentType)
			)
				parser = entry
		}
		if (limit === undefined && !parser) return NO_MATCH
		return { limit, parser }
	}
}
