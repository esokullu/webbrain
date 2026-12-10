import { loadGeneratedMedia } from '../generated-media-store.js';

const objectUrls = new WeakMap();

function renderPreview(wrapper, url, t, storedMime = '') {
  let allowed = /^data:(image\/(?:png|jpeg|webp|gif)|audio\/(?:mpeg|wav|ogg)|video\/mp4);base64,[A-Za-z0-9+/=\s]+$/.test(url);
  let parsed;
  try {
    parsed = new URL(url);
    allowed ||= !parsed.username && !parsed.password && (parsed.protocol === 'https:'
      || (['http:', 'https:'].includes(parsed.protocol) && ['localhost', '127.0.0.1', '[::1]'].includes(parsed.hostname)));
  } catch { /* only supported media URLs */ }
  // Blob URLs are accepted only when created here from a validated stored asset.
  if (!allowed && objectUrls.get(wrapper) !== url) return;
  const mime = storedMime || url.match(/^data:([^;]+);/)?.[1] || '';
  const filename = parsed?.searchParams.get('filename') || parsed?.pathname || '';
  const video = mime.startsWith('video/') || /\.(mp4|webm|mov)$/i.test(filename);
  const audio = mime.startsWith('audio/') || /\.(mp3|wav|ogg)$/i.test(filename);
  const media = document.createElement(video ? 'video' : audio ? 'audio' : 'img');
  if (media.tagName === 'IMG') media.alt = t('st.imagegen.output');
  else { media.controls = true; media.preload = 'metadata'; }
  media.style.cssText = 'max-width:100%;max-height:480px;border-radius:8px;object-fit:contain;';
  media.referrerPolicy = 'no-referrer';
  media.src = url;
  const link = document.createElement('a');
  link.href = url; link.textContent = t('st.imagegen.save_output');
  link.target = '_blank'; link.rel = 'noopener noreferrer';
  if (url.startsWith('data:') || storedMime) link.download = `webbrain-media.${({ 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp', 'image/gif': 'gif', 'audio/mpeg': 'mp3', 'audio/wav': 'wav', 'audio/ogg': 'ogg', 'video/mp4': 'mp4' })[mime] || 'png'}`;
  wrapper.replaceChildren(media, link);
}

// A charge is shown the way the provider reports it: the published estimate
// and the settled amount are different things, and a settlement the provider
// has not reported is not a zero charge. Neither is invented here.
function renderCost(wrapper, t) {
  const { estimatedCostUsd, billedCostUsd } = wrapper.dataset;
  const money = value => (/^\d+(?:\.\d+)?$/.test(value || '') ? `$${value}` : '');
  const estimate = money(estimatedCostUsd);
  const billed = money(billedCostUsd);
  if (!estimate && !billed) return;
  const line = document.createElement('div');
  line.className = 'generated-media-cost';
  line.style.cssText = 'font-size:12px;color:var(--text2);line-height:1.5;';
  line.textContent = [
    estimate ? t('st.imagegen.published_estimate', { amount: estimate }) : '',
    billed ? t('st.imagegen.billed_cost', { amount: billed }) : t('st.imagegen.billed_pending'),
  ].filter(Boolean).join(' · ');
  wrapper.appendChild(line);
}

async function hydrateStoredMedia(wrapper, t) {
  try {
    const blob = await loadGeneratedMedia(wrapper.dataset.mediaId);
    if (!blob) throw new Error('Missing generated media');
    const previous = objectUrls.get(wrapper);
    if (previous) URL.revokeObjectURL(previous);
    const url = URL.createObjectURL(blob);
    objectUrls.set(wrapper, url);
    renderPreview(wrapper, url, t, blob.type);
    renderCost(wrapper, t);
  } catch {
    wrapper.textContent = t('st.imagegen.unavailable_output');
  }
}

// A synchronous placeholder keeps the asset handle in chat snapshots even if
// the panel closes before the IndexedDB read finishes.
export function appendGeneratedMedia(container, result, t) {
  // A video whose clips could not be joined into one file: its clips in order.
  if (container && result?.success && Array.isArray(result.clips) && !result.mediaId && typeof result.url !== 'string') {
    return Promise.all(result.clips.slice(0, 24)
      .map(clip => appendGeneratedMedia(container, { success: true, mediaId: clip?.mediaId }, t)));
  }
  if (!container || !result?.success || (!result.mediaId && typeof result.url !== 'string')) return;
  const wrapper = document.createElement('div');
  wrapper.className = 'generated-media';
  wrapper.style.cssText = 'margin:12px 0;display:grid;gap:8px;max-width:100%;';
  // Kept on the element so a replayed card shows its cost after the panel reopens.
  if (result.estimatedCostUsd) wrapper.dataset.estimatedCostUsd = String(result.estimatedCostUsd);
  if (result.billedCostUsd) wrapper.dataset.billedCostUsd = String(result.billedCostUsd);
  if (result.mediaId) {
    wrapper.dataset.mediaId = result.mediaId;
    container.appendChild(wrapper);
    return hydrateStoredMedia(wrapper, t);
  }
  renderPreview(wrapper, result.url, t);
  if (wrapper.childElementCount) {
    renderCost(wrapper, t);
    container.appendChild(wrapper);
  }
}

export function restoreGeneratedMedia(root, t) {
  return Promise.all([...root.querySelectorAll('.generated-media[data-media-id]')]
    .map(wrapper => hydrateStoredMedia(wrapper, t)));
}
