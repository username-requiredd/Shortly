/**
 * The only HTML this service serves.
 *
 * Inline styles, no assets, no framework: these pages must render from a single response
 * with no follow-up requests, because a link that has expired should not also be slow.
 */

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

const STYLE = `
  :root { color-scheme: light dark; }
  * { box-sizing: border-box; }
  body {
    margin: 0; min-height: 100vh; display: grid; place-items: center;
    font: 16px/1.5 ui-sans-serif, system-ui, -apple-system, "Segoe UI", Roboto, sans-serif;
    background: #fafafa; color: #18181b; padding: 24px;
  }
  main { width: 100%; max-width: 26rem; text-align: center; }
  .mark { font-weight: 700; letter-spacing: -0.02em; font-size: 1.05rem; margin-bottom: 2rem; opacity: .7; }
  h1 { font-size: 1.35rem; margin: 0 0 .5rem; letter-spacing: -0.01em; }
  p { margin: 0 0 1.5rem; color: #52525b; }
  form { display: flex; flex-direction: column; gap: .75rem; text-align: left; }
  label { font-size: .8rem; font-weight: 600; color: #52525b; }
  input {
    width: 100%; padding: .7rem .8rem; font-size: 1rem; border-radius: .5rem;
    border: 1px solid #d4d4d8; background: #fff; color: inherit;
  }
  input:focus { outline: 2px solid #6366f1; outline-offset: 1px; border-color: transparent; }
  button {
    padding: .7rem 1rem; font-size: 1rem; font-weight: 600; border: 0; border-radius: .5rem;
    background: #18181b; color: #fff; cursor: pointer;
  }
  button:hover { background: #27272a; }
  .error { color: #b91c1c; font-size: .85rem; margin: 0; }
  .code { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: .85rem; opacity: .6; }
  @media (prefers-color-scheme: dark) {
    body { background: #09090b; color: #fafafa; }
    p, label { color: #a1a1aa; }
    input { background: #18181b; border-color: #3f3f46; }
    button { background: #fafafa; color: #09090b; }
    button:hover { background: #e4e4e7; }
  }
`;

function shell(title: string, body: string): string {
  return `<!doctype html>
<html lang="en"><head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>${escapeHtml(title)}</title>
<style>${STYLE}</style>
</head><body><main>
<div class="mark">shortly</div>
${body}
</main></body></html>`;
}

export function passwordPage(code: string, error?: string): string {
  return shell(
    'Password required',
    `<h1>This link is protected</h1>
<p>Enter the password to continue.</p>
<form method="POST" action="/p/${encodeURIComponent(code)}">
  <label for="password">Password</label>
  <input id="password" name="password" type="password" autocomplete="current-password" autofocus required>
  ${error === undefined ? '' : `<p class="error">${escapeHtml(error)}</p>`}
  <button type="submit">Continue</button>
</form>`,
  );
}

/**
 * 410, not 404. The link existed; saying "gone" rather than "never was" is both
 * semantically correct and a better answer for whoever followed it.
 */
export function gonePage(reason: 'expired' | 'click_limit' | 'deactivated'): string {
  const explanation = {
    expired: 'This link has expired and is no longer available.',
    click_limit: 'This link reached its click limit and is no longer available.',
    deactivated: 'This link has been deactivated and is no longer available.',
  }[reason];

  return shell(
    'Link no longer available',
    `<h1>Link no longer available</h1><p>${explanation}</p>`,
  );
}

export function notFoundPage(): string {
  return shell(
    'Link not found',
    `<h1>Link not found</h1><p>We do not have a link with that code.</p>`,
  );
}

/**
 * Content negotiation: a browser gets the page, everything else gets JSON. Returning HTML
 * to a curl or an API client is noise, and returning JSON to a person is unhelpful.
 */
export function prefersHtml(accept: string | undefined): boolean {
  return accept !== undefined && accept.includes('text/html');
}
