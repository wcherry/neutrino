/** The part of `@vladmandic/face-api` that `faceWorker.ts` uses. See the alias in `next.config.ts`. */
declare module 'face-api' {
  interface Tensor { dispose(): void }
  export type WeightsManifest = { weights: unknown[] }[];
  export interface FaceNet { loadFromWeightMap(weights: unknown): void }
  interface Seen {
    detection: { score: number; box: { x: number; y: number; width: number; height: number } };
    descriptor: Float32Array;
  }
  export const tf: {
    setBackend(name: 'webgl' | 'cpu'): Promise<boolean>;
    ready(): Promise<void>;
    io: { decodeWeights(bytes: ArrayBuffer, weights: unknown[]): unknown };
    browser: { fromPixels(pixels: ImageData): Tensor };
  };
  export const env: { setEnv(env: object): void; createNodejsEnv(): object };
  export const nets: Record<'ssdMobilenetv1' | 'faceLandmark68Net' | 'faceRecognitionNet', FaceNet>;
  export class SsdMobilenetv1Options { constructor(options: { minConfidence: number }) }
  export function detectAllFaces(picture: Tensor, options: SsdMobilenetv1Options): {
    withFaceLandmarks(): { withFaceDescriptors(): Promise<Seen[]> };
  };
}
