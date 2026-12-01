import { variantResolution } from '@wt/shared';

// A source with only above-cap encodes still has to pick a playable stream.
export function qualityIndex(variants, preference = 'auto') {
  if (!variants?.length) return -1;
  let best = -1;
  let bestSize = 0;
  for (const [index, variant] of variants.entries()) {
    const size = variantResolution(variant);
    if (!size) continue;
    const better = preference === 'data' ? size < bestSize
      : size <= 1080 ? bestSize > 1080 || size > bestSize : bestSize > 1080 && size < bestSize;
    const bitrate = Number(variant.bitrate) || 0;
    const bestBitrate = Number(variants[best]?.bitrate) || 0;
    const betterBitrate = preference === 'data' ? bitrate < bestBitrate : bitrate > bestBitrate;
    if (best < 0 || better || (size === bestSize && betterBitrate)) {
      best = index;
      bestSize = size;
    }
  }
  if (best >= 0) return best;
  return preference === 'data' ? variants.length - 1 : 0;
}

export function sdkQuality(options, preference) {
  const named = (Array.isArray(options) ? options : []).filter(Boolean).map(option => {
    const label = typeof option === 'string' ? option : option.label || option.name || option.id;
    const pixels = /(\d{3,4})(?:p|$)/i.exec(String(label))?.[1];
    const ultraHD = { '2k': 1440, '4k': 2160, '8k': 4320 }[String(label).toLowerCase()];
    return { resolution: Number(option.height || pixels || ultraHD) || 0, option };
  }).filter(entry => entry.resolution > 0);
  return named[qualityIndex(named, preference)]?.option;
}
