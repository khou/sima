import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { extname } from "node:path";
import { fileURLToPath } from "node:url";
import type { Express, NextFunction, Request, Response } from "express";

function media(file: string, type: string) {
  const path = ["../assets/", "../../../assets/"].map(dir => fileURLToPath(new URL(dir + file, import.meta.url))).find(existsSync)!;
  const hash = createHash("sha256").update(readFileSync(path)).digest("hex").slice(0, 8);
  return { path, url: "/media/sima-demo-" + hash + extname(file), type };
}

export const demoVideo = media("sima-demo.mp4", "video/mp4");
export const demoPoster = media("poster.jpg", "image/jpeg");

const demoVideoJs = `(() => {
  const video = document.querySelector('video[data-autoplay]');
  const motion = matchMedia('(prefers-reduced-motion: reduce)');
  const update = () => {
    const autoplay = !motion.matches;
    const wasAutoplay = video.autoplay;
    video.autoplay = autoplay;
    video.controls = !autoplay;
    if (autoplay) {
      video.play().catch(() => { video.controls = true; });
    } else if (wasAutoplay) {
      video.pause();
      video.load();
    }
  };
  motion.addEventListener('change', update);
  update();
})();`;

export function mountDemoVideo(app: Express) {
  for (const asset of [demoVideo, demoPoster]) {
    app.get(asset.url, (_req, res) =>
      res.set("Cache-Control", "public, max-age=31536000, immutable")
        .type(asset.type).sendFile(asset.path),
    );
  }
  app.use([demoVideo.url, demoPoster.url],
    (err: { status?: number }, _req: Request, res: Response, next: NextFunction) => {
      if (err.status === 416 || err.status === 412)
        res.set("Cache-Control", "no-store").status(err.status).end();
      else next(err);
    });
  app.get("/demo-video.js", (_req, res) => res.type("js").send(demoVideoJs));
}
