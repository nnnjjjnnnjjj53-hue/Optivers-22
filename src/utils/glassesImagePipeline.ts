import * as ort from 'onnxruntime-web/webgpu';
import { FrameCat, FrameMaterial, FrameType, LensRegionBox, ModelCalibration } from '../types';
import { idbGetCachedModel, idbPutCachedModel } from './indexedDbStore';

// Commercial-permissive Open-Source Segmentation Model:
// U²-Net Portable (xuebinqin/U-2-Net — Apache-2.0 License) running locally via onnxruntime-web (MIT License).
// WebGPU execution provider is preferred, with automatic WASM fallback.
export const SEGMENTATION_MODEL_ID = 'u2netp-apache-2.0';
export const SEGMENTATION_MODEL_URL = 'https://huggingface.co/tomjackson2023/rembg/resolve/main/u2netp.onnx';
const ORT_WASM_CDN_FALLBACK = 'https://cdn.jsdelivr.net/npm/onnxruntime-web@1.31.1/dist/';
const U2NET_INPUT_SIZE = 320;
const STUDIO_BG_HEX = '#F8F7F4';

export type SegmentationBackend = 'webgpu' | 'wasm' | 'fallback';
export type PipelineQuality = 'good' | 'check';

export interface RGBColor {
  r: number;
  g: number;
  b: number;
}

export interface RenderedWebpAsset {
  blob: Blob;
  dataUrl: string;
  width: number;
  height: number;
  ext: 'webp' | 'png';
}

export interface QualityAssessment {
  quality: PipelineQuality;
  confidenceScore: number;
  transparentFrameDetected: boolean;
  fgRatio: number;
  reasons: string[];
  noteAr?: string;
}

export interface ProcessGlassesImageOptions {
  category?: FrameCat;
  material?: FrameMaterial;
  frameWidthMm?: number;
  opticalDimensions?: string;
  fitScale?: number;
  eyeLineOffset?: number;
  angleType?: 'front' | 'angled45';
  maxSidePx?: number;
  skipNeuralModel?: boolean;
  inputAlreadyCut?: boolean;
  onStage?: (stageLabelAr: string) => void;
}

export interface ProcessedGlassesResult {
  storeImage: RenderedWebpAsset;
  cutoutImage: RenderedWebpAsset;
  lensMask: { blob: Blob; dataUrl: string };
  quality: PipelineQuality;
  qualityAssessment: QualityAssessment;
  qualityNoteAr?: string;
  backendUsed: SegmentationBackend;
  deskewAngleDeg: number;
  width: number;
  height: number;
  aspectRatio: number;
  sampledFrameColor: string;
  sampledLensColor: string;
  detectedCat: FrameCat;
  detectedMaterial: FrameMaterial;
  detectedType: FrameType;
  leftLensBox: LensRegionBox;
  rightLensBox: LensRegionBox;
  calibration: ModelCalibration;
}

type AnyCanvas = OffscreenCanvas | HTMLCanvasElement;
type AnyCtx = OffscreenCanvasRenderingContext2D | CanvasRenderingContext2D;

function isOffscreenSupported(): boolean {
  return typeof OffscreenCanvas !== 'undefined';
}

function createWorkCanvas(w: number, h: number): AnyCanvas {
  const cw = Math.max(1, Math.round(w));
  const ch = Math.max(1, Math.round(h));
  if (isOffscreenSupported()) {
    return new OffscreenCanvas(cw, ch);
  }
  const c = document.createElement('canvas');
  c.width = cw;
  c.height = ch;
  return c;
}

function get2dCtx(canvas: AnyCanvas): AnyCtx {
  const ctx = canvas.getContext('2d', { willReadFrequently: true } as CanvasRenderingContext2DSettings);
  if (!ctx) throw new Error('2D Canvas context unavailable');
  return ctx as AnyCtx;
}

function releaseCanvas(c: AnyCanvas | null | undefined): void {
  if (!c) return;
  try {
    c.width = 0;
    c.height = 0;
  } catch {
    // ignore
  }
}

async function canvasToBlobUniversal(
  canvas: AnyCanvas,
  mime = 'image/webp',
  quality = 0.88
): Promise<Blob> {
  if (typeof OffscreenCanvas !== 'undefined' && canvas instanceof OffscreenCanvas) {
    return canvas.convertToBlob({ type: mime, quality });
  }
  const htmlCanvas = canvas as HTMLCanvasElement;
  return new Promise((resolve, reject) => {
    htmlCanvas.toBlob(
      (b) => {
        if (b) resolve(b);
        else reject(new Error('Canvas toBlob failed'));
      },
      mime,
      quality
    );
  });
}

async function blobToDataUrl(blob: Blob): Promise<string> {
  if (typeof FileReader !== 'undefined') {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result || ''));
      reader.onerror = () => reject(new Error('FileReader failed'));
      reader.readAsDataURL(blob);
    });
  }
  const buf = new Uint8Array(await blob.arrayBuffer());
  let bin = '';
  const chunk = 0x8000;
  for (let i = 0; i < buf.length; i += chunk) {
    bin += String.fromCharCode(...buf.subarray(i, i + chunk));
  }
  return `data:${blob.type || 'image/webp'};base64,${btoa(bin)}`;
}

async function exportWebpAsset(canvas: AnyCanvas, quality = 0.88): Promise<RenderedWebpAsset> {
  let blob: Blob;
  let ext: 'webp' | 'png' = 'webp';
  try {
    blob = await canvasToBlobUniversal(canvas, 'image/webp', quality);
    if (!blob || blob.size === 0 || blob.type !== 'image/webp') {
      throw new Error('WebP unavailable');
    }
  } catch {
    blob = await canvasToBlobUniversal(canvas, 'image/png', 1);
    ext = 'png';
  }
  const dataUrl = await blobToDataUrl(blob);
  return {
    blob,
    dataUrl,
    width: canvas.width,
    height: canvas.height,
    ext,
  };
}

/**
 * Pure dimension scaler capping longest side to `maxSidePx` (default 1024px) while preserving aspect ratio.
 */
export function computeDownscaledDimensions(
  srcWidth: number,
  srcHeight: number,
  maxSidePx = 1024
): { width: number; height: number } {
  const w = Math.max(1, srcWidth);
  const h = Math.max(1, srcHeight);
  const longest = Math.max(w, h);
  if (longest <= maxSidePx) {
    return { width: Math.round(w), height: Math.round(h) };
  }
  const scale = maxSidePx / longest;
  return {
    width: Math.max(1, Math.round(w * scale)),
    height: Math.max(1, Math.round(h * scale)),
  };
}

/**
 * Reads JPEG EXIF Orientation tag (1..8) from raw file bytes so rotated phone photos upright properly
 * even in environments where `imageOrientation: 'from-image'` isn't applied automatically.
 */
export function parseExifOrientationFromBytes(bytes: Uint8Array): number {
  if (bytes.length < 12 || bytes[0] !== 0xff || bytes[1] !== 0xd8) return 1;
  let offset = 2;
  while (offset + 4 < bytes.length) {
    if (bytes[offset] !== 0xff) break;
    const marker = bytes[offset + 1];
    offset += 2;
    if (marker === 0xda || marker === 0xd9) break;
    const segLen = (bytes[offset] << 8) | bytes[offset + 1];
    if (segLen < 2 || offset + segLen > bytes.length) break;

    if (marker === 0xe1 && segLen >= 14) {
      // Check "Exif\0\0"
      if (
        bytes[offset + 2] === 0x45 &&
        bytes[offset + 3] === 0x78 &&
        bytes[offset + 4] === 0x69 &&
        bytes[offset + 5] === 0x66 &&
        bytes[offset + 6] === 0x00 &&
        bytes[offset + 7] === 0x00
      ) {
        const tiffStart = offset + 8;
        const little = bytes[tiffStart] === 0x49 && bytes[tiffStart + 1] === 0x49;
        const readU16 = (pos: number) =>
          little ? bytes[pos] | (bytes[pos + 1] << 8) : (bytes[pos] << 8) | bytes[pos + 1];
        const readU32 = (pos: number) =>
          little
            ? (bytes[pos] | (bytes[pos + 1] << 8) | (bytes[pos + 2] << 16) | (bytes[pos + 3] << 24)) >>> 0
            : ((bytes[pos] << 24) | (bytes[pos + 1] << 16) | (bytes[pos + 2] << 8) | bytes[pos + 3]) >>> 0;

        const firstIfdOffset = readU32(tiffStart + 4);
        const ifdPos = tiffStart + firstIfdOffset;
        if (ifdPos + 2 < bytes.length) {
          const entries = readU16(ifdPos);
          for (let i = 0; i < entries; i++) {
            const ent = ifdPos + 2 + i * 12;
            if (ent + 12 > bytes.length) break;
            const tag = readU16(ent);
            if (tag === 0x0112) {
              const val = readU16(ent + 8);
              return val >= 1 && val <= 8 ? val : 1;
            }
          }
        }
      }
    }
    offset += segLen;
  }
  return 1;
}

async function decodeAndDownscaleWithExif(source: Blob, maxSidePx = 1024): Promise<AnyCanvas> {
  // Modern browsers & Workers support EXIF-aware createImageBitmap directly
  if (typeof createImageBitmap === 'function') {
    let bitmap: ImageBitmap | null = null;
    try {
      bitmap = await createImageBitmap(source, { imageOrientation: 'from-image' });
    } catch {
      try {
        bitmap = await createImageBitmap(source);
      } catch {
        bitmap = null;
      }
    }
    if (bitmap) {
      try {
        const { width, height } = computeDownscaledDimensions(bitmap.width, bitmap.height, maxSidePx);
        const canvas = createWorkCanvas(width, height);
        const ctx = get2dCtx(canvas);
        ctx.imageSmoothingEnabled = true;
        ctx.imageSmoothingQuality = 'high';
        ctx.drawImage(bitmap, 0, 0, width, height);
        return canvas;
      } finally {
        try {
          bitmap.close();
        } catch {
          // ignore
        }
      }
    }
  }

  // Fallback for DOM HTMLImageElement (main thread without ImageBitmap orientation support)
  const headBytes = new Uint8Array(await source.slice(0, 65536).arrayBuffer());
  const orientation = parseExifOrientationFromBytes(headBytes);
  const url = URL.createObjectURL(source);
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error('تعذر قراءة ملف الصورة'));
      el.src = url;
    });
    const rawW = img.naturalWidth || img.width || 1;
    const rawH = img.naturalHeight || img.height || 1;
    const swapped = orientation >= 5 && orientation <= 8;
    const target = computeDownscaledDimensions(swapped ? rawH : rawW, swapped ? rawW : rawH, maxSidePx);
    const canvas = createWorkCanvas(target.width, target.height);
    const ctx = get2dCtx(canvas);
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';

    const drawW = swapped ? target.height : target.width;
    const drawH = swapped ? target.width : target.height;
    ctx.save();
    switch (orientation) {
      case 2:
        ctx.translate(target.width, 0);
        ctx.scale(-1, 1);
        break;
      case 3:
        ctx.translate(target.width, target.height);
        ctx.rotate(Math.PI);
        break;
      case 4:
        ctx.translate(0, target.height);
        ctx.scale(1, -1);
        break;
      case 5:
        ctx.rotate(0.5 * Math.PI);
        ctx.scale(1, -1);
        break;
      case 6:
        ctx.rotate(0.5 * Math.PI);
        ctx.translate(0, -target.width);
        break;
      case 7:
        ctx.rotate(0.5 * Math.PI);
        ctx.translate(target.height, -target.width);
        ctx.scale(-1, 1);
        break;
      case 8:
        ctx.rotate(-0.5 * Math.PI);
        ctx.translate(-target.height, 0);
        break;
      default:
        break;
    }
    ctx.drawImage(img, 0, 0, drawW, drawH);
    ctx.restore();
    return canvas;
  } finally {
    URL.revokeObjectURL(url);
  }
}

// Singleton ONNX Runtime session cache inside worker / thread
let ortSessionPromise: Promise<{ session: ort.InferenceSession; backend: SegmentationBackend } | null> | null = null;

function resolveWasmBaseUrl(): string {
  return ORT_WASM_CDN_FALLBACK;
}

async function fetchModelBufferWithCache(): Promise<ArrayBuffer> {
  const cached = await idbGetCachedModel(SEGMENTATION_MODEL_ID);
  if (cached && cached.byteLength > 1_000_000) {
    return cached;
  }

  const res = await fetch(SEGMENTATION_MODEL_URL, { mode: 'cors' });
  if (!res.ok) {
    throw new Error(`Model download failed: ${res.status}`);
  }
  const buf = await res.arrayBuffer();
  void idbPutCachedModel(SEGMENTATION_MODEL_ID, buf);
  return buf;
}

async function hasWorkingWebGpu(): Promise<boolean> {
  try {
    const nav = (globalThis as { navigator?: { gpu?: { requestAdapter: () => Promise<unknown> } } }).navigator;
    if (!nav?.gpu) return false;
    const adapter = await nav.gpu.requestAdapter();
    return Boolean(adapter);
  } catch {
    return false;
  }
}

async function getSegmentationSession(): Promise<{
  session: ort.InferenceSession;
  backend: SegmentationBackend;
} | null> {
  if (ortSessionPromise) return ortSessionPromise;

  ortSessionPromise = (async () => {
    try {
      const wasmPath = resolveWasmBaseUrl();
      ort.env.wasm.wasmPaths = wasmPath;
      ort.env.wasm.numThreads = (globalThis as { crossOriginIsolated?: boolean }).crossOriginIsolated ? 2 : 1;

      const modelBuffer = await fetchModelBufferWithCache();
      const webgpuReady = await hasWorkingWebGpu();

      if (webgpuReady) {
        try {
          const session = await ort.InferenceSession.create(modelBuffer, {
            executionProviders: ['webgpu', 'wasm'],
            graphOptimizationLevel: 'all',
          });
          return { session, backend: 'webgpu' as const };
        } catch {
          // Fall through cleanly to pure WASM EP
        }
      }

      const session = await ort.InferenceSession.create(modelBuffer, {
        executionProviders: ['wasm'],
        graphOptimizationLevel: 'all',
      });
      return { session, backend: 'wasm' as const };
    } catch {
      ortSessionPromise = null;
      return null;
    }
  })();

  return ortSessionPromise;
}

/**
 * Runs U²-Net (u2netp.onnx, Apache-2.0) local inference to produce a full-res [0..255] foreground mask.
 */
async function runLocalU2NetMask(
  sourceCanvas: AnyCanvas
): Promise<{ alphaMask: Uint8Array; backend: SegmentationBackend } | null> {
  const loaded = await getSegmentationSession();
  if (!loaded) return null;

  const { session, backend } = loaded;
  const srcW = sourceCanvas.width;
  const srcH = sourceCanvas.height;

  const prepCanvas = createWorkCanvas(U2NET_INPUT_SIZE, U2NET_INPUT_SIZE);
  const maskSmallCanvas = createWorkCanvas(U2NET_INPUT_SIZE, U2NET_INPUT_SIZE);
  const maskFullCanvas = createWorkCanvas(srcW, srcH);

  try {
    const prepCtx = get2dCtx(prepCanvas);
    prepCtx.imageSmoothingEnabled = true;
    prepCtx.imageSmoothingQuality = 'high';
    prepCtx.drawImage(sourceCanvas, 0, 0, U2NET_INPUT_SIZE, U2NET_INPUT_SIZE);
    const imgData = prepCtx.getImageData(0, 0, U2NET_INPUT_SIZE, U2NET_INPUT_SIZE).data;

    const totalSmall = U2NET_INPUT_SIZE * U2NET_INPUT_SIZE;
    const tensorData = new Float32Array(3 * totalSmall);
    const mean = [0.485, 0.456, 0.406];
    const std = [0.229, 0.224, 0.225];

    for (let p = 0; p < totalSmall; p++) {
      const i = p * 4;
      tensorData[p] = (imgData[i] / 255 - mean[0]) / std[0];
      tensorData[totalSmall + p] = (imgData[i + 1] / 255 - mean[1]) / std[1];
      tensorData[totalSmall * 2 + p] = (imgData[i + 2] / 255 - mean[2]) / std[2];
    }

    const inputName = session.inputNames[0] || 'input.1';
    const outputName = session.outputNames[0] || '1959';
    const inputTensor = new ort.Tensor('float32', tensorData, [1, 3, U2NET_INPUT_SIZE, U2NET_INPUT_SIZE]);
    const results = await session.run({ [inputName]: inputTensor });
    const outTensor = results[outputName];
    const rawOut = outTensor.data as Float32Array;

    let minVal = Infinity;
    let maxVal = -Infinity;
    for (let p = 0; p < totalSmall; p++) {
      const v = rawOut[p];
      if (v < minVal) minVal = v;
      if (v > maxVal) maxVal = v;
    }
    const span = Math.max(1e-5, maxVal - minVal);
    // Normalize saliency cleanly while preserving raw contrast when dynamic range is already high
    const needsRescale = maxVal > 1.05 || minVal < -0.05;

    const msCtx = get2dCtx(maskSmallCanvas);
    const msImg = msCtx.createImageData(U2NET_INPUT_SIZE, U2NET_INPUT_SIZE);
    for (let p = 0; p < totalSmall; p++) {
      const rawV = rawOut[p];
      const norm = needsRescale ? (rawV - minVal) / span : Math.max(0, Math.min(1, rawV));
      const a = Math.round(norm * 255);
      const i = p * 4;
      msImg.data[i] = a;
      msImg.data[i + 1] = a;
      msImg.data[i + 2] = a;
      msImg.data[i + 3] = 255;
    }
    msCtx.putImageData(msImg, 0, 0);

    const mfCtx = get2dCtx(maskFullCanvas);
    mfCtx.imageSmoothingEnabled = true;
    mfCtx.imageSmoothingQuality = 'high';
    mfCtx.drawImage(maskSmallCanvas, 0, 0, srcW, srcH);
    const mfData = mfCtx.getImageData(0, 0, srcW, srcH).data;

    const alphaMask = new Uint8Array(srcW * srcH);
    for (let p = 0; p < srcW * srcH; p++) {
      alphaMask[p] = mfData[p * 4];
    }
    return { alphaMask, backend };
  } catch {
    return null;
  } finally {
    releaseCanvas(prepCanvas);
    releaseCanvas(maskSmallCanvas);
    releaseCanvas(maskFullCanvas);
  }
}

function rgbDist(r1: number, g1: number, b1: number, r2: number, g2: number, b2: number): number {
  const dr = r1 - r2;
  const dg = g1 - g2;
  const db = b1 - b2;
  return Math.sqrt(dr * dr + dg * dg + db * db);
}

/**
 * Samples median background color from the four corners of the photo.
 */
export function sampleOuterCornerMedianColor(raw: Uint8ClampedArray, w: number, h: number): RGBColor {
  const patch = Math.max(2, Math.min(8, Math.floor(Math.min(w, h) * 0.04)));
  const rs: number[] = [];
  const gs: number[] = [];
  const bs: number[] = [];

  const sampleBox = (x0: number, y0: number) => {
    for (let dy = 0; dy < patch; dy++) {
      for (let dx = 0; dx < patch; dx++) {
        const x = Math.max(0, Math.min(w - 1, x0 + dx));
        const y = Math.max(0, Math.min(h - 1, y0 + dy));
        const i = (y * w + x) * 4;
        if (raw[i + 3] < 200) continue;
        rs.push(raw[i]);
        gs.push(raw[i + 1]);
        bs.push(raw[i + 2]);
      }
    }
  };

  sampleBox(0, 0);
  sampleBox(Math.max(0, w - patch), 0);
  sampleBox(0, Math.max(0, h - patch));
  sampleBox(Math.max(0, w - patch), Math.max(0, h - patch));

  if (!rs.length) return { r: 245, g: 245, b: 245 };
  rs.sort((a, b) => a - b);
  gs.sort((a, b) => a - b);
  bs.sort((a, b) => a - b);
  const m = Math.floor(rs.length / 2);
  return { r: rs[m], g: gs[m], b: bs[m] };
}

/**
 * Computes multi-channel Sobel-like gradient edge magnitude for crisp boundary stopping
 * on both high-contrast rims and subtle clear crystal acetate bevels.
 */
export function computeMultiChannelEdgeMap(raw: Uint8ClampedArray, w: number, h: number): Float32Array {
  const edgeMag = new Float32Array(w * h);
  for (let y = 1; y < h - 1; y++) {
    for (let x = 1; x < w - 1; x++) {
      const p = y * w + x;
      const l = (p - 1) * 4;
      const rt = (p + 1) * 4;
      const u = (p - w) * 4;
      const dn = (p + w) * 4;
      const ul = (p - w - 1) * 4;
      const ur = (p - w + 1) * 4;
      const dl = (p + w - 1) * 4;
      const dr = (p + w + 1) * 4;

      const gxR = -raw[ul] + raw[ur] - 2 * raw[l] + 2 * raw[rt] - raw[dl] + raw[dr];
      const gxG = -raw[ul + 1] + raw[ur + 1] - 2 * raw[l + 1] + 2 * raw[rt + 1] - raw[dl + 1] + raw[dr + 1];
      const gxB = -raw[ul + 2] + raw[ur + 2] - 2 * raw[l + 2] + 2 * raw[rt + 2] - raw[dl + 2] + raw[dr + 2];

      const gyR = -raw[ul] - 2 * raw[u] - raw[ur] + raw[dl] + 2 * raw[dn] + raw[dr];
      const gyG = -raw[ul + 1] - 2 * raw[u + 1] - raw[ur + 1] + raw[dl + 1] + 2 * raw[dn + 1] + raw[dr + 1];
      const gyB = -raw[ul + 2] - 2 * raw[u + 2] - raw[ur + 2] + raw[dl + 2] + 2 * raw[dn + 2] + raw[dr + 2];

      const maxChanGrad = Math.max(
        Math.hypot(gxR, gyR) * 0.25,
        Math.hypot(gxG, gyG) * 0.25,
        Math.hypot(gxB, gyB) * 0.25
      );
      edgeMag[p] = maxChanGrad;
    }
  }
  return edgeMag;
}

/**
 * Edge-Seeded Flood Fill starting STRICTLY from the 4 outer image borders and stopping
 * at outer frame edges (never performing global color/luma keying across interior pixels).
 */
export function buildEdgeSeededExteriorMask(
  raw: Uint8ClampedArray,
  w: number,
  h: number,
  outerBg: RGBColor = sampleOuterCornerMedianColor(raw, w, h),
  edgeMap?: Float32Array
): { exterior: Uint8Array; edgeMag: Float32Array; bgDist: Float32Array } {
  const total = w * h;
  const edgeMag = edgeMap || computeMultiChannelEdgeMap(raw, w, h);
  const bgDist = new Float32Array(total);
  for (let p = 0; p < total; p++) {
    const i = p * 4;
    bgDist[p] = rgbDist(raw[i], raw[i + 1], raw[i + 2], outerBg.r, outerBg.g, outerBg.b);
  }

  const exterior = new Uint8Array(total);
  const queue = new Int32Array(total);
  let head = 0;
  let tail = 0;

  const canSeedBorder = (p: number) => {
    if (exterior[p]) return false;
    const a = raw[p * 4 + 3];
    if (a < 24) return true;
    return bgDist[p] <= 38 && edgeMag[p] <= 24;
  };

  for (let x = 0; x < w; x++) {
    if (canSeedBorder(x)) {
      exterior[x] = 1;
      queue[tail++] = x;
    }
    const bot = (h - 1) * w + x;
    if (canSeedBorder(bot)) {
      exterior[bot] = 1;
      queue[tail++] = bot;
    }
  }
  for (let y = 1; y < h - 1; y++) {
    const left = y * w;
    if (canSeedBorder(left)) {
      exterior[left] = 1;
      queue[tail++] = left;
    }
    const right = y * w + w - 1;
    if (canSeedBorder(right)) {
      exterior[right] = 1;
      queue[tail++] = right;
    }
  }

  while (head < tail) {
    const p = queue[head++];
    const x = p % w;
    const y = (p - x) / w;
    const pi = p * 4;
    const pr = raw[pi];
    const pg = raw[pi + 1];
    const pb = raw[pi + 2];
    const pa = raw[pi + 3];

    const tryExpand = (np: number) => {
      if (exterior[np]) return;
      const ni = np * 4;
      const na = raw[ni + 3];
      if (na < 24) {
        exterior[np] = 1;
        queue[tail++] = np;
        return;
      }
      if (pa < 24 && bgDist[np] <= 36 && edgeMag[np] <= 20) {
        exterior[np] = 1;
        queue[tail++] = np;
        return;
      }
      const stepDiff = rgbDist(raw[ni], raw[ni + 1], raw[ni + 2], pr, pg, pb);
      // Stop right when touching frame edge or jumping across subtle crystal rim contrast
      if (bgDist[np] <= 34 && edgeMag[np] <= 21 && stepDiff <= 15) {
        exterior[np] = 1;
        queue[tail++] = np;
      }
    };

    if (x > 0) tryExpand(p - 1);
    if (x < w - 1) tryExpand(p + 1);
    if (y > 0) tryExpand(p - w);
    if (y < h - 1) tryExpand(p + w);
  }

  return { exterior, edgeMag, bgDist };
}

/**
 * Deterministic fallback mask when neural ONNX model cannot load offline or inside headless unit tests.
 * Uses border-only Edge-Seeded Flood Fill — never deletes interior light/crystal pixels globally.
 */
export function buildFallbackForegroundMask(
  raw: Uint8ClampedArray,
  w: number,
  h: number,
  outerBg: RGBColor = sampleOuterCornerMedianColor(raw, w, h)
): Uint8Array {
  const total = w * h;
  const mask = new Uint8Array(total);
  const { exterior, edgeMag, bgDist } = buildEdgeSeededExteriorMask(raw, w, h, outerBg);

  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const p = y * w + x;
      if (exterior[p]) {
        mask[p] = 0;
        continue;
      }
      const origA = raw[p * 4 + 3];
      const touchesExt =
        (x > 0 && exterior[p - 1] === 1) ||
        (x < w - 1 && exterior[p + 1] === 1) ||
        (y > 0 && exterior[p - w] === 1) ||
        (y < h - 1 && exterior[p + w] === 1);

      if (touchesExt && bgDist[p] <= 24 && edgeMag[p] < 24) {
        mask[p] = Math.min(origA, Math.max(96, Math.round(115 + edgeMag[p] * 4)));
      } else {
        mask[p] = origA;
      }
    }
  }
  return mask;
}

/**
 * Boosts alpha & subtle edge definition on transparent/crystal/light-gray acetate frame pixels
 * inside the isolated silhouette so crystal rims never disappear over skin.
 */
export function boostCrystalFrameVisibility(
  pixels: Uint8ClampedArray,
  rawRgba: Uint8ClampedArray,
  w: number,
  h: number,
  exteriorMask: Uint8Array,
  outerBg: RGBColor,
  edgeMap?: Float32Array
): void {
  const total = w * h;
  const edgeMag = edgeMap || computeMultiChannelEdgeMap(rawRgba, w, h);

  for (let p = 0; p < total; p++) {
    if (exteriorMask[p]) continue;
    const i = p * 4;
    const a = pixels[i + 3];
    if (a <= 16) continue;

    const r = pixels[i];
    const g = pixels[i + 1];
    const b = pixels[i + 2];
    const chroma = Math.max(r, g, b) - Math.min(r, g, b);
    const lum = 0.299 * r + 0.587 * g + 0.114 * b;
    const bgDiff = rgbDist(rawRgba[i], rawRgba[i + 1], rawRgba[i + 2], outerBg.r, outerBg.g, outerBg.b);

    // Clear / crystal / pale gray frame pixels get alpha & subtle contrast reinforcement
    if ((lum >= 165 && chroma <= 38) || (bgDiff <= 60 && chroma <= 42)) {
      const edgeBoost = Math.min(95, edgeMag[p] * 2.4);
      const contrastBoost = Math.min(70, bgDiff * 1.5);
      const boostedA = Math.min(252, Math.max(a, Math.round(168 + edgeBoost * 0.55 + contrastBoost * 0.45)));
      pixels[i + 3] = boostedA;

      // Subtle bevel edge contrast sharpening so crystal rim edges stand out cleanly over skin
      if (lum > 205 && edgeMag[p] >= 12) {
        const deepen = Math.min(22, Math.round(6 + edgeMag[p] * 0.35));
        pixels[i] = Math.max(0, r - deepen);
        pixels[i + 1] = Math.max(0, g - deepen);
        pixels[i + 2] = Math.max(0, b - deepen + 3);
      }
    }
  }
}

/**
 * Pure Inner Lens Contour Hollowing:
 *  - Detects both enclosed left & right lens apertures inside the frame silhouette.
 *  - Closes horizontal splits caused by folded temple arms behind clear lenses AND enclosed stickers/logos (`X-EYE`).
 *  - Clears EVERY pixel inside both lens openings to strict `Alpha = 0` (`RGBA(0,0,0,0)`), leaving frame-only `frontTexture`.
 *  - Outputs full `lensMaskPixels` + accurate `leftLensBox` & `rightLensBox` for the separate 3D PBR glass layer.
 */
export function hollowInnerLensApertures(
  workPixels: Uint8ClampedArray,
  rawRgba: Uint8ClampedArray,
  w: number,
  h: number,
  exterior: Uint8Array,
  outerBg: RGBColor,
  options: { category?: FrameCat; edgeMap?: Float32Array } = {}
): {
  lensMaskPixels: Uint8ClampedArray;
  detectedCat: FrameCat;
  sampledLensColor: string;
  leftLensBox: LensRegionBox;
  rightLensBox: LensRegionBox;
} {
  const total = w * h;
  const lensMaskPixels = new Uint8ClampedArray(total * 4);
  const edgeMag = options.edgeMap || computeMultiChannelEdgeMap(rawRgba, w, h);

  // Frame bounding box
  let fMinX = w;
  let fMaxX = -1;
  let fMinY = h;
  let fMaxY = -1;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const p = y * w + x;
      if (!exterior[p] && workPixels[p * 4 + 3] >= 40) {
        if (x < fMinX) fMinX = x;
        if (x > fMaxX) fMaxX = x;
        if (y < fMinY) fMinY = y;
        if (y > fMaxY) fMaxY = y;
      }
    }
  }

  const defaultLeft: LensRegionBox = { cx: 0.275, cy: 0.5, w: 0.34, h: 0.7 };
  const defaultRight: LensRegionBox = { cx: 0.725, cy: 0.5, w: 0.34, h: 0.7 };
  if (fMaxX <= fMinX || fMaxY <= fMinY) {
    return {
      lensMaskPixels,
      detectedCat: options.category || 'med',
      sampledLensColor: options.category === 'sun' ? '#334155' : '#dbeafe',
      leftLensBox: defaultLeft,
      rightLensBox: defaultRight,
    };
  }

  const fW = Math.max(1, fMaxX - fMinX + 1);
  const fH = Math.max(1, fMaxY - fMinY + 1);

  // Distance inward from outer silhouette boundary (`exterior`) so thin rims & crystal outer edges are preserved
  const distToExt = new Uint16Array(total);
  distToExt.fill(65535);
  const bfsQueue = new Int32Array(total);
  let bHead = 0;
  let bTail = 0;
  for (let p = 0; p < total; p++) {
    if (exterior[p]) {
      distToExt[p] = 0;
      bfsQueue[bTail++] = p;
    }
  }
  const maxDistCheck = Math.max(6, Math.round(Math.min(fW, fH) * 0.25));
  while (bHead < bTail) {
    const p = bfsQueue[bHead++];
    const nd = distToExt[p] + 1;
    if (nd > maxDistCheck) continue;
    const x = p % w;
    const y = (p - x) / w;
    if (x > 0 && distToExt[p - 1] > nd) {
      distToExt[p - 1] = nd;
      bfsQueue[bTail++] = p - 1;
    }
    if (x < w - 1 && distToExt[p + 1] > nd) {
      distToExt[p + 1] = nd;
      bfsQueue[bTail++] = p + 1;
    }
    if (y > 0 && distToExt[p - w] > nd) {
      distToExt[p - w] = nd;
      bfsQueue[bTail++] = p - w;
    }
    if (y < h - 1 && distToExt[p + w] > nd) {
      distToExt[p + w] = nd;
      bfsQueue[bTail++] = p + w;
    }
  }

  // Sample top rim color from upper outer rim band
  let rimR = 0;
  let rimG = 0;
  let rimB = 0;
  let rimCount = 0;
  const topRimLimitY = Math.min(fMaxY, fMinY + Math.round(fH * 0.24));
  for (let x = fMinX; x <= fMaxX; x += 2) {
    for (let y = fMinY; y <= topRimLimitY; y++) {
      const p = y * w + x;
      if (!exterior[p] && workPixels[p * 4 + 3] >= 120) {
        const i = p * 4;
        rimR += rawRgba[i];
        rimG += rawRgba[i + 1];
        rimB += rawRgba[i + 2];
        rimCount++;
        break;
      }
    }
  }
  const avgRim = rimCount > 0 ? { r: rimR / rimCount, g: rimG / rimCount, b: rimB / rimCount } : null;
  const minRimGuardPx = Math.max(2, Math.round(Math.min(fW, fH) * 0.032));

  // Identify enclosed interior cavity pixels & smooth optical/sunglass interior seeds
  const isLensCandidate = new Uint8Array(total);
  for (let y = fMinY; y <= fMaxY; y++) {
    for (let x = fMinX; x <= fMaxX; x++) {
      const p = y * w + x;
      if (exterior[p]) continue;
      if (workPixels[p * 4 + 3] < 60) {
        isLensCandidate[p] = 1;
        continue;
      }

      const relX = (x - fMinX) / fW;
      const relY = (y - fMinY) / fH;
      const inEyeZone = relY > 0.1 && relY < 0.9 && ((relX > 0.04 && relX < 0.475) || (relX > 0.525 && relX < 0.96));
      if (!inEyeZone) continue;

      const i = p * 4;
      const r = rawRgba[i];
      const g = rawRgba[i + 1];
      const b = rawRgba[i + 2];
      const dBg = rgbDist(r, g, b, outerBg.r, outerBg.g, outerBg.b);
      const chroma = Math.max(r, g, b) - Math.min(r, g, b);
      const lum = 0.299 * r + 0.587 * g + 0.114 * b;
      const dRim = avgRim ? rgbDist(r, g, b, avgRim.r, avgRim.g, avgRim.b) : 999;

      // Clear background/glare visible inside an enclosed aperture (preserving rim edges via edgeMag & distToExt)
      if (distToExt[p] >= minRimGuardPx && edgeMag[p] <= 30) {
        if (dBg <= 46 && (dRim > 16 || distToExt[p] >= Math.max(4, Math.round(fH * 0.08)))) {
          isLensCandidate[p] = 1;
        } else if (options.category !== 'sun' && lum >= 166 && chroma <= 34 && dRim > 18) {
          isLensCandidate[p] = 1;
        } else if (
          options.category === 'sun' &&
          relY > 0.14 &&
          relY < 0.87 &&
          ((relX > 0.08 && relX < 0.44) || (relX > 0.56 && relX < 0.92)) &&
          (dRim > 22 || distToExt[p] >= Math.max(5, Math.round(fH * 0.1)))
        ) {
          isLensCandidate[p] = 1;
        }
      }
    }
  }

  // Group connected candidates
  const visited = new Uint8Array(total);
  const compQueue = new Int32Array(total);
  interface CavityComp {
    pixels: number[];
    cx: number;
    cy: number;
    minX: number;
    maxX: number;
    minY: number;
    maxY: number;
  }
  const allPockets: CavityComp[] = [];
  const minSubPocketPx = Math.max(10, Math.round(fW * fH * 0.007));

  for (let y = fMinY; y <= fMaxY; y++) {
    for (let x = fMinX; x <= fMaxX; x++) {
      const start = y * w + x;
      if (exterior[start] || !isLensCandidate[start] || visited[start]) continue;
      let qh = 0;
      let qt = 0;
      visited[start] = 1;
      compQueue[qt++] = start;
      let sx = 0;
      let sy = 0;
      let pMinX = w;
      let pMaxX = -1;
      let pMinY = h;
      let pMaxY = -1;

      while (qh < qt) {
        const cur = compQueue[qh++];
        const cx = cur % w;
        const cy = (cur - cx) / w;
        sx += cx;
        sy += cy;
        if (cx < pMinX) pMinX = cx;
        if (cx > pMaxX) pMaxX = cx;
        if (cy < pMinY) pMinY = cy;
        if (cy > pMaxY) pMaxY = cy;

        if (cx > fMinX && !exterior[cur - 1] && !visited[cur - 1] && isLensCandidate[cur - 1]) {
          visited[cur - 1] = 1;
          compQueue[qt++] = cur - 1;
        }
        if (cx < fMaxX && !exterior[cur + 1] && !visited[cur + 1] && isLensCandidate[cur + 1]) {
          visited[cur + 1] = 1;
          compQueue[qt++] = cur + 1;
        }
        if (cy > fMinY && !exterior[cur - w] && !visited[cur - w] && isLensCandidate[cur - w]) {
          visited[cur - w] = 1;
          compQueue[qt++] = cur - w;
        }
        if (cy < fMaxY && !exterior[cur + w] && !visited[cur + w] && isLensCandidate[cur + w]) {
          visited[cur + w] = 1;
          compQueue[qt++] = cur + w;
        }
      }

      const list = Array.from(compQueue.subarray(0, qt));
      const relCx = (sx / qt - fMinX) / fW;
      const relCy = (sy / qt - fMinY) / fH;

      // Clear central bridge/nose-pad gaps cleanly to Alpha = 0 (not added to lens mask)
      if (relCx >= 0.435 && relCx <= 0.565 && qt < fW * fH * 0.085) {
        for (const p of list) {
          const i = p * 4;
          workPixels[i] = 0;
          workPixels[i + 1] = 0;
          workPixels[i + 2] = 0;
          workPixels[i + 3] = 0;
        }
        continue;
      }

      if (qt < minSubPocketPx) {
        continue;
      }

      allPockets.push({
        pixels: list,
        cx: relCx,
        cy: relCy,
        minX: pMinX,
        maxX: pMaxX,
        minY: pMinY,
        maxY: pMaxY,
      });
    }
  }

  const buildClosedSideMask = (side: 'left' | 'right'): { mask: Uint8Array; box: LensRegionBox | null } => {
    const candidates = allPockets
      .filter((c) => (side === 'left' ? c.cx < 0.485 : c.cx > 0.515))
      .sort((a, b) => b.pixels.length - a.pixels.length);
    if (!candidates.length) return { mask: new Uint8Array(0), box: null };

    const primary = candidates[0];
    const horMargin = Math.round(fW * 0.06);
    const merged = candidates.filter(
      (c) =>
        c === primary ||
        (c.maxX >= primary.minX - horMargin &&
          c.minX <= primary.maxX + horMargin &&
          c.pixels.length >= primary.pixels.length * 0.08)
    );

    const sideMask = new Uint8Array(total);
    let sMinX = w;
    let sMaxX = -1;
    let sMinY = h;
    let sMaxY = -1;
    const minGuardX = fMinX + Math.max(1, Math.round(fW * 0.02));
    const maxGuardX = fMaxX - Math.max(1, Math.round(fW * 0.02));
    const bridgeLimitX = side === 'left' ? fMinX + Math.floor(fW * 0.49) : fMinX + Math.ceil(fW * 0.51);

    for (const c of merged) {
      for (const p of c.pixels) {
        const px = p % w;
        const py = (p - px) / w;
        if (side === 'left' && px > bridgeLimitX) continue;
        if (side === 'right' && px < bridgeLimitX) continue;
        if (px < minGuardX || px > maxGuardX) continue;
        sideMask[p] = 1;
        if (px < sMinX) sMinX = px;
        if (px > sMaxX) sMaxX = px;
        if (py < sMinY) sMinY = py;
        if (py > sMaxY) sMaxY = py;
      }
    }

    if (sMaxX <= sMinX || sMaxY <= sMinY) return { mask: new Uint8Array(0), box: null };

    // 1) Row horizontal closure (bridges interior stickers & small decals inside the lens opening)
    const maxRowSpan = Math.round(fW * 0.44);
    for (let y = sMinY; y <= sMaxY; y++) {
      let lx = -1;
      let rx = -1;
      for (let x = sMinX; x <= sMaxX; x++) {
        if (sideMask[y * w + x]) {
          if (lx === -1) lx = x;
          rx = x;
        }
      }
      if (lx !== -1 && rx > lx && rx - lx <= maxRowSpan) {
        for (let x = lx; x <= rx; x++) {
          sideMask[y * w + x] = 1;
        }
      }
    }

    // 2) Column vertical closure (bridges horizontal folded temple arms passing behind the lens!)
    const maxColSpan = Math.round(fH * 0.86);
    for (let x = sMinX; x <= sMaxX; x++) {
      let ty = -1;
      let by = -1;
      for (let y = sMinY; y <= sMaxY; y++) {
        if (sideMask[y * w + x]) {
          if (ty === -1) ty = y;
          by = y;
        }
      }
      if (ty !== -1 && by > ty && by - ty <= maxColSpan) {
        for (let y = ty; y <= by; y++) {
          sideMask[y * w + x] = 1;
        }
      }
    }

    // 3) Repeat row closure once after vertical closure so full contour stays convexly solid
    for (let y = sMinY; y <= sMaxY; y++) {
      let lx = -1;
      let rx = -1;
      for (let x = sMinX; x <= sMaxX; x++) {
        if (sideMask[y * w + x]) {
          if (lx === -1) lx = x;
          rx = x;
        }
      }
      if (lx !== -1 && rx > lx && rx - lx <= maxRowSpan) {
        for (let x = lx; x <= rx; x++) {
          sideMask[y * w + x] = 1;
        }
      }
    }

    // 4) Enclosed-island flood fill inside side bounding box (captures floating X-EYE stickers)
    const bx0 = Math.max(0, sMinX - 1);
    const bx1 = Math.min(w - 1, sMaxX + 1);
    const by0 = Math.max(0, sMinY - 1);
    const by1 = Math.min(h - 1, sMaxY + 1);
    const bw = bx1 - bx0 + 1;
    const bh = by1 - by0 + 1;
    const subVisited = new Uint8Array(bw * bh);
    const subQ = new Int32Array(bw * bh);
    let sqh = 0;
    let sqt = 0;

    const trySub = (gx: number, gy: number) => {
      const lx = gx - bx0;
      const ly = gy - by0;
      const sp = ly * bw + lx;
      if (subVisited[sp] || sideMask[gy * w + gx]) return;
      subVisited[sp] = 1;
      subQ[sqt++] = gy * w + gx;
    };

    for (let gx = bx0; gx <= bx1; gx++) {
      trySub(gx, by0);
      trySub(gx, by1);
    }
    for (let gy = by0 + 1; gy < by1; gy++) {
      trySub(bx0, gy);
      trySub(bx1, gy);
    }
    while (sqh < sqt) {
      const cp = subQ[sqh++];
      const cx = cp % w;
      const cy = (cp - cx) / w;
      if (cx > bx0) trySub(cx - 1, cy);
      if (cx < bx1) trySub(cx + 1, cy);
      if (cy > by0) trySub(cx, cy - 1);
      if (cy < by1) trySub(cx, cy + 1);
    }
    for (let gy = sMinY; gy <= sMaxY; gy++) {
      for (let gx = sMinX; gx <= sMaxX; gx++) {
        const sp = (gy - by0) * bw + (gx - bx0);
        if (!subVisited[sp]) {
          sideMask[gy * w + gx] = 1;
        }
      }
    }

    // Recompute exact closed box
    let minX = w;
    let maxX = -1;
    let minY = h;
    let maxY = -1;
    let count = 0;
    for (let gy = sMinY; gy <= sMaxY; gy++) {
      for (let gx = sMinX; gx <= sMaxX; gx++) {
        if (sideMask[gy * w + gx]) {
          count++;
          if (gx < minX) minX = gx;
          if (gx > maxX) maxX = gx;
          if (gy < minY) minY = gy;
          if (gy > maxY) maxY = gy;
        }
      }
    }
    if (count < Math.max(18, Math.round(fW * fH * 0.02))) {
      return { mask: new Uint8Array(0), box: null };
    }

    return {
      mask: sideMask,
      box: {
        cx: Number((((minX + maxX) * 0.5) / Math.max(1, w)).toFixed(4)),
        cy: Number((((minY + maxY) * 0.5) / Math.max(1, h)).toFixed(4)),
        w: Number(((maxX - minX + 1) / Math.max(1, w)).toFixed(4)),
        h: Number(((maxY - minY + 1) / Math.max(1, h)).toFixed(4)),
      },
    };
  };

  const leftSide = buildClosedSideMask('left');
  const rightSide = buildClosedSideMask('right');

  // Sample original raw interior pixels BEFORE hollowing to infer optical vs sunglass default tint
  let tintedSamples = 0;
  let totalLensSamples = 0;
  let sumLr = 0;
  let sumLg = 0;
  let sumLb = 0;

  for (const sideMask of [leftSide.mask, rightSide.mask]) {
    if (!sideMask.length) continue;
    for (let p = 0; p < total; p++) {
      if (!sideMask[p]) continue;
      const i = p * 4;
      const r = rawRgba[i];
      const g = rawRgba[i + 1];
      const b = rawRgba[i + 2];
      const dBg = rgbDist(r, g, b, outerBg.r, outerBg.g, outerBg.b);
      const lum = 0.299 * r + 0.587 * g + 0.114 * b;
      totalLensSamples++;
      if (dBg > 46 && lum < 172) {
        tintedSamples++;
        sumLr += r;
        sumLg += g;
        sumLb += b;
      }
    }
  }

  const detectedCat: FrameCat =
    options.category || (totalLensSamples > 20 && tintedSamples / totalLensSamples > 0.42 ? 'sun' : 'med');
  const isSun = detectedCat === 'sun';
  let sampledLensColor = '#dbeafe';
  if (isSun && tintedSamples > 0) {
    const lr = Math.round(sumLr / tintedSamples);
    const lg = Math.round(sumLg / tintedSamples);
    const lb = Math.round(sumLb / tintedSamples);
    sampledLensColor = `#${[lr, lg, lb].map((v) => v.toString(16).padStart(2, '0')).join('')}`;
  } else if (isSun) {
    sampledLensColor = '#334155';
  }

  // Strict Alpha = 0 hollowing on ALL pixels inside both lens regions (removes folded temples & lens stickers!)
  for (const sideMask of [leftSide.mask, rightSide.mask]) {
    if (!sideMask.length) continue;
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const p = y * w + x;
        if (!sideMask[p]) continue;
        const i = p * 4;
        workPixels[i] = 0;
        workPixels[i + 1] = 0;
        workPixels[i + 2] = 0;
        workPixels[i + 3] = 0;

        lensMaskPixels[i] = 255;
        lensMaskPixels[i + 1] = 255;
        lensMaskPixels[i + 2] = 255;
        lensMaskPixels[i + 3] = 255;
      }
    }
  }

  return {
    lensMaskPixels,
    detectedCat,
    sampledLensColor,
    leftLensBox: leftSide.box || defaultLeft,
    rightLensBox: rightSide.box || defaultRight,
  };
}

/**
 * Pure Step 3 — Mask Refinement, Halo Cleanup, Edge Color Decontamination,
 * Crystal Frame Visibility Boost, and Complete Inner Lens Hollowing (`Alpha = 0`):
 *  - Preserves thin metallic wires & crystal bevels (zero global color keying).
 *  - Decontaminates outer edge RGB colors away from the sampled background tint.
 *  - Hollows both inner lens apertures completely to `Alpha = 0` so `frontTexture` contains ONLY the clean frame.
 */
export function refineGlassesMaskAndDecontaminate(
  rawRgba: Uint8ClampedArray,
  initialMask: Uint8Array,
  w: number,
  h: number,
  options: { category?: FrameCat; outerBg?: RGBColor; skipLensHollowing?: boolean } = {}
): {
  refinedPixels: Uint8ClampedArray;
  lensMaskPixels: Uint8ClampedArray;
  outerBg: RGBColor;
  detectedCat: FrameCat;
  sampledLensColor: string;
  leftLensBox: LensRegionBox;
  rightLensBox: LensRegionBox;
} {
  const total = w * h;
  const outerBg = options.outerBg || sampleOuterCornerMedianColor(rawRgba, w, h);
  const refinedPixels = new Uint8ClampedArray(rawRgba);
  const edgeMag = computeMultiChannelEdgeMap(rawRgba, w, h);

  // 1) Guard thin metallic & crystal rims during mild outer-fringe cleanup
  const cleaned = new Uint8Array(total);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const p = y * w + x;
      const a = initialMask[p];
      if (a < 24) {
        cleaned[p] = 0;
        continue;
      }

      const nL = x > 0 ? initialMask[p - 1] : 0;
      const nR = x < w - 1 ? initialMask[p + 1] : 0;
      const nU = y > 0 ? initialMask[p - w] : 0;
      const nD = y < h - 1 ? initialMask[p + w] : 0;
      const minNb = Math.min(nL, nR, nU, nD);

      const isThinWireOrBevel =
        ((nU < 40 && nD < 40) || (nL < 40 && nR < 40)) && (a >= 120 || edgeMag[p] >= 14);
      const bgContrast = rgbDist(
        rawRgba[p * 4],
        rawRgba[p * 4 + 1],
        rawRgba[p * 4 + 2],
        outerBg.r,
        outerBg.g,
        outerBg.b
      );

      if (isThinWireOrBevel && (bgContrast >= 24 || edgeMag[p] >= 16)) {
        cleaned[p] = a;
      } else {
        cleaned[p] = minNb < 72 && edgeMag[p] < 20 ? Math.min(a, Math.max(minNb, 92)) : a;
      }
    }
  }

  // 2) Slight edge feathering strictly along 1px outer silhouette transitions
  const feathered = new Uint8Array(cleaned);
  for (let y = 1; y < h - 1; y++) {
    for (let x = 1; x < w - 1; x++) {
      const p = y * w + x;
      const c = cleaned[p];
      if (c === 0 || c === 255) {
        const avgNb = (cleaned[p - 1] + cleaned[p + 1] + cleaned[p - w] + cleaned[p + w]) * 0.25;
        if (Math.abs(c - avgNb) > 28) {
          feathered[p] = Math.round(c * 0.7 + avgNb * 0.3);
        }
      }
    }
  }

  // 3) Edge color decontamination against sampled outer background
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const p = y * w + x;
      const i = p * 4;
      const a = feathered[p];
      if (a <= 14) {
        refinedPixels[i] = 0;
        refinedPixels[i + 1] = 0;
        refinedPixels[i + 2] = 0;
        refinedPixels[i + 3] = 0;
        continue;
      }

      refinedPixels[i + 3] = a;
      const nearBoundary =
        x === 0 ||
        x === w - 1 ||
        y === 0 ||
        y === h - 1 ||
        feathered[p - 1] < 200 ||
        feathered[p + 1] < 200 ||
        feathered[p - w] < 200 ||
        feathered[p + w] < 200;

      if (nearBoundary) {
        const r = rawRgba[i];
        const g = rawRgba[i + 1];
        const b = rawRgba[i + 2];
        const bgDiff = rgbDist(r, g, b, outerBg.r, outerBg.g, outerBg.b);

        let sr = 0;
        let sg = 0;
        let sb = 0;
        let sc = 0;
        for (let dy = -3; dy <= 3; dy++) {
          const ny = y + dy;
          if (ny < 0 || ny >= h) continue;
          for (let dx = -3; dx <= 3; dx++) {
            const nx = x + dx;
            if (nx < 0 || nx >= w) continue;
            const np = ny * w + nx;
            if (feathered[np] >= 210) {
              const ni = np * 4;
              const nDiff = rgbDist(rawRgba[ni], rawRgba[ni + 1], rawRgba[ni + 2], outerBg.r, outerBg.g, outerBg.b);
              if (nDiff > 24) {
                sr += rawRgba[ni];
                sg += rawRgba[ni + 1];
                sb += rawRgba[ni + 2];
                sc++;
              }
            }
          }
        }

        if (sc > 0) {
          const ir = sr / sc;
          const ig = sg / sc;
          const ib = sb / sc;
          const intDiff = rgbDist(ir, ig, ib, outerBg.r, outerBg.g, outerBg.b);
          if (bgDiff < intDiff * 0.65) {
            const pull = a < 210 ? 0.74 : 0.45;
            refinedPixels[i] = Math.max(0, Math.min(255, Math.round(r * (1 - pull) + ir * pull)));
            refinedPixels[i + 1] = Math.max(0, Math.min(255, Math.round(g * (1 - pull) + ig * pull)));
            refinedPixels[i + 2] = Math.max(0, Math.min(255, Math.round(b * (1 - pull) + ib * pull)));
          }
        }
      }
    }
  }

  // 4) Detect exterior from border flood fill
  const exterior = new Uint8Array(total);
  const queue = new Int32Array(total);
  let qh = 0;
  let qt = 0;
  const pushExt = (p: number) => {
    if (!exterior[p] && feathered[p] < 48) {
      exterior[p] = 1;
      queue[qt++] = p;
    }
  };
  for (let x = 0; x < w; x++) {
    pushExt(x);
    pushExt((h - 1) * w + x);
  }
  for (let y = 1; y < h - 1; y++) {
    pushExt(y * w);
    pushExt(y * w + w - 1);
  }
  while (qh < qt) {
    const p = queue[qh++];
    const x = p % w;
    const y = (p - x) / w;
    if (x > 0) pushExt(p - 1);
    if (x < w - 1) pushExt(p + 1);
    if (y > 0) pushExt(p - w);
    if (y < h - 1) pushExt(p + w);
  }

  // 5) Completely hollow both inner lens contours to Alpha = 0 (clearing folded arms & stickers)
  const hollowed = options.skipLensHollowing
    ? {
        lensMaskPixels: new Uint8ClampedArray(total * 4),
        detectedCat: (options.category || 'med') as FrameCat,
        sampledLensColor: options.category === 'sun' ? '#334155' : '#dbeafe',
        leftLensBox: { cx: 0.275, cy: 0.5, w: 0.34, h: 0.7 },
        rightLensBox: { cx: 0.725, cy: 0.5, w: 0.34, h: 0.7 },
      }
    : hollowInnerLensApertures(refinedPixels, rawRgba, w, h, exterior, outerBg, {
        category: options.category,
        edgeMap: edgeMag,
      });

  // 6) Reinforce transparent/crystal frame visibility & bevel contrast on the remaining frame pixels
  boostCrystalFrameVisibility(refinedPixels, rawRgba, w, h, exterior, outerBg, edgeMag);

  return {
    refinedPixels,
    lensMaskPixels: hollowed.lensMaskPixels,
    outerBg,
    detectedCat: hollowed.detectedCat,
    sampledLensColor: hollowed.sampledLensColor,
    leftLensBox: hollowed.leftLensBox,
    rightLensBox: hollowed.rightLensBox,
  };
}

/**
 * Pure Step 4a — Measures the frame's Principal Axis orientation (2nd-moment PCA covariance eigenangle)
 * from opaque frame pixels, returning the counter-rotation angle in degrees needed to level the frame horizontally.
 */
export function computePrincipalAxisAngleDeg(
  pixels: Uint8ClampedArray,
  w: number,
  h: number
): number {
  let count = 0;
  let sumX = 0;
  let sumY = 0;

  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const a = pixels[(y * w + x) * 4 + 3];
      if (a >= 110) {
        sumX += x;
        sumY += y;
        count++;
      }
    }
  }
  if (count < 40) return 0;

  const meanX = sumX / count;
  const meanY = sumY / count;
  let mu20 = 0;
  let mu02 = 0;
  let mu11 = 0;

  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const a = pixels[(y * w + x) * 4 + 3];
      if (a >= 110) {
        const dx = x - meanX;
        const dy = y - meanY;
        mu20 += dx * dx;
        mu02 += dy * dy;
        mu11 += dx * dy;
      }
    }
  }

  if (Math.abs(mu20 - mu02) < 1e-6 && Math.abs(mu11) < 1e-6) return 0;
  // Principal eigenvector angle relative to +X axis
  const thetaRad = 0.5 * Math.atan2(2 * mu11, mu20 - mu02);
  let deg = (thetaRad * 180) / Math.PI;
  // Normalize into [-45, 45] horizontal axis range
  if (deg > 45) deg -= 90;
  if (deg < -45) deg += 90;

  if (Math.abs(deg) < 0.6 || Math.abs(deg) > 22) return 0;
  return Number((-deg).toFixed(2));
}

/**
 * Pure Step 5 — Canvas Light Normalization on foreground pixels:
 *  1. Damped gray-world white-balance correction (removes yellow/blue lighting cast without mutating real brand colors).
 *  2. Auto-levels using 2nd..98th percentile foreground luminance.
 *  3. Mild contrast (+7%) and saturation (+8%) boost.
 */
export function normalizeLightingAutoLevelsGrayWorld(
  pixels: Uint8ClampedArray,
  w: number,
  h: number
): { applied: boolean; wbGains: [number, number, number]; contrastGain: number } {
  const total = w * h;
  let sumR = 0;
  let sumG = 0;
  let sumB = 0;
  let fgCount = 0;
  const hist = new Uint32Array(256);

  for (let p = 0; p < total; p++) {
    const i = p * 4;
    if (pixels[i + 3] < 60) continue;
    const r = pixels[i];
    const g = pixels[i + 1];
    const b = pixels[i + 2];
    sumR += r;
    sumG += g;
    sumB += b;
    fgCount++;
    const lum = Math.max(0, Math.min(255, Math.round(0.299 * r + 0.587 * g + 0.114 * b)));
    hist[lum]++;
  }

  if (fgCount < 30) {
    return { applied: false, wbGains: [1, 1, 1], contrastGain: 1 };
  }

  // 1) Damped bounded Gray-World white balance
  const avgR = Math.max(1, sumR / fgCount);
  const avgG = Math.max(1, sumG / fgCount);
  const avgB = Math.max(1, sumB / fgCount);
  const avgGray = (avgR + avgG + avgB) / 3;
  const clampGain = (raw: number) => Math.max(0.88, Math.min(1.14, 1 + (raw - 1) * 0.45));
  const wbR = clampGain(avgGray / avgR);
  const wbG = clampGain(avgGray / avgG);
  const wbB = clampGain(avgGray / avgB);

  // 2) Auto-levels via 2%..98% foreground luminance percentiles
  const lowCut = Math.floor(fgCount * 0.02);
  const highCut = Math.ceil(fgCount * 0.98);
  let acc = 0;
  let pLow = 0;
  let pHigh = 255;
  let foundLow = false;
  for (let v = 0; v < 256; v++) {
    acc += hist[v];
    if (!foundLow && acc >= lowCut) {
      pLow = v;
      foundLow = true;
    }
    if (acc >= highCut) {
      pHigh = v;
      break;
    }
  }

  // Only stretch conservatively so dark black frames remain rich dark and specular whites don't clip
  const effLow = Math.min(48, Math.max(0, pLow - 4));
  const effHigh = Math.max(195, Math.min(255, pHigh + 4));
  const levelSpan = Math.max(40, effHigh - effLow);
  const levelGain = Math.min(1.32, 240 / levelSpan);
  const contrastFactor = 1.07;
  const satBoost = 1.08;

  for (let p = 0; p < total; p++) {
    const i = p * 4;
    if (pixels[i + 3] <= 20) continue;

    // White balance
    let r = pixels[i] * wbR;
    let g = pixels[i + 1] * wbG;
    let b = pixels[i + 2] * wbB;

    // Auto-levels stretch anchored gently around effLow
    r = Math.max(0, r - effLow * 0.35) * (0.65 + 0.35 * levelGain);
    g = Math.max(0, g - effLow * 0.35) * (0.65 + 0.35 * levelGain);
    b = Math.max(0, b - effLow * 0.35) * (0.65 + 0.35 * levelGain);

    // Mild contrast around 128
    r = (r - 128) * contrastFactor + 128;
    g = (g - 128) * contrastFactor + 128;
    b = (b - 128) * contrastFactor + 128;

    // Mild saturation boost preserving luminance
    const luma = 0.299 * r + 0.587 * g + 0.114 * b;
    r = luma + (r - luma) * satBoost;
    g = luma + (g - luma) * satBoost;
    b = luma + (b - luma) * satBoost;

    pixels[i] = Math.max(0, Math.min(255, Math.round(r)));
    pixels[i + 1] = Math.max(0, Math.min(255, Math.round(g)));
    pixels[i + 2] = Math.max(0, Math.min(255, Math.round(b)));
  }

  return {
    applied: true,
    wbGains: [Number(wbR.toFixed(3)), Number(wbG.toFixed(3)), Number(wbB.toFixed(3))],
    contrastGain: contrastFactor,
  };
}

/**
 * Pure Step 7 — Evaluates mask confidence and detects transparent/clear crystal frames so questionable
 * isolations return `quality: 'check'` with a helpful Arabic owner review note.
 */
export function assessGlassesSegmentationQuality(
  refinedPixels: Uint8ClampedArray,
  rawPixels: Uint8ClampedArray,
  w: number,
  h: number,
  outerBg: RGBColor,
  backend: SegmentationBackend
): QualityAssessment {
  const total = Math.max(1, w * h);
  let fgPixels = 0;
  let leftFg = 0;
  let rightFg = 0;
  let transparentFramePx = 0;
  let borderCutTouchPx = 0;
  const halfX = Math.floor(w * 0.5);

  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const p = y * w + x;
      const i = p * 4;
      const a = refinedPixels[i + 3];
      if (a >= 72) {
        fgPixels++;
        if (x < halfX) leftFg++;
        else rightFg++;

        if (x <= 1 || x >= w - 2 || y <= 1 || y >= h - 2) {
          borderCutTouchPx++;
        }

        const r = rawPixels[i];
        const g = rawPixels[i + 1];
        const b = rawPixels[i + 2];
        const chroma = Math.max(r, g, b) - Math.min(r, g, b);
        const lum = 0.299 * r + 0.587 * g + 0.114 * b;
        const bgDiff = rgbDist(r, g, b, outerBg.r, outerBg.g, outerBg.b);
        if (chroma <= 32 && lum >= 170 && bgDiff <= 46) {
          transparentFramePx++;
        }
      }
    }
  }

  const fgRatio = fgPixels / total;
  const symmetry = fgPixels > 0 ? Math.min(leftFg, rightFg) / Math.max(1, Math.max(leftFg, rightFg)) : 0;
  const transparentRatio = fgPixels > 0 ? transparentFramePx / fgPixels : 0;
  const transparentFrameDetected = fgPixels > 20 && transparentRatio >= 0.3;

  const reasons: string[] = [];
  if (fgRatio < 0.012) {
    reasons.push('نسبة الإطار المعزول منخفضة جداً — يُنصح بالمراجعة');
  } else if (fgRatio > 0.72) {
    reasons.push('قد تتبقى أجزاء من الخلفية حول الإطار');
  }
  if (symmetry < 0.42 && fgPixels > 40) {
    reasons.push('توازن الجانبين غير متماثل — يرجى التحقق من اكتمال الإطار');
  }
  if (borderCutTouchPx > Math.max(16, w * 0.18)) {
    reasons.push('أطراف الإطار قريبة جداً من حافة الصورة');
  }
  if (transparentFrameDetected) {
    reasons.push('تم رصد إطار شفاف أو فاتح جداً — يُنصح بمراجعة حواف الإطار قبل الاعتماد');
  }

  let confidenceScore = 0.94;
  if (backend === 'fallback') confidenceScore -= 0.08;
  if (fgRatio < 0.012 || fgRatio > 0.72) confidenceScore -= 0.35;
  if (symmetry < 0.42) confidenceScore -= 0.25;
  if (transparentFrameDetected) confidenceScore -= 0.2;
  confidenceScore = Math.max(0.1, Math.min(1, Number(confidenceScore.toFixed(2))));

  const quality: PipelineQuality = reasons.length > 0 || confidenceScore < 0.75 ? 'check' : 'good';
  return {
    quality,
    confidenceScore,
    transparentFrameDetected,
    fgRatio: Number(fgRatio.toFixed(4)),
    reasons,
    noteAr: reasons[0],
  };
}

function rotateCanvas(src: AnyCanvas, angleDeg: number): AnyCanvas {
  const rad = (angleDeg * Math.PI) / 180;
  const cos = Math.abs(Math.cos(rad));
  const sin = Math.abs(Math.sin(rad));
  const newW = Math.max(1, Math.ceil(src.width * cos + src.height * sin));
  const newH = Math.max(1, Math.ceil(src.width * sin + src.height * cos));
  const dst = createWorkCanvas(newW, newH);
  const ctx = get2dCtx(dst);
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';
  ctx.translate(newW / 2, newH / 2);
  ctx.rotate(rad);
  ctx.drawImage(src, -src.width / 2, -src.height / 2);
  return dst;
}

function findOpaqueBounds(d: Uint8ClampedArray, w: number, h: number, threshold = 32) {
  let minX = w;
  let maxX = -1;
  let minY = h;
  let maxY = -1;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      if (d[(y * w + x) * 4 + 3] > threshold) {
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
      }
    }
  }
  if (maxX < minX || maxY < minY) {
    return { minX: 0, maxX: Math.max(0, w - 1), minY: 0, maxY: Math.max(0, h - 1), width: w, height: h };
  }
  return { minX, maxX, minY, maxY, width: maxX - minX + 1, height: maxY - minY + 1 };
}

/**
 * Renders the Warby Parker style studio image on #F8F7F4 background
 * with a soft contact shadow (blurred ellipse under the frame + very light drop shadow).
 */
function renderStudioStoreCanvas(cutoutCanvas: AnyCanvas): AnyCanvas {
  const fw = cutoutCanvas.width;
  const fh = cutoutCanvas.height;
  const padX = Math.max(24, Math.round(fw * 0.1));
  const padTop = Math.max(22, Math.round(fh * 0.14));
  const padBot = Math.max(30, Math.round(fh * 0.22));
  const outW = fw + padX * 2;
  const outH = fh + padTop + padBot;

  const canvas = createWorkCanvas(outW, outH);
  const ctx = get2dCtx(canvas);
  ctx.fillStyle = STUDIO_BG_HEX;
  ctx.fillRect(0, 0, outW, outH);

  // Soft contact shadow: blurred ellipse directly beneath the frame
  const shadowCx = outW * 0.5;
  const shadowCy = padTop + fh * 0.96;
  const shadowRx = fw * 0.42;
  const shadowRy = Math.max(6, fh * 0.085);

  ctx.save();
  try {
    if ('filter' in ctx) {
      ctx.filter = `blur(${Math.max(4, Math.round(fw * 0.015))}px)`;
    }
    const grad = ctx.createRadialGradient(shadowCx, shadowCy, shadowRx * 0.1, shadowCx, shadowCy, shadowRx);
    grad.addColorStop(0, 'rgba(15, 23, 42, 0.22)');
    grad.addColorStop(0.65, 'rgba(15, 23, 42, 0.09)');
    grad.addColorStop(1, 'rgba(15, 23, 42, 0)');
    ctx.fillStyle = grad;
    ctx.beginPath();
    ctx.ellipse(shadowCx, shadowCy, shadowRx, shadowRy, 0, 0, Math.PI * 2);
    ctx.fill();
  } finally {
    ctx.restore();
  }

  // Draw frame with very light drop shadow
  ctx.save();
  ctx.shadowColor = 'rgba(15, 23, 42, 0.11)';
  ctx.shadowBlur = Math.max(6, Math.round(fw * 0.014));
  ctx.shadowOffsetX = 0;
  ctx.shadowOffsetY = Math.max(3, Math.round(fh * 0.025));
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(cutoutCanvas, padX, padTop, fw, fh);
  ctx.restore();

  return canvas;
}

function sampleDominantHexColor(d: Uint8ClampedArray, w: number, h: number): string {
  const buckets = new Map<string, { r: number; g: number; b: number; count: number }>();
  for (let y = 0; y < h; y += 2) {
    for (let x = 0; x < w; x += 2) {
      const i = (y * w + x) * 4;
      if (d[i + 3] < 180) continue;
      const key = `${d[i] >> 4}-${d[i + 1] >> 4}-${d[i + 2] >> 4}`;
      const cur = buckets.get(key) || { r: 0, g: 0, b: 0, count: 0 };
      cur.r += d[i];
      cur.g += d[i + 1];
      cur.b += d[i + 2];
      cur.count++;
      buckets.set(key, cur);
    }
  }
  let best: { r: number; g: number; b: number; count: number } | null = null;
  for (const item of buckets.values()) {
    if (!best || item.count > best.count) best = item;
  }
  if (!best) return '#1f2937';
  const r = Math.round(best.r / best.count);
  const g = Math.round(best.g / best.count);
  const b = Math.round(best.b / best.count);
  return `#${[r, g, b].map((v) => v.toString(16).padStart(2, '0')).join('')}`;
}

function inferMaterialAndType(
  d: Uint8ClampedArray,
  w: number,
  h: number,
  frameHex: string
): { material: FrameMaterial; type: FrameType } {
  let opaqueCols = 0;
  let totalRun = 0;
  let runCount = 0;
  for (let y = Math.floor(h * 0.14); y < Math.floor(h * 0.86); y += 3) {
    let run = 0;
    for (let x = 0; x < w; x++) {
      if (d[(y * w + x) * 4 + 3] >= 180) run++;
      else if (run > 0) {
        totalRun += run;
        runCount++;
        run = 0;
      }
    }
    if (run > 0) {
      totalRun += run;
      runCount++;
    }
  }
  for (let x = 0; x < w; x++) {
    if (d[(Math.floor(h * 0.5) * w + x) * 4 + 3] >= 180) opaqueCols++;
  }
  const avgStroke = runCount > 0 ? totalRun / runCount : 8;
  const thinRatio = avgStroke / Math.max(1, w);
  const r = parseInt(frameHex.slice(1, 3), 16) || 100;
  const g = parseInt(frameHex.slice(3, 5), 16) || 100;
  const b = parseInt(frameHex.slice(5, 7), 16) || 100;
  const metallic = (r > 155 && g > 125 && b < 110) || (Math.max(r, g, b) > 150 && Math.max(r, g, b) - Math.min(r, g, b) < 26);

  const material: FrameMaterial = thinRatio < 0.032 || metallic ? 'metal' : 'tr_plastic';
  const aspect = h / Math.max(1, w);
  let type: FrameType = 'wayfarer';
  if (thinRatio < 0.016 && opaqueCols < w * 0.14) type = 'rimless';
  else if (material === 'metal' && aspect >= 0.37) type = 'aviator';
  else if (aspect >= 0.43) type = 'round';
  else if (aspect < 0.34) type = 'cat';
  return { material, type };
}

/**
 * Pure End-to-End Client-Side Product Image Pipeline:
 *  `processGlassesImage(file) -> { storeImage, cutoutImage, quality }`
 *
 * Works cleanly inside Web Workers (OffscreenCanvas + createImageBitmap) and main-thread fallback.
 */
export async function processGlassesImage(
  file: File | Blob,
  options: ProcessGlassesImageOptions = {}
): Promise<ProcessedGlassesResult> {
  const maxSidePx = options.inputAlreadyCut
    ? Math.min(1600, options.maxSidePx || 1600)
    : Math.min(1024, options.maxSidePx || 1024);
  const canvases: AnyCanvas[] = [];
  const track = <T extends AnyCanvas>(c: T): T => {
    canvases.push(c);
    return c;
  };

  try {
    options.onStage?.('جاري قراءة الصورة وتصحيح الاتجاه...');
    const sourceCanvas = track(await decodeAndDownscaleWithExif(file, maxSidePx));
    const sw = sourceCanvas.width;
    const sh = sourceCanvas.height;
    const rawRgba = get2dCtx(sourceCanvas).getImageData(0, 0, sw, sh).data;
    const outerBg = sampleOuterCornerMedianColor(rawRgba, sw, sh);

    let backendUsed: SegmentationBackend = 'fallback';
    let refined: {
      refinedPixels: Uint8ClampedArray;
      lensMaskPixels: Uint8ClampedArray;
      outerBg: RGBColor;
      detectedCat: FrameCat;
      sampledLensColor: string;
      leftLensBox: LensRegionBox;
      rightLensBox: LensRegionBox;
    };

    if (options.inputAlreadyCut) {
      options.onStage?.('جاري قراءة قناة الشفافية وحساب قناع العدسات...');
      const total = sw * sh;
      const refinedPixels = new Uint8ClampedArray(rawRgba);
      const exterior = new Uint8Array(total);
      const queue = new Int32Array(total);
      let qh = 0;
      let qt = 0;
      const pushExt = (p: number) => {
        if (!exterior[p] && rawRgba[p * 4 + 3] < 48) {
          exterior[p] = 1;
          queue[qt++] = p;
        }
      };
      for (let x = 0; x < sw; x++) {
        pushExt(x);
        pushExt((sh - 1) * sw + x);
      }
      for (let y = 1; y < sh - 1; y++) {
        pushExt(y * sw);
        pushExt(y * sw + sw - 1);
      }
      while (qh < qt) {
        const p = queue[qh++];
        const x = p % sw;
        const y = (p - x) / sw;
        if (x > 0) pushExt(p - 1);
        if (x < sw - 1) pushExt(p + 1);
        if (y > 0) pushExt(p - sw);
        if (y < sh - 1) pushExt(p + sw);
      }

      const hollowed =
        options.angleType === 'angled45'
          ? {
              lensMaskPixels: new Uint8ClampedArray(total * 4),
              detectedCat: (options.category || 'med') as FrameCat,
              sampledLensColor: options.category === 'sun' ? '#334155' : '#dbeafe',
              leftLensBox: { cx: 0.275, cy: 0.5, w: 0.34, h: 0.7 },
              rightLensBox: { cx: 0.725, cy: 0.5, w: 0.34, h: 0.7 },
            }
          : hollowInnerLensApertures(new Uint8ClampedArray(rawRgba), rawRgba, sw, sh, exterior, outerBg, {
              category: options.category,
            });

      refined = {
        refinedPixels,
        lensMaskPixels: hollowed.lensMaskPixels,
        outerBg,
        detectedCat: hollowed.detectedCat,
        sampledLensColor: hollowed.sampledLensColor,
        leftLensBox: hollowed.leftLensBox,
        rightLensBox: hollowed.rightLensBox,
      };
    } else {
      let nnMask: { alphaMask: Uint8Array; backend: SegmentationBackend } | null = null;
      if (!options.skipNeuralModel) {
        options.onStage?.('جاري عزل النظارة محلياً بالذكاء الاصطناعي...');
        nnMask = await runLocalU2NetMask(sourceCanvas);
      } else {
        options.onStage?.('جاري العزل الهندسي السريع عبر Canvas...');
      }
      backendUsed = nnMask ? nnMask.backend : 'fallback';
      const fallbackMask = buildFallbackForegroundMask(rawRgba, sw, sh, outerBg);
      let initialMask = fallbackMask;
      if (nnMask) {
        initialMask = new Uint8Array(sw * sh);
        for (let p = 0; p < sw * sh; p++) {
          initialMask[p] = Math.max(nnMask.alphaMask[p], fallbackMask[p] >= 120 ? Math.round(fallbackMask[p] * 0.85) : 0);
        }
      }

      options.onStage?.('جاري تنقية الحواف وإزالة الهالات والعدسات...');
      refined = refineGlassesMaskAndDecontaminate(rawRgba, initialMask, sw, sh, {
        category: options.category,
        outerBg,
        skipLensHollowing: options.angleType === 'angled45',
      });
    }

    // Quality evaluation prior to tight cropping so border/coverage ratios remain accurate
    const qualityAssessment = assessGlassesSegmentationQuality(
      refined.refinedPixels,
      rawRgba,
      sw,
      sh,
      outerBg,
      backendUsed
    );

    if (!options.inputAlreadyCut) {
      options.onStage?.('جاري موازنة الإضاءة والألوان...');
      normalizeLightingAutoLevelsGrayWorld(refined.refinedPixels, sw, sh);
    }

    const refinedCanvas = track(createWorkCanvas(sw, sh));
    const refCtx = get2dCtx(refinedCanvas);
    const refImgData = refCtx.createImageData(sw, sh);
    refImgData.data.set(refined.refinedPixels);
    refCtx.putImageData(refImgData, 0, 0);

    const maskCanvas = track(createWorkCanvas(sw, sh));
    const mCtx = get2dCtx(maskCanvas);
    const mImgData = mCtx.createImageData(sw, sh);
    mImgData.data.set(refined.lensMaskPixels);
    mCtx.putImageData(mImgData, 0, 0);

    // Step 4: Deskew based on principal axis (front shots), auto-crop tightly & center with even padding
    const deskewAngleDeg =
      options.angleType === 'angled45' ? 0 : computePrincipalAxisAngleDeg(refined.refinedPixels, sw, sh);

    const leveledCut = Math.abs(deskewAngleDeg) >= 0.6 ? track(rotateCanvas(refinedCanvas, deskewAngleDeg)) : refinedCanvas;
    const leveledMask = Math.abs(deskewAngleDeg) >= 0.6 ? track(rotateCanvas(maskCanvas, deskewAngleDeg)) : maskCanvas;

    const lw = leveledCut.width;
    const lh = leveledCut.height;
    const leveledRgba = get2dCtx(leveledCut).getImageData(0, 0, lw, lh).data;
    const tight = findOpaqueBounds(leveledRgba, lw, lh, 32);

    const padX = Math.max(8, Math.round(tight.width * 0.04));
    const padY = Math.max(8, Math.round(tight.height * 0.06));
    const outW = Math.min(maxSidePx, tight.width + padX * 2);
    const outH = Math.max(1, Math.round((tight.height + padY * 2) * (outW / Math.max(1, tight.width + padX * 2))));
    const scale = outW / Math.max(1, tight.width + padX * 2);
    const dstPadX = padX * scale;
    const dstPadY = padY * scale;

    const centeredCutCanvas = track(createWorkCanvas(outW, outH));
    const ccCtx = get2dCtx(centeredCutCanvas);
    ccCtx.imageSmoothingEnabled = true;
    ccCtx.imageSmoothingQuality = 'high';
    ccCtx.drawImage(
      leveledCut,
      tight.minX,
      tight.minY,
      tight.width,
      tight.height,
      dstPadX,
      dstPadY,
      tight.width * scale,
      tight.height * scale
    );

    const centeredMaskCanvas = track(createWorkCanvas(outW, outH));
    const cmCtx = get2dCtx(centeredMaskCanvas);
    cmCtx.drawImage(
      leveledMask,
      tight.minX,
      tight.minY,
      tight.width,
      tight.height,
      dstPadX,
      dstPadY,
      tight.width * scale,
      tight.height * scale
    );

    // Step 6: Render storeImage (#F8F7F4 + soft contact shadow) and export both WebP outputs
    options.onStage?.('جاري تصدير نسختي المتجر والتجربة الحية...');
    const studioCanvas = track(renderStudioStoreCanvas(centeredCutCanvas));

    const [cutoutImage, storeImage, maskOut] = await Promise.all([
      exportWebpAsset(centeredCutCanvas, 0.88),
      exportWebpAsset(studioCanvas, 0.88),
      exportWebpAsset(centeredMaskCanvas, 0.85),
    ]);

    const finalCutData = ccCtx.getImageData(0, 0, outW, outH).data;
    const sampledFrameColor = sampleDominantHexColor(finalCutData, outW, outH);
    const inferred = inferMaterialAndType(finalCutData, outW, outH, sampledFrameColor);
    const detectedMaterial: FrameMaterial = options.material || inferred.material;
    const frameWidthMm = options.frameWidthMm || 136;
    const opticalDimensions = options.opticalDimensions || '52-18-140';
    const fitScale = options.fitScale ?? 1.0;
    const eyeLineOffset = options.eyeLineOffset ?? 0.04;
    const aspectRatio = Number((outH / Math.max(1, outW)).toFixed(4));
    const bridgeCenterX = Number(((refined.leftLensBox.cx + refined.rightLensBox.cx) * 0.5).toFixed(4));
    const bridgeCenterY = Number(((refined.leftLensBox.cy + refined.rightLensBox.cy) * 0.5 * 0.92).toFixed(4));

    const calibration: ModelCalibration = {
      frameWidthMm,
      opticalDimensions,
      material: detectedMaterial,
      bridgeCenterX,
      bridgeCenterY,
      tiltCorrectionDeg: deskewAngleDeg,
      isSunglasses: refined.detectedCat === 'sun',
      lensMaskUrl: maskOut.dataUrl,
      storeFrontUrl: storeImage.dataUrl,
      tryOnFrontUrl: cutoutImage.dataUrl,
      aspectRatio,
      fitScale,
      eyeLineOffset,
      leftLensBox: refined.leftLensBox,
      rightLensBox: refined.rightLensBox,
    };

    return {
      storeImage,
      cutoutImage,
      lensMask: { blob: maskOut.blob, dataUrl: maskOut.dataUrl },
      quality: qualityAssessment.quality,
      qualityAssessment,
      qualityNoteAr: qualityAssessment.noteAr,
      backendUsed,
      deskewAngleDeg,
      width: outW,
      height: outH,
      aspectRatio,
      sampledFrameColor,
      sampledLensColor: refined.sampledLensColor,
      detectedCat: refined.detectedCat,
      detectedMaterial,
      detectedType: inferred.type,
      leftLensBox: refined.leftLensBox,
      rightLensBox: refined.rightLensBox,
      calibration,
    };
  } finally {
    for (const c of canvases) {
      releaseCanvas(c);
    }
  }
}
