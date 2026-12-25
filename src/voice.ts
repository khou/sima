import express, { type Express, type RequestHandler } from "express";
import { rateLimit } from "express-rate-limit";

// Mono 16-bit PCM lets us enforce duration by byte count without trusting client metadata.
const sampleRate = 16000;
const maxBytes = 60 * sampleRate * 2;

export function mountTranscription(app: Express, ownerPosts: RequestHandler, endpoint: string, key: string) {
  const clips = rateLimit({
    windowMs: 60_000, limit: 20, legacyHeaders: false,
    keyGenerator: (_req, res) => res.locals.s.workspace_id,
  });
  app.post("/api/transcribe", ownerPosts, clips, express.raw({ type: "audio/pcm", limit: maxBytes, inflate: false }), async (req, res) => {
    const pcm: Buffer<ArrayBuffer> = req.body;
    if (!Buffer.isBuffer(pcm) || !pcm.length || pcm.length % 2) {
      res.sendStatus(400);
      return;
    }
    // Wrap the samples in a WAV file in memory for the transcription provider.
    const header = Buffer.alloc(44);
    header.write("RIFF");
    header.writeUInt32LE(36 + pcm.length, 4);
    header.write("WAVEfmt ", 8);
    header.writeUInt32LE(16, 16);
    header.writeUInt16LE(1, 20);
    header.writeUInt16LE(1, 22);
    header.writeUInt32LE(sampleRate, 24);
    header.writeUInt32LE(sampleRate * 2, 28);
    header.writeUInt16LE(2, 32);
    header.writeUInt16LE(16, 34);
    header.write("data", 36);
    header.writeUInt32LE(pcm.length, 40);
    const form = new FormData();
    form.set("file", new Blob([header, pcm], { type: "audio/wav" }), "clip.wav");
    form.set("model", "gpt-transcribe");
    try {
      const response = await fetch(endpoint, {
        method: "POST", headers: { Authorization: "Bearer " + key }, body: form,
        redirect: "error", signal: AbortSignal.timeout(30000),
      });
      if (!response.ok) {
        await response.body?.cancel();
        res.sendStatus(502);
        return;
      }
      const { text } = await response.json();
      if (typeof text !== "string") res.sendStatus(502);
      else res.json({ text });
    } catch {
      res.sendStatus(502);
    } finally {
      pcm.fill(0);
      form.delete("file");
    }
  });
}

export const mic = `<button type="button" class="mic" aria-label="Dictate" title="Hold to dictate or tap to start and stop" aria-pressed="false">
  <svg aria-hidden="true" width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round">
    <rect x="9" y="2" width="6" height="13" rx="3"/><path d="M5 11v1a7 7 0 0 0 14 0v-1M12 19v3"/>
  </svg></button><small class="voice-status" role="status"></small>`;

export const voiceJs = `(() => {
  const Speech = window.SpeechRecognition || window.webkitSpeechRecognition;
  const endpoint = document.querySelector('main').dataset.transcribe;
  if (!Speech && !(endpoint && window.MediaRecorder && navigator.mediaDevices?.getUserMedia && window.OfflineAudioContext)) return;
  document.documentElement.classList.add('can-dictate');
  let active;
  const start = async button => {
    const input = button.previousElementSibling;
    const status = button.nextElementSibling;
    const session = { button };
    active = session;
    button.setAttribute('aria-pressed', 'true');
    status.textContent = 'Listening…';
    const finish = (message = '') => {
      if (active !== session) return;
      clearTimeout(session.timer);
      button.setAttribute('aria-pressed', 'false');
      status.textContent = message;
      active = undefined;
    };
    session.finish = finish;
    const fail = () => finish('Dictation failed. Check microphone access or type instead.');
    const insert = text => {
      if (active !== session || !text.trim()) return;
      const next = input.value + (input.value && !input.value.endsWith(' ') ? ' ' : '') + text.trim();
      if (next.length > input.maxLength) {
        finish('Speech too long. Try a shorter phrase.');
        session.stop();
        return;
      }
      input.value = next;
      input.dataset.voice = '';
      input.dispatchEvent(new Event('input', { bubbles: true }));
    };
    let tracks;
    const release = () => tracks?.forEach(track => track.stop());
    session.stop = () => finish();
    try {
      if (Speech) {
        const speech = new Speech();
        speech.lang = navigator.language;
        speech.continuous = true;
        speech.onresult = event => {
          for (let i = event.resultIndex || 0; i < event.results.length; i++) {
            if (event.results[i].isFinal !== false) insert(event.results[i][0].transcript);
          }
        };
        speech.onerror = fail;
        speech.onend = () => finish();
        session.stop = () => {
          if (active !== session) return speech.abort();
          if (session.stopping) return;
          session.stopping = true;
          clearTimeout(session.timer);
          status.textContent = 'Finishing dictation…';
          // Give final results time to arrive even if the browser never signals end.
          session.timer = setTimeout(() => {
            finish('Dictation timed out. Check your draft before sending.');
            speech.abort();
          }, 2500);
          speech.stop();
        };
        speech.start();
      } else {
        const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
        tracks = stream.getTracks();
        if (active !== session) return release();
        const recorder = new MediaRecorder(stream);
        const chunks = [];
        recorder.ondataavailable = event => chunks.push(event.data);
        recorder.onerror = () => { release(); fail(); };
        recorder.onstop = async () => {
          release();
          if (active !== session) return;
          status.textContent = 'Transcribing…';
          try {
            const clip = new Blob(chunks);
            if (clip.size > 5000000) return finish('Clip too large. Try a shorter phrase.');
            const context = new OfflineAudioContext(1, 1, ${sampleRate});
            const audio = await context.decodeAudioData(await clip.arrayBuffer());
            if (active !== session) return;
            const samples = audio.getChannelData(0).subarray(0, ${maxBytes / 2});
            const pcm = Int16Array.from(samples, n => Math.max(-1, Math.min(1, n)) * 32767);
            const response = await fetch(endpoint, {
              method: 'POST', body: pcm, signal: AbortSignal.timeout(35000),
              headers: { 'Content-Type': 'audio/pcm', 'X-CSRF-Token': button.form.elements.csrf.value }
            });
            if (response.status === 429) return finish('Too many clips. Try again in a minute.');
            if (!response.ok) return fail();
            insert((await response.json()).text);
            finish();
          } catch { fail(); }
        };
        recorder.start();
        session.stop = () => {
          if (recorder.state !== 'inactive') recorder.stop();
          release();
        };
      }
      if (active === session) session.timer = setTimeout(session.stop, 60000);
    } catch {
      release();
      fail();
    }
  };
  const toggle = button => {
    if (!active) start(button);
    else if (active.button === button) active.stop();
  };
  document.addEventListener('pointerdown', event => {
    const button = event.target.closest('.mic');
    if (!button || button.disabled || !event.isPrimary || event.button !== 0) return;
    button.setPointerCapture(event.pointerId);
    toggle(button);
    if (active?.button === button) active.pressedAt = event.timeStamp;
  });
  for (const type of ['pointerup', 'pointercancel']) {
    document.addEventListener(type, event => {
      if (active && event.target.closest('.mic') === active.button &&
          (type === 'pointercancel' || event.timeStamp - active.pressedAt >= 300)) active.stop();
    });
  }
  document.addEventListener('click', event => {
    const button = event.target.closest('.mic');
    if (button && (!event.detail || !window.PointerEvent)) toggle(button);
  });
  document.addEventListener('contextmenu', event => {
    if (event.target.closest('.mic')) event.preventDefault();
  });
  document.addEventListener('submit', event => {
    if (active && active.button.form === event.target) {
      event.preventDefault();
      event.stopImmediatePropagation();
      active.stop();
    }
  }, true);
  document.addEventListener('input', event => {
    if (!event.target.value) delete event.target.dataset.voice;
  });
  document.addEventListener('reset', event => {
    for (const input of event.target.querySelectorAll('[data-voice]')) delete input.dataset.voice;
    for (const status of event.target.querySelectorAll('.voice-status')) status.textContent = '';
  });
  const cancel = () => {
    if (!active) return;
    const session = active;
    session.finish();
    session.stop();
  };
  document.addEventListener('close', event => {
    if (active && event.target.contains(active.button)) cancel();
  }, true);
  window.addEventListener('pagehide', cancel);
})();`;
