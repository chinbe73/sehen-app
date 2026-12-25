function pageLuminance(data) {
  const luminance = new Uint8Array(data.length / 4);
  for (let pixel = 0; pixel < luminance.length; pixel++) {
    const i = pixel * 4;
    luminance[pixel] = (54 * data[i] + 183 * data[i + 1] + 19 * data[i + 2]) >> 8;
  }
  return luminance;
}

function pageColorContrast(data, luminance) {
  const contrast = new Uint8Array(luminance.length);
  const neutrality = new Uint8Array(luminance.length);
  for (let pixel = 0; pixel < luminance.length; pixel++) {
    const i = pixel * 4;
    const red = data[i], green = data[i + 1], blue = data[i + 2];
    const chroma = Math.max(red, green, blue) - Math.min(red, green, blue);
    contrast[pixel] = Math.max(0, luminance[pixel] - chroma);
    neutrality[pixel] = 255 - chroma;
  }
  return { contrast, neutrality };
}

function pagePixelCorners(corners, width, height) {
  return corners.map(([x, y]) => [x * (width - 1), y * (height - 1)]);
}

function findColorPageOutline({ contrast, neutrality }, width, height, edgeWarning = true) {
  const corners = findPageOutline(contrast, width, height, [135, 100, 75, 58, 40], edgeWarning);
  // Only accept this fallback if the paper is less coloured than its surround on all four sides.
  return corners && hasFourPageEdges(pagePixelCorners(corners, width, height),
    neutrality, width, height, contrast.length * 0.18, 10, 10) ? corners : null;
}

// Find a convex quadrilateral whose four sides separate the paper from its surround.
// With edgeWarning off, a page that reaches the frame edge shows no outline at all (the earlier behaviour).
function findPageOutline(luminance, width, height, thresholds = [135, 100, 75, 55, 40], edgeWarning = true) {
  const minimumArea = luminance.length * 0.18;
  const margin = Math.max(3, Math.round(Math.min(width, height) * 0.035));
  const mask = closePageMaskGaps(luminance, width, height);
  const queue = new Int32Array(luminance.length);
  const seen = new Uint8Array(luminance.length);
  let best = null, reflectionFallback = null, edgeFallback = null;

  // The printed photos can be much darker than the blank paper.
  for (const threshold of thresholds) {
    seen.fill(0);
    let candidate = null, reflectionCandidate = null, ambiguousReflection = false;
    for (let start = 0; start < luminance.length; start++) {
      if (seen[start] || mask[start] < threshold) continue;
      let first = 0, end = 1, marginPixels = 0, borderPixels = 0;
      queue[0] = start;
      seen[start] = 1;
      while (first < end) {
        const pixel = queue[first++];
        const x = pixel % width, y = Math.floor(pixel / width);
        if (x < margin || y < margin || x >= width - margin || y >= height - margin)
          marginPixels++;
        if (x === 0 || y === 0 || x === width - 1 || y === height - 1)
          borderPixels++;
        visit(pixel - 1, x > 0);
        visit(pixel + 1, x + 1 < width);
        visit(pixel - width, y > 0);
        visit(pixel + width, y + 1 < height);
      }
      if (end < minimumArea * 0.55) continue;
      if (marginPixels > margin * 10 || borderPixels > margin * 2) {
        // The paper reaches the frame edge. Keep its clipped outline as a warning
        // candidate, so the guide can still be shown and ask for more distance.
        const clipped = pageComponentOutline(queue, end, width, height);
        if (clipped) {
          const area = pagePolygonArea(clipped.corners);
          if (area >= minimumArea && area >= pagePolygonArea(clipped.hull) * 0.9 && end >= area * 0.7 &&
              (!edgeFallback || area > edgeFallback.area))
            edgeFallback = { corners: clipped.corners, area };
        }
        continue;
      }
      const outline = pageComponentOutline(queue, end, width, height);
      if (!outline) continue;
      const { hull, corners } = outline;
      const area = pagePolygonArea(corners);
      if (area < minimumArea || area < pagePolygonArea(hull) * 0.9 || end < area * 0.54) continue;
      if (marginPixels) {
        // A narrow reflection can connect the paper to the frame margin.
        // Require the entire fitted outline inside the margin and stronger evidence on every edge.
        if (corners.some(([x, y]) => x < margin || y < margin || x >= width - margin || y >= height - margin) ||
            !hasFourPageEdges(corners, luminance, width, height, minimumArea, 12))
          continue;
        if (reflectionCandidate) ambiguousReflection = true;
        reflectionCandidate = { corners, area };
        continue;
      }
      if (!hasFourPageEdges(corners, luminance, width, height, minimumArea)) continue;
      if (candidate) {
        candidate = null;
        ambiguousReflection = true;
        break;
      }
      candidate = { corners, area };

      function visit(pixel, inFrame) {
        if (!inFrame || seen[pixel] || mask[pixel] < threshold) return;
        seen[pixel] = 1;
        queue[end++] = pixel;
      }
    }
    if (candidate && (!best || candidate.area > best.area)) best = candidate;
    if (!reflectionFallback && !candidate && !ambiguousReflection && reflectionCandidate)
      reflectionFallback = reflectionCandidate;
  }
  best ||= reflectionFallback || (edgeWarning ? edgeFallback : null);
  if (!best) return null;
  const corners = best.corners;
  const first = corners.reduce((index, [x, y], i) =>
    x + y < corners[index][0] + corners[index][1] ? i : index, 0);
  return corners.slice(first).concat(corners.slice(0, first))
    .map(([x, y]) => [x / (width - 1), y / (height - 1)]);
}

function pageComponentOutline(queue, end, width, height) {
  const rows = Array.from({ length: height }, () => [width, -1]);
  for (let i = 0; i < end; i++) {
    const pixel = queue[i], x = pixel % width;
    const row = rows[Math.floor(pixel / width)];
    row[0] = Math.min(row[0], x);
    row[1] = Math.max(row[1], x);
  }
  const points = rows.flatMap(([left, right], y) =>
    right > left ? [[left, y], [right, y]] : right === left ? [[left, y]] : []);
  const hull = pageConvexHull(points);
  const corners = pageQuadrilateral(hull);
  return corners ? { hull, corners } : null;
}

// Share of the frame width or height that counts as too close to the edge.
const pageEdgeMargin = 0.035;

function pageNearFrameEdge(corners) {
  return corners.some(([x, y]) =>
    x < pageEdgeMargin || y < pageEdgeMargin || x > 1 - pageEdgeMargin || y > 1 - pageEdgeMargin);
}

function closePageMaskGaps(luminance, width, height) {
  // Close narrow dark gaps for grouping. Edge validation still uses the original pixels.
  let input = luminance;
  for (const [stride, length, combine] of [
    [1, width, Math.max], [width, height, Math.max],
    [1, width, Math.min], [width, height, Math.min],
  ]) {
    const output = new Uint8Array(input.length);
    for (let index = 0; index < input.length; index++) {
      const position = stride === 1 ? index % width : Math.floor(index / width);
      const previous = position > 0 ? input[index - stride] : input[index];
      const next = position + 1 < length ? input[index + stride] : input[index];
      output[index] = combine(previous, input[index], next);
    }
    input = output;
  }
  return input;
}

function pageCrossProduct([ax, ay], [bx, by], [cx, cy]) {
  return (bx - ax) * (cy - ay) - (by - ay) * (cx - ax);
}

function pageConvexHull(points) {
  points.sort(([ax, ay], [bx, by]) => ax - bx || ay - by);
  function half(ordered) {
    const chain = [];
    for (const point of ordered) {
      while (chain.length >= 2 && pageCrossProduct(chain.at(-2), chain.at(-1), point) <= 0)
        chain.pop();
      chain.push(point);
    }
    return chain.slice(0, -1);
  }
  return half(points).concat(half(points.reverse()));
}

function pageQuadrilateral(hull) {
  if (hull.length < 4) return null;
  const corners = hull.slice();
  while (corners.length > 4) {
    let least = Infinity, index = 0;
    for (let i = 0; i < corners.length; i++) {
      const triangle = pageCrossProduct(corners.at(i - 1), corners[i], corners[(i + 1) % corners.length]);
      if (triangle < least) {
        index = i;
        least = triangle;
      }
    }
    corners.splice(index, 1);
  }
  return corners;
}

function pagePolygonArea(points) {
  return points.reduce((sum, [x, y], i) => {
    const [nextX, nextY] = points[(i + 1) % points.length];
    return sum + x * nextY - y * nextX;
  }, 0) / 2;
}

function hasFourPageEdges(corners, luminance, width, height, minimumArea, minimumSupport = 10, minimumContrast = 17) {
  function light(x, y) {
    const px = Math.max(0, Math.min(width - 1, Math.round(x)));
    const py = Math.max(0, Math.min(height - 1, Math.round(y)));
    return luminance[py * width + px];
  }
  return corners.every(([x, y], i) => {
    const [nextX, nextY] = corners[(i + 1) % corners.length];
    const [prevX, prevY] = corners.at(i - 1);
    const dx = nextX - x, dy = nextY - y;
    const length = Math.hypot(dx, dy), adjacent = Math.hypot(prevX - x, prevY - y);
    if (length * adjacent < minimumArea * 0.65 ||
        Math.abs(dx * (prevX - x) + dy * (prevY - y)) > length * adjacent * 0.68)
      return false;
    const nx = -dy / length, ny = dx / length;
    let supported = 0;
    for (let sample = 1; sample <= 15; sample++) {
      const t = sample / 16;
      const px = x + dx * t, py = y + dy * t;
      const inside = (light(px + nx * 2, py + ny * 2) + light(px + nx * 3, py + ny * 3)) / 2;
      const outside = (light(px - nx * 2, py - ny * 2) + light(px - nx * 3, py - ny * 3)) / 2;
      if (inside - outside >= minimumContrast) supported++;
    }
    return supported >= minimumSupport;
  });
}

// edgeWarning: show an orange dashed outline instead of nothing when the page is too close to the frame edge.
function startPageAlignment(video, overlay, signal, { canScan, announceReady, edgeWarning = true }) {
  const sample = document.createElement("canvas");
  const context = sample.getContext("2d", { willReadFrequently: true });
  if (!context || signal.aborted) return;
  const strokes = overlay.querySelectorAll("polygon");
  const spacingMs = 180;
  const requiredSamples = 4;
  const lossGraceMs = 1100;
  const maximumCornerMovement = 0.024;
  let stableOutline = null, stableSamples = 0, lastSupported = 0;
  let movingOutline = null, ready = false, announced = false, usesColor = false;

  function clear() {
    overlay.style.visibility = "hidden";
    stableOutline = null;
    movingOutline = null;
    stableSamples = 0;
    ready = false;
    announced = false;
    usesColor = false;
  }

  function samePosition(corners, previous) {
    return corners.every(([x, y], i) =>
      Math.hypot(x - previous[i][0], y - previous[i][1]) <= maximumCornerMovement);
  }

  function display(corners, videoWidth, videoHeight) {
    // The SVG uses the same centred, contained aspect ratio as the video.
    overlay.setAttribute("viewBox", `0 0 ${videoWidth} ${videoHeight}`);
    const points = corners.map(([x, y]) => `${x * videoWidth},${y * videoHeight}`).join(" ");
    for (const stroke of strokes) stroke.setAttribute("points", points);
    overlay.classList.toggle("page-ready", ready);
    overlay.classList.toggle("page-edge", edgeWarning && pageNearFrameEdge(corners));
    overlay.style.visibility = "visible";
  }

  function update() {
    if (document.hidden || !canScan()) {
      clear();
      return;
    }
    const videoWidth = video.videoWidth, videoHeight = video.videoHeight;
    const now = performance.now();
    if (!videoWidth || !videoHeight || video.readyState < 2) {
      if (now - lastSupported >= lossGraceMs) clear();
      return;
    }
    const scale = 192 / Math.max(videoWidth, videoHeight);
    const width = Math.round(videoWidth * scale), height = Math.round(videoHeight * scale);
    if (sample.width !== width) sample.width = width;
    if (sample.height !== height) sample.height = height;
    context.drawImage(video, 0, 0, width, height);
    const { data } = context.getImageData(0, 0, width, height);
    const luminance = pageLuminance(data);
    const brightnessOutline = findPageOutline(luminance, width, height, undefined, edgeWarning);
    const color = !brightnessOutline || usesColor ? pageColorContrast(data, luminance) : null;
    const corners = brightnessOutline || findColorPageOutline(color, width, height, edgeWarning);
    const nearby = corners && stableOutline && samePosition(corners, stableOutline);
    // Track the last complete outline before and after confirmation. A new corner fit
    // can skip a frame or jump while the original four edges are still present.
    const trackedCorners = !nearby && stableOutline && pagePixelCorners(stableOutline, width, height);
    const minimumArea = luminance.length * 0.18;
    const tracked = trackedCorners && (hasFourPageEdges(trackedCorners, luminance, width, height, minimumArea, 8, 12) ||
      (usesColor && hasFourPageEdges(trackedCorners, color.neutrality, width, height, minimumArea, 8, 10)));
    if (nearby || tracked) {
      stableSamples = Math.min(stableSamples + 1, requiredSamples);
      if (nearby) usesColor = !brightnessOutline;
      if (nearby && ready) stableOutline = stableOutline.map(([x, y], i) =>
        [x + 0.25 * (corners[i][0] - x), y + 0.25 * (corners[i][1] - y)]);
      lastSupported = now;
      movingOutline = null;
    } else if (corners && (!stableOutline || (movingOutline && samePosition(corners, movingOutline)))) {
      stableSamples = stableOutline ? 2 : 1;
      stableOutline = corners;
      usesColor = !brightnessOutline;
      lastSupported = now;
      movingOutline = null;
    } else {
      movingOutline = corners;
      if (now - lastSupported >= lossGraceMs) clear();
    }
    if (!stableOutline) return;
    // A page too close to the frame edge shows the warning outline, never the green one.
    ready = stableSamples >= requiredSamples && !(edgeWarning && pageNearFrameEdge(stableOutline));
    display(stableOutline, videoWidth, videoHeight);
    if (ready && !announced) announced = announceReady();
  }

  function stop() {
    window.clearInterval(timer);
    document.removeEventListener("visibilitychange", clear);
    signal.removeEventListener("abort", stop);
    clear();
  }
  function tick() {
    if (!video.srcObject) return stop();
    try {
      update();
    } catch (error) {
      stop();
      console.warn("Ausrichtungshilfe beendet:", error);
    }
  }
  const timer = window.setInterval(tick, spacingMs);
  document.addEventListener("visibilitychange", clear);
  signal.addEventListener("abort", stop, { once: true });
  tick();
}
