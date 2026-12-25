const archiveKeepDaysKey = "sehen-archive-keep-days",
  archiveDayMs = 24 * 60 * 60 * 1000;
function archiveKeepDays() {
  const days = Number(localStorage.getItem(archiveKeepDaysKey));
  return Number.isInteger(days) && days >= 1 && days <= 365 ? days : 7;
}
function archiveCutoff(now = Date.now(), days = archiveKeepDays()) {
  return now - days * archiveDayMs;
}

const archiveCrcTable = Uint32Array.from({ length: 256 }, (_, index) => {
  let crc = index;
  for (let bit = 0; bit < 8; bit++)
    crc = (crc >>> 1) ^ ((crc & 1) ? 0xedb88320 : 0);
  return crc;
});
function archiveCrc32(bytes) {
  let crc = 0xffffffff;
  for (const byte of bytes)
    crc = archiveCrcTable[(crc ^ byte) & 255] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}
// Stored ZIP entries keep the existing JPEG and MP3 data intact.
async function buildArchiveZip(files, createdAt) {
  const encoder = new TextEncoder(),
    parts = [],
    directory = [],
    date = new Date(createdAt),
    dosDate = ((date.getUTCFullYear() - 1980) << 9) |
      ((date.getUTCMonth() + 1) << 5) | date.getUTCDate(),
    dosTime = (date.getUTCHours() << 11) |
      (date.getUTCMinutes() << 5) | (date.getUTCSeconds() >> 1);
  let offset = 0, directorySize = 0;
  const header = (size, signature) => {
    const bytes = new Uint8Array(size);
    const view = new DataView(bytes.buffer);
    view.setUint32(0, signature, true);
    return { bytes, view };
  };
  for (const [filename, blob] of files) {
    const name = encoder.encode(filename),
      size = blob.size,
      local = header(30, 0x04034b50),
      central = header(46, 0x02014b50);
    if (offset + directorySize + size + 76 + 2 * name.length + 22 > 0xffffffff)
      throw new Error("Das Archivpaket ist zu gross für einen ZIP-Export.");
    const crc = archiveCrc32(new Uint8Array(await blob.arrayBuffer()));
    local.view.setUint16(4, 20, true);
    local.view.setUint16(6, 0x800, true);
    local.view.setUint16(10, dosTime, true);
    local.view.setUint16(12, dosDate, true);
    local.view.setUint32(14, crc, true);
    local.view.setUint32(18, size, true);
    local.view.setUint32(22, size, true);
    local.view.setUint16(26, name.length, true);
    central.view.setUint16(4, 20, true);
    central.bytes.set(local.bytes.subarray(4, 30), 6);
    central.view.setUint32(42, offset, true);
    parts.push(local.bytes, name, blob);
    directory.push(central.bytes, name);
    offset += local.bytes.length + name.length + size;
    directorySize += central.bytes.length + name.length;
  }
  const end = header(22, 0x06054b50);
  end.view.setUint16(8, files.length, true);
  end.view.setUint16(10, files.length, true);
  end.view.setUint32(12, directorySize, true);
  end.view.setUint32(16, offset, true);
  return new Blob([...parts, ...directory, end.bytes], { type: "application/zip" });
}

async function readStoredZip(zip, { signal, minCount, maxCount, validName, label, read = (blob) => blob.arrayBuffer() }) {
  const invalid = new Error("Die Datei ist kein vollständiges Sehen-" + label + "."),
    endOffset = zip.size - 22;
  if (endOffset < 0) throw invalid;
  const end = new DataView(await read(zip.slice(endOffset))),
    count = end.getUint16(10, true),
    directoryOffset = end.getUint32(16, true);
  if (end.getUint32(0, true) !== 0x06054b50 || end.getUint32(4, true) !== 0 ||
      end.getUint16(8, true) !== count || count < minCount || count > maxCount ||
      directoryOffset + end.getUint32(12, true) !== endOffset ||
      end.getUint16(20, true) !== 0) throw invalid;
  const files = new Map(), decoder = new TextDecoder("utf-8", { fatal: true });
  let offset = 0;
  for (let index = 0; index < count; index++) {
    if (signal?.aborted) throw signal.reason;
    if (offset + 30 > directoryOffset) throw invalid;
    const header = new DataView(await read(zip.slice(offset, offset + 30))),
      flags = header.getUint16(6, true),
      nameLength = header.getUint16(26, true),
      size = header.getUint32(18, true),
      nameStart = offset + 30,
      dataStart = nameStart + nameLength + header.getUint16(28, true);
    if (header.getUint32(0, true) !== 0x04034b50 || (flags & ~0x800) ||
        header.getUint16(8, true) !== 0 || header.getUint32(22, true) !== size ||
        dataStart + size > directoryOffset || !nameLength || nameLength > 160) throw invalid;
    const name = decoder.decode(await read(zip.slice(nameStart, nameStart + nameLength)));
    if (files.has(name) || !validName.test(name)) throw invalid;
    files.set(name, { blob: zip.slice(dataStart, dataStart + size), crc: header.getUint32(14, true) });
    offset = dataStart + size;
  }
  if (offset !== directoryOffset) throw invalid;
  return files;
}
async function verifiedZipBytes(entry, read = (blob) => blob.arrayBuffer()) {
  const bytes = new Uint8Array(await read(entry.blob));
  if (archiveCrc32(bytes) !== entry.crc) throw new Error("Eine Datei im ZIP ist beschädigt.");
  return bytes;
}
const maxScanPages = 12;
function checkArchiveSize(bytes, name = "") {
  const limit = !name ? 512 : name === "vorlesen.mp3" ? 256 :
    name.startsWith("fotos/") || name.startsWith("azure/") ? 32 : 16;
  if (bytes > limit * 1024 ** 2)
    throw new Error((name || "Archivpaket") + " ist zu gross (maximal " + limit + " MB).");
}
async function readArchiveZipFiles(zip, signal) {
  checkArchiveSize(zip.size);
  const entries = await readStoredZip(zip, {
    signal, minCount: 2, maxCount: 4 + 3 * maxScanPages, label: "Archivpaket",
    validName: /^(?:scan\.json|lesetext\.txt|vorlesen\.mp3|zeitmarken\.json|fotos\/seite-\d{2}\.jpg|(?:layout|azure)\/seite-\d{2}\.json)$/,
  });
  const files = new Map();
  for (const [name, entry] of entries) {
    if (signal?.aborted) throw signal.reason;
    checkArchiveSize(entry.blob.size, name);
    await verifiedZipBytes(entry);
    files.set(name, entry.blob);
  }
  return { files, signature: Array.from(entries, ([name, entry]) => [name, entry.blob.size, entry.crc]).sort() };
}

function sentenceAnchor(text) {
  return (text || "").normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "").slice(0, 160);
}
function nearestSentence(sentences, index, anchor) {
  if (index == null || !sentences.length) return null;
  const fallback = Math.min(Math.max(index, 0), sentences.length - 1);
  if (!anchor) return fallback;
  for (let distance = 0; distance < sentences.length; distance++)
    for (const candidate of [fallback - distance, fallback + distance])
      if (sentenceAnchor(sentences[candidate]?.textContent) === anchor) return candidate;
  return fallback;
}

function archiveRecording(startIndex, audioData, boundaries, voice) {
  return {
    id: crypto.randomUUID(),
    startIndex, voice,
    blob: new Blob([audioData], { type: "audio/mpeg" }),
    timings: boundaries.map(({ time, offset, characterLength }) => ({
      time, offset, characterLength,
    })),
  };
}

// Untagged legacy recordings remain playable. Offline, prefer any available recording.
function canReuseRecording(recording, voice, google, canSynthesize) {
  return Boolean(recording && (!canSynthesize || (!google && (!recording.voice || recording.voice === voice))));
}

function archiveExpired(entry, pinned, cutoff = archiveCutoff()) {
  return !pinned && entry.createdAt <= cutoff;
}

export {
  archiveExpired, canReuseRecording, archiveKeepDaysKey, archiveKeepDays, archiveCutoff,
  archiveCrc32, buildArchiveZip, readStoredZip, verifiedZipBytes, maxScanPages,
  readArchiveZipFiles, sentenceAnchor, nearestSentence, archiveRecording
};
