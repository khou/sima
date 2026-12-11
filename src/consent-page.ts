export const consentPage = (body: string, head = "", title = "sima · Bot connection") =>
  '<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>' + title + '</title>' + head + '<link rel="stylesheet" href="/consent.css"><body><main>' +
  body + "</main></body></html>";

export const consentError = () => consentPage(
  '<p class="eyebrow">sima · Bot connection</p><h1>Could not complete the connection</h1><p>Try connecting again from your bot.</p>',
);

export const consentCss = `
  * { box-sizing: border-box; }
  body { margin: 0; min-height: 100vh; display: grid; place-items: center;
    padding: 24px 16px; background: #0b0b0c; color: #f4f4f5;
    color-scheme: dark; font: 16px/1.5 system-ui, -apple-system, "Segoe UI", sans-serif; }
  main { width: 100%; max-width: 480px; padding: clamp(22px, 6vw, 36px);
    background: #121316; border: 1px solid rgba(255,255,255,.08);
    border-radius: 20px; overflow-wrap: anywhere; }
  h1 { font-size: clamp(24px, 5vw, 30px); line-height: 1.2; margin: 12px 0 16px; }
  p { margin: 0 0 20px; color: #c9cbd2; }
  .eyebrow, .note { color: #a5a8b2; font-size: 13px; }
  .eyebrow { margin-bottom: 0; font-weight: 600; }
  .note { border-top: 1px solid rgba(255,255,255,.08); padding-top: 16px; }
  form { display: flex; gap: 10px; flex-wrap: wrap; }
  button, a.primary { font: inherit; font-weight: 600; border-radius: 999px; padding: 12px 24px;
    min-height: 48px; cursor: pointer; border: 1px solid transparent; }
  .primary { flex: 1; background: #e5eaff; color: #121316; }
  .secondary { background: transparent; color: #c9cbd2; border-color: rgba(255,255,255,.12); }
  a.primary { display: inline-block; text-decoration: none; text-align: center; }
  button:focus-visible, a.primary:focus-visible { outline: 2px solid #e5eaff; outline-offset: 3px; }
`;
