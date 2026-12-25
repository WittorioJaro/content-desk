// The Brand page: brand styles for everything the app draws (graphics, titles, captions, backgrounds).
const view = document.querySelector('#brand-view');

export const brandPage = {
  /** `host`: { toast } from app.js. */
  setup(host) { this.host = host; },
  enter() { view.hidden = false; },
  leave() { view.hidden = true; },
};
