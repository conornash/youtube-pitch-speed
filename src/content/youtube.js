// YouTube page utilities: video element discovery, videoId parsing, and ad detection.

export function extractYouTubeVideoId(urlString = location.href) {
  try {
    const url = new URL(urlString);
    if (url.pathname === '/watch') {
      return url.searchParams.get('v') || null;
    }
    const shortsMatch = url.pathname.match(/^\/shorts\/([A-Za-z0-9_-]{6,})/);
    if (shortsMatch) return shortsMatch[1];
    const liveMatch = url.pathname.match(/^\/live\/([A-Za-z0-9_-]{6,})/);
    if (liveMatch) return liveMatch[1];
    return null;
  } catch {
    return null;
  }
}

export function findMainYouTubeVideo() {
  const primary = document.querySelector('video.html5-main-video');
  if (primary) return primary;

  // Fallback for Shorts or alternative layouts: pick the largest visible <video>
  const videos = Array.from(document.querySelectorAll('video'));
  if (videos.length === 0) return null;
  let best = videos[0];
  let bestArea = 0;
  for (const v of videos) {
    const r = v.getBoundingClientRect();
    const area = r.width * r.height;
    if (area > bestArea) {
      bestArea = area;
      best = v;
    }
  }
  return best;
}

export function isYouTubeAdShowing() {
  const player = document.querySelector('.html5-video-player');
  if (!player) return false;
  return (
    player.classList.contains('ad-showing') ||
    player.classList.contains('ad-interrupting')
  );
}
