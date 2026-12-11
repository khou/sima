import { logo, themeHead, settingsButtonHtml, settingsPanelHtml } from "./theme.js";

export const consentPage = (body: string, head = "", title = "sima · Bot connection") =>
  '<!doctype html><html lang="en" data-theme-fixed="glass"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>' + title + '</title>' + themeHead + head + '<link rel="stylesheet" href="/consent.css"></head><body><header><div class="brand">' + logo + '<span>sima</span></div>' + settingsButtonHtml + '</header><div class="consent-layout"><main>' +
  body + "</main></div>" + settingsPanelHtml() + "</body></html>";

export const consentError = () => consentPage(
  '<p class="eyebrow">sima · Bot connection</p><h1>Could not complete the connection</h1><p>Try connecting again from your bot.</p>',
);

export const consentCss = `
  body { display: flex; flex-direction: column; padding: 0 clamp(16px, 3vw, 44px); }
  .consent-layout { flex: 1; display: grid; place-items: center; padding: 24px 0; }
  main { width: 100%; max-width: 480px; padding: clamp(22px, 6vw, 36px);
    background: var(--card); border: 1px solid var(--border);
    border-radius: 12px; overflow-wrap: anywhere; }
  h1 { font-size: calc(clamp(24px, 5vw, 30px) * var(--font-scale, 1)); line-height: 1.2; margin: 12px 0 16px; }
  p { margin: 0 0 20px; color: var(--text-muted); }
  .eyebrow, .note { font-size: calc(13px * var(--font-scale, 1)); }
  .eyebrow { margin-bottom: 0; font-weight: 600; }
  .note { border-top: 1px solid var(--border); padding-top: 16px; }
  form { display: flex; gap: 10px; flex-wrap: wrap; }
  main button, a.primary { min-height: 44px; padding: 10px 24px; }
  .primary { flex: 1; }
  a.primary { display: inline-block; text-align: center; }
`;
