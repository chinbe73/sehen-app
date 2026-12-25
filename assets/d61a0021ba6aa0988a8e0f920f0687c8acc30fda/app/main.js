import {
  scanArchiveDb, openLocalBookDatabase, transactionFinished, scanArchiveTransaction,
  localBookFile, localBookKeys, storeLocalBookFile, deleteLocalBookFiles
} from "./storage.js";
import { readableAzureParagraphs, questionableWordBreaks, confirmedWordBreak, prepareScanPages } from "./document-layout.js";
import {
  isDocumentCamera, preferredCamera, openCameraStream, compactCanvasForAzure, imageBlob,
  imageBase64, createPageCapture, pageCanvas
} from "./camera.js";
import {
  archiveExpired, canReuseRecording, archiveKeepDaysKey, archiveKeepDays, archiveCutoff,
  archiveCrc32, buildArchiveZip, verifiedZipBytes, maxScanPages,
  readArchiveZipFiles, sentenceAnchor, nearestSentence, archiveRecording
} from "./archive.js";
import {
  localBookFileKey, chapterFiles, isBookVideoPath, bookFilesForCache, usbBookPartLimit,
  readUsbBookPackage, localBookContents, matchesUsbEdition, addsUsbBookCover
} from "./audiobooks.js";
import {
  xmlEscape, speechChunks, spokenSpeechText, sentenceParts, playbackSpeeds, readingSpeedStorage,
  storedPlaybackSpeed, readingPlaybackSpeed, setMediaPlaybackSpeed, speedLabel,
  sehenSpeechPieces
} from "./speech.js";
import {
  saveSettings, readingTextScales, speechKeyStorage, speechRegionStorage, speechVoiceStorage,
  cloudVoiceStorage, cloudFallbacksStorage, sehenAccessStorage, readingTextScaleStorage,
  azureKeyStorage, googleSpeechVoice, knownReadingVoice, maxSpeechFallbacks,
  validSpeechFallbacks, settingsFileUpdates
} from "./settings.js";

const $ = (id) => document.getElementById(id);
const legacyBookLibraryStorage = "sehen-onedrive-library",
  usbBookLibraryStorage = "sehen-usb-book-library",
  activeBookStorage = "sehen-last-opened-book",
  localBookStorage = "sehen-local-books-v1",
  magnifierZoomLevels = [1, 1.5, 2, 3, 4, 6, 8],
  magnifierFilters = [
    ["FARBE", ""],
    ["S/W HOCHKONTRAST", "filter-bw"],
  ];
let stream = null,
  devices = [],
  events = [],
  ocrWorker = null,
  cameraBusy = false,
  magnifierCamera = null,
  magnifierZoomIndex = 0,
  magnifierFrozen = false,
  magnifierPanX = 0,
  magnifierPanY = 0,
  magnifierGesture = null,
  magnifierFilterIndex = 0,
  scanCaptures = [],
  scanDraft = null,
  scanSession = null,
  captureSound = null,
  interfaceAnnouncement = null,
  scanRecognizing = false,
  speechGeneration = 0,
  activeSpeechSentence = null,
  activeSpeechOffset = 0,
  readingTextSizeIndex = readingTextScales.indexOf(1),
  speechActive = false,
  speechPaused = false,
  speechRunResolve = null,
  speechFollowAnimation = 0,
  speechSdkPromise = null,
  cloudSpeechPlayer = null,
  cloudSpeechSynthesizer = null,
  cloudAudio = null,
  cloudAudioUrl = "",
  bookLibrary = null,
  currentBook = null,
  currentChapterIndex = 0,
  currentBookFileIndex = 0,
  lastBookPositionSave = 0,
  bookNavigation = null,
  bookMediaReady = false,
  bookAudioObjectUrl = "",
  bookCoverObjectUrl = "",
  localBookWriteBusy = false,
  activeArchivedScan = null,
  readingPositionTimer = 0,
  pendingReadingPosition = Promise.resolve(),
  readingText = "",
  archiveViewGeneration = 0,
  archiveManaged = false,
  archiveSelectedId = null,
  resultFromArchive = false,
  activeBookSummary = null,
  archiveReadingScroll = 0,
  importPhotos = [],
  archiveImportRun = null,
  archiveReprocessing = false,
  archiveCatchUp = null,
  archiveCatchUpDraft = null,
  archivePhotoView = false,
  backgroundScan = null,
  archiveZipGeneration = 0,
  archiveZipUrl = "",
  releaseSourcePromise = null;
const archiveCatchUpTried = new Map();
const readJSON = (key, fallback) => {
    try {
      return (
        JSON.parse(localStorage.getItem(key) || "null") ?? fallback
      );
    } catch {
      return fallback;
    }
  };
const log = (message) => {
  // The date matters because an entry's log keeps lines from several days.
  const now = new Date();
  events.push(
    "[" + now.toLocaleDateString("de-CH", { day: "2-digit", month: "2-digit" }) + " " +
      now.toLocaleTimeString("de-CH") + "] " + message,
  );
  if (events.length > 200) events.shift();
  eventCount++;
};
// A mark taken before some work lets an archive entry keep only the messages written since then.
let eventCount = 0;
const logMark = () => eventCount,
  eventsSince = (mark) => events.slice(events.length - Math.min(events.length, Math.max(0, eventCount - mark))),
  draftLogStarts = new Map();
const setStatus = (id, message, kind = "") => {
  const node = $(id);
  node.textContent = message;
  node.className = "status" + (kind ? " " + kind : "");
  log(message);
};
const stopCamera = () => {
  stream?.getTracks().forEach((track) => track.stop());
  stream = null;
  ["magnifierVideo", "scanVideo"].forEach(
    (id) => ($(id).srcObject = null),
  );
};
async function findCameras() {
  try {
    devices = (await navigator.mediaDevices.enumerateDevices()).filter(
      (device) => device.kind === "videoinput",
    );
    log(
      "Gefundene Kameras: " +
        (devices.map((d) => d.label || "unbenannt").join("; ") ||
          "keine"),
    );
    return devices;
  } catch (error) {
    log("Kamerasuche fehlgeschlagen: " + error.message);
    return [];
  }
}
async function startCamera(
  deviceId,
  facingMode = "environment",
  quiet = false,
  signal,
  video,
) {
  if (signal?.aborted) return false;
  if (cameraBusy) {
    log("Ein Kamerastart läuft bereits.");
    return false;
  }
  cameraBusy = true;
  stopCamera();
  if (!navigator.mediaDevices?.getUserMedia) {
    cameraBusy = false;
    log("Dieser Browser unterstützt keinen Kamerazugriff.");
    return false;
  }
  let opened;
  try {
    log("Kamerazugriff wird angefordert …");
    opened = await openCameraStream(deviceId, facingMode, signal, devices, log);
    if (signal?.aborted) {
      opened.getTracks().forEach((track) => track.stop());
      return false;
    }
    stream = opened;
    video.srcObject = opened;
    await video.play();
    if (signal?.aborted) return false;
    await findCameras();
    if (signal?.aborted) return false;
    return true;
  } catch (error) {
    if (opened && stream === opened) stopCamera();
    if (signal?.aborted) return false;
    if (quiet)
      log("Gespeicherte Geräte-ID nicht verwendbar: " + error.name);
    else log("Kamera nicht verfügbar: " + error.name + " – " + error.message);
    return false;
  } finally {
    cameraBusy = false;
  }
}
async function restoreCamera(signal, video) {
  await findCameras();
  let preferred = preferredCamera(devices);
  if (
    preferred?.deviceId &&
    (await startCamera(preferred.deviceId, "environment", true, signal, video))
  ) {
    log("Bevorzugte Kamera gestartet: " + preferred.label);
    return true;
  }
  if (!(await startCamera(null, "environment", false, signal, video))) return false;
  const currentId = stream?.getVideoTracks()[0]?.getSettings().deviceId;
  preferred = preferredCamera(devices);
  if (preferred?.deviceId && (preferred.deviceId !== currentId ||
      isDocumentCamera(preferred.label))) {
    log("Bevorzugte Kamera nach Freigabe gefunden: " + preferred.label);
    if (await startCamera(preferred.deviceId, "environment", true, signal, video)) return true;
    return startCamera(null, "environment", false, signal, video);
  }
  log("Rückkamera bleibt aktiv.");
  return true;
}
let wordBreakReviewBusy = false;
async function loadOCR() {
  if (window.Tesseract) return;
  if (!navigator.onLine)
    throw new Error(
      "Für das erstmalige Laden der Texterkennung wird Internet benötigt.",
    );
  await new Promise((resolve, reject) => {
    const script = document.createElement("script");
    script.crossOrigin = "anonymous";
    script.integrity = "sha384-GJqSu7vueQ9qN0E9yLPb3Wtpd7OrgK8KmYzC8T1IysG1bcvxvIO4qtYR/D3A991F";
    script.src =
      "https://cdn.jsdelivr.net/npm/tesseract.js@5.1.1/dist/tesseract.min.js";
    script.onload = resolve;
    script.onerror = () =>
      reject(new Error("Texterkennung konnte nicht geladen werden."));
    document.head.append(script);
  });
}
async function getOCRWorker() {
  await loadOCR();
  if (!ocrWorker) {
    ocrWorker = await Tesseract.createWorker("deu", 1);
    await ocrWorker.setParameters({
      tessedit_pageseg_mode: Tesseract.PSM.AUTO,
      preserve_interword_spaces: "1",
    });
  }
  return ocrWorker;
}
const azureEndpoint =
    "https://sehen-dokumente-20261116.cognitiveservices.azure.com";
const wait = (milliseconds) =>
  new Promise((resolve) => setTimeout(resolve, milliseconds));
const sehenApi = "https://ambitious-plant-0e0b74b0f.4.azurestaticapps.net/api/",
  sehenAccess = () => localStorage.getItem(sehenAccessStorage) || "";
function sehenRequest(path, data, signal, code = sehenAccess()) {
  const url = new URL(path, sehenApi);
  if (url.origin !== new URL(sehenApi).origin || !url.pathname.startsWith("/api/"))
    throw new Error("Ungültige Sehen-Dienstadresse.");
  // Managed Static Web Apps intercepts the browser's CORS preflight.
  return fetch(url, {
    method: "POST", signal,
    headers: { "Content-Type": "text/plain;charset=UTF-8" },
    body: JSON.stringify({ access: code, data }),
    credentials: "omit", cache: "no-store", redirect: "error",
  });
}
function azureKey() {
  const key = localStorage.getItem(azureKeyStorage) || "";
  if (!key)
    throw new Error(
      "Der Azure-Schlüssel fehlt. Bitte in der Verwaltung einrichten.",
    );
  return key;
}
async function reviewWordBreaks(result, image) {
  const candidates = questionableWordBreaks(result), repairs = new Map();
  if (!candidates.length || wordBreakReviewBusy) return repairs;
  wordBreakReviewBusy = true;
  let expired = false;
  const review = async () => {
    const canvas = typeof image === "string" ? await pageCanvas(image) : image;
    try {
      const worker = await getOCRWorker();
      for (const candidate of candidates) {
        if (expired) break;
        const crop = azureRegionImageFromCanvas(canvas, candidate);
        if (!crop) continue;
        const { data } = await worker.recognize(crop);
        const joined = confirmedWordBreak(candidate, data.text);
        if (!joined) continue;
        const { paragraph, first, second, tail, head, damaged } = candidate,
          text = (repairs.get(paragraph) || paragraph.content).replace(/\s+/g, " "),
          before = first.content.slice(0, -(tail.length + Number(damaged))),
          after = second.content.slice(head.length),
          original = before + tail + (damaged ? first.content.at(-1) : "") + " " + head + after;
        if (text.indexOf(original) >= 0 && text.indexOf(original) === text.lastIndexOf(original))
          repairs.set(paragraph, text.replace(original, () => before + joined + after));
      }
    } finally {
      if (canvas !== image) canvas.width = canvas.height = 0;
    }
  };
  let timeout;
  try {
    await Promise.race([
      review().catch((error) => log("Worttrennung prüfen: " + error.message))
        .finally(() => { wordBreakReviewBusy = false; }),
      new Promise((resolve) => {
        timeout = setTimeout(() => { expired = true; resolve(); }, 12000);
      }),
    ]);
    return new Map(repairs);
  } finally {
    clearTimeout(timeout);
  }
}
async function prepareAzureLayout(result, image) {
  const analyzed = result.analyzeResult || {},
    lineRepairs = await reviewWordBreaks(analyzed, image),
    readable = readableAzureParagraphs(analyzed, lineRepairs),
    diagnostics =
      "Azure-Struktur: Seiten " +
      (analyzed.pages?.length || 0) +
      "; Absätze " +
      (analyzed.paragraphs?.length || 0) +
      "; Bilder " +
      (analyzed.figures?.length || 0) +
      "; Tabellen " +
      (analyzed.tables?.length || 0) +
      "; ausgeblendet " +
      readable.excluded +
      "; Autorende " +
      readable.signatureFound +
      "; Bildabsätze " +
      readable.figureParagraphs +
      "; Bildrahmen " +
      readable.figureBoxes +
      "; Boxen verschoben " +
      readable.movedAsides +
      "; Absätze mit bestätigter Wortkorrektur: " +
      lineRepairs.size +
      "; verwendet " +
      readable.used +
      "; Rollen: " +
      readable.roles +
      (readable.magazineLayout
        ? "; Magazinlayout: " + (readable.startsArticle ? "Artikelanfang" : "Fortsetzung")
        : "");
  log(diagnostics);
  return {
    text: readable.text,
    blocks: readable.blocks,
    columns: 0,
    paragraphs: analyzed.paragraphs?.length || 0,
    diagnostics,
    rawResponse: result,
    ...(readable.magazineLayout ? {
      magazineLayout: true,
      startsArticle: readable.startsArticle,
    } : {}),
  };
}
class AzureDocumentResultError extends Error {}
class AzureDocumentLimitError extends Error {
  constructor(response) {
    super("Azure meldet ein Anfragelimit oder ausgeschöpftes Kontingent.");
    const header = response.headers.get("retry-after"),
      milliseconds = Number(response.headers.get("x-ms-retry-after-ms")),
      retryAt = header && /^\d+(?:\.\d+)?$/.test(header)
      ? Date.now() + Number(header) * 1000
      : (header && Date.parse(header)) || (milliseconds > 0 ? Date.now() + milliseconds : 0);
    this.retryAt = Number.isFinite(new Date(retryAt).getTime()) ? retryAt : 0;
  }
}
function isAzureDocumentLimit(response, detail) {
  const error = detail?.error,
    codes = [error?.code, error?.innererror?.code, error?.innerError?.code];
  return response.status === 429 || codes.some((code) =>
    /^(outofcallvolumequota|quotaexceeded|toomanyrequests|ratelimitexceeded)$/i.test(code || ""));
}
function azureOperationUrl(value) {
  if (typeof value === "string" && /^\/api\/sehen-documents\/[0-9a-f-]{36}\.[a-z0-9_-]{43}$/i.test(value))
    return value;
  try {
    const url = new URL(value);
    return url.origin === new URL(azureEndpoint).origin && !url.username && !url.password
      ? url.href : "";
  } catch {
    return "";
  }
}
function deleteAzureOperation(location, key = localStorage.getItem(azureKeyStorage)) {
  const url = azureOperationUrl(location);
  if (!url) return;
  if (url.startsWith("/api/")) {
    if (sehenAccess()) sehenRequest(url, { operation: "DELETE" }).catch(() => {});
    return;
  }
  if (!key) return;
  fetch(url, {
    method: "DELETE",
    headers: { "Ocp-Apim-Subscription-Key": key },
    redirect: "error",
  }).catch(() => {});
}
// A request that hangs must not block the whole scan: give up after a while so the page is retried.
function withTimeout(signal, milliseconds) {
  if (typeof AbortSignal.any !== "function" || typeof AbortSignal.timeout !== "function") return signal;
  const timeout = AbortSignal.timeout(milliseconds);
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
}
async function submitAzureDocument(image, key, signal) {
  signal = withTimeout(signal, 45000);
  const blob = await imageBlob(image),
    analyzeUrl =
      azureEndpoint +
      "/documentintelligence/documentModels/prebuilt-layout:analyze?api-version=2024-11-30&locale=de-DE",
    photo = key === null ? await imageBase64(blob) : null,
    response = key === null ? await sehenRequest("sehen-documents", {
      image: photo, type: blob.type || "image/jpeg",
    }, signal) : await fetch(analyzeUrl, {
      method: "POST", body: blob, signal,
      headers: {
        "Content-Type": blob.type || "image/jpeg",
        "Ocp-Apim-Subscription-Key": key,
      },
      cache: "no-store",
    });
  log(
    "Azure-Anfrage: " +
      Math.round(blob.size / 1024) +
      " KB; Typ: " +
      (blob.type || "unbekannt"),
  );
  if (response.status !== 202) {
    let detail = {};
    try {
      detail = await response.json();
    } catch {}
    if (isAzureDocumentLimit(response, detail))
      throw new AzureDocumentLimitError(response);
    if (key !== null && (response.status === 401 || response.status === 403)) {
      localStorage.removeItem(azureKeyStorage);
      throw new Error("Der Azure-Schlüssel stimmt nicht. Bitte nochmals versuchen.");
    }
    const azureError = detail.error || {},
      innerError = azureError.innererror || azureError.innerError || {},
      reason =
        innerError.message ||
        azureError.message ||
        detail.message ||
        "Azure konnte das Dokument nicht analysieren.",
      codes = [azureError.code, innerError.code]
        .filter(Boolean)
        .join("/");
    throw new Error(
      "Azure-Fehler " +
        response.status +
        (codes ? " (" + codes + ")" : "") +
        ": " +
        reason +
        " · Datei: " +
        Math.round(blob.size / 1024) +
        " KB",
    );
  }
  const operationLocation = azureOperationUrl(response.headers.get("operation-location"));
  if (!operationLocation)
    throw new Error("Azure hat keinen gültigen Ergebnislink geliefert.");
  return operationLocation;
}
async function recognizeDocumentCloud(image, onStage = () => {}, signal, job = null) {
  onStage("Dokument wird mit Azure analysiert …");
  const key = sehenAccess() ? null : azureKey(), previous = azureOperationUrl(job?.location),
    savedLocation = previous && previous.startsWith("/api/") === (key === null) ? previous : "",
    operationLocation = savedLocation || await submitAzureDocument(image, key, signal);
  let keepOperation = Boolean(job);
  try {
    if (job && !savedLocation) await job.remember(operationLocation);
    for (let attempt = 0; attempt < 32; attempt += 1) {
      if (attempt) await wait(750);
      const pollSignal = withTimeout(signal, 20000),
        poll = key === null ? await sehenRequest(operationLocation, { operation: "GET" }, pollSignal) : await fetch(operationLocation, {
          headers: { "Ocp-Apim-Subscription-Key": key },
          cache: "no-store",
          signal: pollSignal,
          redirect: "error",
        }),
        result = await poll.json().catch(() => null);
      if (signal?.aborted) throw signal.reason;
      if (isAzureDocumentLimit(poll, result))
        throw new AzureDocumentLimitError(poll);
      if (savedLocation && (poll.status === 404 || poll.status === 410)) {
        await job.remember("");
        return await recognizeDocumentCloud(image, onStage, signal, job);
      }
      if (!poll.ok || !result || result.status === "failed") {
        if (job && (result?.status === "failed" || (poll.status >= 400 && poll.status < 500))) {
          await job.remember("");
          keepOperation = false;
        }
        const error = result?.error, inner = error?.innererror || error?.innerError,
          codes = [error?.code, inner?.code].filter(Boolean).join("/"),
          detail = inner?.message || error?.message || result?.message;
        throw new AzureDocumentResultError(
          "Azure-Dokumentanalyse fehlgeschlagen" +
          (poll.ok ? "" : " (HTTP " + poll.status + ")") +
          (codes ? " · " + codes : "") +
          (detail ? " · " + detail : "."),
        );
      }
      if (result.status === "succeeded") {
        return await prepareAzureLayout(result, image);
      }
    }
    throw new AzureDocumentResultError(
      "Die Dokumentanalyse dauerte zu lange. Bitte nochmals versuchen.",
    );
  } finally {
    if (!keepOperation) deleteAzureOperation(operationLocation, key);
  }
}
function setSpeechControls(active, paused = false) {
  speechActive = Boolean(active);
  speechPaused = speechActive && Boolean(paused);
  updateSpeechButton();
  if (!speechActive && backgroundScan?.dirty) setTimeout(() => syncPartialView(backgroundScan), 0);
  if ("mediaSession" in navigator) {
    const bookAudio = bookMedia();
    try {
      navigator.mediaSession.playbackState = speechActive
        ? speechPaused
          ? "paused"
          : "playing"
        : bookAudio && !bookAudio.paused
          ? "playing"
          : "none";
    } catch {}
  }
}
function updateSpeechButton() {
  const button = $("dailyAgain");
  const preparing = button.getAttribute("aria-busy") === "true",
    playing = !preparing && speechActive && !speechPaused;
  button.disabled = preparing || !readingText.trim() || !$("dailyOutput").querySelector(".speech-sentence");
  button.querySelector("use").setAttribute("href", playing ? "#icon-pause" : "#icon-play");
  button.setAttribute("aria-label", preparing ? "Vorlesen wird vorbereitet" :
    playing ? "Pausieren" : speechPaused ? "Weiterhören" : "Vorlesen");
}
function setSpeechStartControl(mode = "ready") {
  $("dailyAgain").setAttribute("aria-busy", String(mode === "preparing"));
  updateSpeechButton();
}
function stopSpeech() {
  const wasRunning = Boolean(
    speechActive ||
      speechRunResolve ||
      cloudSpeechPlayer ||
      cloudAudio,
  );
  speechGeneration++;
  if (speechRunResolve) {
    const resolveRun = speechRunResolve;
    speechRunResolve = null;
    resolveRun(false);
  }
  if (speechFollowAnimation) {
    cancelAnimationFrame(speechFollowAnimation);
    speechFollowAnimation = 0;
  }
  if (cloudSpeechSynthesizer) {
    cloudSpeechSynthesizer.close();
    cloudSpeechSynthesizer = null;
  }
  if (cloudSpeechPlayer) {
    cloudSpeechPlayer.pause();
    cloudSpeechPlayer.close?.();
    cloudSpeechPlayer = null;
  }
  speechSynthesis?.cancel();
  if (cloudAudio) {
    cloudAudio.pause();
    cloudAudio.removeAttribute("src");
    cloudAudio.load();
    cloudAudio = null;
  }
  $("adminVoiceAudio").hidden = true;
  if (cloudAudioUrl) {
    URL.revokeObjectURL(cloudAudioUrl);
    cloudAudioUrl = "";
  }
  highlightSpeechSentence(null);
  setSpeechControls(false);
  setSpeechStartControl();
  if (wasRunning)
    log("Vorlesesitzung beendet; Generation " + speechGeneration + ".");
}
function pauseSpeech() {
  if (!speechActive || speechPaused) return;
  if (cloudSpeechPlayer) cloudSpeechPlayer.pause();
  else if (cloudAudio) cloudAudio.pause();
  else return setSpeechControls(false);
  setSpeechControls(true, true);
  setStatus("dailyStatus", "Vorlesen pausiert.", "success");
}
function resumeSpeech() {
  if (!speechActive || !speechPaused) return;
  if (cloudSpeechPlayer)
    cloudSpeechPlayer.resume(
      () => {},
      (error) => log("Fortsetzen fehlgeschlagen: " + error),
    );
  else if (cloudAudio)
    cloudAudio.play().catch((error) =>
      log("Fortsetzen fehlgeschlagen: " + error.message),
    );
  else return setSpeechControls(false);
  setSpeechControls(true, false);
  setStatus("dailyStatus", "Vorlesen wird fortgesetzt.", "success");
}
function appendSpeechSentences(node, text) {
  const parts = sentenceParts(text);
  if (!parts.length) {
    node.textContent = text;
    return;
  }
  parts.forEach((part, index) => {
    if (index) node.append(document.createTextNode(" "));
    const span = document.createElement("span");
    span.className = "speech-sentence";
    span.textContent = part;
    node.append(span);
  });
}
function displayedSpeechSegments(
  fallbackText = "",
  useDisplay = true,
  startSentence = null,
  output = $("dailyOutput"),
) {
  const spans = Array.from(
    output.querySelectorAll(".speech-sentence"),
  );
  const startIndex = startSentence ? spans.indexOf(startSentence) : 0;
  if (startIndex < 0) return [];
  if (useDisplay && spans.length)
    return spans.slice(startIndex).flatMap((element) => {
      let searchFrom = 0;
      return speechChunks(element.textContent, 2400).map((text) => {
        const found = element.textContent.indexOf(text, searchFrom),
          elementOffset = found >= 0 ? found : searchFrom;
        searchFrom = elementOffset + text.length;
        return { text, element, elementOffset };
      });
    });
  return sentenceParts(fallbackText).flatMap((text) =>
    speechChunks(text, 2400).map((part) => ({
      text: part,
      element: null,
      elementOffset: 0,
    })),
  );
}
function continuousSpeechPlan(text, startSentence, output) {
  const source = displayedSpeechSegments(text, true, startSentence, output),
    segments = [];
  let combined = "",
    previous = null;
  for (const segment of source) {
    if (combined) {
      const previousBlock = previous?.element?.parentElement,
        currentBlock = segment.element?.parentElement,
        newBlock =
          previousBlock &&
          currentBlock &&
          previousBlock !== currentBlock;
      if (newBlock) {
        if (
          previousBlock.tagName === "H2" &&
          !/[.!?…]$/.test(combined)
        )
          combined += ".";
        combined += "\n\n";
      } else combined += " ";
    }
    const start = combined.length,
      { text: spoken, map } = spokenSpeechText(segment.text);
    combined += spoken;
    segments.push({
      ...segment,
      map,
      start,
      end: combined.length,
      boundary: null,
    });
    previous = segment;
  }
  return { text: combined, segments };
}
function displayedCharacterOffset(segment, offset) {
  const local = offset - segment.start;
  return (segment.elementOffset || 0) + (segment.map?.[local] ?? local);
}
function scrollToSpeechPosition(
  element,
  characterOffset = 0,
  characterLength = 1,
  force = false,
  behavior = "smooth",
) {
  const output = $("dailyOutput"),
    outputRect = output.getBoundingClientRect();
  let targetRect = element.getBoundingClientRect();
  const textNode = element.firstChild;
  if (textNode?.nodeType === Node.TEXT_NODE && textNode.length) {
    const start = Math.max(
        0,
        Math.min(Number(characterOffset) || 0, textNode.length - 1),
      ),
      end = Math.max(
        start + 1,
        Math.min(
          start + Math.max(1, Number(characterLength) || 1),
          textNode.length,
        ),
      ),
      range = document.createRange();
    range.setStart(textNode, start);
    range.setEnd(textNode, end);
    const wordRect = range.getBoundingClientRect();
    if (wordRect.width || wordRect.height) targetRect = wordRect;
  }
  const safeTop = outputRect.top + output.clientHeight * 0.16,
    safeBottom = outputRect.top + output.clientHeight * 0.8;
  if (
    !force &&
    targetRect.top >= safeTop &&
    targetRect.bottom <= safeBottom
  )
    return;
  const top =
    output.scrollTop +
    targetRect.top -
    outputRect.top -
    output.clientHeight * 0.28;
  output.scrollTo({ top: Math.max(0, top), behavior });
}
function highlightSpeechSentence(
  element,
  characterOffset = null,
  characterLength = 1,
) {
  const changed = activeSpeechSentence !== element;
  if (changed && activeSpeechSentence) {
    activeSpeechSentence.classList.remove("is-speaking");
    activeSpeechSentence.removeAttribute("aria-current");
  }
  activeSpeechSentence = element || null;
  activeSpeechOffset = characterOffset ?? 0;
  if (!element) return;
  if (changed) {
    element.classList.add("is-speaking");
    element.setAttribute("aria-current", "true");
    rememberSpokenSentence(element);
  }
  scrollToSpeechPosition(
    element,
    characterOffset ?? 0,
    characterLength,
    changed && characterOffset === null,
  );
}
function changeReadingTextSize(step) {
  const last = readingTextScales.length - 1,
    output = $("dailyOutput");
  readingTextSizeIndex = Math.min(last, Math.max(0, readingTextSizeIndex + step));
  localStorage.setItem(readingTextScaleStorage, String(readingTextScales[readingTextSizeIndex]));
  output.style.setProperty("--reading-text-scale", readingTextScales[readingTextSizeIndex]);
  $("dailyTextLarger").disabled = readingTextSizeIndex === last;
  $("dailyTextSmaller").disabled = readingTextSizeIndex === 0;
  if (activeSpeechSentence && output.contains(activeSpeechSentence))
    scrollToSpeechPosition(activeSpeechSentence, activeSpeechOffset, 1, false, "instant");
}
const defaultAzureVoice = "de-DE-ConradNeural";
function speechSettings() {
  const storedVoice = localStorage.getItem(speechVoiceStorage) || "",
    voice =
      !storedVoice || storedVoice.startsWith("de-CH-")
        ? defaultAzureVoice
        : storedVoice;
  if (voice !== storedVoice)
    localStorage.setItem(speechVoiceStorage, voice);
  return {
    key: localStorage.getItem(speechKeyStorage) || "",
    region:
      localStorage.getItem(speechRegionStorage) ||
      "switzerlandnorth",
    voice,
  };
}
const googleSpeechAvailable = () => Boolean(sehenAccess());
let lastSpeechFallback = null;
function readingFallbacks() {
  try {
    const saved = JSON.parse(localStorage.getItem(cloudFallbacksStorage));
    if (validSpeechFallbacks(saved)) return saved;
  } catch {}
  const legacyAzure = speechSettings().voice;
  return [
    ...Array.from($("adminGoogleVoices").children, (option) => option.value),
    knownReadingVoice(legacyAzure) && !googleSpeechVoice(legacyAzure) ? legacyAzure : defaultAzureVoice,
  ];
}
function readingVoice() {
  if (!googleSpeechAvailable()) return speechSettings().voice;
  const voice = localStorage.getItem(cloudVoiceStorage);
  return knownReadingVoice(voice) ? voice : defaultAzureVoice;
}
async function sehenSpeechAudio(text, voice, leadIn = true, fallbackVoices = []) {
  const response = await sehenRequest("sehen-speech", { text, voice, leadIn, fallbackVoices });
  const result = await response.json().catch(() => null);
  if (!response.ok || !result?.audio)
    throw new Error(result?.message || "Sehen konnte kein Audio erzeugen.");
  return {
    ...result,
    blob: new Blob([Uint8Array.from(atob(result.audio), (character) => character.charCodeAt(0))], { type: "audio/mpeg" }),
  };
}
async function sehenAzureRecording(text, voice, stillCurrent = () => true, playPart) {
  const pieces = sehenSpeechPieces(text), parts = [], timings = [],
    load = (index) => sehenSpeechAudio(pieces[index].text, voice, index === 0)
      .then((audio) => ({ audio }), (error) => ({ error }));
  let duration = 0, pending = pieces.length ? load(0) : null;
  for (let index = 0; index < pieces.length; index++) {
    const { start } = pieces[index], { audio, error } = await (pending || load(index));
    if (!stillCurrent()) return null;
    if (error) throw error;
    if (!Number.isFinite(audio.duration) || audio.duration <= 0 || !Array.isArray(audio.timings))
      throw new Error("Azure Speech hat keine passenden Zeitmarken geliefert.");
    const offsets = audio.timings.map((timing) => ({ ...timing, offset: timing.offset + start }));
    parts.push(audio.blob);
    for (const timing of offsets) timings.push({ ...timing, time: timing.time + duration });
    duration += audio.duration;
    if (playPart) {
      pending = index + 1 < pieces.length ? load(index + 1) : null;
      await playPart(audio.blob, offsets);
      if (!stillCurrent()) return null;
    } else pending = null;
  }
  return { data: new Blob(parts, { type: "audio/mpeg" }), timings };
}
async function playAudioBlob(blob, generation, boundaries = []) {
  if (generation !== speechGeneration) return;
  if (cloudAudioUrl) URL.revokeObjectURL(cloudAudioUrl);
  cloudAudioUrl = URL.createObjectURL(blob);
  const audio = cloudAudio = new Audio(cloudAudioUrl);
  setMediaPlaybackSpeed(audio, readingPlaybackSpeed());
  audio.addEventListener("pause", () => {
    if (
      generation === speechGeneration &&
      speechActive &&
      !audio.ended
    )
      setSpeechControls(true, true);
  });
  audio.addEventListener("playing", () => {
    if (generation === speechGeneration && speechActive)
      setSpeechControls(true, false);
  });
  await new Promise((resolve, reject) => {
    let next = 0;
    const follow = () => {
      if (generation !== speechGeneration || audio !== cloudAudio || audio.ended) return;
      let boundary;
      while (boundaries[next]?.time <= audio.currentTime + 0.04) boundary = boundaries[next++];
      if (boundary) highlightSpeechSentence(boundary.element, boundary.characterOffset, boundary.characterLength);
      speechFollowAnimation = requestAnimationFrame(follow);
    };
    const finish = (error) => {
      if (speechFollowAnimation) cancelAnimationFrame(speechFollowAnimation);
      speechFollowAnimation = 0;
      if (speechRunResolve === finish) speechRunResolve = null;
      if (error) reject(error);
      else resolve();
    };
    speechRunResolve = finish;
    audio.onended = () => finish();
    audio.onerror = () => finish(new Error("Die Audiodatei konnte nicht abgespielt werden."));
    audio.play().then(() => { if (boundaries.length) follow(); }, finish);
  });
}
async function azureSpeechAudio(text, selectedVoice, settings) {
  const ssml =
      '<speak version="1.0" xml:lang="de-DE"><voice name="' +
      selectedVoice +
      '"><s>' +
      xmlEscape(text) +
      "</s></voice></speak>",
    response = await fetch(
      "https://" +
        settings.region +
        ".tts.speech.microsoft.com/cognitiveservices/v1",
      {
        method: "POST",
        headers: {
          "Ocp-Apim-Subscription-Key": settings.key,
          "Content-Type": "application/ssml+xml",
          "X-Microsoft-OutputFormat":
            "audio-24khz-48kbitrate-mono-mp3",
        },
        body: ssml,
        cache: "no-store",
      },
    );
  if (!response.ok) {
    if (response.status === 401)
      throw new Error("Azure Speech meldet 401. Prüfe, ob Speech-Schlüssel und Region «" +
        settings.region + "» zur selben Azure-Speech-Ressource gehören.");
    const detail = (await response.text()).trim();
    throw new Error(
      "Azure Speech meldet " +
        response.status +
        (detail ? ": " + detail.slice(0, 180) : "."),
    );
  }
  return response.blob();
}
function loadSpeechSdk() {
  if (window.SpeechSDK) return Promise.resolve(window.SpeechSDK);
  if (speechSdkPromise) return speechSdkPromise;
  speechSdkPromise = new Promise((resolve, reject) => {
    const script = document.createElement("script");
    script.crossOrigin = "anonymous";
    script.integrity = "sha384-YG0CfpDhvvBF6YvDNHgeAPtRBdnkEnbLtXyPhAfT+dB7uCoCZgcIruOnhmQhJQqv";
    script.src =
      "https://cdn.jsdelivr.net/npm/microsoft-cognitiveservices-speech-sdk@1.53.0/distrib/browser/microsoft.cognitiveservices.speech.sdk.bundle-min.js";
    script.onload = () =>
      window.SpeechSDK
        ? resolve(window.SpeechSDK)
        : reject(
            new Error("Das Azure-Sprachmodul ist nicht verfügbar."),
          );
    script.onerror = () =>
      reject(
        new Error("Das Azure-Sprachmodul konnte nicht geladen werden."),
      );
    document.head.append(script);
  }).catch((error) => {
    speechSdkPromise = null;
    throw error;
  });
  return speechSdkPromise;
}
function speechWithLeadIn(text, voice) {
  const language = voice.match(/^[a-z]{2,3}-[a-z]{2}/i)?.[0] || "de-DE",
    prefix =
      '<speak version="1.0" xmlns="http://www.w3.org/2001/10/synthesis" ' +
      'xmlns:mstts="http://www.w3.org/2001/mstts" xml:lang="' +
      language +
      '"><voice name="' +
      xmlEscape(voice) +
      '">' +
      '<mstts:silence type="Leading" value="400ms"/>';
  const textOffsets = [];
  let escaped = "";
  // The SDK reports offsets into the raw SSML, including XML escapes.
  for (let index = 0; index < text.length; index++) {
    textOffsets[escaped.length] = index;
    const character = text[index];
    escaped += /[&<>]/.test(character) ? xmlEscape(character) : character;
  }
  return {
    ssml: prefix + escaped + "</voice></speak>",
    prefixLength: prefix.length,
    textOffsets,
  };
}
function speechSynthesisConfig(SpeechSDK, settings) {
  const speechConfig = SpeechSDK.SpeechConfig.fromSubscription(
    settings.key,
    settings.region,
  );
  speechConfig.speechSynthesisVoiceName = settings.voice;
  speechConfig.speechSynthesisOutputFormat =
    SpeechSDK.SpeechSynthesisOutputFormat
      .Audio24Khz48KBitRateMonoMp3;
  if (
    SpeechSDK.PropertyId &&
    SpeechSDK.PropertyId.SpeechServiceResponse_RequestSentenceBoundary
  )
    speechConfig.setProperty(
      SpeechSDK.PropertyId
        .SpeechServiceResponse_RequestSentenceBoundary,
      "true",
    );
  return speechConfig;
}
async function speakAzureContinuous(plan, settings, generation, onAudioReady) {
  setSpeechStartControl("preparing");
  log("Vorlesesitzung " + generation + " wird vorbereitet.");
  const SpeechSDK = await loadSpeechSdk();
  if (generation !== speechGeneration) {
    log(
      "Vorlesesitzung " + generation + " vor dem Start verworfen.",
    );
    return false;
  }
  const speechConfig = speechSynthesisConfig(SpeechSDK, settings);
  const { ssml, prefixLength, textOffsets } = speechWithLeadIn(
    plan.text,
    settings.voice,
  );
  const player = new SpeechSDK.SpeakerAudioDestination(),
    audioConfig = SpeechSDK.AudioConfig.fromSpeakerOutput(player),
    synthesizer = new SpeechSDK.SpeechSynthesizer(
      speechConfig,
      audioConfig,
    ),
    boundaries = [];
  cloudSpeechPlayer = player;
  cloudSpeechSynthesizer = synthesizer;
  const internalAudio = player.internalAudio;
  setMediaPlaybackSpeed(internalAudio, readingPlaybackSpeed());
  internalAudio?.addEventListener("pause", () => {
    if (
      generation === speechGeneration &&
      speechActive &&
      !internalAudio.ended
    )
      setSpeechControls(true, true);
  });
  internalAudio?.addEventListener("playing", () => {
    setMediaPlaybackSpeed(internalAudio, readingPlaybackSpeed());
    if (generation === speechGeneration && speechActive)
      setSpeechControls(true, false);
  });
  setSpeechControls(true, false);
  return new Promise((resolve, reject) => {
    let settled = false,
      activeBoundary = null;
    const followPlayback = () => {
        if (
          settled ||
          generation !== speechGeneration ||
          cloudSpeechPlayer !== player
        )
          return;
        const seconds = Number(player.currentTime) || 0;
        let currentBoundary = null;
        for (const boundary of boundaries) {
          if (boundary.time > seconds + 0.04) break;
          currentBoundary = boundary;
        }
        if (currentBoundary && currentBoundary !== activeBoundary) {
          activeBoundary = currentBoundary;
          highlightSpeechSentence(
            currentBoundary.element,
            currentBoundary.characterOffset,
            currentBoundary.characterLength,
          );
        }
        speechFollowAnimation = requestAnimationFrame(followPlayback);
      },
      finish = (value, error = null) => {
        if (settled) return;
        settled = true;
        if (speechFollowAnimation) {
          cancelAnimationFrame(speechFollowAnimation);
          speechFollowAnimation = 0;
        }
        if (speechRunResolve === cancelRun)
          speechRunResolve = null;
        if (cloudSpeechSynthesizer === synthesizer) {
          synthesizer.close();
          cloudSpeechSynthesizer = null;
        }
        if (cloudSpeechPlayer === player) {
          if (error || !value) player.pause();
          player.close?.();
          cloudSpeechPlayer = null;
        }
        highlightSpeechSentence(null);
        setSpeechControls(false);
        setSpeechStartControl();
        log(
          "Vorlesesitzung " +
            generation +
            (error
              ? " mit Fehler beendet: " + error.message
              : value
                ? " vollständig beendet."
                : " abgebrochen."),
        );
        if (error) reject(error);
        else resolve(value);
      },
      cancelRun = () => finish(false);
    speechRunResolve = cancelRun;
    synthesizer.wordBoundary = (_sender, event) => {
      const offset = textOffsets[event.textOffset - prefixLength];
      if (offset === undefined) return;
      const segment = plan.segments.find(
        (item) => offset >= item.start && offset < item.end,
      );
      if (!segment) return;
      if (
        SpeechSDK.SpeechSynthesisBoundaryType &&
        event.boundaryType !==
          SpeechSDK.SpeechSynthesisBoundaryType.Word
      )
        return;
      boundaries.push({
        time: Number(event.audioOffset) / 10000000,
        offset,
        element: segment.element,
        characterOffset: displayedCharacterOffset(segment, offset),
        characterLength: Math.max(1, Number(event.wordLength) || 1),
      });
      boundaries.sort((a, b) => a.time - b.time);
    };
    player.onAudioStart = () => {
      if (generation !== speechGeneration) return;
      setMediaPlaybackSpeed(player.internalAudio, readingPlaybackSpeed());
      highlightSpeechSentence(plan.segments[0]?.element || null);
      setSpeechStartControl("playing");
      log("Vorlesesitzung " + generation + " gibt Audio aus.");
      setStatus("dailyStatus", "Text wird vorgelesen.", "success");
      followPlayback();
    };
    player.onAudioEnd = () => finish(true);
    synthesizer.speakSsmlAsync(
      ssml,
      (result) => {
        if (
          result.reason ===
          SpeechSDK.ResultReason.SynthesizingAudioCompleted
        ) {
          if (generation === speechGeneration && result.audioData?.byteLength)
            onAudioReady?.(result.audioData, boundaries);
        } else
          finish(
            false,
            new Error(
              result.errorDetails ||
                "Azure konnte den Text nicht vorlesen.",
            ),
          );
      },
      (error) => finish(false, new Error(String(error))),
    );
  });
}
async function playSpeechSegments(segments, synthesize, generation, statusId) {
  setSpeechStartControl("preparing");
  const prepareAudio = (segment) => synthesize(segment.text).then(
      (blob) => ({ blob }),
      (error) => ({ error }),
    );
  let pendingAudio = prepareAudio(segments[0]);
  for (let index = 0; index < segments.length; index++) {
    if (generation !== speechGeneration) return false;
    const prepared = await pendingAudio;
    if (generation !== speechGeneration) return false;
    if (prepared.error) throw prepared.error;
    pendingAudio =
      index + 1 < segments.length
        ? prepareAudio(segments[index + 1])
        : null;
    highlightSpeechSentence(segments[index].element);
    setSpeechControls(true, false);
    setSpeechStartControl("playing");
    setStatus(statusId, "Text wird vorgelesen.", "success");
    await playAudioBlob(prepared.blob, generation);
  }
  highlightSpeechSentence(null);
  setSpeechControls(false);
  return true;
}
function googleReadingSegments(plan) {
  return plan.segments.flatMap((segment, index) => {
    const end = plan.segments[index + 1]?.start ?? plan.text.length,
      text = plan.text.slice(segment.start, end).trim(),
      pieces = text.match(/.{1,1000}(?:\s|$)|.{1,1000}/gsu) || [];
    return pieces.filter((piece) => piece.trim()).map((piece) => ({
      element: segment.element, text: piece.trim(),
    }));
  });
}
function azureRegionImageFromCanvas(source, block) {
  if (!(source instanceof HTMLCanvasElement) || !block.box || !block.page)
    return "";
  const pageWidth = Number(block.page.width) || 0,
    pageHeight = Number(block.page.height) || 0;
  if (!pageWidth || !pageHeight) return "";
  const marginX = Math.max(4, (block.box.x1 - block.box.x0) * 0.025),
    marginY = Math.max(4, (block.box.y1 - block.box.y0) * 0.025),
    x0 = Math.max(0, block.box.x0 - marginX),
    y0 = Math.max(0, block.box.y0 - marginY),
    x1 = Math.min(pageWidth, block.box.x1 + marginX),
    y1 = Math.min(pageHeight, block.box.y1 + marginY),
    sx = (x0 / pageWidth) * source.width,
    sy = (y0 / pageHeight) * source.height,
    sw = ((x1 - x0) / pageWidth) * source.width,
    sh = ((y1 - y0) / pageHeight) * source.height;
  if (sw < 20 || sh < 20) return "";
  const scale = Math.min(1, 1400 / Math.max(sw, sh)),
    crop = document.createElement("canvas");
  crop.width = Math.max(1, Math.round(sw * scale));
  crop.height = Math.max(1, Math.round(sh * scale));
  crop
    .getContext("2d", { alpha: false })
    .drawImage(source, sx, sy, sw, sh, 0, 0, crop.width, crop.height);
  const angle = -Number(block.page.angle || 0),
    normalizedAngle = ((angle % 360) + 360) % 360;
  if (normalizedAngle < 1 || normalizedAngle > 359)
    return crop.toDataURL("image/jpeg", 0.86);
  const radians = (angle * Math.PI) / 180,
    sine = Math.abs(Math.sin(radians)),
    cosine = Math.abs(Math.cos(radians)),
    rotated = document.createElement("canvas");
  rotated.width = Math.max(
    1,
    Math.round(crop.width * cosine + crop.height * sine),
  );
  rotated.height = Math.max(
    1,
    Math.round(crop.width * sine + crop.height * cosine),
  );
  const context = rotated.getContext("2d", { alpha: false });
  context.fillStyle = "white";
  context.fillRect(0, 0, rotated.width, rotated.height);
  context.translate(rotated.width / 2, rotated.height / 2);
  context.rotate(radians);
  context.drawImage(crop, -crop.width / 2, -crop.height / 2);
  return rotated.toDataURL("image/jpeg", 0.86);
}
function renderStructuredResult(layout, source, append = false, showSeparator = true, output = $("dailyOutput")) {
  const blocks = layout.blocks || [];
  if (!append) output.replaceChildren();
  else if (showSeparator) {
    const separator = document.createElement("hr");
    separator.className = "document-page-break";
    separator.setAttribute("aria-hidden", "true");
    output.append(separator);
  }
  output.classList.toggle(
    "structured-result",
    Boolean(blocks.length) || append,
  );
  if (!blocks.length) {
    const paragraph = document.createElement("p");
    appendSpeechSentences(
      paragraph,
      layout.text || "Kein Text erkannt.",
    );
    output.append(paragraph);
    return;
  }
  for (const block of blocks) {
    if (block.kind === "heading") {
      const heading = document.createElement(
        block.headingLevel === "subheading" ? "h3" :
        block.headingLevel === "kicker" ? "p" : "h2",
      );
      if (block.headingLevel === "kicker") heading.className = "article-kicker";
      if (block.headingLevel === "subheading") heading.className = "article-subheading";
      appendSpeechSentences(heading, block.text);
      output.append(heading);
      continue;
    }
    if (block.kind === "paragraph") {
      const paragraph = document.createElement("p");
      appendSpeechSentences(paragraph, block.text);
      output.append(paragraph);
      continue;
    }
    if (block.kind === "aside") {
      const aside = document.createElement("aside"),
        paragraph = document.createElement("p");
      aside.className = "document-aside";
      if (block.figure) {
        const imageUrl = azureRegionImageFromCanvas(source, block.figure);
        if (imageUrl) {
          const image = document.createElement("img");
          image.src = imageUrl;
          image.alt = "Bild zu den zusätzlichen Informationen";
          aside.append(image);
        }
      }
      appendSpeechSentences(paragraph, block.text);
      aside.append(paragraph);
      output.append(aside);
      continue;
    }
    const imageUrl = azureRegionImageFromCanvas(source, block);
    if (imageUrl) {
      const figure = document.createElement("figure"),
        image = document.createElement("img");
      figure.className = "document-figure";
      image.src = imageUrl;
      image.alt = block.caption || "Bild aus dem Dokument";
      figure.append(image);
      if (block.caption) {
        const caption = document.createElement("figcaption");
        appendSpeechSentences(caption, block.caption);
        figure.append(caption);
      }
      output.append(figure);
    } else if (block.caption) {
      const aside = document.createElement("aside"),
        label = document.createElement("h3"),
        text = document.createElement("p");
      aside.className = "document-aside";
      label.textContent = "Bildunterschrift";
      appendSpeechSentences(text, block.caption);
      aside.append(label, text);
      output.append(aside);
    }
  }
}
// Scan IDs are UUIDs. Store small per-scan records under prefixed keys.
function archivePinKey(id) {
  return "pin:" + id;
}
function archiveReadingKey(id) {
  return "reading:" + id;
}
function deleteArchivedScan(documents, audio, id) {
  documents.delete(id);
  audio.delete(id);
  audio.delete(archivePinKey(id));
  audio.delete(archiveReadingKey(id));
  audio.delete(archiveReviewRange(id));
  audio.delete(archiveOpenReviewKey(id));
}
// Marks a scan whose pages the AI has not all reviewed yet. The app retries these quietly.
function archiveOpenReviewKey(id) {
  return "kiopen:" + id;
}
function clearOpenReview(id) {
  return scanArchiveTransaction("readwrite", (_documents, audio) => audio.delete(archiveOpenReviewKey(id)));
}
function archiveReviewRange(id) {
  const prefix = "review:" + id + ":";
  return IDBKeyRange.bound(prefix, prefix + "\uffff");
}
const isArchiveReview = (id) => id.startsWith("ki-");
async function readArchivedScan(id) {
  let entry, audio, pin, position;
  await scanArchiveTransaction("readonly", (documents, store) => {
    entry = documents.get(id);
    audio = store.get(id);
    pin = store.get(archivePinKey(id));
    position = store.get(archiveReadingKey(id));
  });
  if (!entry.result || (archiveExpired(entry.result, pin.result)))
    return null;
  return {
    entry: entry.result,
    audio: audio.result,
    pinned: Boolean(pin.result),
    position: position.result?.revision === (entry.result.reprocessedAt ?? null)
      ? position.result : null,
  };
}
function scheduleReadingPositionSave() {
  if ((!activeArchivedScan && !activeBookSummary) || readingPositionTimer) return;
  readingPositionTimer = setTimeout(saveReadingPosition, 400);
}
function rememberSpokenSentence(element) {
  const reading = activeArchivedScan || activeBookSummary;
  if (!reading) return;
  const sentences = $("dailyOutput").querySelectorAll(".speech-sentence"),
    index = Array.prototype.indexOf.call(sentences, element);
  if (index < 0) return;
  reading.spokenIndex = index;
  scheduleReadingPositionSave();
}
function saveReadingPosition() {
  clearTimeout(readingPositionTimer);
  readingPositionTimer = 0;
  const scan = activeArchivedScan || activeBookSummary, output = $("dailyOutput");
  if (!scan || $("dailyResultWorkspace").classList.contains("hidden") || !output.clientHeight) return;
  const top = output.getBoundingClientRect().top,
    sentences = output.querySelectorAll(".speech-sentence"),
    visibleIndex = Array.prototype.findIndex.call(sentences,
      (sentence) => sentence.getBoundingClientRect().bottom > top + 4),
    position = {
      revision: scan.positionRevision ?? scan.reprocessedAt ?? null,
      visibleIndex: visibleIndex < 0 ? sentences.length - 1 : visibleIndex,
      spokenIndex: scan.spokenIndex ?? null,
    };
  if (!sentences.length ||
      (scan.position?.visibleIndex === position.visibleIndex &&
        scan.position.spokenIndex === position.spokenIndex))
    return;
  if (scan === activeArchivedScan) {
    position.visibleAnchor = sentenceAnchor(sentences[position.visibleIndex]?.textContent);
    position.spokenAnchor = sentenceAnchor(sentences[position.spokenIndex]?.textContent);
  }
  scan.position = position;
  if (scan === activeBookSummary) {
    try {
      localStorage.setItem(bookSummaryPositionKey(scan.bookId), JSON.stringify(position));
    } catch (error) {
      log("Leseposition der Zusammenfassung konnte nicht gespeichert werden: " + error.message);
    }
    return;
  }
  pendingReadingPosition = pendingReadingPosition.then(async () => {
    if (!(await scan.saved)) return;
    await scanArchiveTransaction("readwrite", (documents, store) => {
      const existing = documents.getKey(scan.id);
      existing.onsuccess = () => {
        if (existing.result !== undefined) store.put(position, archiveReadingKey(scan.id));
      };
    });
  }).catch((error) => {
    if (scan.position === position) scan.position = null;
    log("Leseposition konnte nicht gespeichert werden: " + error.message);
  });
}
function showArchiveStatus(message, kind = "") {
  $("archiveStatus").hidden = !message;
  if (message) setStatus("archiveStatus", message, kind);
}
function clearArchiveDownload() {
  archiveZipGeneration++;
  const link = $("archiveSaveZip"), shareButton = $("archiveShareZip");
  shareButton.classList.add("hidden");
  shareButton.onclick = null;
  shareButton.disabled = false;
  link.classList.add("hidden");
  link.removeAttribute("href");
  if (archiveZipUrl) URL.revokeObjectURL(archiveZipUrl);
  archiveZipUrl = "";
}
async function archiveZipFiles(entry, audio) {
  const json = (value) => new Blob([JSON.stringify(value ?? null, null, 2)], {
      type: "application/json",
    }),
    files = [
      ["scan.json", json({
        title: entry.title,
        ...(isArchiveReview(entry.id) ? { variant: "qwen" } : {}),
        createdAt: new Date(entry.createdAt).toISOString(),
        ...(entry.originalCreatedAt ? { originalCreatedAt: entry.originalCreatedAt } : {}),
        sourceCommit: entry.sourceCommit ?? null,
        reprocessedAt: entry.reprocessedAt ?? null,
        pageCount: entry.pages.length,
        diagnostics: entry.diagnostics,
        events: entry.events,
      })],
      ["lesetext.txt", new Blob([entry.text], { type: "text/plain;charset=utf-8" })],
    ];
  for (const [index, page] of entry.pages.entries()) {
    const name = "seite-" + String(index + 1).padStart(2, "0");
    if (!page.image?.startsWith("data:image/jpeg;"))
      throw new Error("Ein Seitenfoto fehlt oder ist nicht im JPEG-Format gespeichert.");
    files.push(["fotos/" + name + ".jpg", await (await fetch(page.image)).blob()]);
    files.push(["azure/" + name + ".json", json(page.rawResponse ?? page.layout?.rawResponse)]);
    const layout = { ...page.layout };
    delete layout.rawResponse;
    files.push(["layout/" + name + ".json", json(layout)]);
  }
  if (audio?.blob?.size) {
    files.push(["vorlesen.mp3", audio.blob]);
    files.push(["zeitmarken.json", json({
      startIndex: audio.startIndex,
      voice: audio.voice,
      timings: audio.timings,
    })]);
  }
  return files;
}
async function shareArchiveZip(file, generation) {
  const button = $("archiveShareZip");
  button.disabled = true;
  try {
    await navigator.share({ files: [file] });
    if (generation === archiveZipGeneration)
      showArchiveStatus("ZIP an den Teilen-Dialog übergeben.", "success");
  } catch (error) {
    if (generation === archiveZipGeneration) {
      if (error.name === "AbortError")
        showArchiveStatus("Teilen beendet. Du kannst das ZIP erneut teilen oder herunterladen.");
      else
        showArchiveStatus("Teilen ist hier fehlgeschlagen (" + error.name + "). Versuche «ZIP herunterladen».", "warning");
    }
  } finally {
    if (generation === archiveZipGeneration) button.disabled = false;
  }
}
async function prepareArchiveDownload(id, button) {
  clearArchiveDownload();
  const generation = archiveZipGeneration;
  button.disabled = true;
  showArchiveStatus("ZIP-Datei wird vorbereitet …");
  try {
    const scan = await readArchivedScan(id);
    if (generation !== archiveZipGeneration) return;
    if (!scan) {
      await openArchiveList();
      return;
    }
    const { entry, audio, pinned } = scan;
    const zip = await buildArchiveZip(await archiveZipFiles(entry, audio), entry.createdAt);
    if (generation !== archiveZipGeneration) return;
    if (archiveExpired(entry, pinned)) {
      await openArchiveList();
      return;
    }
    archiveZipUrl = URL.createObjectURL(zip);
    const link = $("archiveSaveZip"), shareButton = $("archiveShareZip"),
      stamp = new Date(entry.createdAt).toISOString().slice(0, 19).replace(/:/g, "-"),
      file = new File([zip], "sehen-scan-" + stamp + ".zip", { type: zip.type }),
      canShare = navigator.share && navigator.canShare?.({ files: [file] });
    link.href = archiveZipUrl;
    link.download = file.name;
    link.classList.remove("hidden");
    if (canShare) {
      shareButton.onclick = () => shareArchiveZip(file, generation);
      shareButton.classList.remove("hidden");
    }
    showArchiveStatus(canShare
      ? "ZIP bereit. Tippe auf «ZIP teilen» und wähle im iPad-Dialog «In Dateien sichern»."
      : "ZIP bereit. Dieser Browser bietet für das ZIP nur den Download an.", "success");
    (canShare ? shareButton : link).focus();
  } catch (error) {
    if (generation === archiveZipGeneration)
      showArchiveStatus("ZIP-Export fehlgeschlagen. " + error.message, "error");
  } finally {
    button.disabled = false;
  }
}
function confirmDeletion(title, description = "") {
  return new Promise((resolve) => {
    const dialog = $("deleteDialog");
    $("deleteDialogTitle").textContent = title;
    $("deleteDialogDescription").textContent = description;
    dialog.returnValue = "";
    dialog.onclose = () => resolve(dialog.returnValue === "delete");
    dialog.showModal();
  });
}
async function confirmArchiveDeletion(id, title, draft = null, expiredPin = false) {
  clearArchiveDownload();
  const confirmed = await confirmDeletion("«" + title + "» löschen?", expiredPin
    ? "Der Scan ist älter als die Archivfrist. Die Anheftung wird gelöst und der Scan endgültig gelöscht."
    : draft ? "Der Entwurf wird mit seinen Fotos gelöscht." : "Der Scan wird mit Fotos und Audio gelöscht.");
  if (!confirmed) return;
  const generation = ++archiveViewGeneration;
  try {
    await scanArchiveTransaction("readwrite", (documents, audio) => {
      if (draft) deleteScanDraft(audio, draft);
      else deleteArchivedScan(documents, audio, id);
    });
    if (generation === archiveViewGeneration) await openArchiveList();
  } catch (error) {
    if (generation === archiveViewGeneration)
      showArchiveStatus("Scan konnte nicht gelöscht werden. " + error.message, "error");
  }
}
function showArchiveKeepStatus(message, kind = "") {
  $("archiveKeepStatus").hidden = !message;
  if (message) setStatus("archiveKeepStatus", message, kind);
}
async function confirmRetention(days) {
  return days >= archiveKeepDays() || confirmDeletion(
    "Frist auf " + days + (days === 1 ? " Tag" : " Tage") + " kürzen?",
    "Ältere Texte und Scans werden sofort gelöscht. Angeheftete Einträge bleiben erhalten.",
  );
}
async function saveArchiveKeepDays() {
  const input = $("archiveKeepDays"),
    button = $("saveArchiveKeepDays"),
    days = input.valueAsNumber,
    previousDays = archiveKeepDays();
  if (!input.validity.valid || !Number.isInteger(days)) {
    showArchiveKeepStatus("Bitte eine ganze Zahl von 1 bis 365 Tagen eingeben.", "error");
    return;
  }
  button.disabled = true;
  try {
    if (!await saveSettings(new Map([[archiveKeepDaysKey, String(days)]]), confirmRetention, purgeExpiredScans)) {
      input.value = previousDays;
      return;
    }
    showArchiveKeepStatus(
      "Aufbewahrung gespeichert · " + days + (days === 1 ? " Tag" : " Tage"),
      "success",
    );
  } catch (error) {
    showArchiveKeepStatus("Frist konnte nicht gespeichert werden. " + error.message, "error");
  } finally {
    button.disabled = false;
  }
}
function purgeExpiredScans(now = Date.now()) {
  return scanArchiveTransaction("readwrite", (documents, audio) => {
    const cursor = documents.index("recent").openKeyCursor(
      IDBKeyRange.upperBound([archiveCutoff(now) + 1], true),
    );
    cursor.onsuccess = () => {
      const item = cursor.result;
      if (!item) return;
      const pin = audio.get(archivePinKey(item.primaryKey));
      pin.onsuccess = () => {
        if (!pin.result) deleteArchivedScan(documents, audio, item.primaryKey);
        item.continue();
      };
    };
  });
}
function releaseMetadata() {
  if (!releaseSourcePromise) {
    releaseSourcePromise = fetch("./release-source.json", { cache: "no-store" })
      .then(async (response) => response.ok ? {
        ...(await response.json()),
        fileModifiedAt: response.headers.get("last-modified"),
      } : null)
      .catch(() => null);
  }
  return releaseSourcePromise;
}
async function archiveVersion() {
  const info = await Promise.race([releaseMetadata(), wait(1500).then(() => null)]);
  return info?.sourceCommit || null;
}
async function publicReleaseTime(sourceCommit) {
  const repo = "chinbe73/sehen-app",
    api = "https://api.github.com/repos/" + repo + "/deployments",
    run = new AbortController(), timeout = setTimeout(() => run.abort(), 5000);
  const json = async (url) => {
    const response = await fetch(url, { signal: run.signal });
    return response.ok ? response.json() : null;
  };
  try {
    const deployments = await json(api + "?environment=github-pages&per_page=5");
    for (const deployment of Array.isArray(deployments) ? deployments : []) {
      if (!/^[a-f0-9]{40}$/.test(deployment.sha) || !Number.isSafeInteger(deployment.id)) continue;
      const url = "https://raw.githubusercontent.com/" + repo + "/" + deployment.sha + "/release-source.json",
        source = await json(url);
      if (source?.sourceCommit !== sourceCommit) continue;
      const statuses = await json(api + "/" + deployment.id + "/statuses");
      const success = Array.isArray(statuses) && statuses.find((status) => status.state === "success");
      if (success?.created_at) return success.created_at;
    }
  } catch {
    // The commit still identifies the installed build if GitHub is unreachable.
  } finally {
    clearTimeout(timeout);
  }
  return null;
}
async function showReleaseInfo() {
  const output = $("adminReleaseInfo"),
    preview = location.hostname.endsWith(".azurestaticapps.net"),
    published = location.hostname === "chinbe73.github.io" && location.pathname.startsWith("/sehen-app/"),
    label = preview ? "Private Vorschau" : published ? "Öffentlich" : "Lokaler Stand",
    source = await Promise.race([releaseMetadata(), wait(3500).then(() => null)]);
  if (!/^[a-f0-9]{40}$/i.test(source?.sourceCommit || "")) {
    output.textContent = label + " · Version nicht verfügbar";
    return;
  }
  const version = label + " · " + source.sourceCommit.slice(0, 7);
  output.textContent = version;
  const publication = source.publishedAt || (published ? await publicReleaseTime(source.sourceCommit) : null),
    timestamp = publication || (preview || published ? source.fileModifiedAt : null),
    date = new Date(timestamp || NaN);
  if (Number.isFinite(date.getTime()))
    output.textContent = version + (publication ? " · Veröffentlicht " : " · Dateistand ") +
      date.toLocaleString("de-CH", { dateStyle: "medium", timeStyle: "short", timeZone: "Europe/Zurich" });
}
function archiveTitle(pages, text) {
  const headline = pages.flatMap(({ layout }) => layout.blocks || [])
    .find((block) => block.headingLevel === "title")?.text;
  return headline || text.trim().split(/\n/, 1)[0]?.slice(0, 85) || "Scan ohne erkannten Text";
}
function archiveEntry(pages, text, diagnostics, id = crypto.randomUUID(), logStart = null) {
  return {
    id, createdAt: Date.now(), title: archiveTitle(pages, text), pageCount: pages.length,
    pages, text, diagnostics, events: logStart === null ? events.slice(-200) : eventsSince(logStart),
  };
}
const draftKey = (id) => "draft:" + id,
  draftPageKey = (id, index) => "draft-page:" + id + ":" + index;
function deleteScanDraft(store, draft) {
  store.delete(draftKey(draft.id));
  for (let index = 0; index < draft.pageCount; index++)
    store.delete(draftPageKey(draft.id, index));
}
async function createScanDraft(captures, imported = false, allowTemporary = false) {
  const draft = {
    id: crypto.randomUUID(), createdAt: Date.now(), pageCount: captures.length,
    completed: 0, retryAt: 0, limited: false, imported,
  };
  try {
    await scanArchiveTransaction("readwrite", (_, store) => {
      store.add(draft, draftKey(draft.id));
      captures.forEach((capture, index) => store.add(capture, draftPageKey(draft.id, index)));
    });
  } catch (error) {
    if (!allowTemporary) throw error;
    draft.temporary = true;
    log("Scan kann nur temporär verarbeitet werden: " + error.message);
  }
  draft.allowTemporary = allowTemporary;
  return draft;
}
async function loadScanDraft(id) {
  let draft;
  const pages = [];
  await scanArchiveTransaction("readonly", (_, store) => {
    const request = store.get(draftKey(id));
    request.onsuccess = () => {
      draft = request.result;
      if (!draft) return;
      for (let index = 0; index < draft.pageCount; index++)
        pages.push(store.get(draftPageKey(id, index)));
    };
  });
  if (!draft) throw new Error("Der Entwurf ist nicht mehr vorhanden.");
  const captures = pages.map((request) => request.result);
  if (captures.some((capture) => !capture))
    throw new Error("Im Entwurf fehlt eine Aufnahme.");
  return { draft, captures };
}
async function writeScanDraft(draft, write) {
  if (draft.temporary) return;
  try {
    await scanArchiveTransaction("readwrite", write);
  } catch (error) {
    if (!draft.allowTemporary || error.name !== "QuotaExceededError") throw error;
    draft.wasPersisted = true;
    draft.temporary = true;
    log("Scan kann nur temporär weiterverarbeitet werden: " + error.message);
  }
}
async function updateScanDraft(draft, change, capture) {
  await writeScanDraft(draft, (_, store) => {
    const key = draftKey(draft.id),
      current = store.get(key);
    current.onsuccess = () => {
      if (current.result?.completed !== draft.completed) {
        store.transaction.abort();
        return;
      }
      if (capture) store.put(capture, draftPageKey(draft.id, draft.completed));
      store.put({ ...current.result, ...change }, key);
    };
  });
  Object.assign(draft, change);
}
function scanDraftStatus(draft) {
  if (draft.noText) return "Kein Text erkannt · " + draft.pageCount + " Fotos gespeichert";
  const status = draft.limited ? "Wartet auf Azure" : "Verarbeitung offen",
    progress = draft.completed + " von " + draft.pageCount + " Seiten erkannt";
  return status + " · " + progress;
}
function draftRetryMessage(retryAt) {
  return "Azure erlaubt den nächsten Versuch frühestens am " +
    new Date(retryAt).toLocaleString("de-CH", { dateStyle: "short", timeStyle: "medium", timeZone: "Europe/Zurich" }) + ".";
}
// Tells apart why a page could not be recognised: a used-up monthly quota,
// a short-lived rate limit or any other, general problem.
function scanFailureKind(error) {
  if (error instanceof AzureDocumentLimitError)
    return error.retryAt && error.retryAt - Date.now() > 3600000 ? "monthly" : "temporary";
  return "general";
}
function scanFailureReason(kind) {
  return {
    monthly: "Das Monatskontingent für die Texterkennung ist aufgebraucht.",
    temporary: "Der Dienst ist gerade überlastet.",
  }[kind] || "Allgemeines Problem mit dem Dienst.";
}
function scanFailureNotice(kind, from, to) {
  const pages = from === to ? "Seite " + from + " fehlt." : "Die Seiten " + from + " bis " + to + " fehlen.";
  return pages + " " + scanFailureReason(kind) +
    " Die Fotos bleiben im Archiv gespeichert und können später fortgesetzt werden.";
}
function waitUnlessAborted(milliseconds, signal) {
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", done);
      resolve();
    }, timer = setTimeout(done, milliseconds);
    signal?.addEventListener("abort", done, { once: true });
  });
}
// Temporary limits and service hiccups are retried quietly. The progress view simply stays.
// onWait(milliseconds) tells the view about a pause before a retry, and onWait(0) when it is over.
async function recognizeScanPhotoPatiently(image, signal, job, onWait = () => {}) {
  const failures = { temporary: 0, general: 0 };
  for (;;) {
    try {
      return await recognizeScanPhoto(image, signal, job);
    } catch (error) {
      if (signal?.aborted) throw error;
      const kind = scanFailureKind(error),
        retryable = kind === "temporary" || (kind === "general" && !/\b4\d\d\b/.test(error?.message || ""));
      if (!retryable) throw error;
      // Each kind counts on its own, so a rate limit does not lengthen the wait after a network hiccup.
      const attempt = failures[kind]++,
        waitMs = error instanceof AzureDocumentLimitError && error.retryAt
          ? Math.min(Math.max(error.retryAt - Date.now(), 3000), 60000) : 4000 * (attempt + 1);
      if (attempt >= (kind === "temporary" ? 8 : 2)) throw error;
      log("Seite wird nach " + Math.round(waitMs / 1000) + " s nochmals versucht (" + kind + "): " + error.message);
      onWait(waitMs);
      await waitUnlessAborted(waitMs, signal);
      onWait(0);
    }
  }
}
// Status texts for views without a progress circle. The AI count only shows once every page is recognised,
// so a wait for Azure is never mistaken for a wait for the AI.
function scanStatusTexts(show, total, single, plural, allRecognized = false) {
  let current = 0;
  const recognizing = (index) => single + " " + (index + 1) + " von " + total + " wird erkannt …";
  return {
    onPage: (index) => {
      current = index;
      show(recognizing(index));
    },
    onPageDone: (index) => {
      if (index + 1 >= total) allRecognized = true;
    },
    onReview: (done) => {
      if (allRecognized) show("KI-Nachkontrolle: " + done + " von " + total + " " + plural + " geprüft …");
    },
    onWait: (milliseconds) => show(milliseconds
      ? single + " " + (current + 1) + " von " + total + ": Azure ist gerade ausgelastet. Die App wartet " +
        Math.round(milliseconds / 1000) + " s und versucht es dann nochmals …"
      : recognizing(current)),
  };
}
// Reviews each recognised page with the AI while the next page is still being recognised.
// Results are applied only when all pages are done. A failed page silently keeps its Azure text.
function createScanReviewer(captures, signal, onProgress) {
  const jobs = new Map(), results = new Map(), waiting = [], limit = 2,
    enabled = Boolean(sehenAccess());
  let active = 0, finished = 0;
  async function review(index) {
    if (active < limit) active++;
    else await new Promise((resolve) => waiting.push(resolve));
    try {
      if (signal.aborted) return;
      results.set(index, await reviewArchivedPage(captures[index].image, captures[index].layout));
    } catch (error) {
      log("KI-Nachkontrolle Seite " + (index + 1) + ": " + error.message);
    } finally {
      const next = waiting.shift();
      if (next) next();
      else active--;
      onProgress(++finished, captures.length);
    }
  }
  function start(index) {
    const layout = captures[index]?.layout;
    if (enabled && layout && !layout.qwenReviewed && !jobs.has(index)) jobs.set(index, review(index));
  }
  return {
    start,
    async finish() {
      for (let index = 0; index < captures.length; index++) start(index);
      await Promise.all(jobs.values());
      if (signal.aborted) return { reviewed: 0, pending: false, changed: 0, rejected: 0 };
      let changed = 0, rejected = 0;
      for (const [index, result] of results) {
        captures[index].layout = result.layout;
        changed += result.changed;
        rejected += result.rejected;
      }
      // Pages the AI could not check (error or limit) stay marked as open and are retried later.
      const pending = enabled && captures.some(({ layout }) => layout && !layout.qwenReviewed);
      return { reviewed: results.size, pending, changed, rejected };
    },
  };
}
async function processScanDraft(draft, captures, signal, onPage, onPageDone = () => {}, onReview = () => {}, onWait = () => {}) {
  const reviewer = createScanReviewer(captures, signal, onReview),
    // The entry keeps the messages since the scan or import began, or else since this run began.
    logStart = draftLogStarts.get(draft.id) ?? logMark();
  if (draft.retryAt > Date.now()) {
    const limited = new AzureDocumentLimitError({ headers: new Headers() });
    limited.retryAt = draft.retryAt;
    limited.message = draftRetryMessage(draft.retryAt);
    throw limited;
  }
  try {
    for (let index = draft.completed; index < captures.length; index++) {
      if (signal.aborted) return null;
      onPage(index);
      const capture = captures[index];
      let savedOperation = Boolean(capture.operationLocation) && !draft.temporary;
      const job = {
        location: capture.operationLocation,
        async remember(location) {
          job.location = capture.operationLocation = location;
          await updateScanDraft(draft, {}, capture);
          savedOperation = Boolean(location) && !draft.temporary;
        },
      };
      capture.layout ||= await recognizeScanPhotoPatiently(capture.image, signal, job, onWait);
      // Save a successful response even if the user just closed the view.
      const { operationLocation, ...recognized } = capture;
      await updateScanDraft(draft, { completed: index + 1, retryAt: 0, limited: false }, recognized);
      if (operationLocation && (!draft.temporary || !savedOperation)) deleteAzureOperation(operationLocation);
      delete capture.operationLocation;
      if (!signal.aborted) onPageDone(index);
      reviewer.start(index);
    }
  } catch (error) {
    if (error instanceof AzureDocumentLimitError) {
      await updateScanDraft(draft, { limited: true, retryAt: error.retryAt });
      if (draft.retryAt > Date.now()) error.message += " " + draftRetryMessage(draft.retryAt);
    }
    throw error;
  }
  if (signal.aborted) return null;
  const { reviewed, pending } = await reviewer.finish();
  if (signal.aborted) return null;
  const { pages, text, diagnostics } = prepareScanPages(captures);
  if (draft.imported && !text.trim()) {
    await updateScanDraft(draft, { noText: true });
    throw new Error("Auf den ausgewählten Fotos wurde kein Text erkannt.");
  }
  // Retention starts when a draft becomes a readable scan.
  const entry = archiveEntry(pages, text, diagnostics, draft.id, logStart);
  draftLogStarts.delete(draft.id);
  // The title chosen after the complete AI review stays fixed when the entry is processed again.
  if (reviewed && !pending) entry.titleLocked = true;
  if (pending) archiveCatchUpTried.set(entry.id, Date.now());
  if (!draft.temporary) entry.sourceCommit = await archiveVersion();
  if (signal.aborted) return null;
  await writeScanDraft(draft, (documents, store) => {
    const current = store.get(draftKey(draft.id));
    current.onsuccess = () => {
      if (current.result?.completed !== draft.pageCount) {
        store.transaction.abort();
        return;
      }
      documents.add(entry);
      if (pending) store.put(true, archiveOpenReviewKey(entry.id));
      deleteScanDraft(store, draft);
    };
  });
  return entry;
}
async function restartEmptyDraft(draft, captures) {
  const change = { completed: 0, noText: false };
  await scanArchiveTransaction("readwrite", (_, store) => {
    const key = draftKey(draft.id), current = store.get(key);
    current.onsuccess = () => {
      if (!current.result?.noText) {
        store.transaction.abort();
        return;
      }
      for (const [index, capture] of captures.entries()) {
        capture.layout = null;
        store.put(capture, draftPageKey(draft.id, index));
      }
      store.put({ ...current.result, ...change }, key);
    };
  });
  Object.assign(draft, change);
}
async function rebuildArchiveAudio(entry, updated, recording, settings) {
  const output = document.createElement("div");
  let original = "";
  if (recording.startIndex > 0) {
    await renderCapturedPages(entry.pages, undefined, output);
    original = output.querySelectorAll(".speech-sentence")[recording.startIndex]?.textContent || "";
  }
  await renderCapturedPages(updated.pages, undefined, output);
  const sentences = Array.from(output.querySelectorAll(".speech-sentence")),
    normalise = (text) => text.normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ""),
    originalKey = normalise(original);
  let match = -1;
  if (originalKey) {
    for (const [index, sentence] of sentences.entries()) {
      if (normalise(sentence.textContent) === originalKey &&
          (match < 0 || Math.abs(recording.startIndex - index) < Math.abs(recording.startIndex - match)))
        match = index;
    }
  }
  const startIndex = Math.max(0, match),
    plan = continuousSpeechPlan(updated.text, sentences[startIndex], output),
    resetStart = recording.startIndex > 0 && match < 0;
  if (sehenAccess()) {
    const generated = await sehenAzureRecording(plan.text, settings.voice);
    return { audio: archiveRecording(startIndex, generated.data, generated.timings, settings.voice), resetStart };
  }
  const SpeechSDK = await loadSpeechSdk(),
    config = speechSynthesisConfig(SpeechSDK, settings),
    { ssml, prefixLength, textOffsets } = speechWithLeadIn(plan.text, settings.voice),
    synthesizer = new SpeechSDK.SpeechSynthesizer(config, null),
    timings = [];
  let timeout;
  try {
    const audioData = await new Promise((resolve, reject) => {
      timeout = setTimeout(() => reject(new Error("Zeitlimit für Azure Speech erreicht.")), 180000);
      synthesizer.wordBoundary = (_sender, event) => {
        if (SpeechSDK.SpeechSynthesisBoundaryType &&
            event.boundaryType !== SpeechSDK.SpeechSynthesisBoundaryType.Word)
          return;
        const offset = textOffsets[event.textOffset - prefixLength];
        if (offset === undefined) return;
        timings.push({
          time: Number(event.audioOffset) / 10000000,
          offset,
          characterLength: Math.max(1, Number(event.wordLength) || 1),
        });
      };
      synthesizer.speakSsmlAsync(ssml, (result) => {
        if (result.reason === SpeechSDK.ResultReason.SynthesizingAudioCompleted &&
            result.audioData?.byteLength && timings.length)
          resolve(result.audioData);
        else
          reject(new Error(result.errorDetails || "Audio oder Zeitmarken konnten nicht erzeugt werden."));
      }, (error) => reject(new Error(String(error))));
    });
    timings.sort((a, b) => a.time - b.time);
    return {
      audio: archiveRecording(startIndex, audioData, timings, settings.voice),
      resetStart,
    };
  } finally {
    clearTimeout(timeout);
    synthesizer.close();
  }
}
async function requestArchiveReview(data) {
  const response = await sehenRequest("sehen-document-review", data, AbortSignal.timeout(50000));
  const result = await response.json().catch(() => null);
  if (!response.ok || !result)
    throw new Error(result?.message || "Die KI-Nachkontrolle ist gerade nicht erreichbar (HTTP " + response.status + ").");
  return result;
}
async function reviewImage(image, layout) {
  const blob = await imageBlob(image),
    angle = layout.rawResponse?.analyzeResult?.pages?.[0]?.angle || 0,
    turn = Math.abs(angle - Math.round(angle / 90) * 90) <= 15 ? Math.round(angle / 90) % 4 : 0;
  if (!turn) return blob;
  const bitmap = await createImageBitmap(blob);
  try {
    const canvas = document.createElement("canvas");
    canvas.width = turn % 2 ? bitmap.height : bitmap.width;
    canvas.height = turn % 2 ? bitmap.width : bitmap.height;
    const context = canvas.getContext("2d", { alpha: false });
    context.translate(canvas.width / 2, canvas.height / 2);
    context.rotate(-turn * Math.PI / 2);
    context.drawImage(bitmap, -bitmap.width / 2, -bitmap.height / 2);
    return await compactCanvasForAzure(canvas, true);
  } finally {
    bitmap.close?.();
  }
}
async function reviewArchivedPage(image, layout) {
  const original = layout.blocks || [];
  if (!original.some(({ text, caption }) => text || caption))
    return { layout: { ...layout, qwenReviewed: true }, changed: 0, rejected: 0 };
  const blocks = original.map((block, id) => ({
    id, kind: block.kind,
    text: block.kind === "figure" ? block.caption || "" : block.text || "",
    level: block.headingLevel,
  }));
  const blob = await reviewImage(image, layout);
  const { order, edits, joins, rejected } = await requestArchiveReview({
    type: blob.type || "image/jpeg", image: await imageBase64(blob), blocks,
  });
  const editsById = new Map(edits.map((edit) => [edit.id, edit])),
    joinAfter = new Set(joins), revised = [];
  let changed = edits.length + joins.length;
  if (order.some((id, index) => id !== index)) changed++;
  for (const [index, id] of order.entries()) {
    const block = { ...original[id] }, edit = editsById.get(id);
    if (edit?.text != null) block[block.kind === "figure" ? "caption" : "text"] = edit.text;
    if (edit?.level === "paragraph") {
      block.kind = "paragraph";
      delete block.headingLevel;
    } else if (edit?.level) {
      block.kind = "heading";
      block.headingLevel = edit.level;
    }
    if (joinAfter.has(order[index - 1])) {
      const previous = revised.at(-1), left = previous.text.trimEnd(), right = block.text.trimStart();
      previous.text = /\p{L}[-¬]$/u.test(left) && /^\p{Ll}/u.test(right)
        ? left.slice(0, -1) + right : left + " " + right;
      previous.lastLinePosition = block.lastLinePosition;
      previous.shortLastLine = block.shortLastLine;
    } else revised.push(block);
  }
  return {
    layout: {
      ...layout, blocks: revised,
      qwenReviewed: true,
      startsArticle: layout.startsArticle || revised.some(({ headingLevel }) => headingLevel === "title"),
      diagnostics: layout.diagnostics + "; KI: " + changed + " Änderungen, " + rejected + " Vorschläge verworfen",
    },
    changed, rejected,
  };
}
// Rebuilds a scan in place: the Azure layout comes from the saved raw data, then the AI reviews the pages.
// With full = false only pages that the AI has not reviewed yet are processed again.
async function rebuildArchivedScan(id, { full, report = () => {}, logStart = logMark() }) {
  const gone = (message) => Object.assign(new Error(message), { gone: true });
  if (isArchiveReview(id)) throw gone("Wähle für eine Neuverarbeitung die Azure-Fassung im Archiv.");
  const scan = await readArchivedScan(id);
  if (!scan) throw gone("Dieser Scan ist im Archiv nicht mehr verfügbar.");
  const { entry, audio: originalAudio } = scan,
    hasAudio = Boolean(originalAudio?.blob?.size),
    settings = hasAudio ? speechSettings() : null,
    captures = [], reusedPages = [];
  if (!entry.pages.length || entry.pages.some(({ image }) => !image))
    throw gone("Mindestens ein Originalfoto fehlt.");
  if (hasAudio && !sehenAccess() && !settings.key)
    throw new Error("Bitte zuerst Azure Speech in der Verwaltung einrichten.");
  for (const [index, page] of entry.pages.entries()) {
    const { image } = page, number = index + 1,
      pageLabel = "Seite " + number + " von " + entry.pages.length,
      savedResponse = page.rawResponse ?? page.layout?.rawResponse,
      hasAzureResult = savedResponse?.status === "succeeded" && savedResponse.analyzeResult;
    let layout;
    if (!full && page.layout) layout = { ...page.layout, rawResponse: savedResponse };
    else if (hasAzureResult) {
      report(pageLabel + " wird aus den gespeicherten Azure-Rohdaten aufbereitet …");
      layout = await prepareAzureLayout(savedResponse, image);
      reusedPages.push(number);
    } else {
      report(pageLabel + " wird mit Azure erkannt …");
      try {
        layout = await recognizeScanPhoto(image);
      } catch (error) {
        throw new Error(pageLabel + " · " + error.message, { cause: error });
      }
    }
    captures.push({ image, layout });
  }
  // A failed page silently keeps its Azure text and stays open for the next attempt.
  const reviewer = createScanReviewer(captures, new AbortController().signal, (done, total) =>
      report("KI-Nachkontrolle: " + done + " von " + total + " Seiten geprüft …")),
    { reviewed, pending, changed, rejected } = await reviewer.finish(),
    result = { updated: false, reviewed, pending, changed, rejected, reusedPages, count: captures.length, rebuilt: null };
  if (!full && !reviewed) {
    if (!pending) await clearOpenReview(id);
    return result;
  }
  const updated = { ...entry, ...prepareScanPages(captures) };
  if (!updated.text?.trim()) throw new Error("Es wurde kein Text erkannt.");
  // The title chosen after the complete AI review stays fixed.
  if (!entry.titleLocked) {
    updated.title = archiveTitle(updated.pages, updated.text);
    if (reviewed && !pending) updated.titleLocked = true;
  }
  updated.reprocessedAt = new Date().toISOString();
  updated.sourceCommit = await archiveVersion();
  if (hasAudio && updated.text !== entry.text) {
    report("Audio und Zeitmarken werden neu erzeugt …");
    result.rebuilt = await rebuildArchiveAudio(entry, updated, originalAudio, settings);
  }
  // The log of earlier processing stays; the messages of this run are added (at most 400 per entry).
  updated.events = [...(entry.events || []), ...eventsSince(logStart)].slice(-400);
  await scanArchiveTransaction("readwrite", (documents, audio) => {
    const current = documents.get(id),
      pin = audio.get(archivePinKey(id)),
      position = audio.get(archiveReadingKey(id)),
      currentAudio = audio.get(id);
    currentAudio.onsuccess = () => {
      const latestAudio = currentAudio.result;
      if (!current.result || current.result.reprocessedAt !== entry.reprocessedAt ||
          (archiveExpired(current.result, pin.result)) ||
          latestAudio?.id !== originalAudio?.id ||
          latestAudio?.blob?.size !== originalAudio?.blob?.size ||
          latestAudio?.startIndex !== originalAudio?.startIndex)
        return;
      documents.put(updated);
      // Re-anchor the saved sentences when the updated entry is next opened.
      if (!full && position.result?.revision === (entry.reprocessedAt ?? null))
        audio.put({ ...position.result, revision: updated.reprocessedAt }, archiveReadingKey(id));
      if (result.rebuilt) audio.put(result.rebuilt.audio, id);
      audio.delete(archiveReviewRange(id));
      if (pending) audio.put(true, archiveOpenReviewKey(id));
      else audio.delete(archiveOpenReviewKey(id));
      result.updated = true;
    };
  });
  if (!result.updated) throw new Error("Der Eintrag wurde inzwischen geändert oder gelöscht.");
  result.reprocessedAt = updated.reprocessedAt;
  return result;
}
async function reprocessArchivedScan(id) {
  if (archiveReprocessing || archiveCatchUp) {
    showArchiveStatus("Ein Scan wird gerade verarbeitet. Bitte kurz warten.");
    return;
  }
  archiveReprocessing = true;
  $("archiveReprocess").disabled = true;
  clearArchiveDownload();
  const generation = archiveViewGeneration,
    report = (message, kind) => {
      if (generation === archiveViewGeneration) showArchiveStatus(message, kind);
    };
  try {
    const logStart = logMark();
    report("Scan wird neu verarbeitet …");
    const result = await rebuildArchivedScan(id, { full: true, report, logStart });
    if (generation !== archiveViewGeneration) return;
    const nextView = archiveViewGeneration + 1;
    await openArchiveList({ quiet: true });
    if (archiveViewGeneration === nextView) {
      let message = "Scan neu verarbeitet.";
      if (result.reviewed)
        message += " KI: " + result.reviewed + " von " + result.count + " Seiten geprüft, " +
          result.changed + " Änderungen übernommen.";
      if (result.rejected) message += " " + result.rejected + " Vorschläge verworfen.";
      if (result.pending) message += " Die übrigen Seiten prüft die KI später automatisch.";
      if (result.reusedPages.length)
        message += " Gespeicherte Azure-Erkennung verwendet (Seiten " + result.reusedPages.join(", ") + ").";
      if (result.rebuilt?.resetStart) message += " Das Audio beginnt jetzt am Textanfang.";
      showArchiveStatus(message, "success");
    }
  } catch (error) {
    report("Neuverarbeitung fehlgeschlagen. " + error.message, "error");
    log("Scan-Archiv: " + error.message);
  } finally {
    archiveReprocessing = false;
    $("archiveReprocess").disabled = false;
  }
}
// Runs quietly in the background when the archive or a scan is opened. It resumes unfinished scans
// and lets the AI check the pages it missed earlier. Errors only reach the diagnostics log.
// A failed attempt is repeated the next time, at the earliest ten minutes later.
function catchUpArchive(onlyId = null, refreshGeneration = null) {
  if (archiveCatchUp || archiveReprocessing) return;
  archiveCatchUp = runArchiveCatchUp(onlyId, refreshGeneration)
    .catch((error) => log("Hintergrundarbeit im Archiv: " + error.message))
    .finally(() => { archiveCatchUp = null; });
}
async function runArchiveCatchUp(onlyId, refreshGeneration) {
  const due = (id) => Date.now() - (archiveCatchUpTried.get(id) || 0) > 600000;
  let drafts, openKeys, changed = false;
  await scanArchiveTransaction("readonly", (_documents, audio) => {
    drafts = audio.getAll(IDBKeyRange.bound("draft:", "draft:\uffff"));
    openKeys = audio.getAllKeys(IDBKeyRange.bound("kiopen:", "kiopen:\uffff"));
  });
  if (!onlyId) {
    for (const record of drafts.result.sort((first, second) => first.createdAt - second.createdAt)) {
      // A scan or import started by the user goes first: it stops the quiet work and Azure is not asked twice.
      if (archiveImportRun || scanSession) break;
      if (record.noText || record.temporary || record.retryAt > Date.now() || !due(record.id)) continue;
      archiveCatchUpTried.set(record.id, Date.now());
      const run = new AbortController();
      archiveCatchUpDraft = run;
      try {
        const { draft, captures } = await loadScanDraft(record.id);
        if (await processScanDraft(draft, captures, run.signal, () => {})) changed = true;
      } catch (error) {
        log("Entwurf automatisch fortsetzen: " + error.message);
      } finally {
        archiveCatchUpDraft = null;
        // An interrupted draft is tried again the next time the archive opens.
        if (run.signal.aborted) archiveCatchUpTried.delete(record.id);
      }
    }
  }
  if (sehenAccess()) {
    for (const key of openKeys.result) {
      const id = key.slice("kiopen:".length);
      if ((onlyId && id !== onlyId) || !due(id)) continue;
      archiveCatchUpTried.set(id, Date.now());
      try {
        const logStart = logMark();
        log("Offene KI-Prüfung wird im Hintergrund nachgeholt.");
        const result = await rebuildArchivedScan(id, { full: false, logStart });
        if (result.updated) {
          changed = true;
          // The open reading keeps saving its position under the new version of the entry.
          if (activeArchivedScan?.id === id) activeArchivedScan.positionRevision = result.reprocessedAt;
        }
      } catch (error) {
        log("KI-Nachkontrolle nachholen: " + error.message);
        if (error.gone) await clearOpenReview(id);
      }
    }
  }
  if (changed && refreshGeneration === archiveViewGeneration) {
    archiveReadingScroll = $("archiveEntries").closest(".book-library-panel").scrollTop;
    await openArchiveList({ quiet: true });
  }
}
function archiveSpeech(scan, startIndex, audioData, boundaries, voice) {
  if (!scan || startIndex < 0 || (archiveExpired(scan, scan.pinned)))
    return;
  if (scan.audio && (scan.audio.startIndex < startIndex || (scan.audio.voice === voice && scan.audio.startIndex === startIndex))) return;
  const recording = archiveRecording(startIndex, audioData, boundaries, voice);
  scan.audio = recording;
  scan.saved.then((saved) => {
    if (!saved) return;
    return scanArchiveTransaction("readwrite", (documents, audio) => {
      const current = documents.get(scan.id),
        pin = audio.get(archivePinKey(scan.id)),
        previous = audio.get(scan.id);
      previous.onsuccess = () => {
        if (current.result &&
            current.result.reprocessedAt === scan.reprocessedAt &&
            !archiveExpired(current.result, pin.result) &&
            (!previous.result?.blob?.size || previous.result.startIndex > startIndex || (previous.result.startIndex === startIndex && previous.result.voice !== voice)))
          audio.put(recording, scan.id);
      };
    });
  }).catch((error) => log("Audio konnte nicht archiviert werden: " + error.message));
}
function speechPlaybackBoundaries(timings, segments) {
  const boundaries = [];
  let segmentIndex = 0;
  for (const timing of timings) {
    while (segments[segmentIndex]?.end <= timing.offset) segmentIndex++;
    const segment = segments[segmentIndex];
    if (!segment || timing.offset < segment.start) continue;
    boundaries.push({
      ...timing,
      element: segment.element,
      characterOffset: displayedCharacterOffset(segment, timing.offset),
    });
  }
  return boundaries;
}
function archivedSpeechPlayback(scan, sentences, startIndex) {
  const recording = scan?.audio;
  if (!recording || (archiveExpired(scan, scan.pinned)) ||
      startIndex < recording.startIndex) return null;
  const seekSentence = sentences[startIndex], recordedSentence = sentences[recording.startIndex];
  if (!seekSentence || !recordedSentence) return null;
  const { segments } = continuousSpeechPlan("", recordedSentence),
    boundaries = speechPlaybackBoundaries(recording.timings, segments);
  const first = boundaries.findIndex((boundary) => boundary.element === seekSentence);
  if (startIndex !== recording.startIndex && first < 0) return null;
  return {
    blob: recording.blob,
    startTime: startIndex === recording.startIndex ? 0 : boundaries[first].time,
    boundaries: first > 0 ? boundaries.slice(first) : boundaries,
  };
}
async function playArchivedSpeech(playback, firstSentence, generation) {
  cloudAudioUrl = URL.createObjectURL(playback.blob);
  const audio = new Audio(cloudAudioUrl);
  setMediaPlaybackSpeed(audio, readingPlaybackSpeed());
  cloudAudio = audio;
  if (playback.startTime > 0) {
    audio.currentTime = playback.startTime;
    audio.addEventListener("loadedmetadata", () => {
      if (generation === speechGeneration && audio.currentTime < playback.startTime)
        audio.currentTime = playback.startTime;
    }, { once: true });
  }
  let nextBoundary = 0;
  const follow = () => {
    if (generation !== speechGeneration || cloudAudio !== audio) return;
    let boundary;
    while (playback.boundaries[nextBoundary]?.time <= audio.currentTime + 0.04)
      boundary = playback.boundaries[nextBoundary++];
    if (boundary)
      highlightSpeechSentence(boundary.element, boundary.characterOffset, boundary.characterLength);
    speechFollowAnimation = requestAnimationFrame(follow);
  };
  audio.onplaying = () => {
    if (generation !== speechGeneration) return;
    setSpeechControls(true, false);
    setSpeechStartControl("playing");
  };
  audio.onpause = () => {
    if (generation === speechGeneration && !audio.ended)
      setSpeechControls(true, true);
  };
  audio.onended = () => {
    if (generation === speechGeneration) {
      completeReadingSpeech();
      stopSpeech();
    }
  };
  audio.onerror = () => {
    if (generation !== speechGeneration) return;
    stopSpeech();
    setStatus("dailyStatus", "Gespeichertes Audio konnte nicht abgespielt werden.", "error");
  };
  setSpeechStartControl("preparing");
  await audio.play();
  if (generation !== speechGeneration) return;
  highlightSpeechSentence(firstSentence);
  setStatus("dailyStatus", "Gespeicherter Text wird vorgelesen.", "success");
  follow();
}
async function toggleArchivePin(id) {
  const generation = archiveViewGeneration;
  try {
    let pinned, expiredTitle;
    await scanArchiveTransaction("readwrite", (documents, audio) => {
      const current = documents.get(id),
        pin = audio.get(archivePinKey(id));
      pin.onsuccess = () => {
        if (!current.result) return;
        pinned = !pin.result;
        if (archiveExpired(current.result, pinned))
          expiredTitle = current.result.title || "Text";
        else if (pinned) audio.put(true, archivePinKey(id));
        else audio.delete(archivePinKey(id));
      };
    });
    if (generation !== archiveViewGeneration) return;
    if (expiredTitle !== undefined) {
      confirmArchiveDeletion(id, expiredTitle, null, true);
      return;
    }
    if (pinned === undefined) {
      await openArchiveList();
      return;
    }
    return pinned;
  } catch (error) {
    if (generation === archiveViewGeneration)
      showArchiveStatus("Anheftung konnte nicht geändert werden. " + error.message, "error");
  }
}
function setArchivePinIcon(pinned) {
  const button = $("archivePin");
  button.setAttribute("aria-pressed", String(pinned));
  button.title = pinned ? "Anheftung lösen" : "Anheften";
}
function showArchiveImportStatus(message, kind) {
  $("archiveImportStatus").hidden = !message;
  if (message) setStatus("archiveImportStatus", message, kind);
}
async function restoreArchiveZip(zip, signal) {
  const { files, signature } = await readArchiveZipFiles(zip, signal);
  const file = (name) => {
    const blob = files.get(name);
    if (!blob) throw new Error("Im ZIP fehlt «" + name + "».");
    return blob;
  };
  const json = async (name) => JSON.parse(await file(name).text()),
    metadata = await json("scan.json"),
    text = await file("lesetext.txt").text(),
    count = metadata?.pageCount,
    originalDate = metadata?.originalCreatedAt || metadata?.createdAt,
    hasAudio = files.has("vorlesen.mp3");
  if (typeof metadata?.title !== "string" || !text.trim() || !Number.isFinite(Date.parse(originalDate)) ||
      !Number.isInteger(count) || count < 0 || count > maxScanPages ||
      files.size !== 2 + 3 * count + (hasAudio ? 2 : 0))
    throw new Error("Das Archivpaket enthält unvollständige Scandaten.");
  const pages = [];
  for (let number = 1; number <= count; number++) {
    if (signal.aborted) throw signal.reason;
    const name = "seite-" + String(number).padStart(2, "0"),
      photo = file("fotos/" + name + ".jpg"),
      signature = new Uint8Array(await photo.slice(0, 2).arrayBuffer()),
      layout = await json("layout/" + name + ".json"),
      rawResponse = await json("azure/" + name + ".json");
    if (signature[0] !== 255 || signature[1] !== 216 || typeof layout?.text !== "string" ||
        (layout.blocks != null && (!Array.isArray(layout.blocks) || layout.blocks.some((block) =>
          !block || !["heading", "paragraph", "aside", "figure"].includes(block.kind) ||
          (block.kind !== "figure" && typeof block.text !== "string") ||
          (block.caption != null && typeof block.caption !== "string")))))
      throw new Error("Foto oder Layout der Aufnahme " + number + " ist ungültig.");
    const image = await new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(reader.result);
      reader.onerror = () => reject(reader.error);
      reader.readAsDataURL(photo.slice(0, photo.size, "image/jpeg"));
    });
    pages.push({ image, layout, rawResponse });
  }
  let recording = null;
  if (hasAudio) {
    const { startIndex, timings, voice } = await json("zeitmarken.json"),
      audio = file("vorlesen.mp3");
    if (!audio.size || !Number.isSafeInteger(startIndex) || startIndex < 0 ||
        !Array.isArray(timings) || !timings.length || timings.some((mark) =>
          !Number.isFinite(mark?.time) || mark.time < 0 || !Number.isSafeInteger(mark.offset) ||
          mark.offset < 0 || !Number.isSafeInteger(mark.characterLength) || mark.characterLength < 1))
      throw new Error("Audio oder Zeitmarken im ZIP sind ungültig.");
    recording = archiveRecording(startIndex, audio, timings, knownReadingVoice(voice) ? voice : undefined);
  }
  return {
    entry: {
      id: crypto.randomUUID(),
      createdAt: Date.now(),
      originalCreatedAt: new Date(originalDate).toISOString(),
      title: metadata.title,
      pageCount: count,
      pages,
      text,
      diagnostics: typeof metadata.diagnostics === "string" ? metadata.diagnostics : "",
      events: Array.isArray(metadata.events) ? metadata.events.filter((event) => typeof event === "string") : [],
      sourceCommit: typeof metadata.sourceCommit === "string" ? metadata.sourceCommit : null,
      reprocessedAt: typeof metadata.reprocessedAt === "string" ? metadata.reprocessedAt : null,
    },
    recording, signature, isReview: metadata.variant === "qwen",
  };
}
async function storeArchiveZipEntry(entry, recording, legacyTestId) {
  let added = false;
  await scanArchiveTransaction("readwrite", (documents, audio) => {
    const existing = documents.getKey(entry.id),
      legacy = legacyTestId && documents.getKey(legacyTestId);
    (legacy || existing).onsuccess = () => {
      if (existing.result !== undefined || legacy?.result !== undefined) return;
      documents.add(entry);
      if (recording) audio.add(recording, entry.id);
      if (isArchiveReview(entry.id)) audio.put(true, archivePinKey(entry.id));
      added = true;
    };
  });
  return added;
}
async function archiveImportHash(value) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify(value)));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}
async function importArchiveZip(event) {
  const input = event.currentTarget, status = $("archiveZipImportStatus"),
    files = Array.from(input.files || []).filter(({ name }) => /\.zip$/i.test(name) && !name.startsWith("._"));
  if (archiveImportRun) return;
  status.hidden = false;
  if (!files.length) {
    setStatus(status.id, "In dieser Auswahl wurden keine ZIP-Dateien gefunden.", "warning");
    return;
  }
  const run = new AbortController(), { signal } = run;
  archiveImportRun = run;
  updateArchiveImport();
  let added = 0, existing = 0;
  const failed = [];
  try {
    setStatus(status.id, "ZIP-Import wird vorbereitet …");
    await purgeExpiredScans();
    for (const [index, file] of files.entries()) {
      if (signal.aborted) return;
      const name = file.webkitRelativePath || file.name;
      setStatus(status.id, "ZIP " + (index + 1) + " von " + files.length + " · " + name);
      try {
        const { entry, recording, signature, isReview } = await restoreArchiveZip(file, signal),
          legacyTestId = !recording && "test-" + await archiveImportHash(
            [entry.originalCreatedAt, entry.title, entry.reprocessedAt, entry.text],
          );
        entry.id = (isReview ? "ki-zip-" : "zip-") + await archiveImportHash(signature);
        if (signal.aborted) return;
        if (await storeArchiveZipEntry(entry, recording, legacyTestId)) {
          added++;
          if (files.length === 1) archiveSelectedId = entry.id;
        }
        else existing++;
      } catch (error) {
        if (signal.aborted) return;
        failed.push(name + " (" + error.message + ")");
        if (error.name === "QuotaExceededError") break;
      }
    }
    if (signal.aborted) return;
    if (added) await openArchiveList();
    if (signal.aborted) return;
    const summary = added + " neu in der Leseliste · " + existing + " bereits vorhanden";
    setStatus(status.id, failed.length ? summary + ". Fehler: " + failed.join(", ") : summary + ".",
      failed.length ? "warning" : "success");
  } catch (error) {
    if (!signal.aborted) setStatus(status.id, "ZIP-Import fehlgeschlagen. " + error.message, "error");
  } finally {
    if (archiveImportRun === run) {
      archiveImportRun = null;
      input.value = "";
      updateArchiveImport();
    }
  }
}
function clearArchiveImport() {
  archiveImportRun?.abort();
  archiveImportRun = null;
  for (const photo of importPhotos) URL.revokeObjectURL(photo.url);
  importPhotos = [];
  $("archiveImportFiles").value = "";
  $("archiveImport").open = false;
  $("archiveZipFile").value = "";
  $("archiveZipFolder").value = "";
  $("archiveZipImport").open = false;
  $("archiveZipImportStatus").hidden = true;
  $("archiveTextForm").reset();
  $("archiveTextImport").open = false;
  $("archiveTextStatus").hidden = true;
  updateArchiveImport();
  showArchiveImportStatus("");
}
function updateArchiveImport() {
  const list = $("archiveImportList"), busy = Boolean(archiveImportRun);
  list.replaceChildren();
  $("archiveImportFiles").disabled = busy;
  $("archiveZipFile").disabled = busy;
  $("archiveZipFolderPick").disabled = busy;
  for (const id of ["archiveTextFile", "archiveTextTitle", "archiveTextContent", "archiveTextSave"])
    $(id).disabled = busy;
  $("archiveImportStart").disabled = busy || !importPhotos.length;
  for (const [index, photo] of importPhotos.entries()) {
    const row = document.createElement("li"),
      thumbnail = document.createElement("img"),
      name = document.createElement("span");
    row.className = "archive-import-row";
    thumbnail.src = photo.url;
    thumbnail.alt = "";
    name.textContent = (index + 1) + ". " + photo.file.name;
    row.append(thumbnail, name);
    for (const [icon, offset, label] of [["up", -1, "nach oben"], ["down", 1, "nach unten"]]) {
      const move = document.createElement("button"), target = index + offset;
      move.type = "button";
      move.disabled = busy || target < 0 || target >= importPhotos.length;
      move.setAttribute("aria-label", photo.file.name + " " + label);
      move.title = label;
      move.innerHTML = '<svg class="pictogram" aria-hidden="true" focusable="false"><use href="#icon-' + icon + '"></use></svg>';
      move.onclick = () => {
        [importPhotos[index], importPhotos[target]] = [importPhotos[target], importPhotos[index]];
        updateArchiveImport();
        const controls = list.children[target].querySelectorAll("button");
        (Array.from(controls).find((button) => button.title === label && !button.disabled) ||
          Array.from(controls).find((button) => !button.disabled))?.focus();
      };
      row.append(move);
    }
    list.append(row);
  }
}
function selectArchiveImportPhotos(event) {
  if (archiveImportRun) return;
  const input = event.currentTarget, files = Array.from(input.files || []);
  input.value = "";
  if (!files.length) return;
  if (files.length > maxScanPages) {
    showArchiveImportStatus("Bitte höchstens " + maxScanPages + " Fotos pro Eintrag wählen.", "error");
    return;
  }
  for (const photo of importPhotos) URL.revokeObjectURL(photo.url);
  importPhotos = files.map((file) => ({ file, url: URL.createObjectURL(file), capture: null }));
  updateArchiveImport();
  showArchiveImportStatus("");
}
async function importArchivePhotos() {
  if (archiveImportRun || !importPhotos.length) return;
  archiveCatchUpDraft?.abort();
  const run = new AbortController(), { signal } = run, photos = importPhotos, logStart = logMark();
  let draft;
  archiveImportRun = run;
  updateArchiveImport();
  try {
    const captures = [],
      // Decoding runs off the main thread. Only the next photo decodes ahead, so memory stays small on the iPad.
      decode = (photo) => {
        if (!photo || photo.capture) return null;
        const image = new Image();
        image.src = photo.url;
        const done = image.decode().then(() => image);
        done.catch(() => {});
        return done;
      };
    let ahead = decode(photos[0]);
    for (const [index, photo] of photos.entries()) {
      if (signal.aborted) return;
      const decoding = ahead;
      ahead = decode(photos[index + 1]);
      if (!photo.capture) {
        showArchiveImportStatus("Foto " + (index + 1) + " von " + photos.length + " wird vorbereitet …");
        let image;
        try {
          image = await decoding;
        } catch {
          throw new Error("«" + photo.file.name + "» konnte nicht geöffnet werden. Bitte ein lesbares Foto auswählen.");
        }
        if (signal.aborted) return;
        photo.capture = createPageCapture(image);
      }
      captures.push(photo.capture);
    }
    draft = await createScanDraft(captures, true);
    draftLogStarts.set(draft.id, logStart);
    if (signal.aborted) return;
    archiveSelectedId = draft.id;
    const texts = scanStatusTexts(showArchiveImportStatus, photos.length, "Foto", "Fotos"),
      entry = await processScanDraft(draft, captures, signal, texts.onPage, texts.onPageDone, texts.onReview, texts.onWait);
    if (!entry) return;
    if (signal.aborted) return;
    clearArchiveImport();
    archiveSelectedId = entry.id;
    const nextView = archiveViewGeneration + 1;
    await openArchiveList();
    if (archiveViewGeneration === nextView)
      showArchiveStatus("Leseeintrag wurde gespeichert.", "success");
  } catch (error) {
    if (!signal.aborted) {
      const message = error.name === "AbortError" ? "Zeitlimit für die Texterkennung erreicht." : error.message;
      if (draft) {
        clearArchiveImport();
        const nextView = archiveViewGeneration + 1;
        await openArchiveList();
        if (archiveViewGeneration === nextView)
          showArchiveStatus(message + " Der Entwurf ist gespeichert.", "warning");
      } else showArchiveImportStatus("Import fehlgeschlagen. " + message, "error");
    }
  } finally {
    if (archiveImportRun === run) {
      archiveImportRun = null;
      updateArchiveImport();
    }
  }
}
const readingTextFileLimit = 256 * 1024;
async function readPlainTextFile(file, limit = readingTextFileLimit, read = (blob) => blob.arrayBuffer()) {
  if (file.size > limit) throw new Error("Die Textdatei ist zu gross.");
  const bytes = await read(file);
  let text;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes).trim();
  } catch {
    throw new Error("Bitte eine Textdatei im UTF-8-Format wählen.");
  }
  if (!text || text.includes("\0")) throw new Error("Die Datei enthält keinen lesbaren Text.");
  return text;
}
async function selectArchiveTextFile(event) {
  const input = event.currentTarget, file = input.files[0], status = $("archiveTextStatus");
  if (!file || archiveImportRun) return;
  const run = new AbortController();
  archiveImportRun = run;
  updateArchiveImport();
  try {
    const text = await readPlainTextFile(file);
    if (run.signal.aborted) return;
    $("archiveTextTitle").value = file.name.replace(/\.txt$/i, "");
    $("archiveTextContent").value = text;
    status.hidden = true;
  } catch (error) {
    if (run.signal.aborted) return;
    status.hidden = false;
    setStatus(status.id, error.message, "error");
  } finally {
    if (archiveImportRun === run) {
      archiveImportRun = null;
      input.value = "";
      updateArchiveImport();
    }
  }
}
async function saveArchiveText(event) {
  event.preventDefault();
  if (archiveImportRun) return;
  const title = $("archiveTextTitle").value.trim(), text = $("archiveTextContent").value.trim(),
    status = $("archiveTextStatus");
  status.hidden = false;
  if (!title || !text || text.includes("\0") || new Blob([text]).size > readingTextFileLimit) {
    setStatus(status.id, "Bitte einen Titel und lesbaren Text mit höchstens 256 KiB eingeben.", "error");
    return;
  }
  const run = new AbortController();
  archiveImportRun = run;
  updateArchiveImport();
  setStatus(status.id, "Text wird gespeichert …");
  try {
    const entry = { ...archiveEntry([], text, "Textimport"), title, events: [], sourceCommit: await archiveVersion() };
    if (run.signal.aborted) return;
    await scanArchiveTransaction("readwrite", (documents) => documents.add(entry));
    if (run.signal.aborted) return;
    archiveSelectedId = entry.id;
    $("archiveTextForm").reset();
    $("archiveTextImport").open = false;
    status.hidden = true;
    archiveImportRun = null;
    updateArchiveImport();
    const refresh = openArchiveList(), generation = archiveViewGeneration;
    await refresh;
    if (generation === archiveViewGeneration) showArchiveStatus("Text ist gespeichert.", "success");
  } catch (error) {
    if (!run.signal.aborted) setStatus(status.id, "Text konnte nicht gespeichert werden. " + error.message, "error");
  } finally {
    if (archiveImportRun === run) {
      archiveImportRun = null;
      updateArchiveImport();
    }
  }
}
function selectManagedScan(id, title, pinnedKeys, pageCount) {
  if (archiveImportRun) return;
  archiveSelectedId = id;
  clearArchiveDownload();
  showArchiveStatus("");
  $("archiveDraftActions").classList.add("hidden");
  for (const row of $("archiveEntries").children)
    row.setAttribute("aria-pressed", String(row.dataset.scanId === id));
  $("archiveSelectedActions").classList.remove("hidden");
  $("archiveActionTitle").textContent = title;
  setArchivePinIcon(pinnedKeys.has(archivePinKey(id)));
  $("archiveReadText").onclick = () => openArchivedScan(id);
  $("archiveShowPhotos").onclick = () => openArchivedScan(id, true);
  $("archiveExport").onclick = (event) => prepareArchiveDownload(id, event.currentTarget);
  $("archiveReprocess").onclick = () => reprocessArchivedScan(id);
  $("archiveShowPhotos").classList.toggle("hidden", pageCount === 0);
  const canReprocess = pageCount > 0 && !isArchiveReview(id);
  $("archiveReprocess").classList.toggle("hidden", !canReprocess);
  $("archiveDelete").onclick = () => confirmArchiveDeletion(id, title);
  $("archiveExport").disabled = false;
  $("archiveReprocess").disabled = archiveReprocessing;
  $("archivePin").onclick = async (event) => {
    const button = event.currentTarget;
    button.disabled = true;
    try {
      const pinned = await toggleArchivePin(id);
      if (pinned === undefined) return;
      const key = archivePinKey(id);
      if (pinned) pinnedKeys.add(key);
      else pinnedKeys.delete(key);
      if (archiveSelectedId === id) setArchivePinIcon(pinned);
    } finally {
      button.disabled = false;
    }
  };
}
function scanDraftTitle(draft) {
  return "Entwurf · " + new Date(draft.createdAt).toLocaleString("de-CH",
    { dateStyle: "short", timeStyle: "short" });
}
function selectScanDraft(draft) {
  if (archiveImportRun) return;
  archiveSelectedId = draft.id;
  clearArchiveDownload();
  for (const row of $("archiveEntries").children)
    row.setAttribute("aria-pressed", String(row.dataset.scanId === draft.id));
  $("archiveSelectedActions").classList.add("hidden");
  $("archiveDraftActions").classList.remove("hidden");
  $("archiveResumeDraft").disabled = false;
  $("archiveResumeDraft").textContent = draft.noText ? "Neu analysieren" : "Fortsetzen";
  $("archiveReadDraft").disabled = !draft.completed || draft.noText;
  $("archiveDeleteDraft").disabled = false;
  $("archiveResumeDraft").onclick = () => resumeScanDraft(draft.id);
  $("archiveReadDraft").onclick = () => openPartialScan(draft.id);
  $("archiveDeleteDraft").onclick = () => confirmArchiveDeletion(draft.id, scanDraftTitle(draft), draft);
  showArchiveStatus(scanDraftStatus(draft), draft.limited || draft.noText ? "warning" : "");
}
async function resumeScanDraft(id) {
  if (archiveImportRun) return;
  if (archiveCatchUp) {
    showArchiveStatus("Die App setzt Scans gerade automatisch fort. Bitte kurz warten.");
    return;
  }
  const run = new AbortController(), { signal } = run;
  archiveImportRun = run;
  for (const button of $("archiveDraftActions").querySelectorAll("button")) button.disabled = true;
  let message = "Scan wurde fertiggestellt.", kind = "success";
  try {
    const { draft, captures } = await loadScanDraft(id);
    if (signal.aborted) return;
    if (draft.noText) await restartEmptyDraft(draft, captures);
    const texts = scanStatusTexts((text) => showArchiveStatus(text), draft.pageCount, "Seite", "Seiten",
      draft.completed >= draft.pageCount);
    await processScanDraft(draft, captures, signal, texts.onPage, texts.onPageDone, texts.onReview, texts.onWait);
  } catch (error) {
    message = (error.name === "AbortError" ? "Zeitlimit für die Texterkennung erreicht." : error.message) +
      " Der Entwurf bleibt gespeichert.";
    kind = "warning";
  } finally {
    if (archiveImportRun === run) archiveImportRun = null;
  }
  if (!signal.aborted) {
    const nextView = archiveViewGeneration + 1;
    await openArchiveList();
    if (archiveViewGeneration === nextView) showArchiveStatus(message, kind);
  }
}
// Opens the finished pages of an unfinished scan and recognises the rest in the background.
async function openPartialScan(id) {
  if (archiveImportRun) return;
  if (archiveCatchUp) {
    showArchiveStatus("Die App setzt Scans gerade automatisch fort. Bitte kurz warten.");
    return;
  }
  const generation = ++archiveViewGeneration, isCurrent = () => generation === archiveViewGeneration;
  try {
    const { draft, captures } = await loadScanDraft(id);
    if (!isCurrent() || !draft.completed) return;
    const session = new AbortController(), count = draft.pageCount,
      pending = (completed) => completed < count ? {
        completed,
        notice: (completed + 1 === count ? "Seite " + count + " wird" : "Die Seiten " + (completed + 1) + " bis " + count + " werden") +
          " noch erkannt.",
      } : { completed },
      state = startPartialView(session, captures, count, pending(draft.completed), true);
    processScanDraft(draft, captures, session.signal, () => {},
      (index) => requestPartialView(state, pending(index + 1)))
      .then((entry) => {
        if (!entry || session.signal.aborted) return;
        requestPartialView(state, {
          entry,
          archived: { id: entry.id, createdAt: entry.createdAt, audio: null, saved: Promise.resolve(true) },
        });
      })
      .catch((error) => {
        if (session.signal.aborted) return;
        log("Entwurf fortsetzen: " + error.message);
        requestPartialView(state, {
          completed: draft.completed,
          notice: scanFailureNotice(scanFailureKind(error), draft.completed + 1, count),
        });
      });
  } catch (error) {
    if (isCurrent()) showArchiveStatus("Entwurf konnte nicht geöffnet werden. " + error.message, "error");
  }
}
async function openArchiveList(options) {
  stopSpeech();
  stopCamera();
  setDailyMode("archive");
  const generation = ++archiveViewGeneration;
  clearArchiveDownload();
  $("archiveHeading").textContent = "Archiv";
  $("archiveHeading").classList.toggle("hidden", !archiveManaged);
  $("archiveManagement").classList.toggle("hidden", !archiveManaged);
  $("archiveSelectedActions").classList.add("hidden");
  $("archiveDraftActions").classList.add("hidden");
  archivePhotoView = false;
  $("archiveEntries").replaceChildren();
  showArchiveStatus("Scans werden geladen …");
  try {
    if (generation !== archiveViewGeneration) return;
    const now = Date.now(),
      summaries = [];
    let pins, draftRecords;
    await purgeExpiredScans(now);
    await scanArchiveTransaction("readonly", (documents, audio) => {
      pins = audio.getAllKeys(IDBKeyRange.bound("pin:", "pin:\uffff"));
      if (archiveManaged) {
        draftRecords = audio.getAll(IDBKeyRange.bound("draft:", "draft:\uffff"));
      }
      const cursor = documents.index("recent").openKeyCursor(null, "prev");
      cursor.onsuccess = () => {
        const item = cursor.result;
        if (!item) return;
        summaries.push(item.key);
        item.continue();
      };
    });
    if (generation !== archiveViewGeneration) return;
    const pinnedKeys = new Set(pins?.result),
      drafts = (draftRecords?.result || []).sort((first, second) => second.createdAt - first.createdAt);
    for (const draft of drafts) {
      const row = document.createElement("button");
      row.type = "button";
      row.className = "archive-entry-title";
      row.dataset.scanId = draft.id;
      row.setAttribute("aria-pressed", "false");
      row.textContent = scanDraftTitle(draft) + " · " + scanDraftStatus(draft);
      row.onclick = () => selectScanDraft(draft);
      $("archiveEntries").append(row);
    }
    for (const [createdAt, id, title, pageCount] of summaries) {
      const row = document.createElement("button");
      row.className = "archive-entry-title";
      row.dataset.scanId = id;
      if (archiveManaged) {
        const name = document.createElement("span"), meta = document.createElement("span"),
          created = new Date(createdAt),
          date = created.toLocaleDateString("de-CH", { day: "2-digit", month: "2-digit", year: "numeric" }),
          time = created.toLocaleTimeString("de-CH", { hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
        row.classList.add("managed");
        name.textContent = title;
        meta.className = "archive-entry-meta";
        meta.setAttribute("aria-hidden", "true");
        meta.textContent = date + " · " + time + " · " + pageCount;
        row.setAttribute("aria-label", title + ", " + date + ", " + time +
          (pageCount ? ", " + pageCount + (pageCount === 1 ? " Aufnahme" : " Aufnahmen") : ", Text"));
        if (!pageCount) meta.textContent = date + " · " + time + " · Text";
        row.append(name, meta);
        row.setAttribute("aria-pressed", "false");
        row.onclick = () => selectManagedScan(id, title, pinnedKeys, pageCount);
      } else {
        row.textContent = title;
        row.onclick = () => openArchivedScan(id);
      }
      if (!archiveManaged) {
        const group = document.createElement("div"), actions = document.createElement("div"),
          pin = $("archivePin").cloneNode(true), remove = $("archiveDelete").cloneNode(true);
        group.className = "archive-quick-row";
        actions.className = "archive-entry-actions";
        pin.removeAttribute("id");
        remove.removeAttribute("id");
        pin.disabled = remove.disabled = false;
        const updatePin = (pinned) => {
          pin.setAttribute("aria-pressed", String(pinned));
          pin.title = (pinned ? "Anheftung lösen" : "Anheften") + " · " + title;
          pin.setAttribute("aria-label", pin.title);
        };
        updatePin(pinnedKeys.has(archivePinKey(id)));
        pin.onclick = async () => {
          archiveReadingScroll = $("archiveEntries").closest(".book-library-panel").scrollTop;
          pin.disabled = true;
          try {
            const pinned = await toggleArchivePin(id);
            if (pinned !== undefined) updatePin(pinned);
          } finally {
            pin.disabled = false;
          }
        };
        remove.title = title + " löschen";
        remove.setAttribute("aria-label", remove.title);
        remove.onclick = () => {
          archiveReadingScroll = $("archiveEntries").closest(".book-library-panel").scrollTop;
          confirmArchiveDeletion(id, title);
        };
        actions.append(pin, remove);
        group.append(row, actions);
        $("archiveEntries").append(group);
      } else $("archiveEntries").append(row);
    }
    if (archiveManaged) {
      const selected = summaries.find(([, id]) => id === archiveSelectedId);
      const draft = drafts.find(({ id }) => id === archiveSelectedId);
      if (draft) selectScanDraft(draft);
      else if (selected) selectManagedScan(selected[1], selected[2], pinnedKeys, selected[3]);
      else archiveSelectedId = null;
    }
    $("archiveEntries").closest(".book-library-panel").scrollTop = archiveReadingScroll;
    if (!archiveSelectedId)
      showArchiveStatus(summaries.length || drafts.length ? "" : "Keine Scans im Archiv.");
    if (options?.quiet !== true) catchUpArchive(null, generation);
  } catch (error) {
    if (generation === archiveViewGeneration)
      showArchiveStatus("Archiv konnte nicht geladen werden.", "error");
    log("Scan-Archiv: " + error.message);
  }
}
function renderPlainReading(title, text) {
  const blocks = [
    { kind: "heading", text: title },
    ...text.replace(/\r\n?/g, "\n").split(/\n[^\S\n]*\n+/)
      .map((part) => part.trim()).filter(Boolean).map((text) => ({ kind: "paragraph", text })),
  ];
  renderStructuredResult({ blocks }, null);
}
function restoreReadingPosition(position) {
  const output = $("dailyOutput");
  output.scrollTop = 0;
  const sentences = output.querySelectorAll(".speech-sentence"),
    visible = nearestSentence(sentences, position?.visibleIndex, position?.visibleAnchor),
    resumeAt = sentences[visible];
  if (activeArchivedScan && position)
    activeArchivedScan.spokenIndex = nearestSentence(sentences, position.spokenIndex, position.spokenAnchor);
  if (resumeAt && visible > 0)
    output.scrollTop = resumeAt.getBoundingClientRect().top - output.getBoundingClientRect().top - 4;
  updateSpeechButton();
}
// The log of the entry being read stays available after a reload. It is shown before this session's messages.
let shownEntryEvents = [];
function diagnosticLogText() {
  const saved = shownEntryEvents, known = new Set(saved),
    session = events.filter((line) => !known.has(line));
  const parts = [];
  if (saved.length) parts.push("— Protokoll des geöffneten Eintrags —", ...saved);
  if (session.length) parts.push(saved.length ? "— Diese Sitzung —" : "", ...session);
  return parts.filter((line, index) => line || index).join("\n");
}
function showReadingResult({ text, diagnostics, scan = null, bookSummary = null, fromArchive = false, entryEvents = [] }) {
  shownEntryEvents = Array.isArray(entryEvents) ? entryEvents : [];
  readingText = text;
  activeArchivedScan = scan;
  activeBookSummary = bookSummary;
  $("dailyStructure").textContent = diagnostics;
  $("dailySpeechError").hidden = true;
  if (fromArchive)
    archiveReadingScroll = $("archiveEntries").closest(".book-library-panel").scrollTop;
  resultFromArchive = fromArchive;
  setDailyMode("result");
  restoreReadingPosition(scan?.position ?? bookSummary?.position);
}
async function openArchivedScan(id, photosOnly = false) {
  if (archiveImportRun) {
    showArchiveStatus("Ein Import läuft gerade.", "warning");
    return;
  }
  const generation = ++archiveViewGeneration;
  archivePhotoView = false;
  clearArchiveDownload();
  showArchiveStatus("Scan wird geöffnet …");
  try {
    await pendingReadingPosition;
    if (generation !== archiveViewGeneration) return;
    const scan = await readArchivedScan(id);
    if (generation !== archiveViewGeneration) return;
    if (!scan) {
      await openArchiveList();
      return;
    }
    const { entry, audio, pinned, position } = scan;
    if (photosOnly) {
      $("archiveHeading").textContent = "Fotos · " + entry.title;
      $("archiveManagement").classList.add("hidden");
      $("archiveSelectedActions").classList.add("hidden");
      archivePhotoView = true;
      $("archiveEntries").replaceChildren();
      entry.pages.forEach((page, index) => {
        const image = document.createElement("img");
        image.src = page.image;
        image.alt = "Foto von Seite " + (index + 1);
        $("archiveEntries").append(image);
      });
      showArchiveStatus("");
      return;
    }
    if (!entry.pages.length) renderPlainReading(entry.title, entry.text);
    else if (!(await renderCapturedPages(entry.pages, () => generation === archiveViewGeneration))) return;
    if (generation !== archiveViewGeneration) return;
    const archived = {
      id, createdAt: entry.createdAt, reprocessedAt: entry.reprocessedAt,
      audio, pinned, position, spokenIndex: position?.spokenIndex, saved: Promise.resolve(true),
    };
    showReadingResult({ text: entry.text, diagnostics: entry.diagnostics, scan: archived, fromArchive: true, entryEvents: entry.events });
    // Missing AI checks are caught up quietly. The text under the reader only changes the next time she opens it.
    catchUpArchive(id);
  } catch (error) {
    if (generation === archiveViewGeneration)
      showArchiveStatus("Scan konnte nicht geöffnet werden.", "error");
    log("Scan-Archiv: " + error.message);
  }
}
function completeReadingSpeech() {
  const reading = activeArchivedScan || activeBookSummary;
  if (!reading) return;
  reading.spokenIndex = null;
  scheduleReadingPositionSave();
}
async function speak(startSentence = null) {
  if (!readingText.trim()) return;
  $("dailySpeechError").hidden = true;
  const sentences = Array.from($("dailyOutput").querySelectorAll(".speech-sentence")),
    startIndex = startSentence ? sentences.indexOf(startSentence) : 0,
    scan = activeArchivedScan,
    voice = readingVoice(),
    settings = speechSettings(),
    google = googleSpeechVoice(voice),
    playback = canReuseRecording(scan?.audio, voice, google, navigator.onLine && (sehenAccess() || settings.key))
      ? archivedSpeechPlayback(scan, sentences, startIndex) : null;
  if (!playback && !sehenAccess() && !settings.key) {
    const message = "Sprachausgabe ist noch nicht eingerichtet.";
    $("dailySpeechError").hidden = false;
    return setStatus("dailySpeechError", message, "error");
  }
  const plan = continuousSpeechPlan(
    readingText,
    startSentence,
  );
  if (!plan.text) return;
  interfaceAnnouncement?.pause();
  stopSpeech();
  lastSpeechFallback = null;
  const generation = speechGeneration;
  try {
    if (playback) {
      await playArchivedSpeech(playback, sentences[startIndex], generation);
      return;
    }
    setStatus("dailyStatus", "Vorlesen wird vorbereitet …");
    if (sehenAccess() && !google) {
      setSpeechStartControl("preparing");
      const generated = await sehenAzureRecording(plan.text, voice, () => generation === speechGeneration,
        async (blob, timings) => {
          if (!speechActive) highlightSpeechSentence(sentences[startIndex]);
          setSpeechControls(true, false);
          setSpeechStartControl("playing");
          setStatus("dailyStatus", "Text wird vorgelesen.", "success");
          await playAudioBlob(blob, generation, speechPlaybackBoundaries(timings, plan.segments));
        });
      if (!generated) return;
      archiveSpeech(scan, startIndex, generated.data, generated.timings, voice);
      completeReadingSpeech();
      stopSpeech();
      return;
    }
    let voiceQueue = google ? [voice, ...readingFallbacks().filter((id) => id !== voice)] : [];
    const completed = google ? await playSpeechSegments(
      googleReadingSegments(plan), async (text) => {
        const audio = await sehenSpeechAudio(text, voiceQueue[0], true, voiceQueue.slice(1));
        if (generation !== speechGeneration) return audio.blob;
        const actualIndex = voiceQueue.indexOf(audio.voice);
        if (actualIndex > 0) {
          voiceQueue = voiceQueue.slice(actualIndex);
          lastSpeechFallback = { preferred: voice, actual: audio.voice, time: Date.now() };
        }
        return audio.blob;
      }, generation, "dailyStatus",
    ) : await speakAzureContinuous(
      plan,
      { ...settings, voice },
      generation,
      (data, boundaries) => archiveSpeech(scan, startIndex, data, boundaries, voice),
    );
    if (!completed || generation !== speechGeneration) return;
    completeReadingSpeech();
    if (google) stopSpeech();
    setStatus("dailyStatus", "Text wurde vorgelesen.", "success");
  } catch (error) {
    if (generation !== speechGeneration) return;
    // The browser can report an active network even when synthesis is unavailable.
    // Resume at the last highlighted sentence if the service failed mid-reading.
    const index = Math.max(startIndex, sentences.findIndex(element => element.classList.contains("is-speaking")));
    const fallback = !playback && archivedSpeechPlayback(scan, sentences, index);
    stopSpeech();
    let cause = error;
    if (fallback) {
      const fallbackGeneration = speechGeneration;
      try {
        log("Neue Sprachausgabe fehlgeschlagen. Gespeicherte Aufnahme wird verwendet.");
        await playArchivedSpeech(fallback, sentences[index], fallbackGeneration);
        return;
      } catch (archiveError) {
        if (fallbackGeneration !== speechGeneration) return;
        stopSpeech();
        cause = archiveError;
      }
    }
    const message = "Vorlesen fehlgeschlagen. " + cause.message;
    $("dailySpeechError").hidden = false;
    setStatus("dailySpeechError", message, "error");
  }
}
async function renderCapturedPages(pages, isCurrent = () => true, output = $("dailyOutput")) {
  for (const [index, { image, layout }] of pages.entries()) {
    const hasImages = layout.blocks?.some(
        (block) => block.kind === "figure" || block.figure,
      ),
      // Detached output only needs the same sentence spans for audio timing.
      canvas = hasImages && output.isConnected ? await pageCanvas(image) : null;
    try {
      if (!isCurrent()) return false;
      const showSeparator =
        !layout.magazineLayout ||
        !pages[index - 1]?.layout.magazineLayout ||
        layout.startsArticle;
      renderStructuredResult(layout, canvas, index > 0, showSeparator, output);
    } finally {
      if (canvas) canvas.width = canvas.height = 0;
    }
  }
  return true;
}
function updateScanCaptureControls() {
  const count = scanCaptures.length;
  $("scanCount").textContent = String(count);
  $("scanCapture").disabled = scanRecognizing || !!scanDraft || !stream || count >= maxScanPages;
  $("scanFinish").disabled = scanRecognizing || !count;
  $("scanUndo").disabled = scanRecognizing || !!scanDraft || !count;
  $("scanFinish").setAttribute("aria-busy", String(scanRecognizing));
}
function updateScanCaptureStatus(removed = false) {
  const count = scanCaptures.length;
  updateScanCaptureControls();
  const message = removed
    ? "Letzte Aufnahme entfernt. " + (count ? "Noch " + count + (count === 1 ? " Foto." : " Fotos.") : "Kein Foto mehr.")
    : (count ? count + (count === 1 ? " Foto aufgenommen." : " Fotos aufgenommen.") : "Für eine Aufnahme auf die Kamera tippen.");
  setStatus("scanStatus", message, "success");
}
const pageAlignmentStorage = "sehen-page-alignment";
// "off", "simple" (green outline only) or "edge" (also an orange warning at the frame edge).
// Earlier versions stored "on" for the guide: that keeps meaning the newest variant.
const pageAlignmentMode = () => {
  const value = localStorage.getItem(pageAlignmentStorage);
  return value === "off" || value === "simple" ? value : "edge";
};
const pageAlignmentEnabled = () => pageAlignmentMode() !== "off";
async function startScan() {
  stopSpeech();
  archiveCatchUpDraft?.abort();
  const session = new AbortController();
  session.logStart = logMark();
  scanSession = session;
  scanCaptures = [];
  scanDraft = null;
  scanRecognizing = false;
  document.body.classList.remove("read-open");
  $("daily").classList.add("hidden");
  $("scan").classList.remove("hidden");
  document.body.classList.add("scan-open");
  updateScanCaptureStatus();
  const video = $("scanVideo"), ok = await restoreCamera(session.signal, video);
  if (session.signal.aborted) return;
  if (!ok)
    return setStatus(
      "scanStatus",
      "Kamera konnte nicht gestartet werden.",
      "error",
    );
  updateScanCaptureStatus();
  if (pageAlignmentEnabled() && typeof startPageAlignment === "function") {
    startPageAlignment(video, $("scanPageOutline"), session.signal, {
      canScan: () => !$("scanCapture").disabled,
      edgeWarning: pageAlignmentMode() === "edge",
      announceReady: () => {
        if (interfaceAnnouncement && !interfaceAnnouncement.paused) return false;
        announceInterface("scan-page-ready");
        return true;
      },
    });
  }
}
async function playScanConfirmationTone() {
  const Audio = window.AudioContext || window.webkitAudioContext;
  if (!Audio) return;
  try {
    captureSound ||= new Audio();
    if (captureSound.state === "suspended") await captureSound.resume();
    const start = captureSound.currentTime,
      tone = captureSound.createOscillator(),
      volume = captureSound.createGain();
    tone.frequency.value = 740;
    volume.gain.setValueAtTime(0.065, start);
    volume.gain.exponentialRampToValueAtTime(0.001, start + 0.09);
    tone.connect(volume).connect(captureSound.destination);
    tone.start(start);
    tone.stop(start + 0.09);
  } catch {
    // The on-screen count also confirms the change when sound is unavailable.
  }
}
// Spoken button and status announcements can be switched off in the administration.
const interfaceAnnouncementsStorage = "sehen-interface-announcements";
const interfaceAnnouncementsEnabled = () => localStorage.getItem(interfaceAnnouncementsStorage) !== "off";
function playInterfaceAnnouncement(filename) {
  interfaceAnnouncement ||= new Audio();
  interfaceAnnouncement.pause();
  if (!interfaceAnnouncementsEnabled())
    return Promise.reject(new DOMException("Ansagen ausgeschaltet", "AbortError"));
  interfaceAnnouncement.src = new URL("capture-audio/" + filename + ".mp3?v=4", location.href).href;
  return interfaceAnnouncement.play();
}
function announceScanCount(removed = false) {
  const session = scanSession, count = scanCaptures.length,
    filename = (removed ? "remaining-" : "") + count;
  playInterfaceAnnouncement(filename).catch((error) => {
    if (error.name !== "AbortError" && scanSession === session && new URL(interfaceAnnouncement.src).pathname.endsWith("/" + filename + ".mp3") &&
        scanCaptures.length === count && !scanRecognizing && !document.hidden)
      playScanConfirmationTone();
  });
}
function announceInterface(filename) {
  playInterfaceAnnouncement(filename).catch((error) => {
    if (error.name !== "AbortError") log("Tastenansage: " + error.message);
  });
}
function announceBook(action) {
  const audio = bookMedia();
  if (audio.paused || audio.ended) announceInterface("book-" + action);
}
function captureScanPage() {
  if (scanRecognizing || scanDraft || scanSession?.signal.aborted) return;
  const video = $("scanVideo");
  if (!stream || !video.videoWidth)
    return setStatus(
      "scanStatus",
      "Die Kamera ist noch nicht bereit.",
      "warning",
    );
  if (scanCaptures.length >= maxScanPages) return;
  let capture;
  try {
    capture = createPageCapture(video);
  } catch (error) {
    setStatus("scanStatus", error.message, "error");
    return;
  }
  scanCaptures.push(capture);
  log(
    "Seite " +
      scanCaptures.length +
      " aufgenommen: " +
      capture.width +
      " × " +
      capture.height,
  );
  updateScanCaptureStatus();
  announceScanCount();
}
function undoScanCapture() {
  if (!scanSession || scanSession.signal.aborted || scanRecognizing || scanDraft || !scanCaptures.length)
    return;
  scanCaptures.pop();
  updateScanCaptureStatus(true);
  announceScanCount(true);
}
async function recognizeScanPhoto(image, signal, job = null) {
  const controller = new AbortController(),
    cancel = () => controller.abort(),
    timeout = setTimeout(() => controller.abort(), 45000);
  if (signal?.aborted) cancel();
  else signal?.addEventListener("abort", cancel, { once: true });
  try {
    return await recognizeDocumentCloud(image, undefined, controller.signal, job);
  } finally {
    clearTimeout(timeout);
    signal?.removeEventListener("abort", cancel);
  }
}
function setScanProgress(percent, label) {
  const progress = $("scanProgress"), value = Math.max(0, Math.min(100, Math.round(percent)));
  progress.style.setProperty("--scan-progress", String(value));
  progress.setAttribute("aria-valuenow", String(value));
  $("scanProgressText").textContent = label;
}
// A partly recognised scan stays readable: the finished pages show up, followed by a hint
// where the text breaks off. Pages that arrive later are joined to the text again.
function noticePage(notice) {
  return { image: "", layout: { blocks: [{ kind: "heading", text: notice }], text: notice, diagnostics: "Hinweis" } };
}
function speechBusy() {
  return Boolean(speechActive || speechRunResolve || cloudSpeechPlayer || cloudAudio);
}
function leaveScanView() {
  stopCamera();
  document.body.classList.remove("scan-open");
  $("scan").classList.add("hidden");
  $("daily").classList.remove("hidden");
}
function startPartialView(session, captures, count, view, fromArchive = false) {
  const state = { session, captures, count, fromArchive, shown: false, syncing: false, dirty: false, view: null };
  backgroundScan = state;
  requestPartialView(state, view);
  return state;
}
function requestPartialView(state, view) {
  state.view = view;
  state.dirty = true;
  syncPartialView(state);
}
async function syncPartialView(state) {
  if (state.syncing) return;
  state.syncing = true;
  try {
    // A running or paused reading keeps its text; the update follows once it has stopped.
    while (state.dirty && backgroundScan === state && !state.session.signal.aborted && !speechBusy()) {
      state.dirty = false;
      const view = state.view,
        { pages, text, diagnostics } = view.entry || prepareScanPages(
          state.captures.slice(0, view.completed).concat(view.notice ? [noticePage(view.notice)] : [])),
        output = $("dailyOutput"), top = state.shown ? output.scrollTop : 0,
        current = () => backgroundScan === state && !state.session.signal.aborted;
      if (!(await renderCapturedPages(pages, current)) || !current()) continue;
      if (speechBusy()) {
        state.dirty = true;
        break;
      }
      if (!state.shown) {
        leaveScanView();
        showReadingResult({ text, diagnostics, fromArchive: state.fromArchive });
        state.shown = true;
        if (scanSession === state.session) {
          scanSession = null;
          scanRecognizing = false;
          $("scanProgress").classList.add("hidden");
          setScanProgress(0, "");
        }
      } else {
        readingText = text;
        $("dailyStructure").textContent = diagnostics;
        output.scrollTop = top;
        updateSpeechButton();
      }
      if (view.entry) {
        activeArchivedScan = view.archived;
        setStatus("dailyStatus", state.count + " Seiten erkannt.", "success");
        backgroundScan = null;
      }
    }
  } finally {
    state.syncing = false;
  }
}
function abortBackgroundScan() {
  if (!backgroundScan) return;
  const state = backgroundScan;
  backgroundScan = null;
  state.session.abort();
}
async function finishScan() {
  const session = scanSession;
  if (!session || !scanCaptures.length || scanRecognizing) return;
  scanRecognizing = true;
  announceInterface("scan-processing");
  updateScanCaptureStatus();
  $("scanProgress").classList.remove("hidden");
  setScanProgress(0, "");
  const captures = scanCaptures, count = captures.length;
  let stage = "Entwurf speichern", draft, entry;
  try {
    draft = scanDraft || await createScanDraft(captures, false, true);
    if (!draftLogStarts.has(draft.id)) draftLogStarts.set(draft.id, session.logStart ?? logMark());
    if (session.signal.aborted) return;
    scanDraft = draft;
    stage = "Texterkennung";
    // With the AI review, recognition fills the first 70 % of the pie and the review the rest.
    const share = sehenAccess() ? 70 : 100;
    let recognized = 0, reviewed = 0;
    const showProgress = (index) => setScanProgress(
      (index === undefined ? recognized : index + 0.5) / count * share + reviewed / count * (100 - share),
      recognized < count || share === 100
        ? Math.min(count, (index ?? recognized) + 1) + " von " + count : "KI " + reviewed + "/" + count);
    entry = await processScanDraft(draft, captures, session.signal, (index) => {
      stage = "Seite " + (index + 1) + " von " + count;
      setStatus("scanStatus", stage + " wird erkannt …");
      showProgress(index);
    }, (index) => {
      recognized = index + 1;
      if (recognized === count && share < 100) {
        stage = "KI-Nachkontrolle";
        setStatus("scanStatus", "Text wird mit der KI nachgeprüft …");
      }
      showProgress();
    }, (done) => {
      reviewed = done;
      showProgress();
    });
    if (!entry || session.signal.aborted) return;
    scanDraft = null;
    scanCaptures = [];
    stage = "Textanzeige";
    setStatus("scanStatus", "Text wird zum Lesen vorbereitet …");
    const { pages, text: combinedText, diagnostics } = entry;
    if (!(await renderCapturedPages(pages, () => !session.signal.aborted)) ||
        session.signal.aborted) return;
    const archived = draft.temporary ? null :
      { id: entry.id, createdAt: entry.createdAt, audio: null, saved: Promise.resolve(true) };
    leaveScanView();
    showReadingResult({ text: combinedText, diagnostics, scan: archived });
    if (draft.temporary) {
      const warning = document.createElement("p");
      warning.className = "status warning";
      warning.textContent = "Lokaler Speicher nicht verfügbar. Der vollständige Text ist nur hier in dieser Ansicht verfügbar.";
      if (draft.wasPersisted) warning.textContent += " Der bisherige Entwurf bleibt im Archiv.";
      $("dailyOutput").prepend(warning);
      setStatus("dailyStatus", warning.textContent, "warning");
    } else setStatus("dailyStatus", count + (count === 1 ? " Seite erkannt." : " Seiten erkannt."), "success");
    log("Text erkannt; Seiten: " + count);
  } catch (error) {
    if (session.signal.aborted) return;
    log(stage + ": " + (error.name === "AbortError" ? "Zeitlimit erreicht." : error.message));
    const kind = scanFailureKind(error);
    if (draft?.completed > 0 && !draft.temporary) {
      // Finished pages stay readable; the hint appears where the text breaks off.
      scanCaptures = [];
      scanDraft = null;
      startPartialView(session, captures, count, {
        completed: draft.completed,
        notice: scanFailureNotice(kind, draft.completed + 1, count),
      });
    } else {
      setStatus(
        "scanStatus",
        scanFailureReason(kind) +
          (entry && !draft?.temporary ? " Der Text ist im Archiv gespeichert."
            : scanDraft && !scanDraft.temporary ? " Die Fotos sind gesichert. Nochmals auf OK tippen."
            : " Nochmals auf OK tippen."),
        "error",
      );
    }
  } finally {
    if (scanSession === session) {
      scanRecognizing = false;
      $("scanProgress").classList.add("hidden");
      setScanProgress(0, "");
      updateScanCaptureControls();
      if (!scanCaptures.length) scanSession = null;
    }
  }
}
function closeScan() {
  scanSession?.abort();
  scanSession = null;
  scanCaptures = [];
  scanDraft = null;
  interfaceAnnouncement?.pause();
  $("scanProgress").classList.add("hidden");
  stopSpeech();
  stopCamera();
  scanRecognizing = false;
  document.body.classList.remove("scan-open");
  $("scan").classList.add("hidden");
  $("daily").classList.remove("hidden");
  showHome();
}
function magnifierPanLimits() {
  const stage = $("magnifierVideo").parentElement,
    zoom = magnifierZoomLevels[magnifierZoomIndex];
  return {
    x: (stage.clientWidth * Math.max(0, zoom - 1)) / 2,
    y: (stage.clientHeight * Math.max(0, zoom - 1)) / 2,
  };
}
function applyMagnifierPan() {
  const video = $("magnifierVideo"),
    limits = magnifierPanLimits();
  magnifierPanX = Math.max(-limits.x, Math.min(limits.x, magnifierPanX));
  magnifierPanY = Math.max(-limits.y, Math.min(limits.y, magnifierPanY));
  video.style.setProperty("--magnifier-pan-x", magnifierPanX + "px");
  video.style.setProperty("--magnifier-pan-y", magnifierPanY + "px");
}
function resetMagnifierPan() {
  magnifierPanX = 0;
  magnifierPanY = 0;
  applyMagnifierPan();
}
function startMagnifierPan(event) {
  if (magnifierGesture || event.button !== 0) return;
  magnifierGesture = {
    pointerId: event.pointerId,
    x: event.clientX, y: event.clientY,
    panX: magnifierPanX, panY: magnifierPanY,
    dragged: false,
  };
  const stage = event.currentTarget;
  stage.setPointerCapture?.(event.pointerId);
  event.preventDefault();
}
function moveMagnifierPan(event) {
  const gesture = magnifierGesture;
  if (event.pointerId !== gesture?.pointerId) return;
  const dx = event.clientX - gesture.x, dy = event.clientY - gesture.y;
  if (!gesture.dragged && Math.hypot(dx, dy) < 8) return;
  gesture.dragged = true;
  if (magnifierZoomIndex === 0) return;
  event.currentTarget.classList.add("is-panning");
  magnifierPanX = gesture.panX + dx;
  magnifierPanY = gesture.panY + dy;
  applyMagnifierPan();
  event.preventDefault();
}
function endMagnifierPan(event) {
  const gesture = magnifierGesture;
  if (event.pointerId !== gesture?.pointerId) return;
  magnifierGesture = null;
  const stage = event.currentTarget;
  stage.classList.remove("is-panning");
  if (stage.hasPointerCapture?.(event.pointerId))
    stage.releasePointerCapture(event.pointerId);
  if (event.type === "pointerup" && !gesture.dragged &&
      Math.hypot(event.clientX - gesture.x, event.clientY - gesture.y) < 8)
    zoomMagnifierAt(event.clientX, event.clientY);
}
function zoomMagnifierAt(clientX, clientY) {
  const video = $("magnifierVideo"),
    bounds = video.parentElement.getBoundingClientRect(),
    zoom = magnifierZoomLevels[magnifierZoomIndex],
    x = (clientX - bounds.left - bounds.width / 2 - magnifierPanX) / zoom,
    y = (clientY - bounds.top - bounds.height / 2 - magnifierPanY) / zoom;
  if (video.videoWidth && video.videoHeight) {
    const fit = Math.min(bounds.width / video.videoWidth, bounds.height / video.videoHeight);
    if (Math.abs(x) > video.videoWidth * fit / 2 || Math.abs(y) > video.videoHeight * fit / 2) return;
  }
  const nextZoom = magnifierZoomLevels[Math.min(magnifierZoomIndex + 1, magnifierZoomLevels.length - 1)];
  magnifierPanX = -x * nextZoom;
  magnifierPanY = -y * nextZoom;
  updateMagnifierZoom(1);
}
function updateMagnifierZoom(change = 0) {
  magnifierZoomIndex = Math.max(
    0,
    Math.min(
      magnifierZoomLevels.length - 1,
      magnifierZoomIndex + change,
    ),
  );
  const zoom = magnifierZoomLevels[magnifierZoomIndex];
  $("magnifierVideo").style.setProperty("--magnifier-zoom", zoom);
  if (zoom === 1) resetMagnifierPan();
  else applyMagnifierPan();
  $("magnifierMinus").disabled = magnifierZoomIndex === 0;
  $("magnifierPlus").disabled =
    magnifierZoomIndex === magnifierZoomLevels.length - 1;
}
function updateMagnifierFilter(change = 0) {
  magnifierFilterIndex =
    (magnifierFilterIndex + change + magnifierFilters.length) %
    magnifierFilters.length;
  const video = $("magnifierVideo"),
    [name, className] = magnifierFilters[magnifierFilterIndex];
  magnifierFilters.forEach(([, filterClass]) => {
    if (filterClass) video.classList.remove(filterClass);
  });
  if (className) video.classList.add(className);
  const nextIsColor = Boolean(className);
  $("magnifierFilter").classList.toggle("offer-color", nextIsColor);
  setPictogram("magnifierFilter", "contrast", nextIsColor
    ? "Farbe einschalten" : "Schwarz-Weiss-Hochkontrast einschalten");
  setStatus(
    "magnifierStatus",
    "Kontrast: " + name.toLowerCase() + ".",
    "success",
  );
  if (change) announceInterface(nextIsColor ? "magnifier-monochrome" : "magnifier-color");
}
async function startMagnifier() {
  const session = new AbortController(),
    video = $("magnifierVideo");
  magnifierCamera = session;
  $("daily").classList.add("hidden");
  $("magnifier").classList.remove("hidden");
  document.body.classList.add("magnifier-open");
  setStatus("magnifierStatus", "Gespeicherte Kamera wird gestartet …");
  magnifierFrozen = false;
  magnifierZoomIndex = 0;
  magnifierFilterIndex = 0;
  updateMagnifierZoom();
  setPictogram("magnifierFreeze", "pause", "Bild anhalten");
  updateMagnifierFilter();
  const ok = await restoreCamera(session.signal, video);
  if (session.signal.aborted) return;
  if (!ok)
    return setStatus(
      "magnifierStatus",
      "Kamera konnte nicht gestartet werden. USB-Verbindung und Berechtigung prüfen.",
      "error",
    );
  const track = stream.getVideoTracks()[0];
  setStatus(
    "magnifierStatus",
    "Aktive Kamera: " + (track.label || "Kamera"),
    "success",
  );
}
async function toggleMagnifierFreeze() {
  if (!stream) return;
  const session = magnifierCamera;
  if (magnifierFrozen) {
    try {
      await $("magnifierVideo").play();
    } catch (error) {
      if (magnifierCamera === session) setStatus("magnifierStatus", error.message, "error");
      return;
    }
    if (magnifierCamera !== session || !magnifierFrozen) return;
    magnifierFrozen = false;
    setPictogram("magnifierFreeze", "pause", "Bild anhalten");
    setStatus("magnifierStatus", "Livebild läuft weiter.", "success");
    announceInterface("magnifier-resume");
  } else {
    $("magnifierVideo").pause();
    magnifierFrozen = true;
    setPictogram("magnifierFreeze", "play", "Livebild fortsetzen");
    setStatus("magnifierStatus", "Bild angehalten.", "success");
    announceInterface("magnifier-freeze");
  }
}
function closeMagnifier() {
  interfaceAnnouncement?.pause();
  magnifierCamera?.abort();
  magnifierCamera = null;
  stopCamera();
  magnifierFrozen = false;
  magnifierGesture = null;
  resetMagnifierPan();
  document.body.classList.remove("magnifier-open");
  $("magnifier").classList.add("hidden");
  $("daily").classList.remove("hidden");
  showHome();
}
function setPictogram(id, icon, label) {
  const button = $(id);
  button.querySelector("use").setAttribute("href", "#icon-" + icon);
  button.setAttribute("aria-label", label);
  button.title = label;
}
function updateFullscreenControl() {
  const active = Boolean(document.fullscreenElement);
  $("dailyFullscreen").classList.toggle("hidden", !active && !document.fullscreenEnabled);
  setPictogram("dailyFullscreen", active ? "exit-fullscreen" : "fullscreen",
    active ? "Vollbild beenden" : "Vollbild einschalten");
}
$("dailyFullscreen").onclick = async () => {
  try {
    if (document.fullscreenElement) await document.exitFullscreen();
    else await document.documentElement.requestFullscreen();
  } catch (error) {
    setStatus("dailyStatus", "Vollbild konnte nicht umgeschaltet werden. " + error.message, "warning");
  }
};
document.addEventListener("fullscreenchange", updateFullscreenControl);
updateFullscreenControl();
function setDailyMode(mode) {
  const home = mode === "home",
    result = mode === "result",
    book = mode === "book",
    books = mode === "books",
    admin = mode === "admin",
    archive = mode === "archive";
  if (!result) {
    abortBackgroundScan();
    $("dailySpeechError").hidden = true;
    saveReadingPosition();
    activeArchivedScan = null;
    activeBookSummary = null;
    readingText = "";
  }
  if (!archive) {
    archiveViewGeneration++;
    clearArchiveDownload();
    $("archiveEntries").replaceChildren();
    clearArchiveImport();
  }
  if (admin) {
    const voices = $("adminSpeechVoice");
    voices.value = readingVoice();
    if (!voices.value) voices.value = defaultAzureVoice;
    showReadingFallbacks();
    $("adminVoiceStatus").hidden = true;
    $("adminCloudUsageStatus").hidden = true;
  }
  if (!home) $("homeAdmin").open = false;
  $("dailyHome").classList.toggle("hidden", !home);
  $("dailyResultWorkspace").classList.toggle("hidden", !result);
  $("dailyBookWorkspace").classList.toggle("hidden", !book);
  $("dailyBookLibraryWorkspace").classList.toggle("hidden", !books);
  $("dailyAdminWorkspace").classList.toggle("hidden", !admin);
  $("dailyArchiveWorkspace").classList.toggle("hidden", !archive);
  document.body.classList.toggle("read-open", !home);
  document.body.classList.toggle("result-open", result);
  document.body.classList.toggle("home-open", home);
}
function savedBookLibrary() {
  const legacy = readJSON(legacyBookLibraryStorage, { books: [] }),
    cache = localBookInfo(),
    books = new Map((legacy.books || []).filter((book) => {
      const info = cache[book.id];
      return info?.complete || info?.done > 0;
    }).map((book) => [book.id, book]));
  for (const book of Object.values(readJSON(usbBookLibraryStorage, {})))
    books.set(book.id, book);
  const collator = new Intl.Collator("de-CH", { sensitivity: "base", numeric: true });
  return {
    books: Array.from(books.values()).sort((a, b) =>
      collator.compare(a.title || a.name || "Hörbuch", b.title || b.name || "Hörbuch") ||
      collator.compare(a.id, b.id)),
  };
}
function localBookInfo() {
  return readJSON(localBookStorage, {});
}
function saveLocalBookInfo(info) {
  localStorage.setItem(localBookStorage, JSON.stringify(info));
}
function lastOpenedBookId() {
  const selected = localStorage.getItem(activeBookStorage),
    legacy = localStorage.getItem("sehen-active-book"),
    available = bookLibrary?.books?.some((book) => book.id === legacy);
  if (legacy && available && (legacy === selected || localStorage.getItem(bookProgressKey({ id: legacy }))))
    return legacy;
  return selected;
}
const formatBytes = (bytes) => {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 MB";
  if (bytes >= 1024 ** 3)
    return (bytes / 1024 ** 3).toFixed(1).replace(".", ",") + " GB";
  return Math.max(1, Math.round(bytes / 1024 ** 2)) + " MB";
};
async function readUsbBookBytes(blob) {
  let timer;
  try {
    return await Promise.race([
      blob.arrayBuffer(),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new DOMException("Das Lesen vom Stick dauerte zu lange.", "TimeoutError")), 30000);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}
async function storeUsbEntry(book, path, entry) {
  const extension = path.split(".").pop().toLowerCase(),
    type = extension === "mp4" ? "video/mp4" : extension === "mp3" ? "audio/mpeg" : /^(m4a|m4b)$/.test(extension) ? "audio/mp4" :
      "image/" + (extension === "jpg" ? "jpeg" : extension),
    blob = new Blob([await verifiedZipBytes(entry, readUsbBookBytes)], { type });
  await storeLocalBookFile(book, path, blob, "usb:" + entry.crc.toString(16));
  return blob.size;
}
async function saveUsbBook(book, entries, report, imported, library, checked) {
  const previous = library.get(book.id),
    paths = new Set(bookFilesForCache(book));
  if (previous) {
    const previousPaths = bookFilesForCache(previous);
    if ((previousPaths.length !== paths.size && !addsUsbBookCover(previous, book)) ||
        previousPaths.some((path) => !paths.has(path)))
      throw new Error("Die Kapitel passen nicht zur vorhandenen Ausgabe dieses Hörbuchs.");
    if (previous.usbPackage && !matchesUsbEdition(previous, book))
      throw new Error("Diese ZIPs gehören zu einer anderen Ausgabe des vorhandenen Hörbuchs.");
  }
  for (const [path, entry] of entries)
    if (!paths.has(path) || !entry.blob.size || entry.blob.size > usbBookPartLimit)
      throw new Error("Unpassende, leere oder zu grosse Kapiteldatei: " + path);
  if (!book.summary && previous?.summary) book = { ...book, summary: previous.summary };
  // Verify and store the extra image before changing an existing, playable catalogue entry.
  let addedCoverBytes = 0;
  if (previous && !previous.cover && book.cover) {
    const entry = entries.get(book.cover);
    if (!entry) throw new Error("Das Titelbild fehlt im ersten ZIP-Teil.");
    report(book.title + " · Titelbild");
    addedCoverBytes = await storeUsbEntry(book, book.cover, entry);
    entries.delete(book.cover);
    checked?.keys.add(localBookFileKey(book, book.cover));
  }
  if (book !== previous) {
    const catalogue = readJSON(usbBookLibraryStorage, {});
    catalogue[book.id] = book;
    localStorage.setItem(usbBookLibraryStorage, JSON.stringify(catalogue));
    library.set(book.id, book);
  }
  const cache = localBookInfo(), keys = checked?.keys ?? new Set(await localBookKeys(book));
  let done = 0, copied = 0, size = (Number(cache[book.id]?.size) || 0) + addedCoverBytes;
  for (const path of paths) if (keys.has(localBookFileKey(book, path))) done++;
  const saveProgress = () => {
    cache[book.id] = { title: book.title, size, done, total: paths.size,
      complete: done === paths.size, updatedAt: new Date().toISOString() };
    saveLocalBookInfo(cache);
    imported.set(book.id, cache[book.id]);
  };
  for (const [path, entry] of entries) {
    report(book.title + " · Datei " + (++copied) + " von " + entries.size);
    const id = localBookFileKey(book, path),
      existing = keys.has(id) ? await localBookFile(book, path) : null;
    const crc = entry.crc;
    const receipt = "usb:" + crc.toString(16);
    if (existing?.blob?.size === entry.blob.size && (existing.eTag === receipt ||
        archiveCrc32(new Uint8Array(await existing.blob.arrayBuffer())) === crc)) continue;
    const bytes = await storeUsbEntry(book, path, entry);
    if (!keys.has(id)) done++;
    keys.add(id);
    size += bytes - (existing?.blob?.size || 0);
    saveProgress();
  }
  if (addedCoverBytes || !imported.has(book.id)) saveProgress();
  return keys;
}
let localBookFolderWait;
function chooseLocalBookFolder() {
  const status = $("localBookImportStatus"), progress = $("localBookProgress");
  status.hidden = false;
  progress.classList.remove("hidden");
  progress.removeAttribute("value");
  setStatus(status.id, "Ordner auswählen. Das Gerät stellt danach die ZIP-Dateien bereit …");
  clearTimeout(localBookFolderWait);
  localBookFolderWait = setTimeout(() => {
    setStatus(status.id, "Das Gerät bereitet die Ordnerdateien vor. Bei grossen Büchern kann das mehr als eine Minute dauern.");
  }, 12000);
  $("localBookFolder").click();
}
async function importUsbBookFolder(event) {
  const input = event.currentTarget, status = $("localBookImportStatus"), progress = $("localBookProgress");
  if (localBookWriteBusy) return;
  clearTimeout(localBookFolderWait);
  status.hidden = false;
  let files, selectedFiles;
  try {
    selectedFiles = Array.from(input.files || []);
    files = selectedFiles.filter(({ name }) => /^\d+-von-\d+\.zip$/i.test(name));
  } catch {
    input.value = "";
    progress.classList.add("hidden");
    setStatus(status.id, "Die Dateiliste konnte nicht gelesen werden.", "error");
    return;
  }
  if (!files.length) {
    input.value = "";
    progress.classList.add("hidden");
    setStatus(status.id, "In diesem Ordner wurden keine Sehen-Hörbuchpakete gefunden.", "warning");
    return;
  }
  localBookWriteBusy = true;
  updateLocalBookStatus();
  progress.classList.remove("hidden");
  progress.max = files.length;
  progress.value = 0;
  setStatus(status.id, files.length + " ZIPs gefunden. Abgleich startet …");
  await wait(0);
  try {
    const { imported, summaries, failures } = await syncUsbBookFiles(
      files, selectedFiles,
      (number, message) => setStatus(status.id, "ZIP " + number + " von " + files.length + " · " + message),
      (number) => { progress.value = number; },
    );
    const results = Array.from(imported.values(), ({ title, done, total, complete }) =>
      title + " · " + (complete ? "vollständig gespeichert" :
        done + " von " + total + " Dateien gespeichert"));
    const summaryMessages = Array.from(summaries.values(), (title) => title + " · Zusammenfassung übernommen");
    status.hidden = !failures.length && !summaries.size && imported.size > 0;
    if (!status.hidden)
      setStatus(status.id, [...results, ...summaryMessages, ...failures].join(" · "),
        failures.length ? "error" : [...imported.values()].every(({ complete }) => complete) ? "success" : "warning");
    if (imported.size) navigator.storage?.persist?.().catch(() => false);
  } catch (error) {
    setStatus(status.id, "Der Hörbuchabgleich ist fehlgeschlagen. " + error.message, "error");
  } finally {
    input.value = "";
    localBookWriteBusy = false;
    progress.classList.add("hidden");
    bookLibrary = savedBookLibrary();
    renderBookLibrary();
    updateLocalBookStatus();
  }
}
async function syncUsbBookFiles(files, selectedFiles, reportPart, partComplete) {
  const library = new Map(savedBookLibrary().books.map((book) => [book.id, book])),
    imported = new Map(), checkedFolders = new Map(), summaries = new Map(), failures = [],
    relativePath = (file) => file.webkitRelativePath || file.name,
    parentPath = (file) => relativePath(file).split("/").slice(0, -1).join("/"),
    firstPart = (file) => /^0*1-von-/i.test(file.name),
    summaryFiles = new Map(selectedFiles.filter(({ name }) => /^zusammenfassung\.txt$/i.test(name))
      .map((file) => [parentPath(file), file]));
  files.sort((a, b) => parentPath(a).localeCompare(parentPath(b), "de", { numeric: true }) ||
    Number(firstPart(b)) - Number(firstPart(a)) ||
    a.name.localeCompare(b.name, "de", { numeric: true }));
  try {
    for (const [index, file] of files.entries()) {
      const parent = parentPath(file), checked = checkedFolders.get(parent),
        [, part, total] = file.name.match(/^(\d+)-von-(\d+)\.zip$/i),
        parts = checked?.book.usbPackage.parts,
        expected = parts?.length === Number(total) ? parts[Number(part) - 1] : null,
        label = relativePath(file).split("/").slice(-2).join("/"),
        report = (message) => reportPart(index + 1, message);
      if (expected?.every((path) => checked.keys.has(localBookFileKey(checked.book, path)))) {
        partComplete(index + 1);
        continue;
      }
      report(label + " wird gelesen …");
      try {
        const { book, entries } = await readUsbBookPackage(file, library, readUsbBookBytes);
        if (checked && checked.book.id !== book.id)
          throw new Error("Dieser ZIP-Teil gehört zu einem anderen Hörbuch.");
        const summaryFile = firstPart(file) && summaryFiles.get(parent);
        if (summaryFile) {
          try {
            const text = await readPlainTextFile(summaryFile, 64 * 1024, readUsbBookBytes);
            book.summary = { text, revision: await archiveImportHash(text) };
          } catch (error) {
            failures.push(book.title + " · Zusammenfassung: " + error.message);
          }
        }
        const keys = await saveUsbBook(book, entries, report, imported, library, checked);
        if (summaryFile && book.summary?.revision) summaries.set(book.id, book.title);
        if (book.usbPackage && (firstPart(file) || checked))
          checkedFolders.set(parent, { book, keys });
      } catch (error) {
        if (error.name === "QuotaExceededError") throw error;
        failures.push(label + " · " + (error.name === "NotReadableError"
          ? "Das ZIP konnte nicht gelesen werden. Kopiere den Buchordner in der Dateien-App auf dieses Gerät und wähle ihn dort."
          : error.message));
        if (error.name === "TimeoutError") break;
      }
      partComplete(index + 1);
    }
  } catch (error) {
    failures.push(error.name === "QuotaExceededError" ? "Der Speicher auf diesem Gerät ist voll." : error.message);
  }
  return { imported, summaries, failures };
}
let localBookStatusRevision = 0;
function updateLocalBookStatus(message = "", kind = "") {
  const revision = ++localBookStatusRevision,
    books = (bookLibrary ||= savedBookLibrary()).books || [],
    cache = localBookInfo(), status = $("localBookStatus"), list = $("localBookList");
  status.replaceChildren();
  list.replaceChildren();
  $("localBookFolderImport").disabled = localBookWriteBusy;
  updateBookHistory();
  if (message || !books.length) {
    const line = document.createElement("p");
    line.className = "status " + (message ? kind : "warning");
    line.textContent = message || "Noch kein Hörbuch auf diesem Gerät.";
    status.append(line);
  }
  for (const item of books) {
    const info = cache[item.id], title = item.title || item.name || "Hörbuch",
      row = document.createElement("div"), line = document.createElement("p"),
      remove = document.createElement("button");
    row.className = "admin-book-row";
    line.className = "status";
    line.textContent = title + " · " + (localBookWriteBusy && info
      ? localBookSummary(info.done, info.total, info.size)
      : "Lokaler Speicher wird geprüft …");
    remove.type = "button";
    remove.className = "admin-book-delete danger";
    remove.setAttribute("aria-label", title + " vom Gerät löschen");
    remove.title = title + " vom Gerät löschen";
    remove.innerHTML = '<svg class="pictogram" aria-hidden="true" focusable="false"><use href="#icon-trash"></use></svg>';
    remove.disabled = localBookWriteBusy;
    remove.onclick = () => confirmLocalBookDeletion(item, title);
    row.append(line, remove);
    list.append(row);
    if (localBookWriteBusy) continue;
    localBookKeys(item).then((keys) => {
      if (revision !== localBookStatusRevision) return;
      const { done, total, missing } = localBookContents(item, keys);
      line.textContent = title + " · " + localBookSummary(done, total, info?.size) + missing;
      line.classList.add(total && done === total ? "success" : "warning");
    }).catch(() => {
      if (revision !== localBookStatusRevision) return;
      line.textContent = title + " · Lokaler Hörbuchspeicher konnte nicht geprüft werden.";
      line.classList.add("warning");
    });
  }
}
function localBookSummary(done, total, size) {
  if (total && done === total) return "Vollständig lokal gespeichert" + (size ? " · " + formatBytes(size) : "");
  return total ? done + " von " + total + " Dateien gespeichert" : "Noch keine Dateien gespeichert";
}
async function localBookFileUrl(book, path) {
  const cached = await localBookFile(book, path).catch(() => {
    throw new Error("Der lokale Hörbuchspeicher kann gerade nicht gelesen werden.");
  });
  if (cached?.blob?.size) return URL.createObjectURL(cached.blob);
  throw new Error("Diese Datei fehlt. Importiere die fehlenden Teile vom Stick.");
}
function confirmLocalBookDeletion(book, title) {
  if (localBookWriteBusy) return;
  return confirmDeletion("«" + title + "» von diesem Gerät löschen?",
    "Die lokale Kopie wird entfernt. Die Hörposition bleibt gespeichert.")
    .then((confirmed) => confirmed && removeLocalBook(book, title));
}
async function removeLocalBook(book, title) {
  if (localBookWriteBusy) return;
  localBookWriteBusy = true;
  updateLocalBookStatus("«" + title + "» wird gelöscht …");
  let message = "«" + title + "» wurde von diesem Gerät gelöscht.", kind = "success";
  try {
    await deleteLocalBookFiles(book);
    const info = localBookInfo();
    delete info[book.id];
    saveLocalBookInfo(info);
    const usbBooks = readJSON(usbBookLibraryStorage, {});
    if (Object.hasOwn(usbBooks, book.id)) {
      delete usbBooks[book.id];
      localStorage.setItem(usbBookLibraryStorage, JSON.stringify(usbBooks));
    }
    bookLibrary = savedBookLibrary();
    renderBookLibrary();
  } catch (error) {
    message = "«" + title + "» konnte nicht gelöscht werden. " + error.message;
    kind = "error";
  } finally {
    localBookWriteBusy = false;
    updateLocalBookStatus(message, kind);
  }
}
function renderBookLibrary() {
  bookLibrary = bookLibrary || savedBookLibrary();
  const rows = $("bookLibraryCards");
  rows.replaceChildren();
  if (!bookLibrary.books?.length) {
    const empty = document.createElement("p");
    empty.className = "status warning";
    empty.textContent =
      "Noch keine Hörbücher gespeichert. Wähle in der Verwaltung «Vom Stick importieren».";
    rows.append(empty);
    return;
  }
  for (const [index, book] of bookLibrary.books.entries()) {
    const row = document.createElement("button");
    row.type = "button";
    row.className = "archive-entry-title";
    row.textContent = book.title || book.name || "Hörbuch " + (index + 1);
    row.onclick = () => openBookById(book.id).catch(showBookError);
    rows.append(row);
  }
}
function bookProgressKey(book) {
  return "sehen-book-position-" + book.id;
}
function updateReadingSpeedControl() {
  const button = $("readingSpeed"), text = speedLabel(readingPlaybackSpeed());
  button.textContent = text;
  button.setAttribute("aria-label", "Vorlesegeschwindigkeit " + text);
}
function bookSpeedKey(book) {
  return "sehen-book-speed-" + book.id;
}
function bookPlaybackSpeed(book = currentBook) {
  return book ? storedPlaybackSpeed(bookSpeedKey(book)) : 1;
}
function applyBookPlaybackSpeed(media, book) {
  setMediaPlaybackSpeed(media, bookPlaybackSpeed(book));
}
function updateBookSpeedControl() {
  const button = $("bookSpeed"), text = speedLabel(bookPlaybackSpeed());
  button.textContent = text;
  button.setAttribute("aria-label", "Wiedergabegeschwindigkeit " + text);
  button.disabled = !currentBook || Boolean(bookNavigation);
}
function bookSummaryPositionKey(bookId) {
  return "sehen-book-summary-position-" + bookId;
}
function openBookSummary() {
  const book = currentBook, summary = book?.summary;
  if (!summary?.text || bookNavigation) return;
  bookMedia().pause();
  saveBookPosition(true);
  stopSpeech();
  const position = readJSON(bookSummaryPositionKey(book.id), null),
    saved = position?.revision === summary.revision ? position : null;
  const reading = {
    bookId: book.id, reprocessedAt: summary.revision, position: saved, spokenIndex: saved?.spokenIndex,
  };
  renderPlainReading("Zusammenfassung · " + book.title, summary.text);
  showReadingResult({ text: summary.text, diagnostics: "Hörbuch-Zusammenfassung", bookSummary: reading });
  $("dailyOutput").focus({ preventScroll: true });
}
function bookHistoryKey(book) {
  return "sehen-book-history-" + book.id;
}
function sameBookPosition(first, second) {
  return first?.chapter === second.chapter && first.file === second.file &&
    Math.floor(first.time) === Math.floor(second.time);
}
function validBookPosition(book, position) {
  if (!position || !Number.isInteger(position.chapter) || !Number.isInteger(position.file) ||
      !Number.isFinite(position.time) || position.time < 0) return false;
  const path = chapterFiles(book.chapters?.[position.chapter])[position.file];
  return Boolean(path && (!position.path || position.path === path));
}
function priorBookPositions(book, progress) {
  const history = readJSON(bookHistoryKey(book), progress.history);
  return (Array.isArray(history) ? history : [])
    .filter((position) => validBookPosition(book, position)).slice(0, 3);
}
function rememberBookPosition(book, position, prior) {
  if (!validBookPosition(book, position)) return prior;
  const { chapter, file, time } = position;
  return [{
    chapter, file, time,
    path: chapterFiles(book.chapters[chapter])[file],
    updatedAt: new Date().toISOString(),
  }, ...prior.filter((entry) => !sameBookPosition(entry, position))].slice(0, 3);
}
function saveBookPosition(force = false, jumpedFrom = null) {
  const audio = bookMedia();
  if (!currentBook || !bookMediaReady || bookNavigation || !Number.isFinite(audio.currentTime))
    return;
  const now = Date.now();
  if (!force && now - lastBookPositionSave < 5000) return;
  lastBookPositionSave = now;
  const key = bookProgressKey(currentBook), progress = readJSON(key, {}),
    position = { chapter: currentChapterIndex, file: currentBookFileIndex, time: audio.currentTime };
  if ((jumpedFrom && !sameBookPosition(jumpedFrom, position)) || Array.isArray(progress.history)) {
    const prior = priorBookPositions(currentBook, progress),
      history = jumpedFrom && !sameBookPosition(jumpedFrom, position)
        ? rememberBookPosition(currentBook, jumpedFrom, prior) : prior;
    localStorage.setItem(bookHistoryKey(currentBook), JSON.stringify(history));
  }
  localStorage.setItem(key, JSON.stringify({ ...position, updatedAt: new Date(now).toISOString() }));
}
function bookPositionDescription(book, position) {
  const chapter = book.chapters[position.chapter],
    title = chapter.title || "Kapitel " + (position.chapter + 1),
    seconds = Math.floor(position.time),
    time = [Math.floor(seconds / 3600), Math.floor(seconds / 60) % 60, seconds % 60]
      .map((part) => String(part).padStart(2, "0")).join(":"),
    part = chapterFiles(chapter).length > 1 ? " · Teil " + (position.file + 1) : "";
  return title + part + " · " + time;
}
function updateBookHistory() {
  const select = $("bookHistorySelect"), list = $("bookHistoryEntries"),
    books = (bookLibrary?.books || []).filter((book) =>
      priorBookPositions(book, readJSON(bookProgressKey(book), {})).length),
    selected = books.find((book) => book.id === select.value) ||
      books.find((book) => book.id === lastOpenedBookId()) || books[0];
  $("bookHistory").classList.toggle("hidden", !selected);
  select.hidden = $("bookHistoryLabel").hidden = books.length <= 1;
  select.replaceChildren(...books.map((book) => new Option(book.title || book.id, book.id)));
  list.replaceChildren();
  if (!selected) return;
  $("bookHistoryTitle").textContent = books.length === 1
    ? "Frühere Hörpositionen · " + (selected.title || selected.id)
    : "Frühere Hörpositionen";
  select.value = selected.id;
  const progress = readJSON(bookProgressKey(selected), {});
  for (const position of priorBookPositions(selected, progress)) {
    const button = document.createElement("button"),
      date = new Date(position.updatedAt),
      timestamp = Number.isNaN(date.getTime()) ? "" :
        " · " + date.toLocaleString("de-CH", { dateStyle: "short", timeStyle: "short" });
    button.type = "button";
    button.textContent = bookPositionDescription(selected, position) + timestamp;
    button.onclick = () => restoreBookPosition(selected, position);
    list.append(button);
  }
}
function restoreBookPosition(book, position) {
  const key = bookProgressKey(book), status = $("bookHistoryStatus");
  if (!validBookPosition(book, position) || bookNavigation) return;
  try {
    if (currentBook?.id === book.id) {
      saveBookPosition(true);
      clearBookAudio();
    }
    const progress = readJSON(key, {}),
      prior = priorBookPositions(book, progress).filter((entry) => !sameBookPosition(entry, position)),
      history = sameBookPosition(progress, position) ? prior : rememberBookPosition(book, progress, prior);
    localStorage.setItem(bookHistoryKey(book), JSON.stringify(history));
    localStorage.setItem(key, JSON.stringify({
      chapter: position.chapter, file: position.file, time: position.time, updatedAt: new Date().toISOString(),
    }));
    updateBookHistory();
    status.hidden = false;
    setStatus(status.id, "Hörposition gespeichert · " + (book.title || book.id) + " · " +
      bookPositionDescription(book, position), "success");
  } catch (error) {
    status.hidden = false;
    setStatus(status.id, "Hörposition konnte nicht wiederhergestellt werden. " + error.message, "error");
  }
}
function currentChapter() {
  return currentBook?.chapters?.[currentChapterIndex] || null;
}
function bookChapterTitle(index) {
  const chapter = currentBook?.chapters?.[index];
  return chapter ? chapter.title || "Kapitel " + (index + 1) : "";
}
function renderBookChapter(id, index, action) {
  const button = $(id), title = bookChapterTitle(index);
  button.textContent = title;
  button.toggleAttribute("data-empty", !title);
  button.disabled = Boolean(bookNavigation) || !title;
  button.title = title;
  button.setAttribute("aria-label", title ? action + " – " + title : action);
}
function renderBook() {
  $("bookTitle").textContent = currentBook?.title || "Kein Hörbuch ausgewählt";
  $("bookAuthor").textContent = currentBook?.author || "";
  const busy = Boolean(bookNavigation);
  renderBookChapter("bookPrevious", currentChapterIndex - 1, "Voriges Kapitel");
  renderBookChapter("bookRestart", currentChapterIndex, "Aktuelles Kapitel von vorn");
  renderBookChapter("bookNext", currentChapterIndex + 1, "Nächstes Kapitel");
  $("bookBack30").disabled = busy || !bookMediaReady;
  $("bookSearch").disabled = busy || !currentChapter();
  $("bookLibrary").disabled = busy;
  $("bookSummary").classList.toggle("hidden", !currentBook?.summary?.text);
  $("bookSummary").disabled = busy;
  updateBookSpeedControl();
  updateBookChapterSearchControls();
  for (const row of $("bookChapterResults").querySelectorAll("button"))
    row.setAttribute("aria-current", String(Number(row.dataset.chapter) === currentChapterIndex));
  updateBookPlayControl();
}
function updateBookChapterSearchControls() {
  const searching = !$("bookChapterSearch").classList.contains("hidden");
  const hasLibrary = (bookLibrary?.books?.length ?? 0) > 1;
  $("dailyBookWorkspace").classList.toggle("has-book-library", hasLibrary);
  $("bookPlay").classList.toggle("hidden", searching);
  $("bookBack30").classList.toggle("hidden", searching);
  $("bookSearch").classList.toggle("hidden", searching);
  $("bookLibrary").classList.toggle("hidden", searching || !hasLibrary);
  $("bookClose").classList.toggle("hidden", searching);
  $("bookSearchClose").classList.toggle("hidden", !searching);
}
function showBookChapterSearch(show) {
  $("bookChapterSearch").classList.toggle("hidden", !show);
  $("bookPlayer").classList.toggle("hidden", show);
  updateBookChapterSearchControls();
}
function renderBookChapterResults() {
  const query = $("bookChapterQuery").value.trim().toLocaleLowerCase("de-CH"),
    number = /^\d+$/.test(query) ? Number(query) : null,
    results = $("bookChapterResults"),
    rows = document.createDocumentFragment();
  for (const [index] of (currentBook?.chapters || []).entries()) {
    const title = bookChapterTitle(index);
    if (number === null
      ? !title.toLocaleLowerCase("de-CH").includes(query)
      : number !== index + 1 && !title.match(/\d+/g)?.some((part) => Number(part) === number))
      continue;
    const row = document.createElement("button");
    row.type = "button";
    row.textContent = title;
    row.dataset.chapter = String(index);
    row.setAttribute("aria-current", String(index === currentChapterIndex));
    row.onclick = () => {
      if (bookNavigation) return;
      showBookChapterSearch(false);
      $("bookSearch").focus({ preventScroll: true });
      announceBook("chapter");
      jumpToBookChapter(index);
    };
    rows.append(row);
  }
  if (!rows.childElementCount) {
    const empty = document.createElement("p");
    empty.className = "status";
    empty.setAttribute("role", "status");
    empty.textContent = "Kein Kapitel gefunden.";
    rows.append(empty);
  }
  results.replaceChildren(rows);
  results.scrollTop = 0;
}
function bookMedia() {
  const source = currentBook?.chapters?.[0];
  return $(source && isBookVideoPath(chapterFiles(source)[0]) ? "bookVideo" : "bookAudio");
}
function updateBookPlayControl() {
  const audio = bookMedia(),
    playing = bookMediaReady && !audio.paused && !audio.ended;
  $("bookVideoSurface").classList.toggle("hidden", audio.id !== "bookVideo" || !playing);
  $("bookPlay").disabled = Boolean(bookNavigation) || !bookMediaReady;
  setPictogram("bookPlay", playing ? "pause" : "play", playing ? "Pausieren" : "Abspielen");
}
function clearBookAudio() {
  const audio = bookMedia();
  bookMediaReady = false;
  audio.pause();
  $("bookVideoSurface").classList.add("hidden");
  audio.removeAttribute("src");
  audio.load();
  if (bookAudioObjectUrl) URL.revokeObjectURL(bookAudioObjectUrl);
  bookAudioObjectUrl = "";
}
function loadBookMetadata(audio, url, signal) {
  return new Promise((resolve, reject) => {
    const finish = (error) => {
      clearTimeout(timeout);
      audio.removeEventListener("loadedmetadata", loaded);
      audio.removeEventListener("error", failed);
      signal.removeEventListener("abort", aborted);
      if (error) reject(error);
      else resolve();
    };
    const loaded = () => finish(),
      failed = () => finish(new Error("Audiodatei konnte nicht geöffnet werden.")),
      aborted = () => finish(new DOMException("Abgebrochen", "AbortError")),
      timeout = setTimeout(() => finish(new Error("Zeitlimit beim Laden der Audiodatei.")), 20000);
    if (signal.aborted) return aborted();
    audio.addEventListener("loadedmetadata", loaded);
    audio.addEventListener("error", failed);
    signal.addEventListener("abort", aborted, { once: true });
    audio.src = url;
    audio.load();
  });
}
function previousBookFile(book, chapterIndex, fileIndex) {
  if (fileIndex > 0) return { chapterIndex, fileIndex: fileIndex - 1 };
  for (let index = chapterIndex - 1; index >= 0; index--) {
    const count = chapterFiles(book.chapters[index]).length;
    if (count) return { chapterIndex: index, fileIndex: count - 1 };
  }
  return null;
}
async function bookRewindTarget(book, before, seconds, signal) {
  let remaining = seconds - before.time,
    position = previousBookFile(book, before.chapterIndex, before.fileIndex);
  if (remaining <= 0 || !position)
    return { ...before, time: Math.max(0, -remaining) };
  while (position && !signal.aborted) {
    const path = chapterFiles(book.chapters[position.chapterIndex])[position.fileIndex],
      url = await localBookFileUrl(book, path),
      probe = isBookVideoPath(path) ? document.createElement("video") : new Audio();
    probe.preload = "metadata";
    let useMedia = false;
    try {
      await loadBookMetadata(probe, url, signal);
      const duration = probe.duration,
        previous = previousBookFile(book, position.chapterIndex, position.fileIndex);
      if (!Number.isFinite(duration))
        throw new Error("Die Dauer der bisherigen Audiodatei ist unbekannt.");
      if (remaining <= duration || !previous) {
        useMedia = true;
        return { ...position, time: Math.max(0, duration - remaining), url };
      }
      remaining -= duration;
      position = previous;
    } finally {
      probe.removeAttribute("src");
      probe.load();
      if (!useMedia) URL.revokeObjectURL(url);
    }
  }
}
function jumpToBookChapter(chapterIndex) {
  return loadBookSegment({ chapterIndex, fileIndex: 0 }, { rememberJump: true });
}
async function loadBookSegment(target, { autoplay, rewind = 0, rememberJump = false, opening = false } = {}) {
  if (!currentBook || bookNavigation) return;
  const audio = bookMedia(), book = currentBook,
    before = {
      chapterIndex: currentChapterIndex, fileIndex: currentBookFileIndex,
      time: audio.currentTime, src: audio.getAttribute("src"), playing: !audio.paused && !audio.ended,
    }, jumpedFrom = rememberJump && bookMediaReady
      ? { chapter: before.chapterIndex, file: before.fileIndex, time: before.time } : null;
  saveBookPosition(true);
  const run = new AbortController(), { signal } = run;
  bookNavigation = run;
  let candidate, changedSource = false, committed = false;
  try {
    if (rewind && (before.time >= rewind ||
        !previousBookFile(book, before.chapterIndex, before.fileIndex))) {
      audio.currentTime = Math.max(0, before.time - rewind);
      committed = true;
      return;
    }
    audio.pause();
    renderBook();
    setStatus("bookStatus", rewind ? "Die frühere Hörposition wird geladen …" : "Kapitel wird geladen …");
    if (opening) {
      await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      if (signal.aborted) return;
    }
    if (rewind) target = await bookRewindTarget(book, before, rewind, signal);
    candidate = target?.url;
    if (signal.aborted) return;
    const { chapterIndex, fileIndex, time = 0 } = target,
      file = chapterFiles(book.chapters[chapterIndex])[fileIndex];
    if (!file) throw new Error("Für dieses Kapitel fehlt eine Audiodatei.");
    candidate ||= await localBookFileUrl(book, file);
    if (signal.aborted) return;
    changedSource = true;
    applyBookPlaybackSpeed(audio, book);
    await loadBookMetadata(audio, candidate, signal);
    if (signal.aborted) return;
    applyBookPlaybackSpeed(audio, book);
    audio.currentTime = Number.isFinite(audio.duration)
      ? Math.max(0, Math.min(time, audio.duration)) : Math.max(0, time);
    currentChapterIndex = chapterIndex;
    currentBookFileIndex = fileIndex;
    if (bookAudioObjectUrl) URL.revokeObjectURL(bookAudioObjectUrl);
    bookAudioObjectUrl = candidate;
    candidate = null;
    bookMediaReady = committed = true;
    setStatus("bookStatus", "Bereit.", "success");
    if (autoplay ?? before.playing) {
      const source = audio.src;
      audio.play().catch((error) => {
        if (!signal.aborted && currentBook === book && audio.src === source && !bookNavigation)
          setStatus("bookStatus", "Zum Weiterhören auf Abspielen tippen. " + error.message, "warning");
      });
    }
  } catch (error) {
    if (signal.aborted) return;
    if (changedSource) {
      try {
        if (!before.src) clearBookAudio();
        else {
          await loadBookMetadata(audio, before.src, signal);
          applyBookPlaybackSpeed(audio, book);
          audio.currentTime = before.time;
        }
      } catch {
        if (!signal.aborted) clearBookAudio();
      }
    }
    if (signal.aborted) return;
    setStatus("bookStatus", (rewind ? "Zurückspringen nicht möglich. " : "") + error.message, "error");
    if (before.playing && bookMediaReady) audio.play().catch(() => {});
  } finally {
    if (candidate) URL.revokeObjectURL(candidate);
    if (bookNavigation === run) {
      bookNavigation = null;
      renderBook();
      if (committed) saveBookPosition(true, jumpedFrom);
    }
  }
}
async function openBookById(id) {
  if (currentBook) saveBookPosition(true);
  bookNavigation?.abort();
  bookNavigation = null;
  clearBookAudio();
  bookLibrary = bookLibrary || savedBookLibrary();
  currentBook = bookLibrary.books?.find((book) => book.id === id) || null;
  if (!currentBook?.chapters?.length)
    throw new Error("Für dieses Hörbuch sind keine Kapitel verfügbar.");
  applyBookPlaybackSpeed(bookMedia(), currentBook);
  localStorage.setItem(activeBookStorage, currentBook.id);
  localStorage.setItem("sehen-active-book", currentBook.id);
  const progress = readJSON(bookProgressKey(currentBook), {});
  currentChapterIndex = Math.max(
    0,
    Math.min(Number(progress.chapter) || 0, currentBook.chapters.length - 1),
  );
  currentBookFileIndex = Math.max(
    0,
    Math.min(
      Number(progress.file) || 0,
      chapterFiles(currentChapter()).length - 1,
    ),
  );
  const book = currentBook, cover = $("bookCover");
  if (bookCoverObjectUrl) URL.revokeObjectURL(bookCoverObjectUrl);
  bookCoverObjectUrl = "";
  cover.removeAttribute("src");
  $("bookChapterResults").replaceChildren();
  showBookChapterSearch(false);
  renderBook();
  setDailyMode("book");
  if (book.cover)
    localBookFileUrl(book, book.cover)
      .then((url) => {
        if (currentBook !== book) {
          URL.revokeObjectURL(url);
          return;
        }
        if (bookCoverObjectUrl) URL.revokeObjectURL(bookCoverObjectUrl);
        bookCoverObjectUrl = url;
        cover.src = url;
      })
      .catch(() => {});
  await loadBookSegment({
    chapterIndex: currentChapterIndex, fileIndex: currentBookFileIndex, time: Number(progress.time) || 0,
  }, { autoplay: false, opening: true });
}
function lastAvailableBook() {
  const selectedId = lastOpenedBookId();
  return bookLibrary?.books?.find((book) => book.id === selectedId && book.chapters?.length);
}
function showBookLibrary() {
  renderBookLibrary();
  const back = $("bookLibraryBack");
  back.title = lastAvailableBook() ? "Zurück zum Hörbuch" : "Zur Startseite";
  back.setAttribute("aria-label", back.title);
  setDailyMode("books");
  $("bookLibraryCards").parentElement.scrollTop = 0;
}
function showBookError(error) {
  showBookLibrary();
  const message = document.createElement("p");
  message.className = "status error";
  message.setAttribute("role", "alert");
  message.textContent = error.message;
  $("bookLibraryCards").prepend(message);
}
async function openActiveBook() {
  bookLibrary = bookLibrary || savedBookLibrary();
  const books = bookLibrary.books || [],
    selected = lastAvailableBook();
  if (selected || books.length === 1)
    return openBookById((selected || books[0]).id);
  showBookLibrary();
}
function showHome() {
  setDailyMode("home");
  setStatus("dailyStatus", "Was möchtest du tun?");
}
function closeDailyRead() {
  interfaceAnnouncement?.pause();
  stopSpeech();
  stopCamera();
  showHome();
}
$("dailyRead").onclick = () => {
  announceInterface("open-reading");
  return startScan();
};
$("dailyArchive").onclick = () => {
  announceInterface("open-list");
  archiveManaged = false;
  archiveSelectedId = null;
  archiveReadingScroll = 0;
  openArchiveList();
};
$("manageArchive").onclick = () => {
  archiveManaged = true;
  archiveSelectedId = null;
  archiveReadingScroll = 0;
  openArchiveList();
};
$("archiveImportFiles").onchange = selectArchiveImportPhotos;
$("archiveImportStart").onclick = importArchivePhotos;
$("archiveTextFile").onchange = selectArchiveTextFile;
$("archiveTextForm").onsubmit = saveArchiveText;
$("archiveZipFile").onchange = importArchiveZip;
$("archiveZipFolderPick").hidden = !("webkitdirectory" in $("archiveZipFolder"));
$("archiveZipFolderPick").onclick = () => $("archiveZipFolder").click();
$("archiveZipFolder").onchange = importArchiveZip;
$("archiveClose").onclick = () => {
  // The photo view is a step below the list: the arrow leads back to the list.
  if (archivePhotoView) openArchiveList();
  else if (archiveManaged) setDailyMode("admin");
  else closeDailyRead();
};
$("archiveSaveZip").onclick = () => {
  showArchiveStatus("Download angefordert. Wenn keine Datei erscheint, prüfe die Download-Funktion des Browsers oder nutze «ZIP teilen», falls verfügbar.");
};
$("archiveKeepDays").oninput = () => showArchiveKeepStatus("");
$("saveArchiveKeepDays").onclick = saveArchiveKeepDays;
purgeExpiredScans().catch((error) => log("Scan-Archiv: " + error.message));
$("dailyResultClose").onclick = () => {
  if (activeBookSummary) {
    stopSpeech();
    setDailyMode("book");
    $("bookSummary").focus({ preventScroll: true });
  } else if (resultFromArchive) {
    resultFromArchive = false;
    openArchiveList();
  } else closeDailyRead();
};
$("dailyMagnifier").onclick = () => {
  announceInterface("open-magnifier");
  return startMagnifier();
};
$("dailyAgain").onclick = () => {
  if (!speechActive) {
    const sentences = $("dailyOutput").querySelectorAll(".speech-sentence");
    return speak(sentences[(activeArchivedScan || activeBookSummary)?.spokenIndex]);
  }
  if (speechPaused) resumeSpeech();
  else pauseSpeech();
};
$("dailyTextLarger").onclick = () => changeReadingTextSize(1);
$("dailyTextSmaller").onclick = () => changeReadingTextSize(-1);
$("dailyOutput").addEventListener("click", (event) => {
  const sentence = event.target.closest(".speech-sentence");
  if (sentence && !window.getSelection()?.toString()) speak(sentence);
});
$("dailyOutput").addEventListener("scroll", scheduleReadingPositionSave, { passive: true });
$("adminLogSection").addEventListener("toggle", (event) => {
  if (event.currentTarget.open) $("adminLog").textContent = diagnosticLogText() || "Noch keine Meldungen.";
});
$("adminLogCopy").onclick = async () => {
  const status = $("adminLogStatus");
  status.hidden = false;
  try {
    await navigator.clipboard.writeText(diagnosticLogText());
    status.textContent = "Protokoll kopiert.";
    status.className = "status success";
  } catch {
    status.textContent = "Kopieren nicht möglich. Markiere den Text und kopiere ihn von Hand.";
    status.className = "status warning";
  }
};
$("dailyBook").onclick = () => {
  announceInterface("open-book");
  return openActiveBook().catch(showBookError);
};
function fitHomeTextLabels() {
  const home = $("dailyHome");
  if (!home.clientWidth || !home.clientHeight) return;
  const tiles = Array.from(home.querySelectorAll(".home-tile"), (tile) => {
    const bounds = tile.getBoundingClientRect();
    return {
      label: tile.querySelector(".home-tile-text"),
      maxWidth: Math.min(bounds.width * 0.9, tile.clientWidth),
      maxHeight: Math.min(bounds.height * 0.9, tile.clientHeight),
    };
  });
  let smallest = 1, largest = Math.max(1, Math.floor(Math.min(...tiles.map(({ maxHeight }) => maxHeight))));
  while (smallest < largest) {
    const size = Math.ceil((smallest + largest) / 2);
    home.style.setProperty("--home-text-size", size + "px");
    const fits = tiles.every(({ label, maxWidth, maxHeight }) => {
      const measured = label.getBoundingClientRect();
      return measured.width <= maxWidth && measured.height <= maxHeight;
    });
    if (fits) smallest = size;
    else largest = size - 1;
  }
  home.style.setProperty("--home-text-size", smallest + "px");
}
new ResizeObserver(fitHomeTextLabels).observe($("dailyHome"));
updateBookSpeedControl();
updateReadingSpeedControl();
function openAdministration() {
  if (!localBookWriteBusy) bookLibrary = savedBookLibrary();
  for (const section of $("dailyAdminWorkspace").querySelectorAll(".admin-grid > details"))
    section.open = false;
  setDailyMode("admin");
  $("archiveKeepDays").value = archiveKeepDays();
  // The log is filled when it is opened, so it must not stay open with old text.
  $("adminLogSection").open = false;
  document.querySelector('input[name="pageAlignmentMode"][value="' + pageAlignmentMode() + '"]').checked = true;
  $("interfaceAnnouncementsEnabled").checked = interfaceAnnouncementsEnabled();
  showArchiveKeepStatus("");
  $("bookHistoryStatus").hidden = true;
  updateAdminSettingsStatus();
  updateLocalBookStatus();
}
for (const choice of document.querySelectorAll('input[name="pageAlignmentMode"]'))
  choice.onchange = ({ currentTarget }) => {
    if (currentTarget.checked) localStorage.setItem(pageAlignmentStorage, currentTarget.value);
  };
$("interfaceAnnouncementsEnabled").onchange = ({ currentTarget }) => {
  localStorage.setItem(interfaceAnnouncementsStorage, currentTarget.checked ? "on" : "off");
  if (!currentTarget.checked) interfaceAnnouncement?.pause();
};
$("adminReleaseInfo").closest("details").addEventListener("toggle", (event) => {
  if (event.currentTarget.open) showReleaseInfo();
});
$("openAdmin").onclick = openAdministration;
function clearStoredAppData() {
  for (const storage of [localStorage, sessionStorage])
    for (const key of Object.keys(storage))
      if (key.startsWith("sehen-")) storage.removeItem(key);
}
$("adminResetOpen").onclick = async () => {
  const status = $("adminResetStatus"), open = $("adminResetOpen");
  status.hidden = true;
  if (!await confirmDeletion(
    "Alle lokalen Daten löschen?",
    "Sehen löscht das Lesearchiv mit Fotos, Text und Audio, lokal gespeicherte Hörbücher samt Hörpositionen, Einstellungen und gespeicherte Zugangsdaten in diesem Browser. Das Löschen lässt sich nicht rückgängig machen.",
  )) return;
  status.hidden = false;
  if (archiveImportRun || localBookWriteBusy || archiveCatchUp || archiveReprocessing || scanSession || backgroundScan || $("adminSettingsImport").disabled)
    return setStatus(status.id, "Warte, bis der laufende Vorgang abgeschlossen ist, und versuche es erneut.", "warning");

  open.disabled = true;
  setStatus(status.id, "Lokale Daten werden gelöscht …");
  try {
    stopSpeech();
    clearBookAudio();
    const archive = await scanArchiveDb(), books = await openLocalBookDatabase();

    // IndexedDB cannot combine two databases in one transaction.
    const clearStores = async (database, stores) => {
      const tx = database.transaction(stores, "readwrite");
      for (const store of stores) tx.objectStore(store).clear();
      await transactionFinished(tx);
    };
    const results = await Promise.allSettled([
      clearStores(archive, ["documents", "audio"]), clearStores(books, ["files"]),
    ]);
    if (results.some((result) => result.status === "rejected")) {
      const cleared = ["Lesearchiv", "Hörbuchdateien"].filter((_, i) => results[i].status === "fulfilled");
      throw new Error((cleared.length ? "Bereits gelöscht: " + cleared.join(", ") + ". " : "") +
        "Einstellungen bleiben erhalten. Bitte erneut versuchen.");
    }
    clearStoredAppData();
    location.reload();
  } catch (error) {
    setStatus(status.id, "Zurücksetzen fehlgeschlagen. " + error.message, "error");
    open.disabled = false;
  }
};
document.addEventListener("click", (event) => {
  const menu = $("homeAdmin");
  if (menu.open && !menu.contains(event.target)) menu.open = false;
}, true);
document.addEventListener("keydown", (event) => {
  if (event.key === "Escape") $("homeAdmin").open = false;
});
function showReadingFallbacks() {
  const selected = readingFallbacks(), list = $("adminVoiceFallbacks"),
    options = Array.from($("adminSpeechVoice").options);
  list.replaceChildren(...Array.from({ length: maxSpeechFallbacks }, (_, index) => {
    const label = document.createElement("label"), select = document.createElement("select");
    label.textContent = "Ausweichstimme " + (index + 1);
    select.append(new Option("Keine", ""));
    for (const option of options) select.append(new Option(option.textContent, option.value));
    select.value = selected[index] || "";
    label.append(select);
    return label;
  }));
}
function updateAdminSettingsStatus(message = "", kind = "") {
  const status = $("adminSettingsStatus");
  const keysReady = sehenAccess() || (localStorage.getItem(azureKeyStorage) && localStorage.getItem(speechKeyStorage));
  $("adminCloudUsage").hidden = !sehenAccess();
  $("adminGoogleVoices").hidden = $("adminGoogleVoices").disabled = !googleSpeechAvailable();
  $("adminVoiceFallbackSection").hidden = !googleSpeechAvailable();
  status.hidden = !message && Boolean(keysReady);
  if (!status.hidden)
    setStatus(status.id, message || "Importiere die Sehen-Einstellungsdatei.", kind || "warning");
}
$("adminCloudUsage").onclick = async () => {
  const button = $("adminCloudUsage"), output = $("adminCloudUsageStatus");
  button.disabled = true;
  output.hidden = false;
  setStatus(output.id, "Sehen-Verbrauch wird geladen …");
  try {
    const response = await sehenRequest("sehen-voices"), data = await response.json().catch(() => null);
    if (!response.ok || !data?.budgets) throw new Error(data?.message || "Der Verbrauch konnte nicht geladen werden.");
    const labels = {
      "azure-speech": "Azure Speech", "google-chirp3": "Google Chirp 3 HD",
      "google-neural2": "Google Neural2", "google-standard": "Google Standard/WaveNet",
      "azure-pages": "Azure Dokumenterkennung",
    };
    const format = (number) => number.toLocaleString("de-CH"),
      note = document.createElement("p"), rows = [];
    note.textContent = "Monatszähler von Sehen inklusive Reserven. Die Prozentzahl bezieht sich auf das Sehen-Limit.";
    if (lastSpeechFallback?.preferred === readingVoice()) {
      const fallback = document.createElement("p"),
        voices = Array.from($("adminSpeechVoice").options),
        labelFor = (id) => voices.find((option) => option.value === id)?.textContent || id;
      fallback.textContent = "Letztes Ausweichen · " + labelFor(lastSpeechFallback.preferred) + " → " +
        labelFor(lastSpeechFallback.actual) + " · " + new Date(lastSpeechFallback.time).toLocaleString("de-CH");
      rows.push(fallback);
    }
    for (const [category, budget] of Object.entries(data.budgets)) {
      const line = document.createElement("p"), title = document.createElement("strong"),
        unit = category === "azure-pages" ? " Seiten" : " Zeichen",
        remaining = Math.max(0, budget.limit - budget.used),
        percent = budget.limit ? " (" + format(Math.round(100 * budget.used / budget.limit)) + " %)" : "",
        counts = format(budget.used) + unit + " verbraucht" + percent + " · " +
          format(remaining) + unit + " übrig · Sehen-Limit " + format(budget.limit) + unit,
        free = Number.isFinite(budget.freeLimit) ? " · Gratislimit " + format(budget.freeLimit) + unit : "";
      title.textContent = (labels[category] || category) + " · " + budget.month;
      line.append(title, document.createElement("br"), counts + free +
        (budget.configured && budget.limit ? "" : " · deaktiviert"));
      rows.push(line);
    }
    output.replaceChildren(note, ...rows);
  } catch (error) {
    setStatus(output.id, error.message, "error");
  } finally {
    button.disabled = false;
  }
};
$("adminSettingsImport").onclick = () => $("adminSettingsFile").click();
$("adminSettingsFile").onchange = async (event) => {
  const input = event.currentTarget, file = input.files[0], button = $("adminSettingsImport");
  if (!file || button.disabled) return;
  button.disabled = true;
  try {
    if (file.size > 64 * 1024) throw new Error("Die Einstellungsdatei ist zu gross.");
    const text = await file.text();
    let config;
    try { config = JSON.parse(text); }
    catch { throw new Error("Die Einstellungsdatei enthält ungültiges JSON."); }
    const updates = settingsFileUpdates(config, Boolean(sehenAccess()));
    const newAccess = updates.get(sehenAccessStorage);
    if (newAccess && newAccess !== sehenAccess()) {
      const response = await sehenRequest("sehen-voices", undefined, undefined, newAccess);
      if (!response.ok) {
        const detail = await response.json().catch(() => null);
        throw new Error(detail?.message || "Der neue Sehen-Zugang konnte nicht geprüft werden.");
      }
    }
    if (!await saveSettings(updates, confirmRetention, purgeExpiredScans)) {
      updateAdminSettingsStatus("Import abgebrochen. Einstellungen unverändert.", "warning");
      return;
    }
    const scale = Number(localStorage.getItem(readingTextScaleStorage)) || 1;
    readingTextSizeIndex = readingTextScales.indexOf(scale);
    if (readingTextSizeIndex < 0) readingTextSizeIndex = readingTextScales.indexOf(1);
    changeReadingTextSize(0);
    $("archiveKeepDays").value = archiveKeepDays();
    $("adminSpeechVoice").value = readingVoice();
    showReadingFallbacks();
    lastSpeechFallback = null;
    $("adminVoiceStatus").hidden = true;
    $("adminCloudUsageStatus").hidden = true;
    if (!googleSpeechAvailable() && googleSpeechVoice(config.lesen?.stimme))
      updateAdminSettingsStatus("Einstellungen gespeichert. Google-Stimmen brauchen den Sehen-Zugang.", "warning");
    else updateAdminSettingsStatus("Einstellungen lokal gespeichert.", "success");
  } catch (error) {
    updateAdminSettingsStatus(error.message, "error");
  } finally {
    input.value = "";
    button.disabled = false;
  }
};
$("adminVoiceSave").onclick = () => {
  const voices = $("adminSpeechVoice"),
    fallbackVoices = Array.from($("adminVoiceFallbacks").querySelectorAll("select"), (select) => select.value).filter(Boolean);
  $("adminVoiceStatus").hidden = false;
  if (googleSpeechAvailable()) {
    if (!validSpeechFallbacks(fallbackVoices))
      return setStatus("adminVoiceStatus", "Wähle jede Ausweichstimme höchstens einmal.", "warning");
    localStorage.setItem(cloudVoiceStorage, voices.value);
    localStorage.setItem(cloudFallbacksStorage, JSON.stringify(fallbackVoices));
    showReadingFallbacks();
  }
  if (!googleSpeechVoice(voices.value)) localStorage.setItem(speechVoiceStorage, voices.value);
  lastSpeechFallback = null;
  $("adminCloudUsageStatus").hidden = true;
  setStatus("adminVoiceStatus", voices.selectedOptions[0].textContent + " ist die Vorlesestimme für neu erzeugtes Audio.", "success");
};
async function playAdminVoiceSample() {
  const button = $("adminVoiceSample"),
    settings = speechSettings(),
    voices = $("adminSpeechVoice"), voice = voices.value,
    name = voices.selectedOptions[0].textContent,
    status = $("adminVoiceStatus");
  status.hidden = false;
  if (!sehenAccess() && !settings.key)
    return setStatus(status.id, "Bitte zuerst die Einstellungsdatei importieren.", "warning");
  stopSpeech();
  const generation = speechGeneration;
  button.disabled = true;
  setStatus(status.id, "Hörprobe mit " + name + " wird vorbereitet …");
  try {
    const sample = "Die coolen Seiten des Ballenbergs. An heissen Tagen bietet das Freilichtmuseum zahlreiche kühle Rückzugsorte. Eben noch stehen wir in der Sonne. Ein paar Schritte weiter führt der Weg in den schattigen Wald.";
    const prepared = sehenAccess() ? await sehenSpeechAudio(sample, voice) :
      { blob: await azureSpeechAudio(sample, voice, settings), voice };
    if (generation !== speechGeneration) return;
    cloudAudio = $("adminVoiceAudio");
    cloudAudioUrl = URL.createObjectURL(prepared.blob);
    cloudAudio.src = cloudAudioUrl;
    cloudAudio.hidden = false;
    await cloudAudio.play();
    if (generation === speechGeneration) {
      const actual = Array.from(voices.options).find((option) => option.value === prepared.voice);
      setStatus(status.id, "Hörprobe mit " + (actual?.textContent || name) + ".", "success");
    }
  } catch (error) {
    if (generation === speechGeneration) {
      if (error.name === "NotAllowedError" && cloudAudio === $("adminVoiceAudio"))
        setStatus(status.id, "Hörprobe bereit. Tippe auf Wiedergabe.", "success");
      else setStatus(status.id, "Hörprobe fehlgeschlagen. " + error.message, "error");
    }
  } finally {
    button.disabled = false;
  }
}
$("adminVoiceSample").onclick = playAdminVoiceSample;
updateAdminSettingsStatus();
$("localBookFolderImport").hidden = !("webkitdirectory" in $("localBookFolder"));
if ($("localBookFolderImport").hidden) {
  $("localBookImportStatus").hidden = false;
  setStatus("localBookImportStatus", "Dieser Browser unterstützt die Ordnerauswahl für Hörbücher nicht.", "warning");
}
$("localBookFolderImport").onclick = chooseLocalBookFolder;
$("localBookFolder").addEventListener("cancel", () => {
  if (localBookWriteBusy) return;
  clearTimeout(localBookFolderWait);
  $("localBookImportStatus").hidden = true;
  $("localBookProgress").classList.add("hidden");
});
$("localBookFolder").onchange = importUsbBookFolder;
$("bookHistorySelect").onchange = () => {
  $("bookHistoryStatus").hidden = true;
  updateBookHistory();
};
$("dailyAdminClose").onclick = () => {
  stopSpeech();
  showHome();
};
const bookSpeedDialog = $("bookSpeedDialog"),
  bookSpeedChoices = playbackSpeeds.map((speed) => {
    const button = document.createElement("button");
    button.type = "button";
    button.dataset.speed = String(speed);
    button.textContent = speedLabel(speed);
    return button;
  });
bookSpeedDialog.querySelector(".book-speed-choices").replaceChildren(...bookSpeedChoices);
let speedTarget = "book";
function openSpeedDialog(target) {
  speedTarget = target;
  const speed = target === "reading" ? readingPlaybackSpeed() : bookPlaybackSpeed();
  for (const button of bookSpeedChoices)
    button.setAttribute("aria-pressed", String(Number(button.dataset.speed) === speed));
  bookSpeedDialog.showModal();
  bookSpeedDialog.querySelector('[aria-pressed="true"]')?.focus();
}
$("readingSpeed").onclick = () => openSpeedDialog("reading");
$("bookSpeed").onclick = () => {
  if (currentBook) openSpeedDialog("book");
};
for (const button of bookSpeedChoices) {
  button.onclick = () => {
    const speed = Number(button.dataset.speed);
    if (!playbackSpeeds.includes(speed)) return;
    if (speedTarget === "reading") {
      localStorage.setItem(readingSpeedStorage, String(speed));
      setMediaPlaybackSpeed(cloudAudio, speed);
      setMediaPlaybackSpeed(cloudSpeechPlayer?.internalAudio, speed);
      updateReadingSpeedControl();
    } else if (currentBook) {
      localStorage.setItem(bookSpeedKey(currentBook), String(speed));
      applyBookPlaybackSpeed(bookMedia(), currentBook);
      updateBookSpeedControl();
    }
    bookSpeedDialog.close();
  };
}
$("bookSpeedCancel").onclick = () => bookSpeedDialog.close();
$("bookPlay").onclick = () => {
  const audio = bookMedia();
  if (audio.paused) {
    interfaceAnnouncement?.pause();
    applyBookPlaybackSpeed(audio, currentBook);
    audio.play().catch((error) =>
      setStatus("bookStatus", "Abspielen fehlgeschlagen: " + error.message, "error"),
    );
  } else {
    audio.pause();
    saveBookPosition(true);
    announceBook("pause");
  }
};
$("bookPrevious").onclick = () => {
  if (currentChapterIndex > 0) {
    announceBook("previous");
    jumpToBookChapter(currentChapterIndex - 1);
  }
};
$("bookRestart").onclick = () => {
  announceBook("restart");
  jumpToBookChapter(currentChapterIndex);
};
$("bookNext").onclick = () => {
  if (currentBook && currentChapterIndex < currentBook.chapters.length - 1) {
    announceBook("next");
    jumpToBookChapter(currentChapterIndex + 1);
  }
};
$("bookBack30").onclick = () => {
  if (bookMediaReady) {
    announceBook("rewind");
    loadBookSegment(null, { rewind: 30 });
  }
};
$("bookSummary").onclick = openBookSummary;
$("bookSearch").onclick = () => {
  const query = $("bookChapterQuery");
  query.value = "";
  showBookChapterSearch(true);
  query.focus({ preventScroll: true });
  announceBook("search");
  renderBookChapterResults();
  $("bookChapterResults").querySelector('[aria-current="true"]')
    ?.scrollIntoView({ block: "center" });
};
$("bookChapterQuery").oninput = renderBookChapterResults;
$("bookSearchClose").onclick = () => {
  interfaceAnnouncement?.pause();
  showBookChapterSearch(false);
  $("bookSearch").focus({ preventScroll: true });
};
$("bookLibrary").onclick = () => {
  bookMedia().pause();
  saveBookPosition(true);
  showBookLibrary();
  announceBook("select");
};
$("bookLibraryBack").onclick = () => {
  const selected = lastAvailableBook();
  if (!selected) return closeDailyRead();
  interfaceAnnouncement?.pause();
  if (currentBook?.id === selected.id && bookMediaReady) {
    setDailyMode("book");
    return;
  }
  return openBookById(selected.id).catch(showBookError);
};
$("bookClose").onclick = () => {
  interfaceAnnouncement?.pause();
  bookMedia().pause();
  saveBookPosition(true);
  if (bookNavigation) {
    bookNavigation.abort();
    bookNavigation = null;
    clearBookAudio();
  }
  showHome();
};
$("bookVideoSurface").onclick = () => {
  $("bookVideo").pause();
  saveBookPosition(true);
  updateBookPlayControl();
  $("bookPlay").focus({ preventScroll: true });
};
for (const audio of [$("bookAudio"), $("bookVideo")]) {
  audio.ontimeupdate = () => {
    if (audio === bookMedia()) saveBookPosition(false);
  };
  audio.onended = () => {
    if (audio !== bookMedia()) return;
    updateBookPlayControl();
    if (!currentBook || bookNavigation || $("dailyBookWorkspace").classList.contains("hidden")) return;
    const files = chapterFiles(currentChapter());
    if (currentBookFileIndex < files.length - 1)
      loadBookSegment({ chapterIndex: currentChapterIndex, fileIndex: currentBookFileIndex + 1 }, { autoplay: true });
    else if (currentChapterIndex < currentBook.chapters.length - 1)
      loadBookSegment({ chapterIndex: currentChapterIndex + 1, fileIndex: 0 }, { autoplay: true });
    else setStatus("bookStatus", "Hörbuch beendet.", "success");
  };
  audio.addEventListener("play", () => {
    if (audio === bookMedia()) updateBookPlayControl();
  });
  audio.addEventListener("playing", () => {
    if (audio !== bookMedia()) return;
    interfaceAnnouncement?.pause();
    updateBookPlayControl();
    if (audio.id === "bookVideo" && document.activeElement === $("bookPlay"))
      $("bookVideoSurface").focus({ preventScroll: true });
    if (!speechActive && "mediaSession" in navigator)
      try {
        navigator.mediaSession.playbackState = "playing";
      } catch {}
  });
  audio.addEventListener("pause", () => {
    if (audio !== bookMedia()) return;
    updateBookPlayControl();
    if (!speechActive && "mediaSession" in navigator)
      try {
        navigator.mediaSession.playbackState = "paused";
      } catch {}
  });
}
if ("mediaSession" in navigator) {
  try {
    navigator.mediaSession.setActionHandler("pause", () => {
      if (speechActive) pauseSpeech();
      else bookMedia().pause();
    });
    navigator.mediaSession.setActionHandler("play", () => {
      if (speechActive) resumeSpeech();
      else if (!bookNavigation && bookMediaReady && !$("dailyBookWorkspace").classList.contains("hidden"))
        bookMedia()
          .play()
          .catch((error) =>
            log("Hörbuch fortsetzen fehlgeschlagen: " + error.message),
          );
    });
  } catch (error) {
    log("Hardware-Medientasten nicht verfügbar: " + error.message);
  }
}
$("scanCapture").onclick = captureScanPage;
$("scanUndo").onclick = undoScanCapture;
$("deleteDialogConfirm").onclick = () => $("deleteDialog").close("delete");
$("deleteDialogCancel").onclick = () => $("deleteDialog").close();
$("scanFinish").onclick = finishScan;
$("scanCancel").onclick = closeScan;
$("magnifierMinus").onclick = () => updateMagnifierZoom(-1);
$("magnifierPlus").onclick = () => updateMagnifierZoom(1);
$("magnifierFreeze").onclick = toggleMagnifierFreeze;
$("magnifierFilter").onclick = () => updateMagnifierFilter(1);
$("magnifierClose").onclick = closeMagnifier;
const magnifierStage = $("magnifierVideo").parentElement;
magnifierStage.onpointerdown = startMagnifierPan;
magnifierStage.onpointermove = moveMagnifierPan;
magnifierStage.onpointerup = endMagnifierPan;
magnifierStage.onpointercancel = endMagnifierPan;
magnifierStage.onlostpointercapture = (event) => {
  if (event.pointerId === magnifierGesture?.pointerId) {
    magnifierGesture = null;
    magnifierStage.classList.remove("is-panning");
  }
};
window.addEventListener("resize", () => {
  if (document.body.classList.contains("magnifier-open"))
    applyMagnifierPan();
});
document.addEventListener("visibilitychange", () => {
  log("Sichtbarkeit geändert: " + document.visibilityState);
  if (document.visibilityState === "hidden") saveReadingPosition();
});
window.addEventListener("pageshow", (event) => {
  log("Seite angezeigt; aus Zwischenspeicher: " + event.persisted);
});
window.addEventListener("pagehide", (event) => {
  log("Seite verlassen; im Zwischenspeicher: " + event.persisted);
  saveBookPosition(true);
  saveReadingPosition();
  interfaceAnnouncement?.pause();
  stopSpeech();
  stopCamera();
});
window.addEventListener("error", (event) =>
  log(
    "Browserfehler: " +
      (event.message || "unbekannt") +
      (event.filename
        ? " · " + event.filename.split("/").pop() + ":" + event.lineno
        : ""),
  ),
);
window.addEventListener("unhandledrejection", (event) =>
  log(
    "Nicht behandelter Fehler: " +
      (event.reason?.message || String(event.reason || "unbekannt")),
  ),
);
window.addEventListener("online", () => log("Netzwerk: online"));
window.addEventListener("offline", () => log("Netzwerk: offline"));
document.addEventListener(
  "click",
  (event) => {
    const button = event.target.closest("button, a");
    if (!button) return;
    log(
      "Bedienung: " +
        (button.id || button.getAttribute("href") || "ohne Kennung") +
        " · " +
        (button.textContent || "").trim().replace(/\s+/g, " "),
    );
  },
  true,
);
bookLibrary = savedBookLibrary();
updateLocalBookStatus();
const savedTextSize = Number(localStorage.getItem(readingTextScaleStorage));
if (readingTextScales.includes(savedTextSize)) readingTextSizeIndex = readingTextScales.indexOf(savedTextSize);
changeReadingTextSize(0);
updateAdminSettingsStatus();
log(
  "Sehen geladen. Sicherer Kontext: " +
    isSecureContext +
    "; Anzeige: " +
    (window.matchMedia("(display-mode: standalone)").matches
      ? "eigenständig"
      : "Browser") +
    "; Online: " +
    navigator.onLine +
    "; Fenster: " +
    window.innerWidth +
    " × " +
    window.innerHeight,
);
if (!isSecureContext) {
  setStatus(
    "dailyStatus",
    "Kamera benötigt eine sichere HTTPS-Verbindung.",
    "warning",
  );
}
