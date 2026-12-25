const xmlEscape = (text) =>
  text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
function speechChunks(text, maximum = 2700) {
  const paragraphs = text
      .split(/\n{2,}/)
      .map((part) => part.trim())
      .filter(Boolean),
    chunks = [];
  let current = "";
  for (const paragraph of paragraphs) {
    const parts =
      paragraph.length <= maximum
        ? [paragraph]
        : paragraph.match(new RegExp(".{1," + maximum + "}(?:\\s|$)", "gs")) || [paragraph];
    for (const rawPart of parts) {
      const part = rawPart.trim();
      if (!part) continue;
      if (current && current.length + part.length + 2 > maximum) {
        chunks.push(current);
        current = "";
      }
      current += (current ? "\n\n" : "") + part;
    }
  }
  if (current) chunks.push(current);
  return chunks;
}
// Abkürzungen, die der Satztrenner nicht als Satzende behandeln soll.
// Die Lesung steht nur für die Sprachausgabe. Der Text auf dem Bildschirm bleibt unverändert.
// `final`: Die Abkürzung kann einen Satz beenden, dann bleibt der Punkt für die Sprachausgabe.
const speechAbbreviations = new Map([
  ["z.b.", { spoken: "zum Beispiel" }],
  ["d.h.", { spoken: "das heißt" }],
  ["u.u.", { spoken: "unter Umständen" }],
  ["z.t.", { spoken: "zum Teil" }],
  ["u.a.", { spoken: "unter anderem", final: true }],
  ["o.ä.", { spoken: "oder ähnliches", final: true }],
  ["usw.", { spoken: "und so weiter", final: true }],
  ["etc.", { spoken: "et cetera", final: true }],
  ["bzw.", { spoken: "beziehungsweise" }],
  ["ca.", { spoken: "circa" }],
  ["evtl.", { spoken: "eventuell" }],
  ["ggf.", { spoken: "gegebenenfalls" }],
  ["inkl.", { spoken: "inklusive" }],
  ["vgl.", { spoken: "vergleiche" }],
  ["mio.", { spoken: "Millionen" }],
  ["mrd.", { spoken: "Milliarden" }],
  ["s.", { spoken: "Seite" }],
  ["nr.", { spoken: "Nummer" }],
  ["dr.", { spoken: "Doktor" }],
  ["prof.", { spoken: "Professor" }],
]);
const abbreviationPattern =
  /(?:z\.\s?b|d\.\s?h|u\.\s?u|z\.\s?t|u\.\s?a|o\.\s?ä|usw|etc|bzw|ca|evtl|ggf|inkl|vgl|mio|mrd|prof|dr|s(?=\.\s?\d)|nr(?=\.\s?\d))\./giu;
function abbreviationAt(text, match) {
  const entry = speechAbbreviations.get(match[0].toLowerCase().replace(/\s/g, ""));
  return entry && !/[\p{L}\d.]$/u.test(text.slice(0, match.index)) ? entry : null;
}
function mergeAbbreviationSplits(parts) {
  const merged = [];
  for (const part of parts) {
    const last = merged.at(-1);
    let join = false;
    if (last) {
      const joined = last + " " + part;
      for (const match of joined.matchAll(abbreviationPattern)) {
        const end = match.index + match[0].length, entry = abbreviationAt(joined, match);
        // Der Trenner schneidet «z. B.» mitten durch, oder die Abkürzung steht am Ende des vorigen Teils.
        if (entry && (match.index < last.length && end > last.length ||
          end === last.length && (!entry.final || /^\p{Ll}/u.test(part)))) join = true;
      }
    }
    if (join) merged[merged.length - 1] = last + " " + part;
    else merged.push(part);
  }
  return merged;
}
// Liefert den gesprochenen Text samt Zuordnung jedes Zeichens zur Anzeige.
function spokenSpeechText(text) {
  let spoken = "", from = 0;
  const map = [];
  const copy = (end) => {
    for (let index = from; index < end; index++) {
      map.push(index);
      spoken += text[index];
    }
  };
  for (const match of text.matchAll(abbreviationPattern)) {
    const entry = abbreviationAt(text, match);
    if (!entry) continue;
    let replacement = /^\p{Lu}/u.test(match[0])
      ? entry.spoken[0].toUpperCase() + entry.spoken.slice(1)
      : entry.spoken;
    const end = match.index + match[0].length;
    if (entry.final && /^(?:\s*$|\s+\p{Lu})/u.test(text.slice(end))) replacement += ".";
    copy(match.index);
    for (const character of replacement) {
      for (let unit = 0; unit < character.length; unit++) map.push(match.index);
      spoken += character;
    }
    from = end;
  }
  copy(text.length);
  return { text: spoken, map };
}
function sentenceParts(text) {
  const clean = (text || "").replace(/\s+/g, " ").trim();
  if (!clean) return [];
  if (typeof Intl?.Segmenter === "function") {
    return mergeAbbreviationSplits(Array.from(
      new Intl.Segmenter("de", { granularity: "sentence" }).segment(
        clean,
      ),
      (part) => part.segment.trim(),
    ).filter(Boolean));
  }
  return mergeAbbreviationSplits((
    clean.match(/[^.!?…]+(?:[.!?…]+[»”\"']?|$)/g) || [clean]
  )
    .map((part) => part.trim())
    .filter(Boolean));
}

const playbackSpeeds = [0.8, 0.9, 1];
const readingSpeedStorage = "sehen-reading-speed";
function storedPlaybackSpeed(key) {
  const speed = Number(localStorage.getItem(key));
  return playbackSpeeds.includes(speed) ? speed : 1;
}
function readingPlaybackSpeed() {
  return storedPlaybackSpeed(readingSpeedStorage);
}
function setMediaPlaybackSpeed(media, speed) {
  if (!media) return;
  media.defaultPlaybackRate = speed;
  media.playbackRate = speed;
}
function speedLabel(speed) {
  return String(speed).replace(".", ",") + "×";
}

function sehenSpeechPieces(text) {
  const pieces = [];
  for (let start = 0; start < text.length;) {
    const limit = pieces.length ? 1400 : 700;
    let end = Math.min(start + limit, text.length);
    if (end < text.length) {
      const window = text.slice(start, end),
        breaks = Array.from(window.matchAll(/[.!?…](?:[»”’"])?\s/g)),
        sentenceEnd = breaks.length ? breaks.at(-1).index + breaks.at(-1)[0].length : 0,
        wordEnd = window.search(/\s+\S*$/);
      if (sentenceEnd > limit / 2) end = start + sentenceEnd;
      else if (wordEnd > limit / 2) end = start + wordEnd + 1;
      else if (/[\uD800-\uDBFF]/.test(text[end - 1])) end--;
    }
    const piece = text.slice(start, end);
    if (piece.trim()) pieces.push({ text: piece, start });
    start = end;
  }
  return pieces;
}

export {
  xmlEscape, speechChunks, spokenSpeechText, sentenceParts, playbackSpeeds, readingSpeedStorage,
  storedPlaybackSpeed, readingPlaybackSpeed, setMediaPlaybackSpeed, speedLabel,
  sehenSpeechPieces
};
