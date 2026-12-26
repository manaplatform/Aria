import type { Entry, FileEntry, ZipReader } from '@zip.js/zip.js';

export async function officeEntries(zip: ZipReader<unknown>) {
  const entries = await zip.getEntries();
  if (
    entries.length > 1500 ||
    entries.reduce((sum, entry) => sum + entry.uncompressedSize, 0) > 48_000_000
  )
    throw new Error('The Office document exceeds the archive limits.');
  if (
    !entries.some((entry) => entry.filename === '[Content_Types].xml') ||
    entries.some((entry) => entry.encrypted || /vbaProject|\/embeddings\//i.test(entry.filename)) ||
    new Set(entries.map((entry) => entry.filename)).size !== entries.length
  )
    throw new Error('Unsupported or invalid Office document structure.');
  return entries;
}

async function readEntry(entry: FileEntry, limit: number, consume: (part: Uint8Array) => void) {
  let size = 0;
  await entry.getData(
    new WritableStream<Uint8Array>({
      write(part) {
        size += part.length;
        if (size > limit || size > entry.uncompressedSize)
          throw new Error('An Office part exceeds its decompression limit.');
        consume(part);
      },
    }),
    { checkSignature: true },
  );
  if (size !== entry.uncompressedSize) throw new Error('An Office part has an invalid size.');
}

export async function officeXml(entry: FileEntry) {
  const parts: string[] = [];
  const decoder = new TextDecoder('utf-8', { fatal: true });
  await readEntry(entry, 8_000_000, (part) => parts.push(decoder.decode(part, { stream: true })));
  return parts.join('') + decoder.decode();
}

export async function officeBytes(entry: Entry) {
  if (entry.directory) return new Uint8Array(0);
  const parts: Uint8Array[] = [];
  await readEntry(entry, 48_000_000, (part) => parts.push(part.slice()));
  const data = new Uint8Array(entry.uncompressedSize);
  let offset = 0;
  for (const part of parts) {
    data.set(part, offset);
    offset += part.length;
  }
  return data;
}
