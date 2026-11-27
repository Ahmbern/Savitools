import { Buffer } from 'buffer';

/**
 * StrKey codec and checksum laboratory core logic.
 *
 * This module is intentionally framework-agnostic and runs entirely
 * client-side. It implements the Stellar StrKey format from scratch
 * (version byte + payload + CRC16-XModem checksum, base32 with no
 * padding) so that the tool can decode, validate, inspect and re-encode
 * values without sending input to a third party.
 */

// ------------------------------------------------------------------------
// Version bytes
// ------------------------------------------------------------------------

/**
 * Stellar StrKey version bytes. Values match the Stellar core
 * `StrKeyType` definitions according to SEP-23.
 *
 * Each version byte is derived by shifting the 5-bit type ID left by 3 bits
 * (type << 3), producing an 8-bit byte whose leading 5 bits yield the expected
 * base32 prefix character:
 * - Ed25519 Public Key:  6  << 3 = 48  ('G')
 * - Muxed Account:       12 << 3 = 96  ('M')
 * - Signed Payload:      15 << 3 = 120 ('P')
 * - Contract ID:         2  << 3 = 16  ('C')
 * - Secret Seed:         18 << 3 = 144 ('S')
 * - Pre-auth Tx Hash:    19 << 3 = 152 ('T')
 * - SHA-256 Hash-X:      23 << 3 = 184 ('X')
 */
export const STRKEY_VERSIONS = {
  ED25519_PUBLIC_KEY: 48,
  EDNARD_KEYS: 48, // Alias for backward compatibility
  ED25519_SECRET_SEED: 144,
  PRIVATE_KEY: 144,
  PRE_AUTH_TX: 152,
  SHA256_HASH: 184,
  HASH_X: 184,
  MED25519_PUBLIC_KEY: 96,
  MUXED_ACCOUNT: 96,
  SIGNED_PAYLOAD: 120,
  CONTRACT: 16,
} as const;

export type StrKeyType = keyof typeof STRKEY_VERSIONS;

/** Human-readable labels for each StrKey type. */
export const STRKEY_LABELS: Record<StrKeyType, string> = {
  ED25519_PUBLIC_KEY: 'Account public key (G…)',
  EDNARD_KEYS: 'Account public key (G…)',
  ED25519_SECRET_SEED: 'Secret seed (S…)',
  PRIVATE_KEY: 'Secret seed (S…)',
  PRE_AUTH_TX: 'Pre-authorized transaction hash (T…)',
  SHA256_HASH: 'SHA-256 hash (X…)',
  HASH_X: 'SHA-256 hash (X…)',
  MED25519_PUBLIC_KEY: 'Muxed account (M…)',
  MUXED_ACCOUNT: 'Muxed account (M…)',
  SIGNED_PAYLOAD: 'Signed payload (P…)',
  CONTRACT: 'Contract ID (C…)',
};

/** Expected payload length in bytes for each StrKey type. */
export const STRKEY_PAYLOAD_LENGTH: Record<StrKeyType, number> = {
  ED25519_PUBLIC_KEY: 32,
  EDNARD_KEYS: 32,
  ED25519_SECRET_SEED: 32,
  PRIVATE_KEY: 32,
  PRE_AUTH_TX: 32,
  SHA256_HASH: 32,
  HASH_X: 32,
  MED25519_PUBLIC_KEY: 40,
  MUXED_ACCOUNT: 40,
  SIGNED_PAYLOAD: 40,
  CONTRACT: 32,
};

/** Reverse lookup from version byte to canonical StrKey type. */
const VERSION_TO_TYPE: ReadonlyMap<number, StrKeyType> = new Map([
  [STRKEY_VERSIONS.ED25519_PUBLIC_KEY, 'ED25519_PUBLIC_KEY'],
  [STRKEY_VERSIONS.PRIVATE_KEY, 'PRIVATE_KEY'],
  [STRKEY_VERSIONS.PRE_AUTH_TX, 'PRE_AUTH_TX'],
  [STRKEY_VERSIONS.HASH_X, 'HASH_X'],
  [STRKEY_VERSIONS.MUXED_ACCOUNT, 'MUXED_ACCOUNT'],
  [STRKEY_VERSIONS.SIGNED_PAYLOAD, 'SIGNED_PAYLOAD'],
  [STRKEY_VERSIONS.CONTRACT, 'CONTRACT'],
]);

// ------------------------------------------------------------------------
// Base32 (Stellar variant, no padding)
// ------------------------------------------------------------------------

const BASE32_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
const BASE32_LOOKUP: Record<string, number> = {};
BASE32_ALPHABET.split('').forEach((char, index) => {
  BASE32_LOOKUP[char] = index;
});

/** Encode bytes as base32 without padding (the Stellar StrKey format). */
export function base32Encode(data: Uint8Array): string {
  if (data.length === 0) return '';

  let bits = 0;
  let value = 0;
  let output = '';

  for (const byte of data) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      output += BASE32_ALPHABET[(value >>> bits) & 0x1f];
    }
  }

  if (bits > 0) {
    output += BASE32_ALPHABET[(value << (5 - bits)) & 0x1f];
  }

  return output;
}

/**
 * Decode a base32 string without padding. Throws on invalid characters.
 *
 * The offending character is quoted with `JSON.stringify` so a quote or escape
 * character in the input still yields a well-formed error message.
 */
export function base32Decode(input: string): Uint8Array {
  if (input.length === 0) return new Uint8Array(0);

  let bits = 0;
  let value = 0;
  const output: number[] = [];

  for (const char of input) {
    const lookup = BASE32_LOOKUP[char];
    if (lookup === undefined) {
      throw new Error(`Invalid base32 character: ${JSON.stringify(char)}`);
    }
    value = (value << 5) | lookup;
    bits += 5;
    if (bits >= 8) {
      bits -= 8;
      output.push((value >>> bits) & 0xff);
    }
  }

  // Reject non-canonical encodings where the remaining bits are not zero.
  if (bits > 0 && (value & ((1 << bits) - 1)) !== 0) {
    throw new Error('Invalid base32 encoding: non-zero padding bits');
  }

  return Uint8Array.from(output);
}

// ------------------------------------------------------------------------
// CRC16-XModem
// ------------------------------------------------------------------------

/** Compute the CRC16-XModem checksum over the given bytes. */
export function crc16XModem(data: Uint8Array): number {
  let crc = 0x0000;
  for (const byte of data) {
    crc ^= byte << 8;
    for (let i = 0; i < 8; i++) {
      if (crc & 0x8000) {
        crc = ((crc << 1) ^ 0x1021) & 0xffff;
      } else {
        crc = (crc << 1) & 0xffff;
      }
    }
  }
  return crc & 0xffff;
}

// ------------------------------------------------------------------------
// Hex/base64 helpers
// ------------------------------------------------------------------------

export function bytesToHex(bytes: Uint8Array): string {
  return Array.from(bytes)
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

export function hexToBytes(hex: string): Uint8Array {
  const cleaned = hex.replace(/\s+/g, '').replace(/^0x/i, '');
  if (cleaned.length % 2 !== 0) {
    throw new Error('Hex payload must have an even number of characters');
  }
  if (!/^[0-9a-fA-F]*$/.test(cleaned)) {
    throw new Error('Hex payload contains non-hex characters');
  }
  const out = new Uint8Array(cleaned.length / 2);
  for (let i = 0; i < out.length; i++) {
    out[i] = parseInt(cleaned.substr(i * 2, 2), 16);
  }
  return out;
}

export function bytesToBase64(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString('base64');
}

export function base64ToBytes(base64: string): Uint8Array {
  const cleaned = base64.replace(/\s+/g, '');
  if (cleaned.length === 0) return new Uint8Array(0);
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(cleaned)) {
    throw new Error('Base64 payload contains invalid characters');
  }
  const buf = Buffer.from(cleaned, 'base64');
  return new Uint8Array(buf);
}

// ------------------------------------------------------------------------
// Decode / encode
// ------------------------------------------------------------------------

export type StrKeyErrorKind =
  | 'invalid-characters'
  | 'invalid-length'
  | 'unknown-version'
  | 'checksum-mismatch'
  | 'payload-length';

export class StrKeyError extends Error {
  readonly kind: StrKeyErrorKind;
  readonly details?: Record<string, unknown>;

  constructor(kind: StrKeyErrorKind, message: string, details?: Record<string, unknown>) {
    super(message);
    this.name = 'StrKeyError';
    this.kind = kind;
    this.details = details;
  }
}

export interface StrKeyDecoded {
  /** The original input string. */
  input: string;
  /** The detected StrKey type, or null when the version byte is unsupported. */
  type: StrKeyType | null;
  /** Human-readable label for the detected type. */
  label: string;
  /** The raw version byte. */
  versionByte: number;
  /** The decoded payload bytes. */
  payload: Uint8Array;
  /** Payload length in bytes. */
  payloadLength: number;
  /** Payload as hex. */
  payloadHex: string;
  /** Payload as base64. */
  payloadBase64: string;
  /** The CRC16-XModem checksum as a 4-char hex string. */
  checksum: string;
  /** Whether the checksum matches the computed value. */
  checksumValid: boolean;
  /** Whether the payload length matches the expected length for the type. */
  payloadLengthValid: boolean;
  /** Whether the value is a completely valid StrKey of a supported type. */
  valid: boolean;
}

/**
 * Decode a StrKey string into its component parts.
 *
 * This function is deliberately non-throwing for decodable inputs: it
 * returns the raw metadata alongside validity flags so the UI can explain
 * checksum and payload-length failures separately. Only inputs that cannot
 * be decoded at all (base32 or length) throw a `StrKeyError`.
 */
export function decodeStrKey(input: string): StrKeyDecoded {
  const trimmed = input.trim();
  if (trimmed.length === 0) {
    throw new StrKeyError('invalid-length', 'Enter a StrKey value to decode');
  }

  let raw: Uint8Array;
  try {
    raw = base32Decode(trimmed);
  } catch (error) {
    throw new StrKeyError(
      'invalid-characters',
      error instanceof Error ? error.message : 'Invalid base32 encoding',
    );
  }

  // A minimum StrKey is 1 version byte + 2 checksum bytes.
  if (raw.length < 3) {
    throw new StrKeyError(
      'invalid-length',
      'Decoded StrKey is too short to contain a version byte and checksum',
    );
  }

  const versionByte = raw[0];
  const payload = raw.slice(1, raw.length - 2);
  const checksumBytes = raw.slice(raw.length - 2);
  const expected = crc16XModem(raw.slice(0, raw.length - 2));
  const actual = (checksumBytes[0] << 8) | checksumBytes[1];
  const checksumValid = expected === actual;

  const type = VERSION_TO_TYPE.get(versionByte) ?? null;
  const expectedLength = type !== null ? STRKEY_PAYLOAD_LENGTH[type] : undefined;
  const payloadLengthValid = expectedLength === undefined || payload.length === expectedLength;

  return {
    input: trimmed,
    type,
    label:
      type !== null
        ? STRKEY_LABELS[type]
        : `Unsupported version byte 0x${versionByte.toString(16).padStart(2, '0')}`,
    versionByte,
    payload,
    payloadLength: payload.length,
    payloadHex: bytesToHex(payload),
    payloadBase64: bytesToBase64(payload),
    checksum: bytesToHex(checksumBytes),
    checksumValid,
    payloadLengthValid,
    valid: type !== null && checksumValid && payloadLengthValid,
  };
}

/**
 * Encode a StrKey from a type and raw payload bytes.
 *
 * The payload length is validated against the type's expected length so
 * the caller gets a precise `StrKeyError` instead of a silently broken
 * encoding.
 */
export function encodeStrKey(type: StrKeyType, payload: Uint8Array): string {
  const expectedLength = STRKEY_PAYLOAD_LENGTH[type];
  if (payload.length !== expectedLength) {
    throw new StrKeyError(
      'payload-length',
      `${STRKEY_LABELS[type]} requires a ${expectedLength}-byte payload (got ${payload.length}).`,
      { expectedLength, actualLength: payload.length },
    );
  }

  const versionByte = STRKEY_VERSIONS[type];
  const body = new Uint8Array(1 + payload.length);
  body[0] = versionByte;
  body.set(payload, 1);

  const checksum = crc16XModem(body);
  const full = new Uint8Array(body.length + 2);
  full.set(body, 0);
  full[body.length] = (checksum >> 8) & 0xff;
  full[body.length + 1] = checksum & 0xff;

  return base32Encode(full);
}

/** List of supported StrKey types in a deterministic order for the UI. */
export const STRKEY_TYPES_IN_ORDER: StrKeyType[] = [
  'ED25519_PUBLIC_KEY',
  'PRIVATE_KEY',
  'MUXED_ACCOUNT',
  'CONTRACT',
  'SIGNED_PAYLOAD',
  'PRE_AUTH_TX',
  'HASH_X',
];

/** Types whose payload is secret and must be masked by default. */
export const STRKEY_SECRET_TYPES: ReadonlySet<StrKeyType> = new Set([
  'PRIVATE_KEY',
  'ED25519_SECRET_SEED',
]);

/**
 * Mask a StrKey for display without revealing its payload.
 *
 * We keep the version prefix and the last few characters so the user can
 * confirm they are looking at the right value without exposing the secret.
 */
export function maskStrKey(value: string, visibleTail = 4): string {
  const trimmed = value.trim();
  if (trimmed.length <= visibleTail + 1) {
    return '•'.repeat(trimmed.length);
  }
  const head = trimmed.slice(0, 1);
  const tail = trimmed.slice(-visibleTail);
  const middleLength = trimmed.length - head.length - tail.length;
  return `${head}${'•'.repeat(middleLength)}${tail}`;
}

/** True when the type carries secret material that must be masked. */
export function isSecretType(type: StrKeyType | null): boolean {
  return type !== null && STRKEY_SECRET_TYPES.has(type);
}
