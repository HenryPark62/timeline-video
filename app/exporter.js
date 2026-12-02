// Renders a scene frame by frame and encodes it to MP4 inside the browser.

import {
  BufferTarget,
  CanvasSource,
  Mp4OutputFormat,
  Output,
  QUALITY_HIGH,
  Quality,
  getFirstEncodableVideoCodec,
} from './vendor/mediabunny.min.mjs';

/**
 * Mediabunny sets the bitrate from the picture size alone, so at 60fps each frame got half
 * the data and 1440p looked worse. Quality 0.9 asks for about 1.5x the bitrate of 'high'.
 */
const qualityFor = (fps) => (fps > 30 ? new Quality(0.9) : QUALITY_HIGH);

/** Let the page handle clicks and repaint. Unlike timers, this isn't slowed in background tabs. */
function breathe() {
  return new Promise((resolve) => {
    const { port1, port2 } = new MessageChannel();
    port1.onmessage = () => {
      port1.close();
      resolve();
    };
    port2.postMessage(null);
  });
}

/** Returns { blob, mapErrors }. */
export async function exportVideo(renderer, scene, { signal, onProgress }) {
  const { width, height } = renderer.canvas;
  const quality = qualityFor(scene.fps);
  const codec =
    typeof VideoEncoder === 'undefined'
      ? null
      : await getFirstEncodableVideoCodec(['avc', 'vp9', 'av1'], { width, height, quality });
  if (!codec) {
    throw new Error('이 브라우저에서는 영상을 만들 수 없어요. 최신 Chrome이나 Edge로 열어 주세요.');
  }

  const output = new Output({ format: new Mp4OutputFormat(), target: new BufferTarget() });
  const source = new CanvasSource(renderer.canvas, { codec, quality });
  output.addVideoTrack(source, { frameRate: scene.fps });

  try {
    await output.start();
    renderer.mapErrors = 0;
    // Load the first view and let its labels fade in before recording starts.
    await renderer.draw(scene, 0, { wait: true, signal });
    for (let i = 0; i < 4; i++) await renderer.draw(scene, 0, { elapsed: 150, wait: true, signal });

    for (let n = 0; n < scene.totalFrames; n++) {
      signal.throwIfAborted();
      await renderer.draw(scene, n, { elapsed: 1000 / scene.fps, wait: true, signal });
      await source.add(n / scene.fps, 1 / scene.fps);
      onProgress(n + 1, scene.totalFrames);
      await breathe();
    }
    await output.finalize();
  } catch (err) {
    await output.cancel();
    throw err;
  }
  return { blob: new Blob([output.target.buffer], { type: 'video/mp4' }), mapErrors: renderer.mapErrors };
}
