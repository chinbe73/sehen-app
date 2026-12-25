function hasTextColumns(bodyBoxes, lineHeight) {
  return bodyBoxes.some((left) => bodyBoxes.some((right) => {
    const overlap = Math.min(left.y1, right.y1) - Math.max(left.y0, right.y0);
    if (right.x0 <= left.x1 || overlap < 2 * lineHeight) return false;
    const leftWidth = left.x1 - left.x0, rightWidth = right.x1 - right.x0,
      widerColumn = Math.max(leftWidth, rightWidth);
    return Math.min(leftWidth, rightWidth) >= widerColumn * (2 / 3);
  }));
}
// Reading rules run in order: check questionable line breaks, order
// the text and images, join continuations, then complete sentence ends.
function magazineParagraphs(result, uprightRegionBox) {
  const page = result.pages?.[0];
  if (result.pages?.length !== 1) return null;
  const paragraphs = result.paragraphs || [],
    metrics = new Map(),
    bodyBoxes = [],
    bodyLineHeights = [];
  for (const paragraph of paragraphs) {
    const box = uprightRegionBox(paragraph.boundingRegions?.[0]),
      span = paragraph.spans?.[0];
    if (!box || !span) continue;
    const lines = azureParagraphLines(page, span);
    if (!lines.length) continue;
    const lineHeight = (box.y1 - box.y0) / lines.length;
    metrics.set(paragraph, { box, lineCount: lines.length, lineHeight });
    if (lines.length >= 3 && paragraph.content.length >= 120) {
      bodyLineHeights.push(lineHeight);
      if (!paragraph.role) bodyBoxes.push(box);
    }
  }
  if (bodyLineHeights.length < 3) return null;
  bodyLineHeights.sort((a, b) => a - b);
  const lineHeight = bodyLineHeights[Math.floor(bodyLineHeights.length / 2)];
  if (!hasTextColumns(bodyBoxes, lineHeight)) return null;
  const styles = new Map(),
    aligned = (first, second) => Math.abs(first.x0 - second.x0) <= lineHeight * 0.9;
  const firstText = paragraphs.find((paragraph) =>
    !["pageHeader", "pageFooter", "pageNumber", "footnote"].includes(paragraph.role));
  let startsArticle = firstText?.role === "title";
  for (const [index, paragraph] of paragraphs.entries()) {
    const measured = metrics.get(paragraph),
      next = metrics.get(paragraphs[index + 1]);
    if (!measured || !next) continue;
    const { box, lineCount, lineHeight: height } = measured,
      gap = next.box.y0 - box.y1;
    // A title may sit slightly off the text column below it, especially on tilted photos.
    const titleRole = ["title", "sectionHeading"].includes(paragraph.role);
    if (gap < -lineHeight * 0.3 ||
        (!aligned(box, next.box) && !(titleRole && Math.abs(box.x0 - next.box.x0) <= lineHeight * 1.2))) continue;
    if (
      titleRole &&
      lineCount <= 3 && height >= lineHeight * 1.65 &&
      next.lineCount >= 2 && gap <= lineHeight * 3
    ) {
      styles.set(paragraph, "title");
      startsArticle = true;
      const label = paragraphs[index - 1],
        labelMetrics = metrics.get(label);
      if (labelMetrics?.lineCount === 1 &&
          aligned(labelMetrics.box, box) &&
          box.y0 - labelMetrics.box.y1 >= 0 &&
          box.y0 - labelMetrics.box.y1 <= lineHeight * 2.5 &&
          /^[\p{Lu}\p{N}\s]{3,36}$/u.test(label.content.trim()))
        styles.set(label, "kicker");
      continue;
    }
    if (lineCount !== 1 || next.lineCount < 3 ||
        gap > lineHeight * 0.8 || paragraph.content.length > 72 ||
        /[.!?…,:;]$/.test(paragraph.content.trim())) continue;
    const preceding = metrics.get(paragraphs[index - 1]);
    if (paragraph.role === "sectionHeading" ||
        (!paragraph.role && (!preceding || !aligned(box, preceding.box) ||
          box.y0 - preceding.box.y1 >= lineHeight * 0.9)))
      styles.set(paragraph, "subheading");
  }
  return { styles, metrics, lineHeight, startsArticle };
}
function magazineColumnContinues(previous, current, lineHeight) {
  const oldBox = previous.lastBox, newBox = current.box;
  if (!oldBox || !newBox || oldBox.pageNumber !== newBox.pageNumber ||
      newBox.x0 < oldBox.x1 + lineHeight * 0.35 ||
      newBox.y0 > oldBox.y1 - lineHeight * 2) return false;
  return /(?:\b(?:den|dem|der|die|das|ein|eine|einen|einem|einer|im|in|am|an|auf|und|oder|mit|von|für|durch|zum|zur)|\p{Ll}{4,}(?:ige|igen|iger|liches|liche|lichen))$/u.test(previous.text);
}
function readingLinePosition(box) {
  return box && { x: box.x0, top: box.y0, bottom: box.y1, width: box.x1 - box.x0 };
}
function azureParagraphLines(page, span) {
  if (!span) return [];
  return (page?.lines || []).filter((line) => {
    const offset = line.spans?.[0]?.offset;
    return offset >= span.offset && offset < span.offset + span.length;
  });
}
function endsWithShortLine(lines) {
  if (lines.length < 2) return false;
  const widths = lines.map(({ polygon: [x0, y0, x1, y1] = [] }) =>
    Math.hypot(x1 - x0, y1 - y0));
  return widths.at(-1) < Math.max(...widths) * 0.9;
}
function readableAzureParagraphs(result, lineRepairs = new Map()) {
  const rawParagraphs = result.paragraphs || [],
    pages = new Map(
      (result.pages || []).map((page) => [page.pageNumber, page]),
    ),
    figureParagraphs = new Set(),
    figureBoxes = [],
    figures = [];
  const regionBox = (region) => {
      const polygon = region?.polygon || [];
      if (polygon.length < 8) return null;
      const xs = polygon.filter((_, index) => index % 2 === 0),
        ys = polygon.filter((_, index) => index % 2 === 1);
      return {
        pageNumber: region.pageNumber,
        x0: Math.min(...xs),
        x1: Math.max(...xs),
        y0: Math.min(...ys),
        y1: Math.max(...ys),
      };
    },
    uprightRegionBox = (region) => {
      const polygon = region?.polygon || [],
        page = region && pages.get(region.pageNumber);
      if (polygon.length < 8 || !page) return null;
      const radians = (-(page.angle || 0) * Math.PI) / 180,
        cosine = Math.cos(radians),
        sine = Math.sin(radians),
        xs = [],
        ys = [];
      for (let index = 0; index < polygon.length; index += 2) {
        const dx = polygon[index] - page.width / 2,
          dy = polygon[index + 1] - page.height / 2;
        xs.push(cosine * dx - sine * dy + page.width / 2);
        ys.push(sine * dx + cosine * dy + page.height / 2);
      }
      return {
        pageNumber: region.pageNumber,
        page,
        x0: Math.min(...xs),
        x1: Math.max(...xs),
        y0: Math.min(...ys),
        y1: Math.max(...ys),
      };
    },
    cleanText = (text) =>
      (text || "")
        .trim()
        .replace(/[ \t]+/g, " ")
        .replace(/\n[ \t]+/g, "\n"),
    repairOcrText = (text) =>
      (text || "")
        .replace(/([\p{L}]{2,})[-¬]\s+([\p{Ll}]{2,})/gu, "$1$2")
        .replace(/\bGedanken(?=darüber|daran|dazu|davon)/giu, "Gedanken ")
        .replace(/\b(nahe|fern)(?=oder|und|aber)/giu, "$1 ")
        .replace(/\bdio\b/giu, "die")
        .replace(/\bangehoten\b/giu, "angeboten")
        .replace(/([.!?…»”])(?=\p{Lu})/gu, "$1 ")
        .replace(/[ \t]+/g, " ")
        .replace(/\n[ \t]+/g, "\n");
  const magazine = magazineParagraphs(result, uprightRegionBox);
  for (const [figureIndex, figure] of (result.figures || []).entries()) {
    const linked = [];
    for (const element of figure.elements || []) {
      const match = element.match(/\/paragraphs\/(\d+)/);
      if (!match) continue;
      const index = Number(match[1]);
      figureParagraphs.add(index);
      linked.push(index);
    }
    const boxes = (figure.boundingRegions || [])
      .map(regionBox)
      .filter(Boolean);
    figureBoxes.push(...boxes);
    const caption = cleanText(figure.caption?.content),
      linkedOffsets = linked
        .map(
          (index) =>
            rawParagraphs[index]?.spans?.[0]?.offset ??
            Number.MAX_SAFE_INTEGER,
        )
        .filter(Number.isFinite),
      ownOffset =
        figure.spans?.[0]?.offset ?? Number.MAX_SAFE_INTEGER;
    figures.push({
      kind: "figure",
      id: figure.id || "figure-" + figureIndex,
      offset: Math.min(ownOffset, ...linkedOffsets),
      box: boxes[0] || null,
      uprightBox: uprightRegionBox(figure.boundingRegions?.[0]),
      page: boxes[0] ? pages.get(boxes[0].pageNumber) || null : null,
      caption,
    });
  }
  const centerOf = (paragraph) => {
      const region = paragraph.boundingRegions?.[0],
        polygon = region?.polygon || [];
      if (!region || polygon.length < 8) return null;
      const xs = polygon.filter((_, index) => index % 2 === 0),
        ys = polygon.filter((_, index) => index % 2 === 1);
      return {
        pageNumber: region.pageNumber,
        x: xs.reduce((sum, value) => sum + value, 0) / xs.length,
        y: ys.reduce((sum, value) => sum + value, 0) / ys.length,
      };
    },
    uprightCenter = (paragraph) => {
      const center = centerOf(paragraph),
        page = center && pages.get(center.pageNumber);
      if (!center || !page) return center;
      const radians = (-(page.angle || 0) * Math.PI) / 180,
        cosine = Math.cos(radians),
        sine = Math.sin(radians),
        dx = center.x - page.width / 2,
        dy = center.y - page.height / 2;
      return {
        ...center,
        x: cosine * dx - sine * dy + page.width / 2,
        y: sine * dx + cosine * dy + page.height / 2,
        page,
      };
    },
    insideFigure = (paragraph) => {
      if (["title", "sectionHeading"].includes(paragraph.role))
        return false;
      const center = centerOf(paragraph);
      return (
        center &&
        figureBoxes.some(
          (box) =>
            box.pageNumber === center.pageNumber &&
            center.x >= box.x0 &&
            center.x <= box.x1 &&
            center.y >= box.y0 &&
            center.y <= box.y1,
        )
      );
    },
    nameLike = (text) =>
      /^[\p{Lu}][\p{L}’'’-]+(?:\s+[\p{Lu}][\p{L}’'’-]+){1,3}$/u.test(
        text,
      );
  let excluded = 0,
    signatureFound = false,
    articleLength = 0,
    used = 0;
  const roleCounts = {},
    paragraphs = [];
  for (const [index, paragraph] of rawParagraphs.entries()) {
    const role = paragraph.role || "ohne Rolle";
    roleCounts[role] = (roleCounts[role] || 0) + 1;
    const text = cleanText(lineRepairs.get(paragraph) ?? paragraph.content);
    if (!text) continue;
    const visible = text.replace(/\s/g, ""),
      letters = (visible.match(/\p{L}/gu) || []).length,
      center = uprightCenter(paragraph),
      nearBottom =
        center?.page && center.y > center.page.height * 0.76,
      signature =
        nameLike(text) &&
        (paragraph.role === "pageFooter" || nearBottom) &&
        articleLength > 600;
    const magazineStyle = magazine?.styles.get(paragraph);
    if (
      (["pageHeader", "pageNumber", "footnote"].includes(paragraph.role) &&
        magazineStyle !== "kicker") ||
      (paragraph.role === "pageFooter" && !signature) ||
      figureParagraphs.has(index) ||
      insideFigure(paragraph) ||
      (visible.length <= 20 && letters < 3)
    ) {
      excluded++;
      continue;
    }
    paragraphs.push({
      text: repairOcrText(text),
      offset: paragraph.spans?.[0]?.offset ?? Number.MAX_SAFE_INTEGER,
      endOffset: (paragraph.spans || []).reduce(
        (end, span) => Math.max(end, span.offset + span.length),
        paragraph.spans?.[0]?.offset ?? Number.MAX_SAFE_INTEGER,
      ),
      role: paragraph.role || "paragraph",
      signature,
      center,
      box: uprightRegionBox(paragraph.boundingRegions?.[0]),
      magazineStyle,
      lineCount: magazine?.metrics.get(paragraph)?.lineCount,
      shortLastLine: endsWithShortLine(azureParagraphLines(center?.page, paragraph.spans?.[0])),
    });
    articleLength += text.length;
  }
  paragraphs.sort((a, b) => a.offset - b.offset);
  const removedOffsets = new Set(),
    asideBlocks = [],
    horizontalOverlap = (first, second) =>
      Math.max(
        0,
        Math.min(first.x1, second.x1) - Math.max(first.x0, second.x0),
      );
  for (const figure of figures) {
    if (figure.caption || !figure.uprightBox) continue;
    const box = figure.uprightBox,
      candidate = paragraphs
        .filter((paragraph) => {
          if (!paragraph.box || paragraph.box.pageNumber !== box.pageNumber)
            return false;
          const figureWidth = box.x1 - box.x0,
            overlap = horizontalOverlap(box, paragraph.box),
            minWidth = Math.min(
              figureWidth,
              paragraph.box.x1 - paragraph.box.x0,
            ),
            centerDistance = Math.abs(
              (box.x0 + box.x1) / 2 -
                (paragraph.box.x0 + paragraph.box.x1) / 2,
            ),
            gap = paragraph.box.y0 - box.y1;
          if (magazine) {
            if (paragraph.role !== "paragraph" || paragraph.signature || paragraph.magazineStyle)
              return false;
            // A longer caption needs a close, nearly flush fit under its own image.
            const shortCaption = paragraph.lineCount >= 1 && paragraph.lineCount <= 2 &&
              paragraph.text.length <= 140;
            const fittedCaption = paragraph.lineCount >= 3 && paragraph.lineCount <= 5 &&
              paragraph.text.length <= 220 && Math.abs(gap) <= magazine.lineHeight * 0.5 &&
              Math.abs(box.x0 - paragraph.box.x0) <= magazine.lineHeight * 0.5 &&
              Math.abs(box.x1 - paragraph.box.x1) <= magazine.lineHeight * 0.5;
            if (!shortCaption && !fittedCaption) return false;
          }
          return (
            paragraph.offset >= figure.offset &&
            overlap >= minWidth * 0.45 &&
            centerDistance <= (box.x1 - box.x0) * 0.45 &&
            gap >= -box.page.height * 0.02 &&
            gap <= (magazine ? magazine.lineHeight * 2 : box.page.height * 0.14)
          );
        })
        .sort((first, second) => first.box.y0 - second.box.y0)[0];
    if (candidate) {
      figure.caption = candidate.text;
      figure.endOffset = candidate.endOffset;
      removedOffsets.add(candidate.offset);
    }
  }
  for (let index = 0; index < paragraphs.length; index++) {
    const seed = paragraphs[index];
    if (
      removedOffsets.has(seed.offset) ||
      !/\bautor(?:in)?\b/iu.test(seed.text) ||
      !seed.box
    )
      continue;
    const page = seed.box.page,
      nearbyFigure = figures
        .filter((figure) => figure.uprightBox && !figure.caption)
        .map((figure) => {
          const box = figure.uprightBox,
            horizontalGap = Math.max(
              0,
              Math.max(box.x0, seed.box.x0) -
                Math.min(box.x1, seed.box.x1),
            ),
            verticalGap = Math.max(
              0,
              Math.max(box.y0, seed.box.y0) -
                Math.min(box.y1, seed.box.y1),
            );
          return { figure, horizontalGap, verticalGap };
        })
        .filter(
          (item) =>
            item.figure.uprightBox.pageNumber === seed.box.pageNumber &&
            item.horizontalGap <= page.width * 0.08 &&
            item.verticalGap <= page.height * 0.08,
        )
        .sort(
          (first, second) =>
            first.horizontalGap + first.verticalGap -
            second.horizontalGap - second.verticalGap,
        )[0]?.figure;
    if (!nearbyFigure) continue;
    const group = [seed];
    for (let nextIndex = index + 1; nextIndex < paragraphs.length; nextIndex++) {
      const next = paragraphs[nextIndex],
        previous = group.at(-1);
      if (
        removedOffsets.has(next.offset) ||
        !next.center ||
        !seed.center ||
        next.center.pageNumber !== seed.center.pageNumber ||
        Math.abs(next.center.x - seed.center.x) > page.width * 0.14 ||
        next.offset - previous.endOffset > 8
      )
        break;
      group.push(next);
    }
    let asideText = "";
    for (const paragraph of group) {
      if (!asideText) asideText = paragraph.text;
      else if (
        !/[.!?…:;»”)]$/.test(asideText) &&
        /^\p{Ll}/u.test(paragraph.text)
      )
        asideText += " " + paragraph.text;
      else asideText += "\n\n" + paragraph.text;
      removedOffsets.add(paragraph.offset);
    }
    nearbyFigure.aside = true;
    asideBlocks.push({
      kind: "aside",
      text: asideText,
      offset: Math.min(seed.offset, nearbyFigure.offset),
      endOffset: Math.max(group.at(-1).endOffset, nearbyFigure.offset),
      signature: false,
      figure: nearbyFigure,
    });
  }
  const readingParagraphs = paragraphs.filter(
      (paragraph) => !removedOffsets.has(paragraph.offset),
    ),
    movedAsides = asideBlocks.length;
  const articleBlocks = [];
  let titleSeen = false,
    cutoffOffset = Number.MAX_SAFE_INTEGER,
    joinedLength = 0;
  for (const paragraph of readingParagraphs) {
    if (paragraph.role === "title") {
      if (titleSeen && joinedLength > 500) {
        cutoffOffset = paragraph.offset;
        break;
      }
      titleSeen = true;
    }
    const previous = articleBlocks.at(-1),
      joinsPrevious =
        previous &&
        previous.kind === "paragraph" &&
        !paragraph.magazineStyle &&
        paragraph.role !== "title" &&
        paragraph.role !== "sectionHeading" &&
        (/[-¬]$/.test(previous.text) ||
          (!/[.!?…:;»”)]$/.test(previous.text) &&
            (/^\p{Ll}/u.test(paragraph.text) ||
              (magazine && magazineColumnContinues(previous, paragraph, magazine.lineHeight)))));
    if (joinsPrevious) {
      if (/[-¬]$/.test(previous.text))
        previous.text = previous.text.slice(0, -1) + paragraph.text;
      else previous.text += " " + paragraph.text;
      previous.endOffset = Math.max(
        previous.endOffset,
        paragraph.endOffset,
      );
      previous.signature ||= paragraph.signature;
      previous.shortLastLine = paragraph.shortLastLine;
      previous.lastLinePosition = readingLinePosition(paragraph.box);
      if (magazine) previous.lastBox = paragraph.box;
    } else {
      articleBlocks.push({
        kind:
          paragraph.magazineStyle ||
          paragraph.role === "title" ||
          paragraph.role === "sectionHeading"
            ? "heading"
            : "paragraph",
        text: paragraph.text,
        offset: paragraph.offset,
        endOffset: paragraph.endOffset,
        signature: paragraph.signature,
        shortLastLine: paragraph.shortLastLine,
        firstLinePosition: readingLinePosition(paragraph.box),
        lastLinePosition: readingLinePosition(paragraph.box),
        ...(magazine ? { headingLevel: paragraph.magazineStyle, lastBox: paragraph.box } : {}),
      });
    }
    if (paragraph.asideAfter)
      articleBlocks.push({
        kind: "aside",
        text: paragraph.asideAfter.text,
        offset: paragraph.asideAfter.offset,
        endOffset: paragraph.asideAfter.endOffset,
        signature: false,
      });
    joinedLength += paragraph.text.length;
    used++;
    if (paragraph.signature) {
      signatureFound = true;
      cutoffOffset = paragraph.offset + 1;
      break;
    }
  }
  const visibleFigures = figures.filter(
      (figure) =>
        !figure.aside &&
        figure.offset < cutoffOffset &&
        (figure.box || figure.caption),
    );
  const supplements = [...asideBlocks, ...visibleFigures];
  const firstTextBox = readingParagraphs[0]?.box;
  const leadingFigures = new Set(magazine && firstTextBox
    ? visibleFigures.filter((figure) =>
        figure.uprightBox?.pageNumber === firstTextBox.pageNumber &&
        (figure.uprightBox.y1 <= firstTextBox.y0 + magazine.lineHeight ||
          (figure.uprightBox.x1 < firstTextBox.x0 &&
            figure.uprightBox.y0 < firstTextBox.y0 - magazine.lineHeight * 3)))
    : []);
  for (const supplement of supplements) {
    if (leadingFigures.has(supplement)) continue;
    let anchorIndex = -1;
    for (const [index, block] of articleBlocks.entries())
      if (block.offset <= supplement.offset) anchorIndex = index;
    if (anchorIndex < 0 && articleBlocks.length) anchorIndex = 0;
    supplement.anchorIndex = anchorIndex;
  }
  const blocks = [...leadingFigures].sort(
    (first, second) => first.uprightBox.x0 - second.uprightBox.x0,
  );
  for (const [index, block] of articleBlocks.entries()) {
    blocks.push(block);
    blocks.push(
      ...supplements
        .filter((supplement) => !leadingFigures.has(supplement) && supplement.anchorIndex === index)
        .sort((a, b) => a.offset - b.offset),
    );
  }
  if (!articleBlocks.length) blocks.push(...supplements);
  if (magazine)
    for (const block of articleBlocks) delete block.lastBox;
  let source = readingBlocksText(blocks);
  if (!source) source = (result.content || "").trim();
  return {
    text: repairOcrText(source)
      .replace(/[ \t]+/g, " ")
      .replace(/\n[ \t]+/g, "\n")
      .replace(/\n{3,}/g, "\n\n")
      .trim(),
    blocks,
    excluded,
    signatureFound,
    used,
    figureParagraphs: figureParagraphs.size,
    figureBoxes: figureBoxes.length,
    movedAsides,
    ...(magazine ? { magazineLayout: true, startsArticle: magazine.startsArticle } : {}),
    roles: Object.entries(roleCounts)
      .map(([role, count]) => role + "=" + count)
      .join(", "),
  };
}
function readingBlocksText(blocks) {
  return blocks.map((block) => block.kind === "figure"
    ? (block.caption ? "Bildunterschrift: " + block.caption : "")
    : block.text).filter(Boolean).join("\n\n");
}
function questionableWordBreaks(result) {
  const candidates = [];
  for (const page of result.pages || []) {
    const confidence = new Map((page.words || []).map((word) => [word.span?.offset, word.confidence])),
      box = (line) => {
        const xs = line.polygon.filter((_, index) => index % 2 === 0),
          ys = line.polygon.filter((_, index) => index % 2 === 1);
        return { x0: Math.min(...xs), x1: Math.max(...xs), y0: Math.min(...ys), y1: Math.max(...ys) };
      };
    for (const paragraph of result.paragraphs || []) {
      if (paragraph.role || !paragraph.boundingRegions?.some((region) => region.pageNumber === page.pageNumber))
        continue;
      const inParagraph = azureParagraphLines(page, paragraph.spans?.[0]);
      for (let index = 1; index < inParagraph.length; index++) {
        const first = inParagraph[index - 1], second = inParagraph[index],
          tail = first.content.match(/(?:^|\s)(\p{Ll}{2,6})([-¬])?$/u),
          head = second.content.match(/^(\p{Ll}{3,}|\d{1,2}\.)(?=\s|[.,;:!?]|$)/u);
        if (!tail || !head || !(first.polygon?.length >= 8) || !(second.polygon?.length >= 8))
          continue;
        const a = box(first), b = box(second),
          height = a.y1 - a.y0,
          firstOffset = first.spans[0].offset + Array.from(first.content.slice(0, -tail[0].trimStart().length)).length,
          tailConfidence = confidence.get(firstOffset) ?? 1,
          headConfidence = confidence.get(second.spans[0].offset) ?? 1,
          damaged = Boolean(tail[2] && /^\d/.test(head[1]) && headConfidence < 0.55),
          missing = !tail[2] && /^\p{Ll}/u.test(head[1]) &&
            (tail[1].length <= 3 || tailConfidence < 0.8) &&
            !/^(?:all|am|an|auf|aus|bei|bis|damit|das|dem|den|der|des|die|ein|er|für|hat|hier|ich|ihm|ihn|im|in|ist|ja|man|mit|nach|nur|ob|sie|so|sowie|und|uns|vom|von|war|was|wie|wir|wo|zu|zum|zur)$/u.test(tail[1]);
        if ((!damaged && !missing) || !height ||
            Math.abs(a.x0 - b.x0) > height * 1.4 ||
            Math.abs(b.y0 - a.y0) > height * 2.5 ||
            Math.abs(b.y0 - a.y0) < height * 0.5 ||
            a.x1 < b.x1 - height) continue;
        candidates.push({
          paragraph, page, first, second, tail: tail[1], head: head[1], damaged,
          score: damaged ? 2 : 1 - tailConfidence + (tail[1].length <= 2 ? 0.35 : 0),
          box: {
            x0: Math.min(a.x0, b.x0) - height * 0.3,
            x1: Math.max(a.x1, b.x1) + height * 0.5,
            y0: Math.min(a.y0, b.y0) - height * 0.15,
            y1: Math.max(a.y1, b.y1) + height * 0.15,
          },
        });
      }
    }
  }
  return candidates.sort((a, b) => b.score - a.score).slice(0, 4);
}
function confirmedWordBreak(candidate, reread) {
  const lines = reread.trim().split(/\n+/).map((line) => line.trim()),
    [first, second] = lines,
    { tail, head, damaged } = candidate;
  if (!first || !second || !first.endsWith(tail + "-")) return null;
  if (!damaged)
    return second.match(/^\p{Ll}+/u)?.[0] === head ? tail + head : null;
  // A numeric OCR fragment can only be replaced when the next words
  // agree with both readings and the second engine sees a word ending.
  const match = second.match(/^(\p{Ll}{2,5}[.!?])\s+(.+)/u),
    expected = candidate.second.content.slice(head.length).trim().split(/\s+/).slice(0, 2).join(" ");
  return match && expected.includes(" ") && match[2].startsWith(expected + " ")
    ? tail + match[1] : null;
}

function repairPageBoundary(previous, current) {
  if (!previous || !current || current.startsArticle) return;
  const textBlocks = (layout) =>
      (layout.blocks || []).filter(
        (block) =>
          ["heading", "paragraph", "aside"].includes(block.kind) &&
          block.text,
      ),
    previousBlocks = textBlocks(previous),
    currentBlocks = textBlocks(current),
    last = previousBlocks.at(-1),
    first = currentBlocks[0];
  if (last?.kind !== "paragraph" || first?.kind !== "paragraph" || last.signature || first.signature)
    return;
  const ending = last.text.match(/([\p{L}]{2,})[-¬]\s*$/u),
    beginning = first.text.match(/^([\p{Ll}]{2,})/u);
  if (!ending || !beginning) return;
  last.text = last.text.replace(/[-¬]\s*$/u, "") + beginning[1];
  first.text = first.text.slice(beginning[1].length).trimStart();
  last.continuesOnNextPhoto = true;
}
function completesReadingSentence(block, next, samePhoto) {
  if (block.kind !== "paragraph" || block.signature || block.continuesOnNextPhoto ||
      block.text.length < 80 ||
      !/[.!?…][»”"')\]]?\s+\p{Lu}/u.test(block.text) ||
      !/\p{L}$/u.test(block.text) ||
      /(?:^|\s)(?:am|an|auf|aus|bei|das|dem|den|der|des|die|durch|ein|eine|für|im|in|mit|oder|und|von|vor|zu|zum|zur)$/iu.test(block.text))
    return false;
  if (!next) return block.shortLastLine;
  if (next.kind === "heading" || next.signature) return true;
  const last = block.lastLinePosition, first = next.firstLinePosition;
  return block.shortLastLine && samePhoto && last && first && /^\p{Lu}/u.test(next.text) &&
    Math.abs(last.x - first.x) <= last.width * 0.1 && first.top > last.bottom;
}
function completeReadingSentenceEnds(pages) {
  // Treat a picture or an infobox as supplementary. It can sit at
  // a text boundary, but cannot tell us whether a sentence is over.
  const article = pages.flatMap(({ layout }, pageIndex) =>
    layout.blocks.filter(({ kind, text }) => text && (kind === "paragraph" || kind === "heading"))
      .map((block) => ({ block, pageIndex })),
  );
  for (const [index, { block, pageIndex }] of article.entries()) {
    const next = article[index + 1];
    if (!completesReadingSentence(block, next?.block, next?.pageIndex === pageIndex)) continue;
    block.text += ".";
    const layout = pages[pageIndex].layout;
    layout.completedSentenceEnds = (layout.completedSentenceEnds || 0) + 1;
  }
  for (const { layout } of pages) {
    if (layout.completedSentenceEnds)
      layout.diagnostics = [layout.diagnostics, "Satzpunkte ergänzt: " + layout.completedSentenceEnds]
        .filter(Boolean).join("; ");
    for (const block of layout.blocks) {
      delete block.firstLinePosition;
      delete block.lastLinePosition;
      delete block.continuesOnNextPhoto;
      delete block.shortLastLine;
    }
  }
}

function prepareScanPages(captures) {
  const pages = captures.map(({ image, layout }) => ({
    image,
    layout: {
      ...layout,
      blocks: (layout.blocks || []).map((block) => ({ ...block })),
    },
    rawResponse: layout.rawResponse,
  }));
  for (let i = 1; i < pages.length; i++)
    repairPageBoundary(pages[i - 1].layout, pages[i].layout);
  completeReadingSentenceEnds(pages);
  for (const { layout } of pages)
    layout.text = readingBlocksText(layout.blocks) || layout.text;
  const text = pages
    .map(({ layout }) => layout.text)
    .filter(Boolean)
    .join("\n\n");
  const diagnostics = pages.length === 1 ? pages[0].layout.diagnostics : pages
    .map(({ layout }, index) => "Seite " + (index + 1) + ": " + (layout.diagnostics || "erkannt"))
    .join("\n");
  return { pages, text, diagnostics };
}

export {
  readableAzureParagraphs, questionableWordBreaks, confirmedWordBreak, readingBlocksText,
  prepareScanPages
};
