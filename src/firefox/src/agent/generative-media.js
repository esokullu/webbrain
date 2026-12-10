import { fetchAIEndpoint, fetchProviderMetadata } from '../providers/ai-endpoint-fetch.js';
import { runFalGeneration, FAL_AUTH_PROBE_URL } from './fal-media.js';
import { KEPT_VIDEO_CLIP_MS, MAX_JOINED_VIDEO_BYTES, forgetVideoClips, keepVideoClips, storeGeneratedMedia, storeGeneratedMediaBlob, takeVideoClip } from '../generated-media-store.js';
import { IMAGE_GEN_MODEL_KEY, MEDIA_PROVIDERS, mediaProvider, mediaSlot, normalizeMediaModel, comfyBaseUrl, falBaseUrl, isHostedFal, parseMediaJson, validateMediaConfig, bindMediaPrompt, mediaVideoResolution } from './media-config.js';
import { VideoJoinError, joinMp4Clips, mp4DurationSeconds } from './video-join.js';
import { videoDurationTolerance } from './video-duration-contract.js';

const GENERATION_TIMEOUT_MS = 600000;
const MAX_INLINE_BYTES = 20 * 1024 * 1024;
// A video made of scenes: at most two minutes, one clip per scene or several
// when a scene is longer than the model's longest clip.
export const MAX_VIDEO_SECONDS = 120;
export const MAX_VIDEO_CLIPS = 24;
const VIDEO_CLIP_CONCURRENCY = 3;
// How long a failed clip waits before its one retry, unless the provider says
// (Retry-After), and the longest such wait.
const VIDEO_CLIP_RETRY_MS = 5000;
const MAX_RETRY_WAIT_MS = 60000;
// Downloads of a finished clip that may fail in a row for a passing reason.
const CLIP_DOWNLOAD_ATTEMPTS = 3;
const FALLBACK_VIDEO_CLIP_SECONDS = 8;
const VIDEO_ARGUMENTS = ['duration', 'aspect_ratio', 'resolution', 'scenes', 'estimated_duration'];
const INLINE_MEDIA = /^data:(image\/(?:png|jpeg|webp|gif)|audio\/(?:mpeg|wav|ogg)|video\/mp4);base64,[A-Za-z0-9+/=\s]+$/;

export function safeMediaUrl(value) {
  if (typeof value !== 'string') return '';
  if (value.length <= MAX_INLINE_BYTES * 1.4 && INLINE_MEDIA.test(value)) return value;
  try { const url = new URL(value); return url.protocol === 'https:' && !url.username && !url.password ? url.href : ''; } catch { return ''; }
}

function base64Media(bytes, mime) {
  if (!bytes || bytes.length > MAX_INLINE_BYTES * 1.4 || !/^[A-Za-z0-9+/=\s]+$/.test(bytes)) return '';
  return safeMediaUrl(`data:${mime || 'image/png'};base64,${bytes}`);
}

// Known media fields only: never mistake an API/status URL for the generated asset.
export function extractMediaUrl(payload, depth = 0) {
  if (!payload || typeof payload !== 'object' || depth > 8) return '';
  if (Array.isArray(payload)) {
    for (const item of payload) { const url = safeMediaUrl(item) || extractMediaUrl(item, depth + 1); if (url) return url; }
    return '';
  }
  if (payload.b64_json) { const url = base64Media(payload.b64_json, payload.media_type); if (url) return url; }
  if (payload.inlineData || payload.inline_data) {
    const data = payload.inlineData || payload.inline_data;
    const url = base64Media(data.data, data.mimeType || data.mime_type); if (url) return url;
  }
  // Native Comfy Router outputs (e.g. Luma) include preview assets too.
  // Prefer the final video/audio over its image; progress_video is not a result.
  for (const key of ['video', 'audio', 'image']) {
    const asset = payload.assets?.[key];
    const url = safeMediaUrl(asset) || extractMediaUrl(asset, depth + 1); if (url) return url;
  }
  for (const key of ['url', 'sample', 'image_url', 'video_url', 'audio_url']) {
    const url = safeMediaUrl(payload[key]) || extractMediaUrl(payload[key], depth + 1); if (url) return url;
  }
  for (const key of ['data', 'result', 'output', 'images', 'image', 'videos', 'video', 'audio', 'candidates', 'content', 'parts']) {
    const url = safeMediaUrl(payload[key]) || extractMediaUrl(payload[key], depth + 1); if (url) return url;
  }
  return '';
}

function operationSignal(signal, timeoutMs) {
  const controller = new AbortController();
  const onAbort = () => controller.abort(signal.reason || new DOMException('Generation cancelled.', 'AbortError'));
  if (signal?.aborted) onAbort(); else signal?.addEventListener('abort', onAbort, { once: true });
  const timer = setTimeout(() => controller.abort(new DOMException('Generative media timed out.', 'TimeoutError')), timeoutMs);
  return { signal: controller.signal, dispose() { clearTimeout(timer); signal?.removeEventListener('abort', onAbort); } };
}

function delay(ms, signal) {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const onAbort = () => { clearTimeout(timer); reject(signal.reason); };
    const timer = setTimeout(() => { signal.removeEventListener('abort', onAbort); resolve(); }, ms);
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

// An HTTP failure keeps its status, so a caller can tell whether trying again
// could help. 402 means the account (OpenRouter's, or the model provider's
// behind it) has run out of credit.
async function jsonResponse(response, label) {
  if (!response.ok) {
    let message = '';
    try { message = (await response.text()).slice(0, 300); } catch { /* no body */ }
    const detail = [response.status === 402 ? 'the account is out of credit; add credit and try again' : '', message].filter(Boolean).join(': ');
    throw Object.assign(new Error(`${label} failed (HTTP ${response.status})${detail ? ': ' + detail : '.'}`),
      { status: response.status, retryAfterMs: retryAfterMs(response) });
  }
  const body = await response.json();
  if (body?.error || body?.error_type) throw new Error(`${label}: ${body.error?.message || body.error_type || body.error}`);
  return body;
}

// How long a response asks to wait before the next request (Retry-After in
// seconds), at most a minute; undefined when it does not say.
function retryAfterMs(response) {
  const seconds = Number(response.headers?.get?.('Retry-After'));
  return Number.isFinite(seconds) && seconds > 0 ? Math.min(seconds * 1000, MAX_RETRY_WAIT_MS) : undefined;
}

function pollDelay(response, fallback) {
  return retryAfterMs(response) ?? fallback;
}

// A failure that asking again would repeat: a request the provider refused (a
// 4xx other than a timeout or rate limit, such as no credit left).
const refusedStatus = status => status >= 400 && status < 500 && ![408, 429].includes(status);

async function cancelRequest(url, init, fetchImpl) {
  if (!url) return;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 2000);
  try { await fetchImpl(url, { ...init, signal: controller.signal, redirect: 'error', credentials: 'omit' }); } catch { /* best effort */ }
  finally { clearTimeout(timer); }
}

async function mediaResponse(response, label) {
  const mime = (response.headers?.get?.('Content-Type') || '').split(';')[0].trim();
  if (response.ok && /^(image\/(?:png|jpeg|webp|gif)|audio\/(?:mpeg|wav|ogg)|video\/mp4)$/.test(mime)) {
    const bytes = new Uint8Array(await response.arrayBuffer());
    if (bytes.length > MAX_INLINE_BYTES) throw new Error('Generated media exceeds the 20 MB inline limit. Choose a model that returns hosted media.');
    let binary = '';
    for (let offset = 0; offset < bytes.length; offset += 8192) binary += String.fromCharCode(...bytes.subarray(offset, offset + 8192));
    return `data:${mime};base64,${btoa(binary)}`;
  }
  const payload = await jsonResponse(response, label);
  const url = extractMediaUrl(payload);
  if (!url) throw new Error(`${label} returned no supported media URL or inline media.`);
  return url;
}

// OpenRouter's image and video catalogs ('images', 'videos'), each read at
// most once per request. A video model's entry lists what it accepts
// (supported_durations, supported_resolutions, supported_aspect_ratios).
function openRouterCatalogs(headers, request) {
  const lists = {};
  return async kind => {
    if (!lists[kind]) {
      const catalog = await jsonResponse(await request(`https://openrouter.ai/api/v1/${kind}/models`, { headers }), `OpenRouter ${kind} models`);
      lists[kind] = Array.isArray(catalog.data) ? catalog.data : [];
    }
    return lists[kind];
  };
}

const listed = (list, model) => list.find(item => item?.id === model) || null;

/**
 * The OpenRouter model a request uses, with its catalog entry. `media` is
 * 'image', 'video', or null when the call does not say. An empty model setting
 * uses OpenRouter's default. The saved image model can be a video model, saved
 * when there was one model for everything: it then makes the videos, and a
 * call that does not say gets a video from it, as it did then.
 */
async function openRouterTarget(config, media, catalog) {
  const saved = normalizeMediaModel(config.model);
  const savedVideo = normalizeMediaModel(config.videoModel);
  // Whether the saved image model is a video model; null when neither catalog lists it.
  let savedKind;
  const savedIsVideo = async () => {
    if (savedKind === undefined) {
      savedKind = !saved || listed(await catalog('images'), saved) ? false
        : listed(await catalog('videos'), saved) ? true : null;
    }
    return savedKind;
  };
  const kind = media || (!savedVideo && await savedIsVideo() ? 'video' : 'image');
  if (kind === 'image') {
    const savedIsVideoModel = await savedIsVideo();
    if (savedIsVideoModel === null) throw new Error('The selected OpenRouter model is not in the image or video generation catalog.');
    const model = saved && !savedIsVideoModel ? saved : MEDIA_PROVIDERS.openrouter.model;
    const entry = listed(await catalog('images'), model);
    if (!entry) throw new Error(`OpenRouter's image generation catalog does not list ${model}.`);
    return { kind: 'images', model, entry };
  }
  const model = savedVideo || (await savedIsVideo() ? saved : MEDIA_PROVIDERS.openrouter.videoModel);
  const entry = listed(await catalog('videos'), model);
  if (!entry) {
    throw new Error(listed(await catalog('images'), model)
      ? `${model} makes images. Choose a video model in Providers → Generative.`
      : `OpenRouter's video generation catalog does not list ${model}.`);
  }
  return { kind: 'videos', model, entry };
}

function formatSeconds(seconds) {
  const whole = Math.round(seconds);
  return whole < 60 ? `${whole} s` : `${Math.floor(whole / 60)}:${String(whole % 60).padStart(2, '0')}`;
}

function videoArguments(args) {
  const video = {};
  for (const key of VIDEO_ARGUMENTS) if (args?.[key] !== undefined) video[key] = args[key];
  return Object.keys(video).length ? video : null;
}

function supportedValues(entry, key) {
  const values = entry?.[key];
  return Array.isArray(values) && values.length ? values : null;
}

function clipDurations(entry) {
  const values = supportedValues(entry, 'supported_durations');
  if (!values) return null;
  const durations = [...new Set(values.map(Number).filter(value => Number.isInteger(value) && value > 0))].sort((a, b) => a - b);
  return durations.length ? durations : null;
}

// aspect_ratio and resolution, checked against what the model accepts so an
// unsupported value fails before a paid submission. A value matches without
// regard to case and is sent as the model lists it ("768p" as "768P").
function videoShape(entry, video) {
  const shape = {};
  for (const [name, key] of [['aspect_ratio', 'supported_aspect_ratios'], ['resolution', 'supported_resolutions']]) {
    if (video?.[name] === undefined) continue;
    if (entry?.inputs && !entry.inputs.includes(name)) throw new Error(`This video model does not take ${name}.`);
    const supported = supportedValues(entry, key);
    const wanted = String(video[name]);
    const match = supported ? supported.find(value => String(value).toLowerCase() === wanted.toLowerCase()) : wanted;
    if (match === undefined) throw new Error(`This video model does not support ${name} "${wanted}". Supported: ${supported.join(', ')}.`);
    shape[name] = match;
  }
  return shape;
}

// The saved resolution, written as the model lists it ("480p" as "480P"), for
// a request that names none. It is only a default: a model that takes no
// resolution, or does not list this one, is asked for none, so the default can
// never make a request fail.
function defaultVideoShape(entry, resolution) {
  if (entry?.inputs && !entry.inputs.includes('resolution')) return {};
  const match = supportedValues(entry, 'supported_resolutions')?.find(value => String(value).toLowerCase() === resolution);
  return match === undefined ? {} : { resolution: match };
}

// The JSON Schema types a value has.
const jsonTypes = value => (typeof value === 'number' ? (Number.isInteger(value) ? ['integer', 'number'] : ['number']) : [typeof value]);

// Whether a value meets every schema of a form: their types, listed values,
// bounds (exclusive or not) and multipleOf. Other keywords are not checked.
function formAllows(form, value) {
  return form.every(schema => {
    const types = [].concat(schema.type ?? []);
    if (types.length && !jsonTypes(value).some(type => types.includes(type))) return false;
    if (Array.isArray(schema.enum) && !schema.enum.includes(value)) return false;
    if (schema.const !== undefined && schema.const !== value) return false;
    if (typeof value !== 'number') return true;
    if (Number.isFinite(schema.maximum) && (schema.exclusiveMaximum === true ? value >= schema.maximum : value > schema.maximum)) return false;
    if (Number.isFinite(schema.exclusiveMaximum) && value >= schema.exclusiveMaximum) return false;
    if (Number.isFinite(schema.minimum) && (schema.exclusiveMinimum === true ? value <= schema.minimum : value < schema.minimum)) return false;
    if (Number.isFinite(schema.exclusiveMinimum) && value <= schema.exclusiveMinimum) return false;
    const step = schema.multipleOf;
    return !(step > 0) || Math.abs(value / step - Math.round(value / step)) < 1e-9;
  });
}

// The values a form lists (enum or const) that all of its schemas allow; null
// when it lists none.
function formValues(form) {
  const lists = form.filter(schema => Array.isArray(schema.enum) || schema.const !== undefined)
    .map(schema => (schema.const !== undefined ? [schema.const] : schema.enum));
  if (!lists.length) return null;
  return lists[0].filter(value => (typeof value === 'string' || typeof value === 'number') && formAllows(form, value));
}

// The whole seconds a form without listed values allows, up to an hour; none
// without an upper bound.
function formSeconds(form) {
  if (!form.some(schema => Number.isFinite(schema.maximum) || Number.isFinite(schema.exclusiveMaximum))) return [];
  const seconds = [];
  for (let value = 1; value <= 3600; value++) if (formAllows(form, value)) seconds.push(value);
  return seconds;
}

/**
 * What a video model accepts, read from the OpenAPI document fal.ai and Comfy
 * Router publish for each model, in the form of OpenRouter's catalog entries
 * (supported_durations, supported_aspect_ratios, supported_resolutions), with
 * `inputs`, the names its request body takes, and `encodeDuration`, which
 * writes a clip length the way the model takes it. A model's own values are
 * sent as it lists them (6, "6", "8s"); a length within a range, as a number.
 * Null when the document describes no request body.
 */
export function videoInputCapabilities(openapi) {
  const schemas = openapi?.components?.schemas || {};
  const resolve = (node, depth = 0) => {
    if (!node || typeof node !== 'object' || depth > 8) return null;
    return typeof node.$ref === 'string' ? resolve(schemas[node.$ref.split('/').pop()], depth + 1) : node;
  };
  // A body's properties by name, with those of its parts. A property in the
  // body and its allOf parts must meet all their schemas; one in anyOf or
  // oneOf variants, any of them.
  const properties = (node, depth = 0) => {
    const body = resolve(node);
    const merged = new Map();
    if (!body || depth > 8) return merged;
    const add = (into, name, schema, key) => into.set(name, into.has(name) ? { [key]: [into.get(name), schema] } : schema);
    if (body.properties && typeof body.properties === 'object' && !Array.isArray(body.properties)) {
      for (const [name, schema] of Object.entries(body.properties)) merged.set(name, schema);
    }
    for (const part of Array.isArray(body.allOf) ? body.allOf : []) {
      for (const [name, schema] of properties(part, depth + 1)) add(merged, name, schema, 'allOf');
    }
    for (const key of ['anyOf', 'oneOf']) {
      const variants = new Map();
      for (const part of Array.isArray(body[key]) ? body[key] : []) {
        for (const [name, schema] of properties(part, depth + 1)) add(variants, name, schema, 'anyOf');
      }
      for (const [name, schema] of variants) add(merged, name, schema, 'allOf');
    }
    return merged;
  };
  // The generation request's body: the one that takes a prompt, or else the
  // first (some models take the prompt inside another field).
  const bodies = Object.values(openapi?.paths || {})
    .map(operations => properties(operations?.post?.requestBody?.content?.['application/json']?.schema))
    .filter(body => body.size);
  const input = bodies.find(body => body.has('prompt')) || bodies[0];
  if (!input) return null;
  // The forms a property can take, each a list of schemas that must all hold:
  // the property's own keywords, every allOf part, and one anyOf or oneOf part.
  const forms = (node, depth = 0) => {
    const schema = resolve(node);
    if (!schema) return [[]];
    let result = [[schema]];
    if (depth >= 8) return result;
    const all = options => { result = result.flatMap(form => options.map(option => [...form, ...option])).slice(0, 64); };
    for (const part of Array.isArray(schema.allOf) ? schema.allOf : []) all(forms(part, depth + 1));
    for (const key of ['anyOf', 'oneOf']) {
      if (Array.isArray(schema[key]) && schema[key].length) all(schema[key].flatMap(part => forms(part, depth + 1)));
    }
    return result;
  };
  const listed = name => {
    const values = new Map();
    for (const form of forms(input.get(name))) for (const value of formValues(form) ?? []) if (!values.has(String(value))) values.set(String(value), value);
    return values.size ? [...values.values()] : null;
  };
  const entry = { inputs: [...input.keys()] };
  // Clip lengths in whole seconds, each with the value the model takes for it:
  // a listed value (6, "6", "6.0" or "8s"; "auto" is not a length), or a
  // second within a range.
  const lengths = new Map();
  const durationForms = forms(input.get('duration'));
  for (const value of durationForms.flatMap(form => formValues(form) ?? formSeconds(form))) {
    const match = /^(\d+)(?:\.0+)?\s*s?$/i.exec(String(value).trim());
    const seconds = match ? Number(match[1]) : 0;
    if (seconds > 0 && !lengths.has(seconds)) lengths.set(seconds, value);
  }
  if (lengths.size) {
    entry.supported_durations = [...lengths.keys()].sort((a, b) => a - b);
    entry.encodeDuration = seconds => lengths.get(seconds);
  } else if (input.has('duration')) {
    // A published default is useful even without a bounded list of lengths.
    // Preserve that exact value, but do not infer units for other durations.
    let defaultValue;
    let defaultSeconds;
    for (const form of durationForms) {
      for (const schema of form) {
        const value = schema.default;
        const match = /^(\d+)(?:\.0+)?\s*s?$/i.exec(String(value).trim());
        const seconds = match ? Number(match[1]) : 0;
        if (Number.isSafeInteger(seconds) && seconds > 0 && formAllows(form, value)) {
          defaultValue = value;
          defaultSeconds = seconds;
          break;
        }
      }
      if (defaultSeconds !== undefined) break;
    }
    if (defaultSeconds !== undefined) entry.default_duration = defaultSeconds;
    entry.encodeDuration = seconds => {
      const candidates = seconds === defaultSeconds ? [defaultValue, seconds, String(seconds)] : [seconds, String(seconds)];
      // A missing type does not justify converting to text to evade numeric bounds.
      return candidates.find(value => durationForms.some(form => formAllows(form, value)
        && (typeof value !== 'string' || value === defaultValue
          || form.some(schema => [].concat(schema.type ?? []).includes('string')))));
    };
  }
  const aspectRatios = listed('aspect_ratio');
  if (aspectRatios) entry.supported_aspect_ratios = aspectRatios;
  const resolutions = listed('resolution');
  if (resolutions) entry.supported_resolutions = resolutions;
  return entry;
}

// A clip's length as the model takes it, ready to merge into its request.
function clipLength(entry, clip) {
  if (clip.duration === undefined || (entry?.inputs && !entry.inputs.includes('duration'))) return {};
  const duration = entry?.encodeDuration ? entry.encodeDuration(clip.duration) : clip.duration;
  if (duration === undefined) throw new Error(`This video model's published duration constraints do not allow a ${clip.duration} s clip. Choose a supported duration.`);
  return { duration };
}

// Unbounded schemas can still have a minimum or step size. Choose whole seconds
// that satisfy those constraints without turning the fallback into a maximum.
function nextVideoDuration(entry, minimum) {
  for (let seconds = Math.ceil(minimum); seconds <= MAX_VIDEO_SECONDS; seconds++) {
    if (!entry?.encodeDuration || entry.encodeDuration(seconds) !== undefined) return seconds;
  }
  return undefined;
}

function fallbackVideoDuration(entry) {
  const preferred = entry?.default_duration;
  if (preferred > 0 && preferred <= MAX_VIDEO_SECONDS && nextVideoDuration(entry, preferred) === preferred) return preferred;
  const duration = nextVideoDuration(entry, FALLBACK_VIDEO_CLIP_SECONDS) ?? nextVideoDuration(entry, 1);
  if (duration === undefined) throw new Error(`The published duration constraints provide no usable whole-second clip within WebBrain's ${MAX_VIDEO_SECONDS} s limit. Choose a model that accepts a duration within that limit.`);
  return duration;
}

/**
 * The clips for a video described as scenes, one per scene, each length
 * rounded up to one the model offers. A scene longer than the model's longest
 * clip is refused rather than split: its parts would get the same prompt, and
 * the model would make the same clip twice. Refuses more than `maxSeconds` in
 * total or `maxClips`.
 */
export function planVideoClips(scenes, durations, { maxSeconds = MAX_VIDEO_SECONDS, maxClips = MAX_VIDEO_CLIPS, fallbackSeconds = FALLBACK_VIDEO_CLIP_SECONDS,
  selectDuration = seconds => seconds ?? fallbackSeconds } = {}) {
  const lengths = durations?.length ? durations : [fallbackSeconds];
  const longest = lengths[lengths.length - 1];
  const clips = scenes.map((scene, index) => {
    const prompt = String(scene?.prompt || '').trim();
    if (!prompt) throw new Error(`Scene ${index + 1} needs a prompt.`);
    if (durations?.length && scene.duration > longest) {
      throw new Error(`Scene ${index + 1} is ${scene.duration} s, and this model makes clips of up to ${longest} s. Split it into scenes of up to ${longest} s, each with its own prompt for its part, so no clip repeats another.`);
    }
    const duration = durations?.length ? lengths.find(value => value >= scene.duration) ?? longest : selectDuration(scene.duration);
    if (duration === undefined) throw new Error(`Scene ${index + 1} has no supported whole-second duration within WebBrain's ${maxSeconds} s limit. Shorten the scene or choose another video model.`);
    return { prompt, duration };
  });
  const total = clips.reduce((sum, clip) => sum + clip.duration, 0);
  if (clips.length > maxClips) {
    throw new Error(`These scenes need ${clips.length} clips and WebBrain makes at most ${maxClips}. Use fewer, longer scenes.`);
  }
  if (total > maxSeconds) {
    throw new Error(`These scenes come to ${total} s with the ${durations?.length ? "model's clip lengths" : 'planned clip lengths'} (${[...new Set(clips.map(clip => clip.duration))].join(', ')} s), and WebBrain makes videos up to ${maxSeconds} s. Shorten or merge scenes.`);
  }
  return { clips, total };
}

// What one generate_image call asks a video model for: one clip, or the
// clips of its scenes.
function planVideo(prompt, video, entry, shapeDefaults = {}) {
  const durations = clipDurations(entry);
  // What the call asks for replaces the saved default.
  const shape = { ...shapeDefaults, ...videoShape(entry, video) };
  const scenes = Array.isArray(video?.scenes) ? video.scenes : null;
  const needsFallback = !durations && (scenes?.length || (video?.duration === undefined && video?.estimated_duration !== undefined));
  const fallbackSeconds = needsFallback ? fallbackVideoDuration(entry) : undefined;
  const fallback = fallbackSeconds === undefined ? {} : { fallbackClipSeconds: fallbackSeconds };
  if (scenes?.length) {
    if (video.duration !== undefined) throw new Error('With scenes, give each scene its duration instead of duration.');
    if (video.estimated_duration === undefined) {
      throw new Error('With scenes, give estimated_duration: how many seconds the requested video needs before fitting it to the 120 s maximum.');
    }
    const { clips, total } = planVideoClips(scenes, durations, {
      fallbackSeconds, selectDuration: seconds => nextVideoDuration(entry, seconds ?? fallbackSeconds),
    });
    if (video.estimated_duration <= MAX_VIDEO_SECONDS && total < video.estimated_duration) {
      throw new Error(`These scenes provide ${total} s, but the requested video needs ${video.estimated_duration} s. Add or lengthen scenes to cover the requested duration before generating.`);
    }
    return {
      scenes: true,
      ...(clips.some(clip => clip.duration === fallbackSeconds) ? fallback : {}),
      total,
      estimated: video.estimated_duration,
      shape,
      // Every clip carries the shared look so the scenes match. No scene
      // numbers: video models draw them on screen as titles.
      clips: clips.map(clip => ({ ...clip, prompt: `${prompt}\n\n${clip.prompt}` })),
    };
  }
  const longest = durations?.[durations.length - 1];
  const wanted = video?.estimated_duration === undefined
    ? video?.duration : Math.max(video.estimated_duration, video.duration ?? 0);
  if (wanted !== undefined && longest && wanted > longest) {
    throw new Error(`A ${formatSeconds(wanted)} video needs more than one clip: this model makes clips of up to ${longest} s. Describe it as scenes of up to ${longest} s each, ${MAX_VIDEO_SECONDS} s in total, with estimated_duration.`);
  }
  if (wanted > MAX_VIDEO_SECONDS) throw new Error(`WebBrain makes videos up to ${MAX_VIDEO_SECONDS} s. Describe a shorter version as scenes and keep estimated_duration: ${wanted} so WebBrain can ask before generating it.`);
  if (fallbackSeconds !== undefined && wanted > fallbackSeconds) {
    throw new Error(`A ${formatSeconds(wanted)} video needs multiple clips with WebBrain's ${fallbackSeconds} s fallback. Published clip lengths are unavailable. Retry with distinct scenes covering the full requested duration, using ${fallbackSeconds} s per scene as a starting point, and keep estimated_duration: ${video?.estimated_duration ?? wanted}. WebBrain will generate and join them.`);
  }
  if (video?.duration !== undefined && video?.estimated_duration !== undefined && video.duration < video.estimated_duration) {
    throw new Error(`The requested video needs ${video.estimated_duration} s, but duration specifies only ${video.duration} s. Increase the clip duration or describe the full video as scenes before generating.`);
  }
  let duration;
  if (video?.duration !== undefined) {
    if (entry?.inputs && !entry.inputs.includes('duration')) throw new Error('This video model does not take duration.');
    if (durations && !durations.includes(video.duration)) {
      throw new Error(`This video model does not make ${video.duration} s clips. Supported: ${durations.join(', ')} s.`);
    }
    duration = video.duration;
    clipLength(entry, { duration });
  } else if (wanted !== undefined) {
    duration = durations?.find(value => value >= wanted) ?? fallbackSeconds;
  }
  return { scenes: false, shape, ...(duration !== undefined ? fallback : {}), clips: [{ prompt, ...(duration !== undefined ? { duration } : {}) }] };
}

function videoRequestBody(model, clip, shape) {
  return { model, prompt: clip.prompt, ...(clip.duration !== undefined ? { duration: clip.duration } : {}), ...shape };
}

// Submits one OpenRouter video job, polls it and returns the content response.
async function openRouterVideoJob({ base, headers, request, signal, pollMs, body }) {
  const res = await request(base, { method: 'POST', headers, body: JSON.stringify(body) });
  const queued = await jsonResponse(res, 'OpenRouter video submit');
  if (!/^[A-Za-z0-9_-]+$/.test(queued.id || '')) throw new Error('OpenRouter returned an invalid video job ID.');
  // Construct authenticated paths ourselves; returned URLs cannot select a key recipient.
  const jobUrl = `${base}/${queued.id}`;
  let waitMs = pollDelay(res, pollMs);
  while (true) {
    await delay(waitMs, signal);
    const statusRes = await request(jobUrl, { headers });
    const status = await jsonResponse(statusRes, 'OpenRouter video status');
    waitMs = pollDelay(statusRes, pollMs);
    if (status.status === 'completed') return request(`${jobUrl}/content?index=0`, { headers });
    if (!['pending', 'in_progress'].includes(status.status)) throw new Error(`OpenRouter video generation ${status.status || 'returned an unknown status'}.`);
  }
}

function dataUrlBytes(url) {
  const match = /^data:([^;]+);base64,([A-Za-z0-9+/=\s]+)$/.exec(url || '');
  if (!match) return null;
  const binary = atob(match[2].replace(/\s+/g, ''));
  return { bytes: Uint8Array.from(binary, char => char.charCodeAt(0)), mime: match[1] };
}

// A failure that trying the clip again would repeat, such as a model that
// makes another format.
const lasting = message => Object.assign(new Error(message), { retry: false });

// A clip that will be joined is kept as bytes, not as a data URL.
async function videoBytes(response, label) {
  const mime = (response.headers?.get?.('Content-Type') || '').split(';')[0].trim();
  if (response.ok && mime === 'video/mp4') {
    const bytes = new Uint8Array(await response.arrayBuffer());
    if (bytes.length > MAX_INLINE_BYTES) throw lasting('A generated clip exceeds the 20 MB inline limit.');
    return bytes;
  }
  const decoded = dataUrlBytes(await mediaResponse(response, label));
  if (decoded?.mime !== 'video/mp4') throw lasting(`${label} did not return an MP4 video.`);
  return decoded.bytes;
}

// Whether a finished asset comes from the local server the settings name,
// rather than any other host. The base URL is already checked to be loopback.
function localMediaOrigin(url, baseUrl) {
  if (!baseUrl) return false;
  try { return new URL(url).origin === new URL(baseUrl).origin; } catch { return false; }
}

// A finished clip as MP4 bytes to join: inline media is decoded, a hosted file
// downloaded within the deadline. No key is sent with the download, so
// redirects are allowed. The clip is made and paid for, so a download that
// fails for a passing reason (the network, a gateway error) is tried again,
// waiting longer each time, before the caller would generate the clip again.
async function downloadClip(url, { fetchImpl, signal, timeoutMs, label, localBaseUrl, retryMs = 1000 }) {
  let bytes = dataUrlBytes(url)?.bytes;
  if (!bytes) {
    // A local server's asset may only come from that server. Refuse redirects
    // so a local output cannot turn verification into a read from another host.
    // Cloud media keeps its ordinary HTTPS URL policy.
    const local = localMediaOrigin(url, localBaseUrl);
    if (!local && !safeMediaUrl(url)) throw lasting(`${label} returned an unsupported media URL.`);
    const operation = operationSignal(signal, timeoutMs);
    try {
      for (let attempt = 1; !bytes; attempt++) {
        try {
          const res = await fetchImpl(url, { signal: operation.signal, credentials: 'omit', ...(local ? { redirect: 'error' } : {}) });
          if (!res.ok) throw Object.assign(new Error(`${label} clip download failed (HTTP ${res.status}).`), { status: res.status });
          bytes = new Uint8Array(await res.arrayBuffer());
        } catch (error) {
          if (operation.signal.aborted || attempt >= CLIP_DOWNLOAD_ATTEMPTS || refusedStatus(error?.status)) throw error;
          await delay(Math.min(retryMs * 2 ** (attempt - 1), 15000), operation.signal);
        }
      }
    } catch (error) { throw operation.signal.aborted ? operation.signal.reason : error; }
    finally { operation.dispose(); }
  }
  if (bytes.length > MAX_JOINED_VIDEO_BYTES) throw lasting('A generated clip is larger than WebBrain can keep in the chat.');
  if (mp4DurationSeconds(bytes) === null) throw lasting(`${label} did not return an MP4 video.`);
  return bytes;
}

// Runs `task` for each item, `limit` at a time. The first failure stops the
// others; Stop aborts them all with its own reason.
async function mapWithConcurrency(items, limit, signal, task) {
  const controller = new AbortController();
  const onAbort = () => controller.abort(signal.reason);
  if (signal?.aborted) onAbort(); else signal?.addEventListener('abort', onAbort, { once: true });
  const results = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length && !controller.signal.aborted) {
      const index = next++;
      try { results[index] = await task(items[index], index, controller.signal); }
      catch (error) {
        if (!controller.signal.aborted) controller.abort(error);
        throw signal?.aborted ? signal.reason : error;
      }
    }
  };
  try {
    await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
    controller.signal.throwIfAborted();
    return results;
  } finally { signal?.removeEventListener('abort', onAbort); }
}

// The finished clips of videos that failed part-way are kept for a retry in
// IndexedDB (keepVideoClips), which outlives the background worker: each is
// paid for, and a retry asks the model for the same clip again. A clip is
// named by what was asked of the model and handed out once, so a video that
// succeeded is generated anew when asked for again. `inputs` is the saved
// model input a provider sends with every clip (Comfy Router's): a clip made
// with other settings is another clip.
const clipKey = (provider, model, inputs, clip, shape) => JSON.stringify([provider, model, inputs ?? null, clip.prompt, clip.duration ?? null, shape]);

/** Forgets the clips kept for a retry. */
export function forgetKeptVideoClips() {
  return forgetVideoClips();
}

/**
 * Makes a video with a provider's video model, the same way for every
 * provider: one clip (`single` returns { url }), or the clips of its scenes
 * (`clip` returns each one's MP4 bytes, to be joined), three at a time with
 * one retry each. `entry` is what the model accepts. A video longer than
 * WebBrain makes is generated only if the user agrees on its card. When a
 * clip fails, the finished ones are kept, and a retry that asks for the same
 * clips (`provider`, model, saved model input `inputs`, prompt, length and
 * shape) uses them.
 */
async function runVideo({ provider, model, inputs, entry, shapeDefaults, text, video, signal, onProgress, confirmVideoLength, retryDelayMs = VIDEO_CLIP_RETRY_MS, single, clip }) {
  const plan = planVideo(text, video, entry, shapeDefaults);
  const fallback = plan.fallbackClipSeconds ? { fallbackClipSeconds: plan.fallbackClipSeconds } : {};
  if (!plan.scenes) return {
    ...(await single(plan.clips[0], plan.shape)), model,
    ...(video?.estimated_duration !== undefined ? { estimatedSeconds: video.estimated_duration } : {}),
    ...(plan.clips[0].duration !== undefined ? { totalSeconds: plan.clips[0].duration } : {}),
    ...fallback,
  };

  // The user decides on the card whether a shorter version is worth
  // generating, before anything is submitted. The card is outside the
  // generation deadline.
  const lengthDetails = { estimatedSeconds: plan.estimated, totalSeconds: plan.total, clipCount: plan.clips.length, maxSeconds: MAX_VIDEO_SECONDS };
  let approvedDurationSeconds;
  if (plan.estimated > MAX_VIDEO_SECONDS) {
    const answer = typeof confirmVideoLength === 'function' ? await confirmVideoLength(lengthDetails) : 'unavailable';
    signal?.throwIfAborted?.();
    if (answer !== 'once') return { declined: true, answer: answer || 'cancelled', model, ...lengthDetails };
    approvedDurationSeconds = plan.total;
  }
  const keys = plan.clips.map(item => clipKey(provider, model, inputs, item, plan.shape));
  // Each clip's bytes, in scene order: those kept from a failed attempt, then
  // those this run makes. One at a time, so two equal scenes take two clips.
  const clips = [];
  for (const key of keys) clips.push(await takeVideoClip(key));
  const missing = plan.clips.map((item, index) => ({ item, index })).filter(({ index }) => !clips[index]);
  const reused = plan.clips.length - missing.length;
  onProgress?.(reused
    ? `Generating ${missing.length} of ${plan.clips.length} video clips; ${reused} kept from the last attempt…`
    : `Generating ${plan.clips.length} video clips…`);
  let ready = reused;
  try {
    await mapWithConcurrency(missing, VIDEO_CLIP_CONCURRENCY, signal, async ({ item, index }, _position, groupSignal) => {
      for (let attempt = 1; ; attempt++) {
        try {
          clips[index] = await clip(item, plan.shape, groupSignal);
          ready += 1;
          onProgress?.(`Video clips: ${ready} of ${plan.clips.length} ready`);
          return;
        } catch (error) {
          // One retry per clip; a second failure, Stop or another clip's failure
          // ends the video. A request the provider refused would fail again, as
          // would a clip in another format.
          const refused = error?.retry === false || refusedStatus(error?.status);
          if (groupSignal.aborted || attempt >= 2 || refused) {
            throw groupSignal.aborted ? (groupSignal.reason ?? error) : new Error(`Clip ${index + 1} of ${plan.clips.length} failed: ${error.message}`);
          }
          // Asking again at once meets the same overload or rate limit.
          try { await delay(Math.min(error?.retryAfterMs ?? retryDelayMs, MAX_RETRY_WAIT_MS), groupSignal); }
          catch { throw groupSignal.reason ?? error; }
        }
      }
    });
  } catch (error) {
    // The finished clips are paid for: a retry uses them instead of asking
    // the model again.
    const finished = clips.flatMap((bytes, index) => (bytes ? [{ key: keys[index], bytes }] : []));
    const kept = finished.length > 0 && await keepVideoClips(finished);
    // Stop is reported as it is. Any other failure also says what a retry
    // keeps, once the clips are saved.
    if (!kept || signal?.aborted) throw error;
    throw Object.assign(new Error(`${error?.message ?? error} ${finished.length} of ${plan.clips.length} clips are finished and kept for ${KEPT_VIDEO_CLIP_MS / 60000} minutes: a retry generates only the scenes that are missing or changed. Keep prompt, aspect_ratio, resolution and each finished scene's prompt and duration exactly as they were.`),
      { clipsKept: finished.length, cause: error });
  }
  return { clips, model, ...lengthDetails, ...fallback,
    ...(reused ? { reusedClips: reused } : {}),
    ...(approvedDurationSeconds !== undefined ? { approvedDurationSeconds } : {}) };
}

async function runOpenRouter({ text, media, config, video, fetchImpl, signal, timeoutMs, pollMs, onProgress, confirmVideoLength, retryDelayMs }) {
  const headers = { Authorization: `Bearer ${config.apiKey}`, 'Content-Type': 'application/json' };
  // One bounded operation: its own deadline, aborted by Stop as well.
  const bounded = async (parent, task) => {
    const operation = operationSignal(parent, timeoutMs);
    const request = (url, init = {}) => {
      operation.signal.throwIfAborted();
      return fetchImpl(url, { ...init, signal: operation.signal, redirect: 'error', credentials: 'omit' });
    };
    try { return await task(request, operation.signal); }
    catch (error) { throw operation.signal.aborted ? operation.signal.reason : error; }
    finally { operation.dispose(); }
  };
  const base = 'https://openrouter.ai/api/v1/videos';
  const target = await bounded(signal, request => openRouterTarget(config, media, openRouterCatalogs(headers, request)));
  const { model } = target;
  if (target.kind === 'images') {
    return bounded(signal, async request => {
      const res = await request('https://openrouter.ai/api/v1/images', { method: 'POST', headers, body: JSON.stringify({ model, prompt: text }) });
      return { url: await mediaResponse(res, 'OpenRouter generation'), model };
    });
  }
  const job = (request, jobSignal, clip, shape) => openRouterVideoJob({ base, headers, request, signal: jobSignal, pollMs, body: videoRequestBody(model, clip, shape) });
  return runVideo({
    provider: 'openrouter', model, entry: target.entry, text, video, signal, onProgress, confirmVideoLength, retryDelayMs,
    single: (clip, shape) => bounded(signal, async (request, jobSignal) => ({ url: await mediaResponse(await job(request, jobSignal, clip, shape), 'OpenRouter video download') })),
    clip: (clip, shape, groupSignal) => bounded(groupSignal, async (request, jobSignal) => videoBytes(await job(request, jobSignal, clip, shape), 'OpenRouter video download')),
  });
}

// The OpenAPI document of a fal.ai or Comfy Router model, read within the
// generation's deadline (at most 30 s). Null when none is published for it.
async function modelSchema(url, headers, label, fetchImpl, signal, timeoutMs) {
  const operation = operationSignal(signal, Math.min(timeoutMs, 30000));
  try {
    operation.signal.throwIfAborted();
    const response = await fetchImpl(url, { headers, signal: operation.signal, redirect: 'error', credentials: 'omit' });
    operation.signal.throwIfAborted();
    return response.status === 404 ? null : await jsonResponse(response, label);
  } catch (error) { throw operation.signal.aborted ? operation.signal.reason : error; }
  finally { operation.dispose(); }
}

// Metadata outages do not prevent the caller from using its clip fallback.
// User cancellation and authenticated API authorization failures still stop
// the run. A denial from the public schema host is only a metadata failure.
async function optionalModelSchema(url, headers, label, fetchImpl, signal, timeoutMs) {
  try { return await modelSchema(url, headers, label, fetchImpl, signal, timeoutMs); }
  catch (error) {
    signal?.throwIfAborted?.();
    const authenticated = headers?.Authorization || headers?.['X-API-Key'];
    if (error?.name === 'AbortError' || (authenticated && [401, 403].includes(error?.status))) throw error;
    return null;
  }
}

// A fal-style server publishes every route it serves in one OpenAPI document.
// Only the operation the request targets may supply constraints: another
// model's endpoint, listed first, would otherwise answer for this one.
function falServerModelDocument(openapi, model) {
  const paths = openapi?.paths && typeof openapi.paths === 'object' ? openapi.paths : null;
  if (!paths) return null;
  const route = `/${normalizeMediaModel(model)}`;
  const matched = Object.fromEntries(Object.entries(paths).filter(([path]) => {
    const pathname = String(path).split('?')[0].replace(/\/+$/, '');
    return pathname === route || pathname.endsWith(route);
  }));
  return Object.keys(matched).length ? { ...openapi, paths: matched } : null;
}

// What a model on a fal-style server you run accepts. The server publishes its
// own OpenAPI document (an openfal server serves it at /openapi.json), read
// without a key so a metadata failure is never an authorization failure.
async function selfHostedFalVideoEntry(baseUrl, model, fetchImpl, signal, timeoutMs) {
  const openapi = await optionalModelSchema(`${new URL(baseUrl).origin}/openapi.json`, {}, 'fal server model schema', fetchImpl, signal, timeoutMs);
  return videoInputCapabilities(falServerModelDocument(openapi, model)) || {};
}

// The catalog can return an expansion_failed object instead of an OpenAPI
// document. The model page's public Schema endpoint is a second source; it
// never receives the API key. Both reads share the metadata lookup budget.
async function falVideoEntry(model, apiKey, fetchImpl, signal, timeoutMs) {
  const deadline = Date.now() + Math.min(timeoutMs, 30000);
  const read = async (url, headers) => {
    signal?.throwIfAborted?.();
    const remaining = deadline - Date.now();
    if (remaining <= 0) return null;
    return optionalModelSchema(url, headers, 'fal.ai model schema', fetchImpl, signal, remaining);
  };
  const query = new URLSearchParams({ endpoint_id: model, expand: 'openapi-3.0' });
  const listing = await read(`https://api.fal.ai/v1/models?${query}`, { Authorization: `Key ${apiKey}` });
  const openapi = (Array.isArray(listing?.models) ? listing.models : []).find(item => item?.endpoint_id === model)?.openapi;
  const entry = videoInputCapabilities(openapi);
  if (clipDurations(entry)) return entry;
  const publicQuery = new URLSearchParams({ endpoint_id: model });
  const fallback = videoInputCapabilities(await read(`https://fal.ai/api/openapi/queue/openapi.json?${publicQuery}`));
  // An incomplete fallback must not discard constraints or a default from a
  // usable catalog document. The caller decides how to handle unknown lengths.
  return clipDurations(fallback) ? fallback : entry || fallback || {};
}

// What a Comfy Router video model accepts ({} when Comfy Router publishes no schema for it).
async function comfyRouterVideoEntry(model, apiKey, fetchImpl, signal, timeoutMs) {
  const openapi = await optionalModelSchema(`https://api.comfy.org/v2/models/${model}/openapi.json`, { 'X-API-Key': apiKey }, 'Comfy Router model schema', fetchImpl, signal, timeoutMs);
  return videoInputCapabilities(openapi) || {};
}

// The saved model input with the prompt bound into it ({{prompt}}), or added as `prompt`.
function comfyRouterBody(parameters, prompt) {
  return JSON.stringify(parameters).includes('{{prompt}}') ? bindMediaPrompt(parameters, prompt) : { ...parameters, prompt };
}

// Submits one Comfy Router request, polls it and returns its media URL (hosted
// or inline). A failure or Stop before completion cancels the request.
async function comfyRouterJob({ model, apiKey, body, fetchImpl, signal, timeoutMs, pollMs }) {
  const operation = operationSignal(signal, timeoutMs);
  const request = (url, init = {}) => {
    operation.signal.throwIfAborted();
    return fetchImpl(url, { ...init, signal: operation.signal, redirect: 'error', credentials: 'omit' });
  };
  const base = `https://api.comfy.org/v2/models/${model}/requests`;
  const headers = { 'X-API-Key': apiKey, 'Content-Type': 'application/json' };
  let cancelUrl = '';
  let completed = false;
  try {
    const queued = await jsonResponse(await request(base, {
      method: 'POST', headers: { ...headers, 'Idempotency-Key': crypto.randomUUID() }, body: JSON.stringify(body),
    }), 'Comfy Router submit');
    if (!/^[A-Za-z0-9_-]+$/.test(queued.request_id || '')) throw new Error('Comfy Router returned an invalid request ID.');
    // Build authenticated URLs ourselves; never send the key to returned URLs.
    const resultUrl = `${base}/${queued.request_id}`;
    cancelUrl = `${resultUrl}/cancel`;
    let waitMs = pollMs;
    while (true) {
      await delay(waitMs, operation.signal);
      const res = await request(`${resultUrl}/status`, { headers });
      const status = await jsonResponse(res, 'Comfy Router status');
      waitMs = pollDelay(res, pollMs);
      if (status.status === 'COMPLETED') {
        const result = await request(resultUrl, { headers });
        if (result.status === 202) { waitMs = pollDelay(result, pollMs); continue; }
        const url = await mediaResponse(result, 'Comfy Router generation');
        completed = true;
        return url;
      }
      if (!['IN_QUEUE', 'IN_PROGRESS'].includes(status.status)) throw new Error('Comfy Router returned an unknown queue status.');
    }
  } catch (error) {
    if (!completed && cancelUrl) await cancelRequest(cancelUrl, { method: 'PUT', headers }, fetchImpl);
    throw operation.signal.aborted ? operation.signal.reason : error;
  } finally { operation.dispose(); }
}

// What an Atlas Cloud video model accepts. Atlas Cloud publishes each model's
// OpenAPI document on its public static host, named after the model ID with
// "/" written as "-". With no published schema the capabilities fall back to
// {}: clips still generate, but multi-scene fitting has no per-model duration
// bounds and relies on the defaults.
async function atlasVideoEntry(model, fetchImpl, signal, timeoutMs) {
  const openapi = await optionalModelSchema(`https://static.atlascloud.ai/model/schema/${model.replace(/\//g, '-')}.json`, {}, 'Atlas Cloud model schema', fetchImpl, signal, timeoutMs);
  return videoInputCapabilities(openapi) || {};
}

// Submits one Atlas Cloud request (generateImage or generateVideo), polls its
// prediction and returns its media URL. Atlas Cloud has no cancel endpoint.
async function atlasCloudJob({ kind, model, apiKey, input, fetchImpl, signal, timeoutMs, pollMs }) {
  const operation = operationSignal(signal, timeoutMs);
  const request = (url, init = {}) => {
    operation.signal.throwIfAborted();
    return fetchImpl(url, { ...init, signal: operation.signal, redirect: 'error', credentials: 'omit' });
  };
  const base = 'https://api.atlascloud.ai/api/v1/model';
  const headers = { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' };
  try {
    const queued = await jsonResponse(await request(`${base}/${kind === 'video' ? 'generateVideo' : 'generateImage'}`, {
      method: 'POST', headers, body: JSON.stringify({ model, ...input }),
    }), 'Atlas Cloud submit');
    const id = queued.data?.id;
    if (!/^[A-Za-z0-9_-]+$/.test(id || '')) throw new Error('Atlas Cloud returned an invalid prediction ID.');
    // Build the authenticated URL ourselves; never send the key to returned URLs.
    const resultUrl = `${base}/prediction/${id}`;
    let waitMs = pollMs;
    // Atlas Cloud documents that a completed task may briefly report no outputs yet.
    let emptyCompletions = 0;
    while (true) {
      await delay(waitMs, operation.signal);
      const res = await request(resultUrl, { headers });
      const { data } = await jsonResponse(res, 'Atlas Cloud status');
      waitMs = pollDelay(res, pollMs);
      if (data?.status === 'completed' || data?.status === 'succeeded') {
        const url = safeMediaUrl(data.outputs?.[0]);
        if (url) return url;
        if (data.outputs?.length || ++emptyCompletions > 3) throw new Error('Atlas Cloud generation returned no supported media URL.');
        continue;
      }
      if (data?.status === 'failed' || data?.status === 'timeout') throw new Error(`Atlas Cloud generation ${data.status === 'timeout' ? 'timed out' : 'failed'}${data.error ? `: ${String(data.error).slice(0, 300)}` : '.'}`);
      // `unknown` is documented as "cannot yet be determined", so keep polling;
      // operationSignal still bounds the loop by timeoutMs.
      if (!['created', 'processing', 'starting', 'queued', 'unknown'].includes(data?.status)) throw new Error('Atlas Cloud returned an unknown prediction status.');
    }
  } catch (error) {
    throw operation.signal.aborted ? operation.signal.reason : error;
  } finally { operation.dispose(); }
}

// Giky's REST task API, and the scope WebBrain gives it: text-to-video, where
// the catalog's required inputs are the ones a video request already has.
const GIKY_API = 'https://gikyapi.com';
const GIKY_CATALOG_URL = `${GIKY_API}/api/catalog`;
const GIKY_TASKS_URL = `${GIKY_API}/v1/tasks`;
const GIKY_VIDEO_OPERATION = 'text-to-video';
// Giky asks for a task read no sooner than five seconds after the previous one,
// so five seconds is the interval a request uses unless it names one.
const GIKY_POLL_MS = 5000;
// How many times one submission is attempted. Giky asks for the same
// Idempotency-Key and body when an uncertain submit is retried, so a retry
// cannot create a second paid task; a 503, a lost connection, a 429 and the
// gateway errors are the uncertain ones.
const GIKY_SUBMIT_ATTEMPTS = 3;
const GIKY_UNCERTAIN_STATUSES = [408, 429, 502, 503, 504];

// Giky publishes its catalog (operations, input schemas, USD price rows and
// availability) without a key. One read per request serves both the video
// planner and the estimate shown with the result. A metadata outage is not an
// authorization failure, so it returns null instead of one.
async function gikyCatalog(fetchImpl, signal, timeoutMs) {
  return optionalModelSchema(GIKY_CATALOG_URL, {}, 'Giky model catalog', fetchImpl, signal, timeoutMs);
}

// The catalog's entry for one model, or null when it does not list it.
function gikyCatalogModel(catalog, model) {
  return (Array.isArray(catalog?.models) ? catalog.models : []).find(item => item?.slug === model) || null;
}

// What a Giky video model accepts, read from the catalog's own JSON Schema as
// if it were an OpenAPI request body (videoInputCapabilities reads those). The
// catalog names the clip length `duration_seconds`; the planner works in
// `duration`, so the property is read under that name and written back on
// submit. Everything else (required inputs, listed lengths, resolutions and
// ratios) is the model's own. A catalog that could not be read returns {}, so
// the published defaults still submit; a model the catalog does not list, or
// one without the operation, is refused before anything is paid for.
function gikyVideoEntry(catalog, model) {
  if (!catalog) return {};
  const published = gikyCatalogModel(catalog, model);
  if (!published) throw new Error(`Giky's catalog does not list ${model}. Choose a video model in Providers → Generative; the published models are listed at ${GIKY_API}/models.`);
  const schema = published.parameters?.[GIKY_VIDEO_OPERATION];
  if (!schema || typeof schema !== 'object') throw new Error(`Giky's catalog publishes no ${GIKY_VIDEO_OPERATION} operation for ${model}. Choose a video model in Providers → Generative.`);
  const properties = schema.properties && typeof schema.properties === 'object' && !Array.isArray(schema.properties)
    ? { ...schema.properties } : {};
  if (properties.duration_seconds) {
    properties.duration = properties.duration_seconds;
    delete properties.duration_seconds;
  }
  const required = (Array.isArray(schema.required) ? schema.required : [])
    .map(name => (name === 'duration_seconds' ? 'duration' : name));
  return videoInputCapabilities({ paths: { '/v1/tasks': { post: { requestBody: { content: { 'application/json': {
    schema: { ...schema, properties, ...(required.length ? { required } : {}) },
  } } } } } } }) || {};
}

// resolution is a required Giky input, so every clip sends one: the saved video
// resolution when the model lists it, otherwise the cheapest resolution it
// lists, and 480p when the catalog could not be read.
function gikyResolution(entry, config) {
  const saved = mediaVideoResolution(config);
  const listed = supportedValues(entry, 'supported_resolutions');
  if (!listed) return saved;
  const lower = value => String(value).toLowerCase();
  return listed.find(value => lower(value) === saved) ?? listed.find(value => lower(value) === '480p') ?? listed[0];
}

// What one Giky text-to-video task takes: the prompt, the required resolution,
// the clip length under its published name and the shape the call asked for.
function gikyVideoInput(prompt, shape, entry, clip) {
  const input = { prompt, ...shape };
  const length = clipLength(entry, clip);
  return length.duration === undefined ? input : { ...input, duration_seconds: length.duration };
}

// The published USD price of one submitted configuration, matched the way the
// catalog says: operation, resolution, clip length and every `when` condition.
// A `second` row is a rate, so it is multiplied by the length; an `image` row
// prices one output. No matching row gives no estimate rather than a guess.
function gikyEstimate(catalog, model, input) {
  const published = gikyCatalogModel(catalog, model);
  const seconds = Number(input?.duration_seconds);
  const row = (Array.isArray(published?.prices) ? published.prices : []).find(price => {
    if (!price || price.operation !== GIKY_VIDEO_OPERATION) return false;
    if (String(price.resolution ?? '') !== String(input?.resolution ?? '')) return false;
    if (Number(price.duration) > 0 && Number(price.duration) !== seconds) return false;
    const when = price.when && typeof price.when === 'object' ? price.when : {};
    return Object.entries(when).every(([key, value]) => input?.[key] === value);
  });
  const amount = Number(row?.amount);
  if (!(amount > 0)) return '';
  return (row.unit === 'second' ? amount * (seconds > 0 ? seconds : 1) : amount).toFixed(6);
}

// Giky's settled charge, which it reports only once a ledger-verified
// settlement is attached: null is "not reported yet", never a zero charge.
function gikyBilled(task) {
  const value = task?.billed_usd;
  return typeof value === 'string' && /^\d+(\.\d+)?$/.test(value) ? Number(value).toFixed(6) : '';
}

// A submit whose answer was uncertain is tried again with the same
// Idempotency-Key and body, as Giky's contract asks, so the task exists once.
async function gikySubmit(request, headers, body, idempotencyKey, signal) {
  for (let attempt = 1; ; attempt++) {
    try {
      const res = await request(GIKY_TASKS_URL, { method: 'POST', headers: { ...headers, 'Idempotency-Key': idempotencyKey }, body });
      return await jsonResponse(res, 'Giky task submit');
    } catch (error) {
      const uncertain = error?.status === undefined || GIKY_UNCERTAIN_STATUSES.includes(error.status);
      if (!uncertain || attempt >= GIKY_SUBMIT_ATTEMPTS) throw error;
      // A 429 says when to try again; anything else backs off.
      await delay(Math.min(error?.retryAfterMs ?? 1000 * 2 ** (attempt - 1), MAX_RETRY_WAIT_MS), signal);
    }
  }
}

// Asks Giky to cancel a task it has not submitted upstream yet. A 409 means it
// has already claimed the task, and then nothing can undo it.
async function gikyCancel(taskUrl, headers, fetchImpl) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 2000);
  try {
    // Only the path this module built carries the key; a returned URL never does.
    const res = await fetchImpl(`${taskUrl}/cancel`, { method: 'POST', headers, body: '{}',
      signal: controller.signal, redirect: 'error', credentials: 'omit' });
    return res.ok ? 'cancelled' : res.status === 409 ? 'claimed' : 'unknown';
  } catch { return 'unknown'; }
  finally { clearTimeout(timer); }
}

// Stopping and cancelling are different things: Giky can only cancel a task it
// has not submitted upstream yet, and a task already running can still finish
// and be billed. The outcome says which happened, so a running task is never
// reported as cancelled.
function gikyStopError(reason, { taskId, cancellation }) {
  const lead = reason?.name === 'TimeoutError' ? 'The Giky generation timed out' : 'The Giky generation was stopped';
  const where = `${GIKY_TASKS_URL}/${taskId}`;
  const message = cancellation === 'cancelled'
    ? `${lead} before Giky submitted the task, so the task was cancelled: no video was generated and nothing can be billed.`
    : cancellation === 'unknown'
      ? `${lead}, but Giky did not confirm that task ${taskId} was cancelled, so it may still finish and be billed. Only WebBrain's polling stopped; its outcome is at ${where} with the same API key.`
      : `${lead} after Giky had submitted task ${taskId}. Only WebBrain's polling stopped; the task can still finish and be billed. Its outcome is at ${where} with the same API key.`;
  return Object.assign(new Error(message), { cause: reason, providerTaskId: taskId, providerTaskCancelled: cancellation === 'cancelled' });
}

// The published estimate and the settled charge stay apart: a result carries an
// estimate and no charge until Giky reports a settlement. A video reports a
// total only when every one of its clips did.
function gikyCostFields(tasks) {
  if (!tasks.length || tasks.some(task => !(Number(task?.estimate) > 0))) return {};
  const total = values => values.reduce((sum, value) => sum + Number(value), 0).toFixed(6);
  const billed = tasks.map(task => task.billed).filter(value => value !== '');
  return {
    estimatedCostUsd: total(tasks.map(task => task.estimate)),
    ...(billed.length === tasks.length && billed.length ? { billedCostUsd: total(billed) } : {}),
  };
}

// Submits one Giky task, polls it at the published rate and returns its media
// URL with the published estimate and any settled charge. Giky never exposes
// an output before `succeeded`, and a task kept for review has none: it is
// reported as an unfinished task that must not be submitted again.
async function gikyJob({ model, input, apiKey, catalog, fetchImpl, signal, timeoutMs, pollMs }) {
  const operation = operationSignal(signal, timeoutMs);
  const request = (url, init = {}) => {
    operation.signal.throwIfAborted();
    return fetchImpl(url, { ...init, signal: operation.signal, redirect: 'error', credentials: 'omit' });
  };
  const headers = { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' };
  const estimate = gikyEstimate(catalog, model, input);
  const body = JSON.stringify({ model, operation: GIKY_VIDEO_OPERATION, input });
  // One identity for every attempt at this submission: a task created by a
  // submit whose answer was lost must not be created a second time.
  const idempotencyKey = crypto.randomUUID();
  let taskId = '';
  // Giky can cancel a task only before it is submitted upstream.
  let cancelable = false;
  let completed = false;
  try {
    const task = await gikySubmit(request, headers, body, idempotencyKey, operation.signal);
    if (!/^[A-Za-z0-9_-]+$/.test(task?.id || '')) throw new Error('Giky returned an invalid task ID.');
    taskId = task.id;
    cancelable = task.status === 'queued';
    // Build the authenticated URL ourselves; never send the key to returned URLs.
    const taskUrl = `${GIKY_TASKS_URL}/${taskId}`;
    let waitMs = pollMs;
    while (true) {
      await delay(waitMs, operation.signal);
      const res = await request(taskUrl, { headers });
      const status = await jsonResponse(res, 'Giky task');
      waitMs = pollDelay(res, pollMs);
      if (status?.status === 'succeeded') {
        const url = safeMediaUrl(status.outputs?.[0]);
        if (!url) throw lasting('Giky reported the task succeeded without a supported output URL.');
        completed = true;
        return { url, taskId, estimate, billed: gikyBilled(status) };
      }
      if (status?.status === 'failed') {
        throw new Error(`Giky generation failed${status.error_code ? ` (${status.error_code})` : ''}${status.error_message ? `: ${String(status.error_message).slice(0, 300)}` : '.'}`);
      }
      // A task kept for review has no output and a charge still under
      // reconciliation. The documented path is to keep this task and poll it,
      // never to submit the same generation again: that would be paid for
      // twice. Marking it lasting also stops a clip's one retry.
      if (status?.status === 'needs_review') {
        throw Object.assign(lasting(`Giky kept task ${taskId} for review: it has no output yet, and its outcome and charge are still being reconciled. Do not submit this generation again; its outcome is at ${taskUrl} with the same API key.`),
          { providerTaskId: taskId });
      }
      if (!['queued', 'submitting', 'running'].includes(status?.status)) throw new Error('Giky returned an unknown task status.');
      cancelable = status.status === 'queued';
    }
  } catch (error) {
    if (!operation.signal.aborted) throw error;
    // A submission that was never made has nothing to cancel or report.
    if (!taskId || completed) throw operation.signal.reason ?? error;
    const cancellation = cancelable ? await gikyCancel(`${GIKY_TASKS_URL}/${taskId}`, headers, fetchImpl) : 'running';
    throw gikyStopError(operation.signal.reason, { taskId, cancellation });
  } finally { operation.dispose(); }
}

/**
 * Generates one image or video. `media` is 'image' or 'video', choosing the
 * provider's image or video model; video options imply 'video'. Without
 * either, the image model is used (with OpenRouter, a saved image model that
 * is a video model makes a video).
 */
export async function runMediaGeneration({ prompt, config, media = null, video = null, fetchImpl = fetchAIEndpoint, signal, timeoutMs = GENERATION_TIMEOUT_MS, pollIntervalMs, retryDelayMs, onProgress, confirmVideoLength }) {
  const provider = validateMediaConfig(config);
  const text = String(prompt || '').trim();
  if (!text) throw new Error('prompt is required.');
  if (media != null && media !== 'image' && media !== 'video') throw new Error('media must be "image" or "video".');
  if (media === 'image' && video) {
    throw new Error('Video length, aspect ratio, resolution and scenes are for videos. Set media to "video" or leave these out.');
  }
  if (video && provider === 'comfyui') {
    throw new Error('Video length, aspect ratio, resolution and scenes do not work with a local ComfyUI workflow, which sets them itself. Omit them.');
  }
  const kind = media || (video ? 'video' : null);
  const pollMs = pollIntervalMs ?? (provider === 'openrouter' ? 30000 : provider === 'giky' ? GIKY_POLL_MS : 2000);
  if (provider === 'openrouter') {
    return runOpenRouter({ text, media: kind, config, video, fetchImpl, signal, timeoutMs, pollMs, onProgress, confirmVideoLength, retryDelayMs });
  }
  const slot = mediaSlot(config, kind || 'image');
  const { model } = slot;
  const videoRun = { provider, model, text, video, signal, onProgress, confirmVideoLength, retryDelayMs };
  if (provider === 'fal') {
    const base = falBaseUrl(config);
    const hosted = isHostedFal(config);
    const label = hosted ? 'fal.ai' : `fal server ${new URL(base).host}`;
    const localBaseUrl = hosted ? undefined : base;
    if (!model) throw new Error(`${label} has no default model. Set the ${kind === 'video' ? 'video' : 'image'} model in Providers → Generative.`);
    const job = (prompt, input, jobSignal) => runFalGeneration({ prompt, config: { ...config, model }, input, fetchImpl, signal: jobSignal, timeoutMs, pollMs });
    if (kind !== 'video') return job(text, {}, signal);
    // The model's schema says what it accepts: the length and shape a call
    // asks for, and whether it takes the saved default resolution. A plain
    // clip needs the schema only for that default, which must not stop it.
    const lookup = () => hosted ? falVideoEntry(model, config.apiKey, fetchImpl, signal, timeoutMs)
      : selfHostedFalVideoEntry(base, model, fetchImpl, signal, timeoutMs);
    const entry = video ? await lookup() : await lookup().catch(() => { signal?.throwIfAborted?.(); return {}; });
    return runVideo({
      ...videoRun, entry, shapeDefaults: defaultVideoShape(entry, mediaVideoResolution(config)),
      single: async (clip, shape) => ({ url: (await job(clip.prompt, { ...clipLength(entry, clip), ...shape }, signal)).url }),
      clip: async (clip, shape, groupSignal) => downloadClip((await job(clip.prompt, { ...clipLength(entry, clip), ...shape }, groupSignal)).url,
        { fetchImpl, signal: groupSignal, timeoutMs, label, localBaseUrl, retryMs: pollMs }),
    });
  }
  if (provider === 'comfyrouter') {
    const parameters = parseMediaJson(slot.parameters || '{}', kind === 'video' ? 'Video model input' : 'Image model input');
    // The clip's own length and shape replace those in the saved model input.
    const job = (prompt, input, jobSignal) => comfyRouterJob({ model, apiKey: config.apiKey, body: { ...comfyRouterBody(parameters, prompt), ...input }, fetchImpl, signal: jobSignal, timeoutMs, pollMs });
    if (kind !== 'video') return { url: await job(text, {}, signal), model };
    const entry = video ? await comfyRouterVideoEntry(model, config.apiKey, fetchImpl, signal, timeoutMs) : {};
    return runVideo({
      ...videoRun, entry, inputs: parameters,
      single: async (clip, shape) => ({ url: await job(clip.prompt, { ...clipLength(entry, clip), ...shape }, signal) }),
      clip: async (clip, shape, groupSignal) => downloadClip(await job(clip.prompt, { ...clipLength(entry, clip), ...shape }, groupSignal),
        { fetchImpl, signal: groupSignal, timeoutMs, label: 'Comfy Router', retryMs: pollMs }),
    });
  }
  if (provider === 'atlascloud') {
    const job = (input, jobSignal) => atlasCloudJob({ kind: kind || 'image', model, apiKey: config.apiKey, input, fetchImpl, signal: jobSignal, timeoutMs, pollMs });
    if (kind !== 'video') return { url: await job({ prompt: text }, signal), model };
    const entry = video ? await atlasVideoEntry(model, fetchImpl, signal, timeoutMs) : {};
    return runVideo({
      ...videoRun, entry,
      single: async (clip, shape) => ({ url: await job({ prompt: clip.prompt, ...clipLength(entry, clip), ...shape }, signal) }),
      clip: async (clip, shape, groupSignal) => downloadClip(await job({ prompt: clip.prompt, ...clipLength(entry, clip), ...shape }, groupSignal),
        { fetchImpl, signal: groupSignal, timeoutMs, label: 'Atlas Cloud', retryMs: pollMs }),
    });
  }
  if (provider === 'giky') {
    // Giky's image models need inputs WebBrain's image path does not model
    // (quality, output size), so this provider makes videos only.
    if (kind !== 'video') throw new Error('Giky makes videos here. Ask for a video with media "video", or choose another provider for images in Providers → Generative.');
    const catalog = await gikyCatalog(fetchImpl, signal, timeoutMs);
    const entry = gikyVideoEntry(catalog, model);
    // Every submitted clip reports its published estimate; the video's total is
    // theirs, so a clip without a matching price row leaves the total unknown.
    const tasks = [];
    const job = (input, jobSignal) => gikyJob({ model, input, apiKey: config.apiKey, catalog, fetchImpl, signal: jobSignal, timeoutMs, pollMs });
    const result = await runVideo({
      ...videoRun, entry, shapeDefaults: { resolution: gikyResolution(entry, config) },
      single: async (clip, shape) => {
        const task = await job(gikyVideoInput(clip.prompt, shape, entry, clip), signal);
        tasks.push(task);
        return { url: task.url };
      },
      clip: async (clip, shape, groupSignal) => {
        const task = await job(gikyVideoInput(clip.prompt, shape, entry, clip), groupSignal);
        tasks.push(task);
        return downloadClip(task.url, { fetchImpl, signal: groupSignal, timeoutMs, label: 'Giky', retryMs: pollMs });
      },
    });
    return { ...result, ...gikyCostFields(tasks) };
  }
  const operation = operationSignal(signal, timeoutMs);
  const request = (url, init = {}) => {
    operation.signal.throwIfAborted();
    return fetchImpl(url, { ...init, signal: operation.signal, redirect: 'error', credentials: 'omit' });
  };
  let cancelUrl = '', cancelInit;
  let completed = false;
  try {
    const base = comfyBaseUrl(config.baseUrl);
    const headers = { 'Content-Type': 'application/json' };
    const workflow = bindMediaPrompt(parseMediaJson(slot.workflow, 'ComfyUI workflow'), text);
    const queued = await jsonResponse(await request(`${base}/prompt`, {
      method: 'POST', headers, body: JSON.stringify({ prompt: workflow, client_id: crypto.randomUUID() }),
    }), 'ComfyUI submit');
    if (!/^[A-Za-z0-9_-]+$/.test(queued.prompt_id || '')) throw new Error('ComfyUI returned an invalid prompt ID.');
    // Delete this queued prompt only. /interrupt could stop someone else's running workflow.
    cancelUrl = `${base}/queue`; cancelInit = { method: 'POST', headers, body: JSON.stringify({ delete: [queued.prompt_id] }) };
    while (true) {
      await delay(pollMs, operation.signal);
      const history = await jsonResponse(await request(`${base}/history/${queued.prompt_id}`), 'ComfyUI history');
      const item = history[queued.prompt_id];
      if (!item) continue;
      if (item.status?.status_str === 'error') throw new Error('ComfyUI workflow failed. Check the workflow, installed nodes, and local models.');
      for (const output of Object.values(item.outputs || {})) {
        for (const key of ['images', 'gifs', 'videos', 'audio']) for (const file of output[key] || []) {
          if (typeof file.filename !== 'string' || !file.filename || file.type === 'temp') continue;
          const params = new URLSearchParams({ filename: file.filename, subfolder: file.subfolder || '', type: file.type || 'output' });
          completed = true;
          return { url: `${base}/view?${params}`, model };
        }
      }
      if (item.status?.completed || item.status?.status_str === 'success') throw new Error('ComfyUI workflow completed without saved media. Add a Save Image or media output node.');
    }
  } catch (error) {
    if (!completed && cancelUrl) await cancelRequest(cancelUrl, cancelInit, fetchImpl);
    throw operation.signal.aborted ? operation.signal.reason : error;
  } finally { operation.dispose(); }
}

export async function readMediaConfig() {
  const api = typeof browser !== 'undefined' && browser?.storage ? browser : globalThis.chrome;
  const stored = await api.storage.local.get([IMAGE_GEN_MODEL_KEY]);
  return stored?.[IMAGE_GEN_MODEL_KEY];
}

const roundSeconds = seconds => (Number.isFinite(seconds) && seconds > 0 ? Math.round(seconds * 10) / 10 : undefined);

// What a provider's published estimate and settled charge add to a result. The
// two are never merged: an estimate is not what was billed, a settlement the
// provider has not reported is not a zero charge, and the model is told so
// before it reports a price to the user.
function costDetails(result) {
  if (!result?.estimatedCostUsd && !result?.billedCostUsd) return {};
  return {
    ...(result.estimatedCostUsd ? { estimatedCostUsd: result.estimatedCostUsd } : {}),
    ...(result.billedCostUsd ? { billedCostUsd: result.billedCostUsd } : {}),
    costNotice: 'estimatedCostUsd is the provider\'s published estimate for this request, not the settled charge. billedCostUsd is the settled charge, and it is absent when the provider has not reported one; never present the estimate as what was billed.',
  };
}

// Keep the declared target, accepted plan and measured output distinct. Paid
// assets remain successful results even if the provider delivered too little;
// the agent must report the shortfall instead of calling the whole task ready.
function videoDeliveryDetails(result, asset, targetSeconds) {
  const plannedSeconds = roundSeconds(result.totalSeconds);
  const estimatedSeconds = roundSeconds(targetSeconds) || roundSeconds(result.estimatedSeconds) || plannedSeconds;
  if (!estimatedSeconds) return {};
  const approvedDurationSeconds = roundSeconds(result.approvedDurationSeconds);
  const requiredSeconds = approvedDurationSeconds || estimatedSeconds;
  const actual = asset.durationSeconds;
  // Allow for container/frame boundary rounding, in every clip of the video.
  const durationStatus = Number.isFinite(actual)
    ? (actual + videoDurationTolerance(asset.clipCount) < requiredSeconds ? 'short' : 'enough') : 'unverified';
  return {
    estimatedSeconds,
    ...(plannedSeconds ? { plannedSeconds } : {}),
    ...(approvedDurationSeconds ? { approvedDurationSeconds } : {}),
    ...(result.fallbackClipSeconds ? { fallbackClipSeconds: result.fallbackClipSeconds } : {}),
    durationStatus,
    ...(durationStatus === 'short' ? {
      notice: `Generated ${actual} s${plannedSeconds ? ` of the planned ${plannedSeconds} s` : ''}. The accepted target is ${requiredSeconds} s. Keep the generated asset, but report the duration shortfall; the requested video is incomplete. Do not claim it is complete.`,
    } : durationStatus === 'unverified' ? {
      notice: 'The output duration has not been measured. Do not report plannedSeconds as the actual video length.',
    } : {}),
  };
}

function declinedVideoMessage({ answer, estimatedSeconds, totalSeconds }) {
  const length = `The video needs about ${formatSeconds(estimatedSeconds)}, and WebBrain makes videos up to ${formatSeconds(MAX_VIDEO_SECONDS)}`;
  if (answer === 'deny') return `${length}. The user chose not to generate the ${formatSeconds(totalSeconds)} version, so nothing was generated. Ask what they would like instead.`;
  if (answer === 'unavailable') return `${length}. This run could not ask the user whether a ${formatSeconds(totalSeconds)} version is wanted, so nothing was generated. Tell the user.`;
  return `${length}. The question about a ${formatSeconds(totalSeconds)} version was withdrawn before an answer, so nothing was generated.`;
}

// Joins a video's clips into one stored asset. Clips that cannot be joined
// losslessly are stored one by one and shown in order, and the result says why
// (joinError) so a trace shows it.
async function storeVideoClips(clips, onProgress) {
  let joinError;
  if (clips.length > 1) {
    try {
      onProgress?.(`Joining ${clips.length} clips…`);
      const joined = joinMp4Clips(clips, { maxBytes: MAX_JOINED_VIDEO_BYTES });
      const asset = await storeGeneratedMediaBlob(new Blob([joined.bytes], { type: 'video/mp4' }), { maxBytes: MAX_JOINED_VIDEO_BYTES });
      return { ...asset, durationSeconds: roundSeconds(joined.durationSeconds), clipCount: clips.length };
    } catch (error) {
      if (!(error instanceof VideoJoinError)) throw error;
      joinError = error.message;
    }
  }
  const stored = [];
  for (const bytes of clips) {
    // A clip may be as large as a joined video: hosted clips are downloaded up to that size.
    const asset = await storeGeneratedMediaBlob(new Blob([bytes], { type: 'video/mp4' }), { maxBytes: MAX_JOINED_VIDEO_BYTES });
    stored.push({ mediaId: asset.mediaId, mimeType: asset.mimeType, durationSeconds: roundSeconds(mp4DurationSeconds(bytes)) });
  }
  const durationSeconds = roundSeconds(stored.reduce((sum, clip) => sum + (clip.durationSeconds || 0), 0));
  if (stored.length === 1) return { ...stored[0], inlineMedia: true, durationSeconds, clipCount: 1 };
  return { inlineMedia: true, mimeType: 'video/mp4', clips: stored, clipCount: stored.length, durationSeconds, joined: false, joinError };
}

/**
 * The generate_image tool. `options.onProgress(message)` reports progress of
 * a video made of scenes, and `options.confirmVideoLength(details)` asks the
 * user when the requested video is longer than WebBrain makes ('once' to go
 * ahead; 'deny', 'unavailable' or null otherwise). `verifyVideoDuration`
 * measures a duration-constrained hosted clip, keeping its URL if verification
 * fails. `videoDurationTarget` is a runtime-only verification target, separate
 * from provider arguments because local workflows set their own duration.
 * The additional read is credential-free and limited to 15 seconds.
 */
export async function generateImage(args, options = {}) {
  const fetchImpl = typeof options === 'function' ? options : options.fetchImpl || fetchAIEndpoint;
  try {
    const config = Object.hasOwn(options, 'config') ? options.config : await readMediaConfig();
    if (!config) throw new Error('Configure Generative Media in Providers → Generative.');
    const provider = mediaProvider(config);
    const targetSeconds = roundSeconds(options.videoDurationTarget);
    const result = await runMediaGeneration({
      prompt: args?.prompt, media: args?.media ?? null, video: videoArguments(args), config, fetchImpl, signal: options.signal,
      pollIntervalMs: options.pollIntervalMs, retryDelayMs: options.retryDelayMs, onProgress: options.onProgress, confirmVideoLength: options.confirmVideoLength,
    });
    if (result.declined) {
      return { success: false, declined: true, provider, model: result.model, error: declinedVideoMessage(result) };
    }
    if (Array.isArray(result.clips)) {
      const asset = await storeVideoClips(result.clips, options.onProgress);
      return { success: true, model: result.model, provider, ...asset, ...(result.reusedClips ? { reusedClips: result.reusedClips } : {}),
        ...costDetails(result), ...videoDeliveryDetails(result, asset, targetSeconds) };
    }
    if (result.url.startsWith('data:')) {
      const asset = await storeGeneratedMedia(result.url);
      // A clip's real length, so the agent can say how long the video is.
      const video = asset.mimeType === 'video/mp4' ? dataUrlBytes(result.url) : null;
      const durationSeconds = video ? roundSeconds(mp4DurationSeconds(video.bytes)) : undefined;
      const delivered = { ...asset, ...(durationSeconds ? { durationSeconds } : {}) };
      return { success: true, model: result.model, provider, ...delivered, ...videoDeliveryDetails(result, delivered, targetSeconds) };
    }
    const { estimatedSeconds, totalSeconds, ...hosted } = result;
    let verificationFailed = false;
    if (options.verifyVideoDuration === true && (targetSeconds || roundSeconds(totalSeconds))) {
      try {
        options.signal?.throwIfAborted?.();
        const bytes = await downloadClip(hosted.url, { fetchImpl, signal: options.signal,
          timeoutMs: 15000, label: 'Generated video duration verification', retryMs: options.pollIntervalMs ?? 1000,
          ...(provider === 'comfyui' ? { localBaseUrl: comfyBaseUrl(config.baseUrl) }
            : provider === 'fal' && !isHostedFal(config) ? { localBaseUrl: falBaseUrl(config) } : {}) });
        hosted.durationSeconds = roundSeconds(mp4DurationSeconds(bytes));
        hosted.mimeType = 'video/mp4';
      } catch {
        // Generation already succeeded. A failed verification must not hide
        // the paid asset or turn into another generation request.
        verificationFailed = true;
      }
    }
    const delivery = videoDeliveryDetails(result, hosted, targetSeconds);
    if (verificationFailed && delivery.durationStatus === 'unverified') {
      delivery.notice = 'The generated asset was kept, but its duration could not be verified. Do not report plannedSeconds as the actual video length or claim the duration requirement is complete.';
    }
    return { success: true, ...hosted, ...costDetails(result), provider, ...delivery };
  } catch (error) {
    return { success: false, error: error.message,
      ...(error?.clipsKept ? { clipsKept: error.clipsKept } : {}),
      ...(error?.providerTaskId ? { providerTaskId: error.providerTaskId } : {}),
      ...(error?.providerTaskCancelled !== undefined ? { providerTaskCancelled: error.providerTaskCancelled === true } : {}) };
  }
}

// A fal-style server on your own machine: /health says it is up, and its
// OpenAPI document is the schema every video request is checked against. Either
// one answers the question, and the key is sent only when the settings hold one.
async function probeFalServer(baseUrl, apiKey, probe) {
  const origin = new URL(baseUrl).origin;
  const headers = apiKey ? { Authorization: `Key ${apiKey}` } : undefined;
  let lastError;
  for (const path of ['/health', '/openapi.json']) {
    try { return await probe(`${origin}${path}`, headers); }
    catch (error) { lastError = error; }
  }
  throw lastError;
}

// Free read-only probes. Model metadata confirms availability; no generation
// is submitted. The result names the image and video models requests will use.
export async function testImageGenProvider(fetchImpl = fetchProviderMetadata) {
  const operation = operationSignal(null, 15000);
  const request = (url, init = {}) => fetchImpl(url, { ...init, signal: operation.signal, redirect: 'error', credentials: 'omit' });
  try {
    const config = await readMediaConfig();
    const provider = validateMediaConfig(config);
    const falBase = provider === 'fal' ? falBaseUrl(config) : '';
    const label = falBase && !isHostedFal(config) ? `fal server ${new URL(falBase).host}` : MEDIA_PROVIDERS[provider].label;
    const probe = async (url, headers) => {
      const res = await request(url, { headers });
      if (!res.ok) throw new Error(`${label} connection failed (HTTP ${res.status}).`);
      return res;
    };
    if (provider === 'comfyui') {
      const stats = await jsonResponse(await probe(`${comfyBaseUrl(config.baseUrl)}/system_stats`, {}), 'ComfyUI');
      if (!stats.system || !Array.isArray(stats.devices)) throw new Error('The endpoint did not return ComfyUI system information.');
      return { ok: true, model: 'ComfyUI workflow', provider };
    }
    let imageModel = mediaSlot(config, 'image').model;
    let videoModel = mediaSlot(config, 'video').model;
    if (provider === 'fal') {
      if (!isHostedFal(config)) await probeFalServer(falBase, config.apiKey, probe);
      else await probe(FAL_AUTH_PROBE_URL, { Authorization: `Key ${config.apiKey}` });
    } else if (provider === 'openrouter') {
      const headers = { Authorization: `Bearer ${config.apiKey}` };
      await jsonResponse(await probe('https://openrouter.ai/api/v1/key', headers), 'OpenRouter key');
      const catalog = openRouterCatalogs(headers, request);
      imageModel = (await openRouterTarget(config, 'image', catalog)).model;
      videoModel = (await openRouterTarget(config, 'video', catalog)).model;
    } else if (provider === 'atlascloud') {
      // Test Connection uses the authenticated /v1/models list; the public
      // model catalog is served at /api/v1/models.
      await probe('https://api.atlascloud.ai/v1/models', { Authorization: `Bearer ${config.apiKey}` });
    } else if (provider === 'giky') {
      // A read-only balance read proves the key, and the keyless catalog
      // confirms the video model publishes the text-to-video operation.
      await jsonResponse(await probe(`${GIKY_API}/v1/balance`, { Authorization: `Bearer ${config.apiKey}` }), 'Giky balance');
      gikyVideoEntry(await gikyCatalog(request, null, 15000), videoModel);
    } else {
      for (const model of [imageModel, videoModel]) {
        const detail = await jsonResponse(await probe(`https://api.comfy.org/v2/models/${model}`, { 'X-API-Key': config.apiKey }), 'Comfy Router model');
        if (detail.id !== model) throw new Error(`Comfy Router did not confirm ${model}.`);
      }
    }
    // Giky has no image model here, so its one model is the video model.
    return { ok: true, model: imageModel || videoModel, imageModel, videoModel, provider };
  } catch (error) { return { ok: false, error: error.message }; }
  finally { operation.dispose(); }
}
