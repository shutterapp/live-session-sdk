import type { JsonObject } from "@shutter-studio/live-session-sdk";

const promptLines = ["Say:", "- 'start recording'", "- 'stop recording'", "- 'finish session'"];
const frameWidth = 1280;
const frameHeight = 720;

export function producerVideo() {
  const canvas = document.createElement("canvas");
  canvas.width = frameWidth;
  canvas.height = frameHeight;
  document.body.append(canvas);
  const ctx = canvas.getContext("2d")!;
  const reducedMotion = matchMedia("(prefers-reduced-motion: reduce)");
  const blue = "#197bb8";
  let caption = "",
    speaker = "",
    speakingUntil = 0,
    available = true;
  let outgoing: MediaStreamAudioSourceNode | undefined, meter: AnalyserNode | undefined;
  const samples = new Float32Array(1024);
  let voice = 0;
  let safeWidth = frameWidth,
    safeHeight = frameHeight;
  function draw() {
    const now = performance.now();
    const speaking = available && now < speakingUntil;
    const status = !available ? "Transcription offline" : speaking ? "Speaking" : "Listening";
    canvas.setAttribute(
      "aria-label",
      [promptLines.join("\n"), status, speaker, caption].filter(Boolean).join("\n"),
    );
    ctx.fillStyle = blue;
    ctx.fillRect(0, 0, frameWidth, frameHeight);

    // Reflow within the safe area and scale uniformly when the text needs more room.
    const scale = Math.min(safeWidth / 640, safeHeight / frameHeight, 1);
    if (!scale) return;

    // Bound the logical drawing area even when a reported tile is extremely thin.
    const width = Math.min(safeWidth / scale, frameWidth * 2);
    const height = Math.min(safeHeight / scale, frameHeight * 2);
    const centerX = width / 2;
    const centerY = height / 2;
    ctx.save();
    ctx.translate((frameWidth - width * scale) / 2, (frameHeight - height * scale) / 2);
    ctx.scale(scale, scale);
    ctx.beginPath();
    ctx.rect(0, 0, width, height);
    ctx.clip();

    let rms = 0;
    if (meter) {
      meter.getFloatTimeDomainData(samples);
      for (const sample of samples) rms += sample * sample;
      rms = Math.sqrt(rms / samples.length);
    }
    const target = Math.min(1, Math.max(0, rms - 0.005) * 9);
    voice += (target - voice) * (target > voice ? 0.65 : 0.28);
    const motion = reducedMotion.matches ? 0 : voice;
    const phase = reducedMotion.matches ? 0 : (2 * Math.PI * now) / 2600;
    const radius =
      58 + (reducedMotion.matches ? 0 : 1.8 * Math.sin((2 * Math.PI * now) / 2200)) + 11 * motion;
    const wave = (amplitude: number, offset: number, color: string, lineWidth: number) => {
      ctx.strokeStyle = color;
      ctx.lineWidth = lineWidth;
      ctx.beginPath();
      for (const [start, end] of [
        [0, centerX - radius],
        [centerX + radius, width],
      ] as const) {
        for (let x = start; x < end; x += 3) {
          const envelope = Math.min(1, Math.max(0, Math.abs(x - centerX) - radius) / 96);
          const y =
            centerY +
            envelope *
              amplitude *
              Math.sin(x / 47 + phase + offset) *
              (0.72 + 0.28 * Math.cos(x / 105));
          if (x === start) ctx.moveTo(x, y);
          else ctx.lineTo(x, y);
        }
        if (start === 0) ctx.lineTo(end, centerY);
      }
      ctx.stroke();
    };
    wave(3 + motion * 12, 1.8, "#7bbad9", 2);
    wave(5 + motion * 22, 0, "#e5f4fb", 3);
    ctx.beginPath();
    ctx.arc(centerX, centerY, radius, 0, 2 * Math.PI);
    ctx.strokeStyle = "#a5d6ea";
    ctx.lineWidth = 2;
    ctx.stroke();
    for (const offset of [0, 0.5]) {
      const ripple = (phase / (2 * Math.PI) + offset) % 1;
      ctx.beginPath();
      ctx.arc(centerX, centerY, radius + 46 * ripple, 0, 2 * Math.PI);
      ctx.strokeStyle = `rgba(186, 222, 244, ${0.38 * (1 - ripple)})`;
      ctx.lineWidth = 1.5;
      ctx.stroke();
    }
    ctx.beginPath();
    ctx.arc(centerX, centerY, 42, 0, 2 * Math.PI);
    ctx.arc(centerX, centerY, 12, 0, 2 * Math.PI, true);
    ctx.fillStyle = "#fff";
    ctx.fill("evenodd");

    ctx.textAlign = "left";
    const widthFraction = Math.min(width / frameWidth, 1);
    const textLeft = 84 * widthFraction;
    ctx.font = "600 48px system-ui, sans-serif";
    promptLines.forEach((line, i) => ctx.fillText(line, textLeft, 66 + i * 54));
    if (caption) {
      const lineWidth = Math.min(frameWidth, width) - textLeft * 2;
      const lastBaseline = height - 125 + 80 * (1 - widthFraction);
      let y = centerY + 115;
      ctx.font = "400 21px Arial, sans-serif";
      const nameWidth = Math.min(ctx.measureText(speaker).width, 280);
      ctx.fillStyle = "#d4ecf7";
      ctx.fillText(speaker, textLeft, y, 280);

      ctx.font = "400 32px system-ui, sans-serif";
      ctx.fillStyle = "#fff";
      let inset = nameWidth + 12,
        line = "";
      for (const word of caption.trim().split(/\s+/)) {
        const next = line ? `${line} ${word}` : word;
        if (line && ctx.measureText(next).width > lineWidth - inset) {
          if (y + 40 > lastBaseline) {
            line += "…";
            break;
          }
          ctx.fillText(line, textLeft + inset, y, lineWidth - inset);
          inset = 0;
          y += 40;
          line = word;
        } else line = next;
      }
      ctx.fillText(line, textLeft + inset, y, lineWidth - inset);
    }
    ctx.font = "18px system-ui, sans-serif";
    ctx.fillText(`•  ${status}`, width - 394, height - 55);
    ctx.fillText("CS Producer", 14, height - 15);
    ctx.restore();
  }
  draw();
  const track = canvas.captureStream(15).getVideoTracks()[0]!;
  const timer = setInterval(draw, 1000 / 15);
  return {
    track,
    observeOutgoingAudio(audio: AudioContext, stream: MediaStream) {
      outgoing = audio.createMediaStreamSource(stream);
      meter = audio.createAnalyser();
      meter.fftSize = samples.length;
      outgoing.connect(meter);
    },
    update(change: JsonObject) {
      const range = change.viewerAspectRange;
      if (range === null) {
        safeWidth = frameWidth;
        safeHeight = frameHeight;
      } else if (Array.isArray(range)) {
        const [narrowest, widest] = range;
        // Centered cover crops share the narrowest width and the shortest height.
        safeWidth = Math.min(frameWidth, frameHeight * narrowest);
        safeHeight = Math.min(frameHeight, frameWidth / widest);
      }
      if (typeof change.transcriptionAvailable === "boolean")
        available = change.transcriptionAvailable;
      if (typeof change.caption === "string" && change.caption.trim()) {
        caption = change.caption;
        speaker = typeof change.speaker === "string" ? change.speaker : "Guest";
        speakingUntil = performance.now() + Math.min(5500, Math.max(1600, caption.length * 65));
      }
    },
    stop() {
      clearInterval(timer);
      outgoing?.disconnect();
      meter?.disconnect();
      track.stop();
      canvas.remove();
    },
  };
}
