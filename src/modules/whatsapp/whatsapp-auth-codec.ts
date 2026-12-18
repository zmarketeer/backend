import { Buffer } from 'node:buffer';

/**
 * Credentials and signal keys as text, so they come back as the same bytes.
 *
 * The library keeps its material as binary: the noise key pair, the signed identity key, the ratchet
 * keys. `JSON.stringify` does not fail on those, which is the trap. It turns a Buffer into
 * `{"type":"Buffer","data":[...]}`, the parse gives back a plain object, and the socket then loads its
 * own saved credentials, validates the private keys and refuses the connection with "Incorrect private
 * key length". The link was made, saved, and thrown away a second later: on 18 Dec a scan succeeded at
 * 22:19:58Z and every reconnect after it failed that way.
 *
 * So binary is written as base64 under one marker and revived into a Buffer on load. The old shape is
 * revived too, on purpose: a row written before this existed still holds the stringified Buffer, and a
 * number that is already linked should come back without being scanned again.
 *
 * This is a storage format, not a security boundary - the text it produces is sealed by the caller
 * before it reaches a column.
 */

const BINARY_MARKER = '$b';

type BufferShape = { type: 'Buffer'; data: number[] };

/** The shape `JSON.stringify` leaves behind for a Buffer, which is also what the old rows hold. */
const asBufferShape = (value: unknown): BufferShape | null => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const shape = value as Partial<BufferShape>;
  return shape.type === 'Buffer' && Array.isArray(shape.data) ? (shape as BufferShape) : null;
};

/** One value on the way into the column: binary becomes base64, everything else is left alone. */
const toStored = (value: unknown): unknown => {
  if (value instanceof Uint8Array) return { [BINARY_MARKER]: Buffer.from(value).toString('base64') };
  const bufferShape = asBufferShape(value);
  if (bufferShape) return { [BINARY_MARKER]: Buffer.from(bufferShape.data).toString('base64') };
  return value;
};

/** One value on the way out of the column: our marker and the old Buffer shape both come back binary. */
const fromStored = (value: unknown): unknown => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return value;
  const record = value as Record<string, unknown>;
  const marked = record[BINARY_MARKER];
  if (typeof marked === 'string' && Object.keys(record).length === 1) return Buffer.from(marked, 'base64');
  const bufferShape = asBufferShape(record);
  return bufferShape ? Buffer.from(bufferShape.data) : value;
};

/** Credentials or keys as the text that goes into the sealed column. */
export const encodeAuthValue = (value: unknown): string => JSON.stringify(value, (_key, entry) => toStored(entry));

/** The credentials or keys back out of the column, with every Buffer a Buffer again. */
export const decodeAuthValue = <T>(text: string): T => JSON.parse(text, (_key, entry) => fromStored(entry)) as T;
