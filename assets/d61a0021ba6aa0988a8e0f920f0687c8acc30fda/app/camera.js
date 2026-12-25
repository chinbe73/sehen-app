function isDocumentCamera(label) {
  return /ipevo|usb|external|extern|webcam|document|dokument|visualizer|uvc/i.test(label || "");
}
function preferredCamera(devices) {
  const score = (device) => {
    const label = (device.label || "").toLowerCase();
    if (!label) return 0;
    if (isDocumentCamera(label)) return 400;
    if (/rück|rear|back|environment/.test(label)) return 300;
    if (/front|vorder|facetime|user/.test(label)) return -100;
    return 200;
  };
  return (
    devices
      .map((device) => ({ device, score: score(device) }))
      .filter((entry) => entry.score > 0)
      .sort((a, b) => b.score - a.score)[0]?.device || null
  );
}
async function openCameraStream(deviceId, facingMode, signal, devices, log) {
  const source = deviceId ? { deviceId: { exact: deviceId } } : { facingMode: { ideal: facingMode } },
    open = (video) => navigator.mediaDevices.getUserMedia({ audio: false, video }),
    label = devices.find((device) => device.deviceId === deviceId)?.label,
    external = deviceId && isDocumentCamera(label);
  if (external) {
    const modes = /iriscan visualizer 7/i.test(label)
      ? [[3840, 2880], [3264, 2448]]
      : [[4160, 3120], [3840, 3104], [3840, 2880], [3264, 2448]];
    for (const [width, height] of modes) {
      if (signal?.aborted) throw new DOMException("Abgebrochen", "AbortError");
      try {
        return await open({
          ...source, width: { exact: width }, height: { exact: height }, frameRate: { ideal: 15 },
        });
      } catch (error) {
        if (!["OverconstrainedError", "ConstraintNotSatisfiedError", "NotReadableError"].includes(error.name))
          throw error;
        log("USB-Kamera: " + width + " × " + height + " nicht verfügbar (" + error.name + ").");
      }
    }
  }
  if (signal?.aborted) throw new DOMException("Abgebrochen", "AbortError");
  return open({
    ...source,
    width: { ideal: 3840 },
    height: { ideal: external ? 2880 : 2160 },
    ...(external ? { frameRate: { ideal: 15 } } : {}),
  });
}

const azureImageLimit = 3_750_000;
const canvasToJpeg = (canvas, quality) =>
  new Promise((resolve, reject) =>
    canvas.toBlob(
      (blob) =>
        blob
          ? resolve(blob)
          : reject(
              new Error("Das Foto konnte nicht vorbereitet werden."),
            ),
      "image/jpeg",
      quality,
    ),
  );
async function compactCanvasForAzure(source, tryOriginalSize = false) {
  if (tryOriginalSize && Math.max(source.width, source.height) > 3000 &&
      source.width * source.height <= 4160 * 3120) {
    const original = document.createElement("canvas");
    original.width = source.width;
    original.height = source.height;
    try {
      original.getContext("2d", { alpha: false }).drawImage(source, 0, 0);
      for (const quality of [0.84, 0.75, 0.66]) {
        const encoded = await canvasToJpeg(original, quality);
        if (encoded.size <= azureImageLimit) return encoded;
      }
    } finally {
      original.width = original.height = 0;
    }
  }
  const scale = Math.min(
      1,
      3000 / Math.max(source.width, source.height),
    ),
    canvas = document.createElement("canvas");
  canvas.width = Math.round(source.width * scale);
  canvas.height = Math.round(source.height * scale);
  canvas
    .getContext("2d", { alpha: false })
    .drawImage(source, 0, 0, canvas.width, canvas.height);
  let blob = null;
  for (const quality of [0.86, 0.76, 0.66, 0.56, 0.46]) {
    blob = await canvasToJpeg(canvas, quality);
    if (blob.size <= azureImageLimit) return blob;
  }
  const smaller = document.createElement("canvas"),
    secondScale = Math.min(1, 2400 / Math.max(canvas.width, canvas.height));
  smaller.width = Math.round(canvas.width * secondScale);
  smaller.height = Math.round(canvas.height * secondScale);
  smaller
    .getContext("2d", { alpha: false })
    .drawImage(canvas, 0, 0, smaller.width, smaller.height);
  blob = await canvasToJpeg(smaller, 0.62);
  if (blob.size > azureImageLimit)
    throw new Error(
      "Das Foto bleibt trotz Verkleinerung zu gross für Azure.",
    );
  return blob;
}
async function imageBlob(image) {
  if (image instanceof HTMLCanvasElement)
    return compactCanvasForAzure(image);
  if (typeof image !== "string")
    throw new Error("Das Fotoformat wird nicht unterstützt.");
  const response = await fetch(image),
    blob = await response.blob();
  if (blob.size <= azureImageLimit) return blob;
  const bitmap = await createImageBitmap(blob);
  try {
    return await compactCanvasForAzure(bitmap, true);
  } finally {
    bitmap.close?.();
  }
}
function imageBase64(blob) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result).split(",")[1]);
    reader.onerror = () => reject(new Error("Das Foto konnte nicht gelesen werden."));
    reader.readAsDataURL(blob);
  });
}

function createPageCapture(source) {
  const sourceWidth = source.videoWidth || source.naturalWidth || source.width,
    sourceHeight = source.videoHeight || source.naturalHeight || source.height,
    scale = source instanceof HTMLVideoElement
      ? 1 : Math.min(1, 3000 / Math.max(sourceWidth, sourceHeight)),
    canvas = document.createElement("canvas");
  canvas.width = Math.round(sourceWidth * scale);
  canvas.height = Math.round(sourceHeight * scale);
  canvas
    .getContext("2d", { alpha: false })
    .drawImage(
      source,
      0,
      0,
      sourceWidth,
      sourceHeight,
      0,
      0,
      canvas.width,
      canvas.height,
    );
  const image = canvas.toDataURL("image/jpeg", 0.88);
  if (!image.startsWith("data:image/jpeg;"))
    throw new Error("Das Kamerabild konnte nicht als Foto gespeichert werden.");
  const capture = {
    image,
    width: canvas.width,
    height: canvas.height,
    layout: null,
    raw: null,
  };
  canvas.width = canvas.height = 0;
  return capture;
}
async function pageCanvas(image) {
  const response = await fetch(image),
    blob = await response.blob(),
    bitmap = await createImageBitmap(blob),
    canvas = document.createElement("canvas");
  canvas.width = bitmap.width;
  canvas.height = bitmap.height;
  canvas
    .getContext("2d", { alpha: false })
    .drawImage(bitmap, 0, 0);
  bitmap.close?.();
  return canvas;
}

export {
  isDocumentCamera, preferredCamera, openCameraStream, compactCanvasForAzure, imageBlob,
  imageBase64, createPageCapture, pageCanvas
};
