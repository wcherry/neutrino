/**
 * Finds the faces in a picture, off the page's thread. Pictures come in decrypted and only
 * positions and prints go out; nothing here talks to the server except to fetch its own model files.
 */
import * as faceapi from 'face-api';
import detectorFiles from '@vladmandic/face-api/model/ssd_mobilenetv1_model-weights_manifest.json';
import landmarkFiles from '@vladmandic/face-api/model/face_landmark_68_model-weights_manifest.json';
import printFiles from '@vladmandic/face-api/model/face_recognition_model-weights_manifest.json';
import type { FaceNet, WeightsManifest } from 'face-api';
import type { FaceRequest, FaceReply } from './faceFinder';

const { tf, nets } = faceapi;

/** Faces much smaller than this say too little about whose they are. */
const LONGEST_EDGE = 1600;
const SMALLEST_FACE = 36;
const SUREST = 0.6;

let ready: Promise<void> | undefined;

function start(): Promise<void> {
  return (ready ??= (async () => {
    // The library knows pages and Node, not workers. It is only given numbers, so this is enough.
    faceapi.env.setEnv({
      ...faceapi.env.createNodejsEnv(),
      Canvas: OffscreenCanvas,
      CanvasRenderingContext2D: OffscreenCanvasRenderingContext2D,
      ImageData,
    });
    // The graphics chip where there is one a worker may use.
    if (!(await tf.setBackend('webgl').catch(() => false))) await tf.setBackend('cpu');
    await tf.ready();
    const load = async (net: FaceNet, url: URL, manifest: WeightsManifest) => {
      const res = await fetch(url);
      if (!res.ok) throw new Error(`Could not load the face model (${res.status})`);
      net.loadFromWeightMap(tf.io.decodeWeights(await res.arrayBuffer(), manifest[0]!.weights));
    };
    await Promise.all([
      load(nets.ssdMobilenetv1, new URL('@vladmandic/face-api/model/ssd_mobilenetv1_model.bin', import.meta.url), detectorFiles),
      load(nets.faceLandmark68Net, new URL('@vladmandic/face-api/model/face_landmark_68_model.bin', import.meta.url), landmarkFiles),
      load(nets.faceRecognitionNet, new URL('@vladmandic/face-api/model/face_recognition_model.bin', import.meta.url), printFiles),
    ]);
  })().catch((e) => {
    ready = undefined;
    throw e;
  }));
}

async function find(picture: Blob): Promise<FaceReply> {
  await start();
  let bitmap: ImageBitmap;
  try {
    bitmap = await createImageBitmap(picture);
  } catch {
    return { unreadable: true };
  }
  const scale = Math.min(1, LONGEST_EDGE / Math.max(bitmap.width, bitmap.height));
  const canvas = new OffscreenCanvas(Math.max(1, Math.round(bitmap.width * scale)), Math.max(1, Math.round(bitmap.height * scale)));
  const ctx = canvas.getContext('2d', { willReadFrequently: true })!;
  ctx.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
  bitmap.close();
  const { width, height } = canvas;
  const pixels = tf.browser.fromPixels(ctx.getImageData(0, 0, width, height));
  try {
    const seen = await faceapi
      .detectAllFaces(pixels, new faceapi.SsdMobilenetv1Options({ minConfidence: SUREST }))
      .withFaceLandmarks()
      .withFaceDescriptors();
    return {
      ratio: width / height,
      faces: seen
        .filter(({ detection: { box } }) => Math.min(box.width, box.height) >= SMALLEST_FACE)
        .map(({ detection: { box, score }, descriptor }) => ({
          box: { x: box.x / width, y: box.y / height, w: box.width / width, h: box.height / height },
          score,
          print: descriptor,
        })),
    };
  } finally {
    pixels.dispose();
  }
}

self.onmessage = async ({ data }: MessageEvent<FaceRequest>) => {
  let reply: FaceReply;
  try {
    reply = await find(data.picture);
  } catch (e) {
    reply = { error: e instanceof Error ? e.message : String(e) };
  }
  self.postMessage(reply);
};
