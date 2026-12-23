// A stalled WebKit request can stay pending without dispatching an error.
export function watchOverlay(video, { current, remote, source, failed }) {
  let timer, attempts = 0, disposed = false;
  const valid = () => !disposed && current() && video.hasAttribute('src');
  function retry() {
    timer = null;
    if (!valid()) return;
    if (attempts >= 2) { failed(); return; }
    attempts++;
    const want = video._want ?? video.currentTime;
    // A distinct query also bypasses the remote media server's disk cache.
    const url = source + (source.includes('?') ? '&' : '?') + 'retry=' + Date.now() + '-' + attempts;
    video.src = remote() ? url : source;
    video._want = want;
    video.load();
    pending();
  }
  function pending() {
    if (remote() && valid() && !timer) timer = setTimeout(retry, 4000);
  }
  function error() {
    if (!valid()) return;
    clearTimeout(timer);
    timer = setTimeout(retry, 400 * (attempts + 1));
  }
  function reset() {
    clearTimeout(timer);
    timer = null;
    attempts = 0;
  }
  function ready() {
    if (video.readyState >= 2 && !video.seeking && !video.error) reset();
  }
  for (const event of ['loadstart', 'waiting', 'seeking']) video.addEventListener(event, pending);
  for (const event of ['loadeddata', 'canplay', 'seeked', 'playing']) video.addEventListener(event, ready);
  video.addEventListener('error', error);
  return { reset, dispose() { disposed = true; reset(); } };
}
