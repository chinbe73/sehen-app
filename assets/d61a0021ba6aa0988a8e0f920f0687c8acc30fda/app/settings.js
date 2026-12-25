import { archiveKeepDaysKey } from "./archive.js";
const readingTextScales = [0.75, 0.87, 1, 1.15, 1.32, 1.52];
const speechKeyStorage = "sehen-azure-speech-key",
  speechRegionStorage = "sehen-azure-speech-region",
  speechVoiceStorage = "sehen-azure-speech-voice",
  googleSpeechKeyStorage = "sehen-google-speech-key",
  cloudVoiceStorage = "sehen-cloud-speech-voice-v2",
  cloudFallbacksStorage = "sehen-cloud-speech-fallbacks",
  sehenAccessStorage = "sehen-cloud-access-v1",
  readingTextScaleStorage = "sehen-reading-text-scale";

const azureKeyStorage = "sehen-azure-document-key";

const googleSpeechVoice = (voice) =>
  Array.from(document.getElementById("adminGoogleVoices").children).some((option) => option.value === voice);
const knownReadingVoice = (voice) =>
  Array.from(document.getElementById("adminSpeechVoice").options).some((option) => option.value === voice);
const maxSpeechFallbacks = 4;
function validSpeechFallbacks(voices) {
  return Array.isArray(voices) && voices.length <= maxSpeechFallbacks &&
    new Set(voices).size === voices.length && voices.every(knownReadingVoice);
}

function settingsFileUpdates(config, connected) {
  if (config?.format !== "sehen-einstellungen" || ![1, 2].includes(config.version))
    throw new Error("Das ist keine unterstützte Sehen-Einstellungsdatei.");
  const readingFields = ["stimme", "ausweichstimmen", "textgroesse", "archivTage"],
    sections = config.version === 2 ? { sehen: ["zugangscode"], lesen: readingFields } : {
    azure: ["documentKey", "speechKey", "speechRegion"],
    google: ["speechApiKey"],
    lesen: readingFields,
  };
  if (config.version === 2 && Object.keys(config).some((key) =>
    !["format", "version"].includes(key) && !Object.hasOwn(sections, key)))
    throw new Error("Die Einstellungsdatei enthält unbekannte Abschnitte.");
  for (const [name, keys] of Object.entries(sections)) {
    const value = config[name];
    if (value !== undefined && (!value || typeof value !== "object" || Array.isArray(value) ||
        Object.keys(value).some((key) => !keys.includes(key))))
      throw new Error("Ungültige Felder im Abschnitt «" + name + "».");
  }
  const { azure = {}, lesen = {}, sehen = {} } = config, updates = new Map();
  // Old setup files may contain a Google key. Never persist it.
  updates.set(googleSpeechKeyStorage, null);
  if (config.version === 1 && connected)
    throw new Error("Für diesen Sehen-Zugang bitte die Einstellungsdatei Version 2 verwenden.");
  if (config.version === 2 && sehen.zugangscode !== undefined && sehen.zugangscode !== "") {
    const code = sehen.zugangscode;
    if (code !== null && (typeof code !== "string" || !/^sehen_[A-Za-z0-9_-]{43}$/.test(code.trim())))
      throw new Error("Der Sehen-Zugangscode hat ein ungültiges Format.");
    updates.set(sehenAccessStorage, code === null ? null : code.trim());
    if (code) for (const key of [azureKeyStorage, speechKeyStorage, speechRegionStorage])
      updates.set(key, null);
  }
  for (const [key, value, pattern] of [
    [azureKeyStorage, azure.documentKey, /^[a-z0-9_-]{16,256}$/i],
    [speechKeyStorage, azure.speechKey, /^[a-z0-9_-]{16,256}$/i],
  ]) {
    if (value === undefined || (typeof value === "string" && !value.trim())) continue;
    if (value !== null && (typeof value !== "string" || !pattern.test(value.trim())))
      throw new Error("Ein API-Schlüssel hat ein ungültiges Format.");
    updates.set(key, value === null ? null : value.trim());
  }
  if (azure.speechRegion != null && azure.speechRegion !== "") {
    if (typeof azure.speechRegion !== "string" || !/^[a-z0-9-]+$/i.test(azure.speechRegion.trim()))
      throw new Error("Die Azure-Speech-Region ist ungültig.");
    updates.set(speechRegionStorage, azure.speechRegion.trim().toLowerCase());
  }
  if (lesen.stimme != null) {
    if (!knownReadingVoice(lesen.stimme))
      throw new Error("Die Vorlesestimme in der Einstellungsdatei ist unbekannt.");
    updates.set(cloudVoiceStorage, lesen.stimme);
    if (!googleSpeechVoice(lesen.stimme)) updates.set(speechVoiceStorage, lesen.stimme);
  }
  if (lesen.ausweichstimmen !== undefined) {
    if (!validSpeechFallbacks(lesen.ausweichstimmen))
      throw new Error("Die Einstellungsdatei braucht höchstens vier unterschiedliche, bekannte Ausweichstimmen.");
    updates.set(cloudFallbacksStorage, JSON.stringify(lesen.ausweichstimmen));
  }
  if (lesen.textgroesse != null) {
    if (!readingTextScales.includes(lesen.textgroesse))
      throw new Error("Die Textgrösse ist ungültig. Verwende 0.75, 0.87, 1, 1.15, 1.32 oder 1.52.");
    updates.set(readingTextScaleStorage, String(lesen.textgroesse));
  }
  if (lesen.archivTage != null) {
    if (!Number.isInteger(lesen.archivTage) || lesen.archivTage < 1 || lesen.archivTage > 365)
      throw new Error("Die Archivfrist muss zwischen 1 und 365 Tagen liegen.");
    updates.set(archiveKeepDaysKey, String(lesen.archivTage));
  }
  return updates;
}

// Confirm before any settings change. The purge itself uses one IndexedDB transaction.
async function saveSettings(updates, confirmRetention, purgeExpiredScans, storage = localStorage) {
  const changesRetention = updates.has(archiveKeepDaysKey);
  if (changesRetention && !await confirmRetention(Number(updates.get(archiveKeepDaysKey)))) return false;
  const previous = new Map(Array.from(updates.keys(), (key) => [key, storage.getItem(key)]));
  const apply = (values) => {
    for (const [key, value] of values)
      if (value === null) storage.removeItem(key);
      else storage.setItem(key, value);
  };
  try {
    apply(updates);
    if (changesRetention) await purgeExpiredScans();
    return true;
  } catch {
    apply(previous);
    throw new Error("Die Einstellungen konnten auf diesem Gerät nicht gespeichert werden.");
  }
}

export {
  saveSettings, readingTextScales, speechKeyStorage, speechRegionStorage, speechVoiceStorage,
  cloudVoiceStorage, cloudFallbacksStorage, sehenAccessStorage, readingTextScaleStorage,
  azureKeyStorage, googleSpeechVoice, knownReadingVoice, maxSpeechFallbacks,
  validSpeechFallbacks, settingsFileUpdates
};
