const tweetId = process.argv[2] || '2120867174654918703';

function syndicationToken(id) {
  return ((Number(id) / 1e15) * Math.PI)
    .toString(36)
    .replace(/(0+|\.)/g, '');
}

async function main() {
  const url = new URL('https://cdn.syndication.twimg.com/tweet-result');
  url.searchParams.set('id', tweetId);
  url.searchParams.set('lang', 'en');
  url.searchParams.set('token', syndicationToken(tweetId));

  console.log(`[syndication] tweet ${tweetId}`);
  console.log(`[syndication] token ${url.searchParams.get('token')}`);
  const response = await fetch(url, {
    credentials: 'omit',
    headers: { accept: 'application/json' },
  });
  console.log(`[syndication] HTTP ${response.status} ${response.headers.get('content-type') || ''}`);
  if (!response.ok) throw new Error(`HTTP ${response.status}`);

  const data = await response.json();
  const mediaDetails = Array.isArray(data.mediaDetails) ? data.mediaDetails : [];
  console.log(`[syndication] handle @${data.user?.screen_name || '?'} media=${mediaDetails.length}`);

  const video = mediaDetails.find((media) => media?.video_info);
  if (!video) throw new Error('no video_info in mediaDetails');

  const variants = (video.video_info.variants || [])
    .filter((variant) => variant?.content_type === 'video/mp4')
    .filter((variant) => variant.url?.startsWith('https://video.twimg.com/'))
    .sort((a, b) => (b.bitrate || 0) - (a.bitrate || 0));

  if (!variants.length) throw new Error('no MP4 variants');
  for (const variant of variants) {
    console.log(`  ${Math.round((variant.bitrate || 0) / 1000)} kbps  ${variant.url}`);
  }

  const top = variants[0];
  const range = await fetch(top.url, {
    headers: { Range: 'bytes=0-1' },
    credentials: 'omit',
  });
  console.log(`[cdn] HTTP ${range.status} type=${range.headers.get('content-type')} ranges=${range.headers.get('accept-ranges')}`);
  if (range.status !== 206) throw new Error(`CDN Range returned ${range.status}`);
  console.log('[syndication] OK');
}

main().catch((error) => {
  console.error(`[syndication] FAILED: ${error.message}`);
  process.exit(1);
});
