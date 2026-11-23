import {
  BadGatewayException,
  BadRequestException,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { SendWebhookDto } from './dto/send-webhook.dto';
import { PaginationQueryDto } from '../../common/dto/pagination-query.dto';
import {
  buildPaginatedResult,
  normalizePagination,
  type PaginatedResult,
} from '../../common/dto/paginated-response';
import { WEBHOOK_TEMPLATES, WebhookTemplate } from './webhook-templates';
import { assertSafeWebhookDestination, MAX_WEBHOOK_REDIRECTS } from '../../common/ssrf-guard';
import {
  LEGACY_ISO_TIMESTAMP_HEADER,
  LEGACY_SIGNATURE_HEADER,
  SIGNATURE_HEADER,
  TIMESTAMP_HEADER,
  WebhookSigningStatus,
  isLegacySignedRequest,
  signatureHeaders,
  signingStatus,
} from './signature';
import {
  PayloadEncoding,
  TRUNCATION_MARKER,
  closeTruncatedJson,
  truncateJsonPayload,
  utf8ByteLength,
  utf8SafePrefixLength,
} from './payload-truncation';
import * as crypto from 'crypto';
import { redactHeaders as redactWebhookHeaders } from '../../common/redaction';

export interface WebhookSignatureInfo {
  /** Exact value sent in TIMESTAMP_HEADER: integer Unix seconds. */
  timestamp: string;
  /** The exact request body bytes that were signed and put on the wire. */
  body: string;
  /** Exact value sent in SIGNATURE_HEADER, e.g. `sha256=<hex>`. */
  signature: string;
}

export interface PayloadDiff {
  /** Changes detected between this retry and the previous attempt */
  added?: Record<string, unknown>;
  modified?: Record<string, { from: unknown; to: unknown }>;
  removed?: Record<string, unknown>;
  /** ID of the previous attempt this diff is relative to */
  previousAttemptId?: string;
}

export interface WebhookHistoryEntry {
  id: string;
  timestamp: number;
  endpointUrl: string;
  eventType: string;
  method: string;
  requestHeaders: Record<string, string>;
  payload: Record<string, unknown>;
  responseStatus: number | null;
  responseHeaders: Record<string, string>;
  responseBody: string;
  latencyMs: number;
  error?: string;
  repeatIndex?: number;
  /**
   * The timestamp and bytes this delivery was signed over, so a receiver (and
   * the Webhook Tester UI) can recompute the exact same signature instead of
   * guessing at the payload serialisation. Present only on signed deliveries.
   *
   * `body` duplicates `payload` deliberately: echoing the serialised bytes is
   * what makes the pair verifiable, and re-deriving them is how the two sides
   * drifted apart in the first place.
   */
  signature?: WebhookSignatureInfo;
  /**
   * Set on entries recorded before the timestamped contract landed: they carry
   * the legacy body-only signature, which no current verifier accepts. Replay
   * strips those headers and re-signs under the current format.
   */
  legacySignature?: boolean;
  /**
   * Payload diff between this retry and the previous attempt. Present only
   * when repeatIndex > 1 and the payload changed between attempts.
   */
  payloadDiff?: PayloadDiff;
  /**
   * Set when the request payload was larger than the outbound limit and had
   * to be shortened before it went out. The recorded `payload` is the
   * shortened one — the same value that was serialised, signed and sent — and
   * every shortened value carries a truncation marker, so the omission is
   * visible instead of silent.
   */
  payloadTruncated?: boolean;
  /**
   * Set when the response body was not text and had to be encoded to be
   * stored. `base64` means the receiver answered with bytes that are not
   * UTF-8 (serialised `ScVal` bytes, for instance), so `responseBody` holds
   * the base64 of those bytes and has to be decoded before use.
   */
  responseBodyEncoding?: PayloadEncoding;
}

export const OUTBOUND_TIMEOUT_MS = 10_000;
export const MAX_REQUEST_BODY_BYTES = 64 * 1024;
export const MAX_RESPONSE_BODY_BYTES = 64 * 1024;
export const MAX_HISTORY_PER_USER = 50;
export const MAX_HISTORY_USERS = 1_000;
export const REDACTED = '[REDACTED]';

function redactHeaders(headers: Record<string, string>): Record<string, string> {
  return redactWebhookHeaders(headers);
}

const RECORDED_SIGNATURE_HEADER_NAMES = new Set(
  [LEGACY_SIGNATURE_HEADER, LEGACY_ISO_TIMESTAMP_HEADER, SIGNATURE_HEADER, TIMESTAMP_HEADER].map(
    (name) => name.toLowerCase(),
  ),
);

/**
 * Drops every signing header from a replay. Recorded values cannot be reused:
 * the legacy signature covered the body alone, its ISO timestamp is not the
 * integer-seconds value the current contract signs, and a recorded
 * `X-SaviTools-Timestamp` belongs to a previous delivery's clock. The replay
 * decides its own signing state from scratch, so the request never carries a
 * timestamp that disagrees with the signature beside it.
 */
function stripRecordedSignatureHeaders(headers: Record<string, string>): Record<string, string> {
  return Object.fromEntries(
    Object.entries(headers).filter(
      ([name]) => !RECORDED_SIGNATURE_HEADER_NAMES.has(name.toLowerCase()),
    ),
  );
}

/**
 * Reads at most `limit` bytes of a response body.
 *
 * The bytes are taken exactly, not chunk by chunk: the previous reader threw
 * away the whole chunk that crossed the limit, so a body could be cut far
 * short of the limit it was allowed. What comes back is the raw prefix; how
 * it is represented depends on the content type.
 */
async function readBodyBytes(
  stream: ReadableStream<Uint8Array> | null,
  limit: number,
): Promise<{ bytes: Buffer; truncated: boolean }> {
  if (!stream) {
    return { bytes: Buffer.alloc(0), truncated: false };
  }

  const chunks: Buffer[] = [];
  let received = 0;
  let truncated = false;
  const reader = stream.getReader();

  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (received + value.byteLength > limit) {
        // Keep the part of this chunk that still fits, then stop reading.
        const keep = limit - received;
        if (keep > 0) {
          chunks.push(Buffer.from(value.subarray(0, keep)));
        }
        truncated = true;
        break;
      }
      chunks.push(Buffer.from(value));
      received += value.byteLength;
    }
  } finally {
    try {
      await stream.cancel();
    } catch {
      // stream already closed
    }
  }

  return { bytes: Buffer.concat(chunks), truncated };
}

/** The bare media type of a `Content-Type` header, lower-cased. */
function mediaType(contentType: string | undefined): string {
  return (contentType ?? '').split(';')[0].trim().toLowerCase();
}

/**
 * Whether a response body is text and can therefore be cut on a character
 * boundary. An unknown content type is sniffed: the bytes decide.
 */
function isTextualContentType(contentType: string | undefined): boolean {
  const type = mediaType(contentType);
  if (type === '') {
    return true;
  }
  if (type.startsWith('text/')) {
    return true;
  }
  return (
    type === 'application/json' ||
    type.endsWith('+json') ||
    type === 'application/xml' ||
    type.endsWith('+xml') ||
    type === 'application/javascript' ||
    type === 'application/x-www-form-urlencoded'
  );
}

/** Whether a response body is a JSON document that has to stay parseable. */
function isJsonContentType(contentType: string | undefined): boolean {
  const type = mediaType(contentType);
  return type === 'application/json' || type.endsWith('+json');
}

/** Whether `bytes` decode as UTF-8 without any invalid sequence. */
function isValidUtf8(bytes: Buffer): boolean {
  try {
    new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    return true;
  } catch {
    return false;
  }
}

/**
 * How a response body is stored in the history entry.
 *
 * A body within the limit is stored exactly as it arrived. A body over the
 * limit is cut on the boundary its own encoding allows: text on a character
 * boundary, a JSON document closed back into a value that still parses, and
 * bytes that are not text base64-encoded rather than mangled into
 * replacement characters.
 */
function representBody(
  bytes: Buffer,
  truncated: boolean,
  contentType: string | undefined,
): { body: string; encoding?: PayloadEncoding } {
  if (!truncated) {
    return { body: bytes.toString('utf8') };
  }

  const markerCost = utf8ByteLength(TRUNCATION_MARKER);
  const keep = utf8SafePrefixLength(bytes, Math.max(0, MAX_RESPONSE_BODY_BYTES - markerCost));
  const textBytes = bytes.subarray(0, keep);
  const text = textBytes.toString('utf8');

  if (!isTextualContentType(contentType) || !isValidUtf8(textBytes)) {
    // The bytes are not text. Decoding them as UTF-8 would replace every
    // byte that is not valid UTF-8 with U+FFFD and lose the data, so the
    // bytes are kept in a form that can be decoded back. Only as many bytes
    // as fit the limit once encoded are kept.
    const binaryKeep = Math.floor((MAX_RESPONSE_BODY_BYTES - markerCost) / 4) * 3;
    return {
      body: bytes.subarray(0, binaryKeep).toString('base64') + TRUNCATION_MARKER,
      encoding: 'base64',
    };
  }

  if (isJsonContentType(contentType)) {
    const closed = closeTruncatedJson(text, { requireMarker: true });
    if (closed !== null) {
      return { body: closed };
    }
  }

  return { body: text + TRUNCATION_MARKER };
}

@Injectable()
export class WebhookService {
  private readonly logger = new Logger(WebhookService.name);
  private historyByUser = new Map<string, WebhookHistoryEntry[]>();
  private templatesByUser = new Map<string, WebhookTemplate[]>();
  private templates: WebhookTemplate[] = [...WEBHOOK_TEMPLATES];

  constructor(@Optional() private readonly configService?: ConfigService) {}

  /**
   * The signing secret for this delivery: an explicit per-request secret wins,
   * otherwise the deployment-wide `WEBHOOK_SIGNING_SECRET`. Same precedence as
   * contract-event replay, so one receiver can verify every delivery with one
   * contract. Undefined means the request goes out unsigned.
   */
  private resolveSecret(requestSecret?: string): string | undefined {
    const secret = requestSecret || this.configService?.get<string>('WEBHOOK_SIGNING_SECRET');
    return secret || undefined;
  }

  /** Whether the deployment signs outbound webhooks without a per-request secret. */
  getSigningStatus(): WebhookSigningStatus {
    return signingStatus({ enabled: this.resolveSecret() !== undefined });
  }

  /**
   * Returns webhook templates for the user. Note: templates are stored in-memory
   * and will be lost on service restart or when running across multiple replicas.
   */
  getTemplates(userId?: string): WebhookTemplate[] {
    if (!userId) {
      return this.templates;
    }
    let userTemplates = this.templatesByUser.get(userId);
    if (!userTemplates) {
      userTemplates = [...WEBHOOK_TEMPLATES];
      this.templatesByUser.set(userId, userTemplates);
    }
    return userTemplates;
  }

  saveTemplate(template: WebhookTemplate, userId?: string): WebhookTemplate {
    const list = userId ? this.getTemplates(userId) : this.templates;
    const existingIndex = list.findIndex(
      (t) => t.provider === template.provider && t.eventType === template.eventType,
    );
    if (existingIndex >= 0) {
      list[existingIndex] = template;
    } else {
      list.push(template);
    }
    return template;
  }

  private recordHistory(userId: string, entry: WebhookHistoryEntry): void {
    let entries = this.historyByUser.get(userId);
    if (!entries) {
      entries = [];
      this.historyByUser.set(userId, entries);
    }

    entries.unshift(entry);
    if (entries.length > MAX_HISTORY_PER_USER) {
      entries.pop();
    }

    if (this.historyByUser.size > MAX_HISTORY_USERS) {
      const oldestUser = this.historyByUser.keys().next().value;
      if (oldestUser !== undefined) {
        this.historyByUser.delete(oldestUser);
      }
    }
  }

  private async performRequest(
    method: string,
    initialUrl: string,
    headers: Record<string, string>,
    body?: string,
  ): Promise<{
    status: number | null;
    headers: Record<string, string>;
    body: string;
    truncated: boolean;
    encoding?: PayloadEncoding;
  }> {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), OUTBOUND_TIMEOUT_MS);

    try {
      let currentUrl = new URL(initialUrl);
      await assertSafeWebhookDestination(currentUrl);

      let response: Response;
      let redirects = 0;

      for (;;) {
        response = await fetch(currentUrl, {
          method,
          headers,
          body: method !== 'GET' ? body : undefined,
          redirect: 'manual',
          signal: controller.signal,
        });

        if (response.status >= 300 && response.status < 400) {
          const location = response.headers.get('location');
          if (!location || redirects >= MAX_WEBHOOK_REDIRECTS) {
            break;
          }
          redirects += 1;
          void response.body?.cancel().catch(() => undefined);
          currentUrl = new URL(location, currentUrl);
          await assertSafeWebhookDestination(currentUrl);
          continue;
        }
        break;
      }

      const responseHeaders: Record<string, string> = {};
      response.headers.forEach((val, key) => {
        responseHeaders[key] = val;
      });
      const { bytes, truncated } = await readBodyBytes(response.body, MAX_RESPONSE_BODY_BYTES);
      const represented = representBody(bytes, truncated, responseHeaders['content-type']);

      return {
        status: response.status,
        headers: responseHeaders,
        body: represented.body,
        truncated,
        encoding: represented.encoding,
      };
    } finally {
      clearTimeout(timeout);
    }
  }

  /**
   * Computes the diff between two payloads, detecting added, modified, and removed fields.
   * Performs deep comparison for nested objects.
   */
  private computePayloadDiff(
    previous: Record<string, unknown>,
    current: Record<string, unknown>,
  ): PayloadDiff | undefined {
    const added: Record<string, unknown> = {};
    const modified: Record<string, { from: unknown; to: unknown }> = {};
    const removed: Record<string, unknown> = {};

    // Find added and modified fields
    for (const [key, currentValue] of Object.entries(current)) {
      if (!(key in previous)) {
        added[key] = currentValue;
      } else {
        const previousValue = previous[key];
        if (!this.deepEqual(previousValue, currentValue)) {
          modified[key] = { from: previousValue, to: currentValue };
        }
      }
    }

    // Find removed fields
    for (const [key, previousValue] of Object.entries(previous)) {
      if (!(key in current)) {
        removed[key] = previousValue;
      }
    }

    // Return undefined if no changes detected
    if (
      Object.keys(added).length === 0 &&
      Object.keys(modified).length === 0 &&
      Object.keys(removed).length === 0
    ) {
      return undefined;
    }

    const diff: PayloadDiff = {};
    if (Object.keys(added).length > 0) diff.added = added;
    if (Object.keys(modified).length > 0) diff.modified = modified;
    if (Object.keys(removed).length > 0) diff.removed = removed;

    return diff;
  }

  /**
   * Deep equality check for comparing payload values.
   */
  private deepEqual(a: unknown, b: unknown): boolean {
    if (a === b) return true;
    if (a == null || b == null) return false;
    if (typeof a !== typeof b) return false;

    if (typeof a === 'object' && typeof b === 'object') {
      const aObj = a as Record<string, unknown>;
      const bObj = b as Record<string, unknown>;

      const aKeys = Object.keys(aObj);
      const bKeys = Object.keys(bObj);

      if (aKeys.length !== bKeys.length) return false;

      return aKeys.every((key) => key in bObj && this.deepEqual(aObj[key], bObj[key]));
    }

    return false;
  }

  async sendWebhook(
    userId: string,
    dto: SendWebhookDto,
  ): Promise<WebhookHistoryEntry | WebhookHistoryEntry[]> {
    const repeatCount = dto.repeatCount && dto.repeatCount > 0 ? dto.repeatCount : 1;
    const repeatIntervalMs = dto.repeatIntervalMs ?? 0;
    const method = dto.method ?? 'POST';

    let payload: Record<string, unknown> = {};
    if (dto.payload) {
      payload = dto.payload;
    } else {
      const userTemplates = this.getTemplates(userId);
      const template = userTemplates.find((t) => t.eventType === dto.eventType);
      payload = template
        ? (template.samplePayload as Record<string, unknown>)
        : { event: dto.eventType, timestamp: new Date().toISOString() };
    }

    // A payload over the limit is shortened instead of being cut at an
    // arbitrary offset: the body that goes out stays valid JSON, the
    // shortened values carry a truncation marker, and the recorded payload
    // is the same value that was serialised, signed and sent. A payload
    // within the limit is left exactly as it was.
    let body = JSON.stringify(payload);
    let payloadTruncated = false;
    if (utf8ByteLength(body) > MAX_REQUEST_BODY_BYTES) {
      const shortened = truncateJsonPayload(payload, MAX_REQUEST_BODY_BYTES);
      payload = shortened.payload as Record<string, unknown>;
      body = JSON.stringify(payload);
      payloadTruncated = true;
    }

    await assertSafeWebhookDestination(new URL(dto.endpointUrl));

    const secret = this.resolveSecret(dto.secret);

    const results: WebhookHistoryEntry[] = [];
    let previousPayload: Record<string, unknown> | undefined;
    let previousEntryId: string | undefined;

    for (let i = 0; i < repeatCount; i++) {
      if (i > 0 && repeatIntervalMs > 0) {
        await new Promise((resolve) => setTimeout(resolve, repeatIntervalMs));
      }

      const startTime = Date.now();
      const headers: Record<string, string> = {
        'Content-Type': 'application/json',
        'X-Webhook-Event': dto.eventType,
        // A caller cannot reintroduce the pre-timestamped pair through custom
        // headers, so a delivery never carries two competing signatures.
        ...stripRecordedSignatureHeaders(dto.headers ?? {}),
      };

      // Sign exactly the bytes handed to fetch below — no re-serialisation in
      // between. A GET carries no body, so it signs the empty string; signing
      // `body` there produced a signature no receiver could reproduce.
      const sentBody = method !== 'GET' ? body : undefined;
      let signatureInfo: WebhookSignatureInfo | undefined;
      if (secret) {
        const signedBody = sentBody ?? '';
        const signed = signatureHeaders({ secret, body: signedBody });
        Object.assign(headers, signed);
        signatureInfo = {
          timestamp: signed[TIMESTAMP_HEADER],
          body: signedBody,
          signature: signed[SIGNATURE_HEADER],
        };
      }

      let responseStatus: number | null = null;
      const responseHeaders: Record<string, string> = {};
      let responseBody = '';
      let responseBodyEncoding: PayloadEncoding | undefined;
      let errorMessage: string | undefined;

      try {
        const outcome = await this.performRequest(method, dto.endpointUrl, headers, sentBody);
        responseStatus = outcome.status;
        Object.assign(responseHeaders, outcome.headers);
        responseBody = outcome.body;
        responseBodyEncoding = outcome.encoding;
        if (outcome.truncated) {
          errorMessage = `Response body exceeded the ${MAX_RESPONSE_BODY_BYTES}-byte limit and was truncated`;
        }
      } catch (err) {
        if (err instanceof BadGatewayException || err instanceof BadRequestException) {
          throw err;
        }
        errorMessage =
          err instanceof Error && err.name === 'AbortError'
            ? `Request timed out after ${OUTBOUND_TIMEOUT_MS}ms`
            : err instanceof Error
              ? err.message
              : 'Network error';
        responseBody = JSON.stringify({ error: errorMessage });
      }

      const latencyMs = Date.now() - startTime;

      // Compute payload diff for retries
      let payloadDiff: PayloadDiff | undefined;
      if (i > 0 && previousPayload) {
        payloadDiff = this.computePayloadDiff(previousPayload, payload);
        if (payloadDiff) {
          payloadDiff.previousAttemptId = previousEntryId;
        }
      }

      const entry: WebhookHistoryEntry = {
        id: crypto.randomUUID(),
        timestamp: Date.now(),
        endpointUrl: dto.endpointUrl,
        eventType: dto.eventType,
        method,
        requestHeaders: redactHeaders(headers),
        payload,
        responseStatus,
        responseHeaders: redactHeaders(responseHeaders),
        responseBody,
        latencyMs,
        error: errorMessage,
        repeatIndex: repeatCount > 1 ? i + 1 : undefined,
        signature: signatureInfo,
        payloadDiff,
        payloadTruncated: payloadTruncated || undefined,
        responseBodyEncoding,
      };

      this.recordHistory(userId, entry);
      results.push(entry);

      // Track payload for next iteration's diff
      previousPayload = payload;
      previousEntryId = entry.id;
    }

    return repeatCount > 1 ? results : results[0];
  }

  /**
   * Returns recent webhook execution history. Note: history is kept in-memory
   * per replica and does not survive restarts or sync across replicas.
   *
   * Called without a query it keeps its historical array shape; the HTTP layer
   * always passes the shared pagination DTO and receives the common envelope.
   */
  getHistory(userId: string): WebhookHistoryEntry[];
  getHistory(userId: string, query: PaginationQueryDto): PaginatedResult<WebhookHistoryEntry>;
  getHistory(
    userId: string,
    query?: PaginationQueryDto,
  ): WebhookHistoryEntry[] | PaginatedResult<WebhookHistoryEntry> {
    const entries = this.annotateLegacyEntries(this.historyByUser.get(userId) ?? []);
    if (!query) return entries;

    const { page, limit } = normalizePagination(query);
    // Deterministic newest-first ordering, with the id as a tiebreaker so an
    // entry cannot change page when two deliveries share a timestamp.
    const ordered = [...entries].sort(
      (a, b) => b.timestamp - a.timestamp || b.id.localeCompare(a.id),
    );
    const start = (page - 1) * limit;
    return buildPaginatedResult(ordered.slice(start, start + limit), ordered.length, {
      page,
      limit,
    });
  }

  /**
   * Marks entries recorded under the pre-timestamped format so the UI can
   * explain that a replay will be re-signed. Applied on read so entries held in
   * memory across a deploy are migrated lazily, without a write.
   */
  private annotateLegacyEntries(entries: WebhookHistoryEntry[]): WebhookHistoryEntry[] {
    for (const entry of entries) {
      if (entry.legacySignature === undefined && isLegacySignedRequest(entry.requestHeaders)) {
        entry.legacySignature = true;
      }
    }
    return entries;
  }

  async replayWebhook(userId: string, id: string): Promise<WebhookHistoryEntry> {
    const entry = (this.historyByUser.get(userId) ?? []).find((h) => h.id === id);
    if (!entry) {
      throw new NotFoundException('Webhook history entry not found');
    }

    // Redacted secret-shaped headers cannot be reconstructed; skip them
    // instead of transmitting the REDACTED marker. Recorded signing headers go
    // too, for the reasons in `stripRecordedSignatureHeaders`.
    const headers = stripRecordedSignatureHeaders(
      Object.fromEntries(
        Object.entries(entry.requestHeaders).filter(([, value]) => value !== REDACTED),
      ),
    );

    return (await this.sendWebhook(userId, {
      endpointUrl: entry.endpointUrl,
      eventType: entry.eventType,
      payload: entry.payload,
      method: entry.method as 'GET' | 'POST' | 'PUT' | 'PATCH',
      headers,
      // A recorded entry's secret is never stored (only its redacted headers),
      // so a signed replay falls back to the deployment-wide secret and is
      // otherwise sent unsigned.
      secret: this.resolveSecret(),
    })) as WebhookHistoryEntry;
  }
}
