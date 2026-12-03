import { randomBytes } from 'node:crypto';

export interface Part {
  readonly name: string;
  readonly value: string | Buffer;
  readonly filename?: string;
  readonly contentType?: string;
}

export interface Multipart {
  readonly body: Buffer;
  readonly contentType: string;
}

export function multipart(parts: readonly Part[]): Multipart {
  // Random rather than derived from the content: a boundary that appears inside a file would
  // truncate the request, and the odds of guessing 16 random bytes are not worth defending against
  // any other way.
  const boundary = `----tasalio${randomBytes(16).toString('hex')}`;
  const chunks: Buffer[] = [];

  for (const part of parts) {
    const disposition =
      part.filename === undefined
        ? `form-data; name="${escape(part.name)}"`
        : `form-data; name="${escape(part.name)}"; filename="${escape(part.filename)}"`;

    chunks.push(
      Buffer.from(
        `--${boundary}\r\nContent-Disposition: ${disposition}\r\n` +
          (part.contentType === undefined ? '' : `Content-Type: ${part.contentType}\r\n`) +
          '\r\n',
        'utf8',
      ),
    );
    chunks.push(typeof part.value === 'string' ? Buffer.from(part.value, 'utf8') : part.value);
    chunks.push(Buffer.from('\r\n', 'utf8'));
  }

  chunks.push(Buffer.from(`--${boundary}--\r\n`, 'utf8'));

  return {
    body: Buffer.concat(chunks),
    contentType: `multipart/form-data; boundary=${boundary}`,
  };
}

function escape(value: string): string {
  return value.replace(/[\r\n"]/g, (match) => (match === '"' ? '%22' : ''));
}

export function overheadFor(part: Part): number {
  return (
    100 +
    Buffer.byteLength(part.name) +
    Buffer.byteLength(part.filename ?? '') +
    Buffer.byteLength(part.contentType ?? '')
  );
}
