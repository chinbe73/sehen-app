import { readStoredZip, verifiedZipBytes } from "./archive.js";

const localBookFileKey = (book, path) => book.id + "|" + path;
function chapterFiles(chapter) {
  return (chapter?.files || []).map((entry) =>
    typeof entry === "string" ? entry : entry.file,
  );
}

function isBookVideoPath(path) {
  return /\.mp4$/i.test(path);
}

function bookFilesForCache(book) {
  return Array.from(new Set([
    ...(book?.cover ? [book.cover] : []),
    ...(book?.chapters || []).flatMap((chapter) => chapterFiles(chapter)),
  ].filter(Boolean)));
}

function matchesUsbEdition(previous, book) {
  const current = previous.usbPackage, next = book.usbPackage;
  return Boolean(current && next && previous.id === book.id &&
    (current.edition === next.edition || next.legacyEditions?.includes(current.edition)));
}

function addsUsbBookCover(previous, book) {
  const previousPackage = previous.usbPackage, nextPackage = book.usbPackage;
  if (previous.cover || !book.cover || !previousPackage ||
      !matchesUsbEdition(previous, book) ||
      previousPackage.parts.length !== nextPackage.parts.length) return false;

  return previousPackage.parts.every((part, index) => {
    const nextPart = nextPackage.parts[index].filter((path) => path !== book.cover);
    return part.length === nextPart.length && part.every((path, offset) => path === nextPart[offset]);
  });
}

const usbBookMediaPath = /^[a-z0-9][a-z0-9-]{0,63}\/[a-z0-9][a-z0-9-]{0,63}\.(?:m4a|m4b|mp3|mp4|jpg|jpeg|png|webp)$/i,
  usbBookPartLimit = 64 * 1024 ** 2;
function usbBookManifest(text) {
  let metadata;
  try { metadata = JSON.parse(text); }
  catch { throw new Error("Die Hörbuchbeschreibung enthält ungültiges JSON."); }
  const { format, version, book } = metadata || {},
    validPath = (path, type) => typeof path === "string" && usbBookMediaPath.test(path) &&
      path.startsWith(book.id + "/") && type.test(path);
  if (format !== "sehen-audiobook" || ![1, 2].includes(version) || typeof book?.id !== "string" ||
      !/^[a-z0-9][a-z0-9-]{0,63}$/.test(book.id) || typeof book.title !== "string" || !book.title.trim() ||
      !Array.isArray(book.chapters) || !book.chapters.length || book.chapters.length > 10000 ||
      (book.cover != null && !validPath(book.cover, /\.(?:jpg|jpeg|png|webp)$/i)) || book.chapters.some((chapter) =>
        !Array.isArray(chapter?.files) || !chapter.files.length ||
        chapter.files.some((path) => !validPath(path, /\.(?:m4a|m4b|mp3|mp4)$/i))))
    throw new Error("Die Kapitelbeschreibung ist ungültig.");
  const fileTypes = new Set(book.chapters.flatMap(({ files }) => files.map(isBookVideoPath)));
  if (fileTypes.size !== 1) throw new Error("Ein Hörbuch muss durchgehend Audio oder Video verwenden.");
  const normalizedBook = {
    id: book.id, title: book.title, author: typeof book.author === "string" ? book.author : "",
    cover: book.cover || null, chapters: book.chapters.map(({ title, files }) => ({
      title: typeof title === "string" ? title : "", files,
    })),
  };
  if (version === 2) {
    const { edition, parts } = metadata,
      paths = bookFilesForCache(normalizedBook),
      assigned = Array.isArray(parts) && parts.every((part) => Array.isArray(part) && part.length > 0)
        ? new Set(parts.flat()) : new Set();
    if (typeof edition !== "string" || !/^[a-f0-9]{64}$/.test(edition) ||
        !Array.isArray(parts) || assigned.size !== paths.length ||
        parts.reduce((count, part) => count + part.length, 0) !== paths.length ||
        paths.some((path) => !assigned.has(path)) || (book.cover && !parts[0].includes(book.cover)))
      throw new Error("Die Aufteilung der Hörbuchdateien ist ungültig.");
    const legacy = metadata.legacyEditions;
    if (legacy !== undefined && (!Array.isArray(legacy) || legacy.length > 2 ||
        legacy.some(id => typeof id !== "string" || !/^[a-f0-9]{64}$/.test(id))))
      throw new Error("Die bisherigen Ausgabekennungen sind ungültig.");
    normalizedBook.usbPackage = { edition, parts };
    if (legacy) normalizedBook.usbPackage.legacyEditions = legacy;
  }
  return normalizedBook;
}

async function readUsbBookPackage(file, library, read) {
  const entries = await readStoredZip(file, {
    minCount: 2, maxCount: 253, label: "Hörbuchpaket",
    read,
    validName: /^(?:hoerbuch\.json|teil\.json|[a-z0-9][a-z0-9-]{0,63}\/[a-z0-9][a-z0-9-]{0,63}\.(?:m4a|m4b|mp3|mp4|jpg|jpeg|png|webp))$/i,
  });
  const readMetadata = async (name, limit) => {
    const entry = entries.get(name);
    if (!entry || entry.blob.size > limit) throw new Error("Ungültige ZIP-Beschreibung: " + name);
    entries.delete(name);
    return new TextDecoder().decode(await verifiedZipBytes(entry, read));
  };
  const descriptor = entries.has("teil.json") ? JSON.parse(await readMetadata("teil.json", 4096)) : null,
    book = entries.has("hoerbuch.json") ? usbBookManifest(await readMetadata("hoerbuch.json", 2 * 1024 ** 2)) : null;
  if (!descriptor) {
    if (!book || book.usbPackage) throw new Error("Die Beschreibung dieses ZIP-Teils fehlt.");
    return { book, entries };
  }
  const { format, version, bookId, edition, part, totalParts } = descriptor;
  const [, namedPart, namedTotal] = file.name.match(/^(\d+)-von-(\d+)\.zip$/i) || [];
  if (format !== "sehen-audiobook-part" || version !== 2 ||
      !Number.isInteger(part) || part < 1 || !Number.isInteger(totalParts) || part > totalParts ||
      part !== Number(namedPart) || totalParts !== Number(namedTotal) ||
      (part === 1) !== Boolean(book))
    throw new Error("Die Nummer oder Beschreibung dieses ZIP-Teils ist ungültig.");
  const packageBook = book || library.get(bookId);
  if (!packageBook?.usbPackage)
    throw new Error("Der erste ZIP-Teil fehlt. Wähle den Buchordner mit allen ZIP-Teilen.");
  const metadata = packageBook.usbPackage, expected = metadata.parts[part - 1];
  // Only follow-up parts can refer to an earlier ID, and their paths must still match.
  const compatible = metadata.edition === edition || (part > 1 && metadata.legacyEditions?.includes(edition));
  if (packageBook.id !== bookId || !compatible || metadata.parts.length !== totalParts ||
      expected.length !== entries.size || expected.some((path) => !entries.has(path)))
    throw new Error("Dieser ZIP-Teil passt nicht zur gespeicherten Hörbuchbeschreibung.");
  return { book: packageBook, entries };
}

function localBookContents(book, keys) {
  const stored = new Set(keys), paths = bookFilesForCache(book),
    hasFile = (path) => stored.has(localBookFileKey(book, path)),
    done = paths.filter(hasFile).length, parts = book.usbPackage?.parts || [],
    missing = [];
  for (const [index, files] of parts.entries())
    if (files.some((path) => !hasFile(path))) missing.push(index + 1);
  if (!missing.length) return { done, total: paths.length, missing: "" };
  const digits = Math.max(2, String(parts.length).length),
    pad = (number) => String(number).padStart(digits, "0"),
    filename = (number) => pad(number) + "-von-" + pad(parts.length) + ".zip";
  const suggestion = missing.slice(0, 3).map(filename).join(", ") +
      (missing.length > 3 ? " und " + (missing.length - 3) + " weitere" : ""),
    ranges = [];
  for (const number of missing) {
    const previous = ranges.at(-1);
    if (previous?.[1] === number - 1) previous[1] = number;
    else ranges.push([number, number]);
  }
  const selection = ranges.map(([first, last]) => first === last ? pad(first) : pad(first) + "-" + pad(last)).join(",");
  return { done, total: paths.length, missing: " · Fehlende ZIPs: " + suggestion + " · Teile für PC: " + selection };
}

export {
  localBookFileKey, chapterFiles, isBookVideoPath, bookFilesForCache, usbBookPartLimit,
  usbBookManifest, readUsbBookPackage, localBookContents, matchesUsbEdition, addsUsbBookCover
};
