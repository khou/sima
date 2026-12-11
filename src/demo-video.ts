import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { extname } from "node:path";
import { fileURLToPath } from "node:url";
import type { Express, NextFunction, Request, Response } from "express";

function media(file: string, type: string) {
  // ../assets/ is the production layout (dist/); ../../../assets/ is the e2e and browser test layout (dist/e2e/src, dist/browser/src).
  const path = ["../assets/", "../../../assets/"].map(dir => fileURLToPath(new URL(dir + file, import.meta.url))).find(existsSync);
  if (!path) throw new Error("Missing asset " + file + " (Dockerfile COPY?)");
  const hash = createHash("sha256").update(readFileSync(path)).digest("hex").slice(0, 8);
  return { path, url: "/media/sima-demo-" + hash + extname(file), type };
}

export const demoVideo = media("sima-demo.mp4", "video/mp4");
export const demoPoster = media("poster.jpg", "image/jpeg");

const demoVideoJs = `(() => {
  const video = document.querySelector('video[data-autoplay]');
  const toggle = document.querySelector('.landing-demo-toggle');
  const motion = matchMedia('(prefers-reduced-motion: reduce)');
  const sync = () => {
    toggle.setAttribute('aria-label', video.paused ? 'Play video' : 'Pause video');
  };
  toggle.addEventListener('click', () => {
    if (video.paused) video.play().catch(sync);
    else video.pause();
  });
  video.addEventListener('play', sync);
  video.addEventListener('pause', sync);
  const update = () => {
    const autoplay = !motion.matches;
    const wasAutoplay = video.autoplay;
    video.autoplay = autoplay;
    video.controls = !autoplay;
    toggle.hidden = !autoplay;
    if (autoplay) {
      video.play().catch(sync);
    } else if (wasAutoplay) {
      video.pause();
      video.load();
    }
    sync();
  };
  motion.addEventListener('change', update);
  update();
})();`;

export function mountDemoVideo(app: Express) {
  for (const asset of [demoVideo, demoPoster]) {
    app.get(asset.url, (_req, res) => {
      // The global no-store would stop send from setting this, and setting it here would also cache errors.
      res.removeHeader("Cache-Control");
      res.type(asset.type).sendFile(asset.path, { maxAge: "1y", immutable: true });
    });
  }
  app.use([demoVideo.url, demoPoster.url],
    (err: { status?: number }, _req: Request, res: Response, next: NextFunction) => {
      res.set("Cache-Control", "no-store");
      if (err.status === 416 || err.status === 412) res.status(err.status).end();
      else next(err);
    });
  app.get("/demo-video.js", (_req, res) => res.type("js").send(demoVideoJs));
}
