// ============================================================================
// Tunable Chroma Cleanup Constants
// ============================================================================
export const CHROMA_TOLERANCE = 78;
export const CHROMA_SOFTNESS = 28;
export const CHROMA_DOMINANCE_THRESHOLD = 60; // سيطرة لون الكروما على القنوات الأخرى (مثلاً g - max(r,b) > 60)
export const DIRECT_CHROMA_DISTANCE = 65; // مسافة لونية قريبة من keyColor تُعد خلفية بغض النظر عن الاتصال بالأركان
export const LENS_GLASS_ALPHA = 25; // شفافية العدسات الداخلية مع لمعة زجاج خفيفة
export const BLACK_ARTIFACT_RGB_THRESHOLD = 14; // عتبة تنظيف البكسل الناتج الأسود الناتج عن انهيار الكروما
export const DETAIL_THRESHOLD = 55;
export const DESPILL_STRENGTH = 1.0; // 0..1 frame-only chroma despill strength
export const EDGE_ERODE_RADIUS = 2; // 1..2 px cut-boundary alpha erosion
export const EDGE_ALPHA_EROSION = 0.38; // alpha reduction ratio on outer/inner boundary (0..1)
export const EDGE_COLOR_BLEED_RADIUS = 4; // px radius to sample nearest interior frame pixels
export const EDGE_COLOR_REPLACE_STRENGTH = 0.92; // blend strength toward interior color (0..1)
export const EDGE_FEATHER_SIGMA = 0.75; // 0.5..1.0 px alpha-only anti-aliasing feather radius
export const EDGE_FEATHER_STRENGTH = 0.9; // 0..1 blend strength for alpha-only anti-aliasing
export const MIN_ISLAND_PIXEL_AREA = 40; // delete isolated connected islands < ~40 px
export const SATURATION_RESTORE_STRENGTH = 0.6; // restore blue/olive/tinted frame saturation after despill (0..1)
export const MIN_CROPPED_WIDTH = 1200; // minimum cropped PNG width in pixels per shot (never downscale)

export interface ProcessedAsset {
  url: string;
  originalUrl?: string;
  blob: Blob;
  width: number;
  height: number;
  sizeBytes: number;
  method: 'edge-flood-fill' | 'procedural';
  processingMs: number;
}

export interface StudioGlassesPair {
  front: ProcessedAsset;
  side: ProcessedAsset;
}

export interface ChromaExtractOptions {
  /** Chroma key RGB color [R, G, B]. Defaults to top-left pixel (0, 0). */
  keyColor?: [number, number, number];
  /** Color distance tolerance for full chroma match. Default: CHROMA_TOLERANCE (78). */
  tolerance?: number;
  /** Softness transition range beyond tolerance. Default: CHROMA_SOFTNESS (28). */
  softness?: number;
  /** Directional chroma channel dominance threshold. Default: CHROMA_DOMINANCE_THRESHOLD (60). */
  chromaDominanceThreshold?: number;
  /** Tight RGB distance considered background regardless of corner connectivity. Default: DIRECT_CHROMA_DISTANCE (65). */
  directChromaDistance?: number;
  /** Alpha applied to enclosed lens regions (subtle glass sheen). Default: LENS_GLASS_ALPHA (25). */
  lensGlassAlpha?: number;
  /** Frame-only chroma spill removal strength (0 to 1). Default: DESPILL_STRENGTH (1.0). */
  despillStrength?: number;
  /** Contrast threshold protecting writing/logos/temples inside lenses. Default: DETAIL_THRESHOLD (55). */
  detailThreshold?: number;
  /** Seed interior left/right lens regions (true for front frames). Default: true. */
  includeLensSeeds?: boolean;
  /** 1..2px edge erosion radius. Default: EDGE_ERODE_RADIUS (2). */
  edgeErodeRadius?: number;
  /** Edge alpha erosion strength (0..1). Default: EDGE_ALPHA_EROSION (0.38). */
  edgeAlphaErosion?: number;
  /** Radius for sampling nearest interior pixels at cut edges. Default: EDGE_COLOR_BLEED_RADIUS (4). */
  edgeColorBleedRadius?: number;
  /** Strength for replacing edge colors with interior average (0..1). Default: EDGE_COLOR_REPLACE_STRENGTH (0.92). */
  edgeColorReplaceStrength?: number;
  /** Alpha-only anti-aliasing Gaussian sigma in px (0.5..1.0). Default: EDGE_FEATHER_SIGMA (0.75). */
  edgeFeatherSigma?: number;
  /** Strength for alpha-only anti-aliasing feather (0..1). Default: EDGE_FEATHER_STRENGTH (0.9). */
  edgeFeatherStrength?: number;
  /** Minimum connected pixel island size to keep. Default: MIN_ISLAND_PIXEL_AREA (40). */
  minIslandArea?: number;
  /** Post-despill original frame saturation restore strength (0..1). Default: SATURATION_RESTORE_STRENGTH (0.6). */
  saturationRestoreStrength?: number;
}

export interface ProcessOptions extends ChromaExtractOptions {
  /** Optional max dimension cap; defaults to 0 (preserve 100% original resolution). */
  maxDimension?: number;
  /** Minimum cropped output width in pixels. Default: MIN_CROPPED_WIDTH (1200). */
  minCroppedWidth?: number;
  /** Optional max PNG file size in bytes (never shrinks below minCroppedWidth). Default: Infinity. */
  maxFileBytes?: number;
  /** Progress callback for UI feedback. */
  onProgress?: (stage: string) => void;
}

const DEFAULT_MAX_DIM = 0;
const DEFAULT_MAX_BYTES = Number.POSITIVE_INFINITY;

function loadImageElement(src: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.crossOrigin = 'anonymous';
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error('Failed to decode image file.'));
    img.src = src;
  });
}

function createCanvas(width: number, height: number): HTMLCanvasElement {
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.round(width));
  canvas.height = Math.max(1, Math.round(height));
  return canvas;
}

function canvasToBlob(canvas: HTMLCanvasElement, type = 'image/png', quality = 1.0): Promise<Blob> {
  return new Promise((resolve, reject) => {
    canvas.toBlob(
      (blob) => {
        if (!blob) {
          reject(new Error('Canvas export returned an empty blob.'));
          return;
        }
        resolve(blob);
      },
      type,
      quality,
    );
  });
}

/**
 * Step 1: Full-Resolution Canvas Decode (never downscales unless maxDim > 0 is explicitly requested).
 */
export async function compressImageToCanvas(
  input: File | Blob | string,
  maxDim = DEFAULT_MAX_DIM,
): Promise<HTMLCanvasElement> {
  let sourceUrl: string;
  let shouldRevoke = false;

  if (typeof input === 'string') {
    sourceUrl = input;
  } else {
    sourceUrl = URL.createObjectURL(input);
    shouldRevoke = true;
  }

  try {
    const img = await loadImageElement(sourceUrl);
    const srcW = img.naturalWidth || img.width;
    const srcH = img.naturalHeight || img.height;

    const scale =
      maxDim > 0 && Number.isFinite(maxDim) ? Math.min(1, maxDim / Math.max(srcW, srcH)) : 1;
    const dstW = Math.max(1, Math.round(srcW * scale));
    const dstH = Math.max(1, Math.round(srcH * scale));

    const canvas = createCanvas(dstW, dstH);
    const ctx = canvas.getContext('2d', { willReadFrequently: true })!;
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(img, 0, 0, dstW, dstH);

    return canvas;
  } finally {
    if (shouldRevoke) {
      URL.revokeObjectURL(sourceUrl);
    }
  }
}

/**
 * Ensures a cropped eyewear canvas meets at least `minWidth` pixels (1200px default)
 * without ever downscaling higher-resolution images.
 */
function ensureMinimumWidth(
  sourceCanvas: HTMLCanvasElement,
  minWidth = MIN_CROPPED_WIDTH,
): HTMLCanvasElement {
  if (minWidth <= 0 || sourceCanvas.width >= minWidth) {
    return sourceCanvas;
  }
  const scale = minWidth / Math.max(1, sourceCanvas.width);
  const dstW = Math.max(minWidth, Math.round(sourceCanvas.width * scale));
  const dstH = Math.max(1, Math.round(sourceCanvas.height * scale));
  const upscaled = createCanvas(dstW, dstH);
  const ctx = upscaled.getContext('2d')!;
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(sourceCanvas, 0, 0, dstW, dstH);
  return upscaled;
}

/**
 * استخراج خلفية الكروما للنظارات مع تفريغ داخل العدسات وحماية الكتابة والدراعات،
 * ثم تطبيق Despill شامل على كل بكسلات الإطار، حذف الجزر المعزولة (<40 بكسل)،
 * وتنظيف الحواف بمتوسط أقرب بكسلات داخلية مع استعادة تشبع الإطار الشفاف الملون،
 * وتنعيم الحواف على قناع الألفا فقط (0.5..1.0px).
 */
export function extractEyewearChroma(
  sourceImg: HTMLImageElement | HTMLCanvasElement,
  options: ChromaExtractOptions = {},
): HTMLCanvasElement {
  const width =
    sourceImg instanceof HTMLImageElement
      ? sourceImg.naturalWidth || sourceImg.width
      : sourceImg.width;
  const height =
    sourceImg instanceof HTMLImageElement
      ? sourceImg.naturalHeight || sourceImg.height
      : sourceImg.height;

  const workCanvas = createCanvas(width, height);
  const ctx = workCanvas.getContext('2d', { willReadFrequently: true })!;
  ctx.drawImage(sourceImg, 0, 0, width, height);

  const imgData = ctx.getImageData(0, 0, width, height);
  const data = imgData.data;
  const origData = new Uint8ClampedArray(data); // لقطة من الألوان الأصلية قبل أي Despill
  const total = width * height;

  const tolerance = options.tolerance ?? CHROMA_TOLERANCE;
  const softness = options.softness ?? CHROMA_SOFTNESS;
  const chromaDominanceThreshold =
    options.chromaDominanceThreshold ?? CHROMA_DOMINANCE_THRESHOLD;
  const directChromaDistance = options.directChromaDistance ?? DIRECT_CHROMA_DISTANCE;
  const lensGlassAlpha = options.lensGlassAlpha ?? LENS_GLASS_ALPHA;
  const despillStrength = options.despillStrength ?? DESPILL_STRENGTH;
  const detailThreshold = options.detailThreshold ?? DETAIL_THRESHOLD;
  const includeLensSeeds = options.includeLensSeeds ?? true;
  const edgeErodeRadius = options.edgeErodeRadius ?? EDGE_ERODE_RADIUS;
  const edgeAlphaErosion = options.edgeAlphaErosion ?? EDGE_ALPHA_EROSION;
  const edgeColorBleedRadius = options.edgeColorBleedRadius ?? EDGE_COLOR_BLEED_RADIUS;
  const edgeColorReplaceStrength =
    options.edgeColorReplaceStrength ?? EDGE_COLOR_REPLACE_STRENGTH;
  const edgeFeatherSigma = Math.max(
    0.5,
    Math.min(1.0, options.edgeFeatherSigma ?? EDGE_FEATHER_SIGMA),
  );
  const edgeFeatherStrength = options.edgeFeatherStrength ?? EDGE_FEATHER_STRENGTH;
  const minIslandArea = options.minIslandArea ?? MIN_ISLAND_PIXEL_AREA;
  const saturationRestoreStrength =
    options.saturationRestoreStrength ?? SATURATION_RESTORE_STRENGTH;

  // 1) تحديد لون الكروما من الزاوية (0,0) إذا لم يتم تمريره
  const keyColor: [number, number, number] = options.keyColor ?? [
    origData[0],
    origData[1],
    origData[2],
  ];
  const [kr, kg, kb] = keyColor;
  const keyLuma = 0.299 * kr + 0.587 * kg + 0.114 * kb;

  // دعم الألوان الثلاثة فقط: أخضر / أزرق / بنفسجي
  const keyMode: 'green' | 'blue' | 'magenta' =
    kg >= kr && kg >= kb ? 'green' : kb > kr && kb > kg ? 'blue' : 'magenta';

  function getChromaDominance(r: number, g: number, b: number): number {
    if (keyMode === 'green') return g - Math.max(r, b);
    if (keyMode === 'blue') return b - Math.max(r, g);
    return Math.min(r, b) - g;
  }

  function applySubtleLensSheen(p: number, idx4: number) {
    const x = p % width;
    const y = (p - x) / width;
    const diag = x / Math.max(1, width) + y / Math.max(1, height);
    const sheenBand = Math.max(0, 1 - Math.abs(diag - 0.95) * 4.5);
    data[idx4] = Math.round(220 + sheenBand * 32);
    data[idx4 + 1] = Math.round(234 + sheenBand * 20);
    data[idx4 + 2] = Math.round(248 + sheenBand * 7);
    data[idx4 + 3] = Math.min(255, Math.round(lensGlassAlpha + sheenBand * 6));
  }

  // 2) قبل أي Despill: حساب قناع الخلفية والعدسات على الألوان الأصلية
  const bgMask = new Float32Array(total);
  const origDist = new Float32Array(total);
  const origDominance = new Float32Array(total);
  const isDirectChroma = new Uint8Array(total);
  const protectedDetail = new Uint8Array(total);

  for (let p = 0; p < total; p++) {
    const i = p * 4;
    const r = origData[i];
    const g = origData[i + 1];
    const b = origData[i + 2];

    const dr = r - kr;
    const dg = g - kg;
    const db = b - kb;
    const dist = Math.sqrt(dr * dr + dg * dg + db * db);
    origDist[p] = dist;

    let score = 0;
    if (dist <= tolerance) score = 1;
    else if (dist < tolerance + softness) score = 1 - (dist - tolerance) / softness;
    bgMask[p] = score;

    const dominance = getChromaDominance(r, g, b);
    origDominance[p] = dominance;

    // أي بكسل قريب جداً من لون الكروما أو سيطرة لونه > 60 يُعتبر خلفية/عدسة بغض النظر عن اتصاله بالأركان
    if (dominance > chromaDominanceThreshold || dist <= directChromaDistance) {
      isDirectChroma[p] = 1;
    }

    // حماية الكتابة والشعارات والدراعات (باستثناء بكسلات الكروما الصريحة)
    if (dominance <= chromaDominanceThreshold) {
      const luma = 0.299 * r + 0.587 * g + 0.114 * b;
      const saturation = Math.max(r, g, b) - Math.min(r, g, b);
      if (keyLuma - luma > detailThreshold && dominance < 30) {
        protectedDetail[p] = 1;
      } else if (saturation > 70 && score < 0.35) {
        protectedDetail[p] = 1;
      }
    }
  }

  // 2أ) BFS للخلفية المتصلة بالحواف الخارجية
  const outerBg = new Uint8Array(total);
  const queue = new Int32Array(total);
  let head = 0;
  let tail = 0;

  function enqueueOuter(x: number, y: number) {
    if (x < 0 || x >= width || y < 0 || y >= height) return;
    const p = y * width + x;
    if (outerBg[p] || protectedDetail[p]) return;
    if (bgMask[p] > 0.15 || isDirectChroma[p]) {
      outerBg[p] = 1;
      queue[tail++] = p;
    }
  }

  for (let x = 0; x < width; x++) {
    const topP = x;
    const botP = (height - 1) * width + x;
    if (bgMask[topP] > 0.25 || isDirectChroma[topP]) enqueueOuter(x, 0);
    if (bgMask[botP] > 0.25 || isDirectChroma[botP]) enqueueOuter(x, height - 1);
  }
  for (let y = 0; y < height; y++) {
    const leftP = y * width;
    const rightP = y * width + (width - 1);
    if (bgMask[leftP] > 0.25 || isDirectChroma[leftP]) enqueueOuter(0, y);
    if (bgMask[rightP] > 0.25 || isDirectChroma[rightP]) enqueueOuter(width - 1, y);
  }

  while (head < tail) {
    const p = queue[head++];
    const x = p % width;
    const y = (p - x) / width;
    enqueueOuter(x + 1, y);
    enqueueOuter(x - 1, y);
    enqueueOuter(x, y + 1);
    enqueueOuter(x, y - 1);
  }

  // 2ب) BFS للعدسات الداخلية + أي كروما غير متصلة بالأركان (بغض النظر عن موقع العدسة)
  const lensBg = new Uint8Array(total);
  head = 0;
  tail = 0;

  function enqueueLens(x: number, y: number) {
    if (x < 0 || x >= width || y < 0 || y >= height) return;
    const p = y * width + x;
    if (outerBg[p] || lensBg[p] || protectedDetail[p]) return;
    if (bgMask[p] > 0.15 || isDirectChroma[p]) {
      lensBg[p] = 1;
      queue[tail++] = p;
    }
  }

  if (includeLensSeeds) {
    const lensSeeds: [number, number][] = [
      [Math.floor(width * 0.36), Math.floor(height * 0.53)],
      [Math.floor(width * 0.33), Math.floor(height * 0.50)],
      [Math.floor(width * 0.39), Math.floor(height * 0.50)],
      [Math.floor(width * 0.64), Math.floor(height * 0.53)],
      [Math.floor(width * 0.61), Math.floor(height * 0.50)],
      [Math.floor(width * 0.67), Math.floor(height * 0.50)],
    ];

    for (const [sx, sy] of lensSeeds) {
      if (sx >= 0 && sx < width && sy >= 0 && sy < height) {
        const p = sy * width + sx;
        if (!outerBg[p] && !protectedDetail[p] && (bgMask[p] > 0.2 || isDirectChroma[p])) {
          enqueueLens(sx, sy);
        }
      }
    }
  }

  // أي بكسل كروما قوي غير متصل بالأركان ينضم مباشرة إلى قناع العدسات/الخلفية ويوسع الحافة المحيطة به
  for (let p = 0; p < total; p++) {
    if (!outerBg[p] && !lensBg[p] && !protectedDetail[p] && isDirectChroma[p]) {
      const x = p % width;
      const y = (p - x) / width;
      enqueueLens(x, y);
    }
  }

  while (head < tail) {
    const p = queue[head++];
    const x = p % width;
    const y = (p - x) / width;
    enqueueLens(x + 1, y);
    enqueueLens(x - 1, y);
    enqueueLens(x, y + 1);
    enqueueLens(x, y - 1);
  }

  // تطبيق القناع على الخلفية والعدسات مع وضع علامة skipDespill حتى لا يمر Despill عليها أبداً
  const skipDespill = new Uint8Array(total);
  const isLensPixel = new Uint8Array(total);
  const frameAlphaCutoff = lensGlassAlpha + 6;

  for (let p = 0; p < total; p++) {
    const i = p * 4;
    if (outerBg[p]) {
      const keepFactor = isDirectChroma[p] ? 0 : Math.max(0, 1 - bgMask[p]);
      const nextA = Math.round(origData[i + 3] * keepFactor);
      data[i + 3] = nextA;
      if (nextA === 0) {
        data[i] = 0;
        data[i + 1] = 0;
        data[i + 2] = 0;
      }
      if (isDirectChroma[p] || nextA <= frameAlphaCutoff) {
        skipDespill[p] = 1;
      }
    } else if (lensBg[p]) {
      if (includeLensSeeds) {
        if (isDirectChroma[p] || bgMask[p] >= 0.65) {
          isLensPixel[p] = 1;
          skipDespill[p] = 1;
          applySubtleLensSheen(p, i);
        } else {
          const keepFactor = Math.max(0, 1 - bgMask[p]);
          const nextA = Math.max(lensGlassAlpha, Math.round(origData[i + 3] * keepFactor));
          data[i + 3] = nextA;
          if (nextA <= frameAlphaCutoff) {
            isLensPixel[p] = 1;
            skipDespill[p] = 1;
            applySubtleLensSheen(p, i);
          }
        }
      } else {
        const keepFactor = isDirectChroma[p] ? 0 : Math.max(0, 1 - bgMask[p]);
        const nextA = Math.round(origData[i + 3] * keepFactor);
        data[i + 3] = nextA;
        if (nextA === 0) {
          data[i] = 0;
          data[i + 1] = 0;
          data[i + 2] = 0;
        }
        if (isDirectChroma[p] || nextA <= frameAlphaCutoff) {
          skipDespill[p] = 1;
        }
      }
    } else if (isDirectChroma[p] && !protectedDetail[p]) {
      skipDespill[p] = 1;
      if (includeLensSeeds) {
        isLensPixel[p] = 1;
        applySubtleLensSheen(p, i);
      } else {
        data[i] = 0;
        data[i + 1] = 0;
        data[i + 2] = 0;
        data[i + 3] = 0;
      }
    } else if (data[i + 3] <= frameAlphaCutoff) {
      skipDespill[p] = 1;
    }
  }

  // 3) حذف الجزر الصغيرة المعزولة (< 40 بكسل) داخل العدسات وخارج الإطار
  const islandVisited = new Uint8Array(total);
  const islandQueue = new Int32Array(total);

  for (let start = 0; start < total; start++) {
    if (islandVisited[start] || skipDespill[start] || data[start * 4 + 3] <= frameAlphaCutoff) {
      continue;
    }

    const component: number[] = [];
    let iHead = 0;
    let iTail = 0;
    islandVisited[start] = 1;
    islandQueue[iTail++] = start;

    while (iHead < iTail) {
      const p = islandQueue[iHead++];
      component.push(p);
      const px = p % width;
      const py = (p - px) / width;

      // 8-connected scan so diagonal specks/dots group accurately
      for (let dy = -1; dy <= 1; dy++) {
        const ny = py + dy;
        if (ny < 0 || ny >= height) continue;
        for (let dx = -1; dx <= 1; dx++) {
          if (dx === 0 && dy === 0) continue;
          const nx = px + dx;
          if (nx < 0 || nx >= width) continue;
          const n = ny * width + nx;
          if (!islandVisited[n] && !skipDespill[n] && data[n * 4 + 3] > frameAlphaCutoff) {
            islandVisited[n] = 1;
            islandQueue[iTail++] = n;
          }
        }
      }
    }

    if (component.length < minIslandArea) {
      for (const p of component) {
        const idx4 = p * 4;
        skipDespill[p] = 1;
        if (includeLensSeeds && lensBg[p]) {
          isLensPixel[p] = 1;
          applySubtleLensSheen(p, idx4);
        } else {
          data[idx4] = 0;
          data[idx4 + 1] = 0;
          data[idx4 + 2] = 0;
          data[idx4 + 3] = 0;
        }
      }
    }
  }

  // 4) Despill على بكسلات الإطار الفعلية فقط + استعادة تشبع الإطار + تنظيف أي بكسل أسود ناتج
  for (let p = 0; p < total; p++) {
    if (skipDespill[p]) continue;
    const i = p * 4;
    const a = data[i + 3];
    if (a <= frameAlphaCutoff) continue;

    const origR = origData[i];
    const origG = origData[i + 1];
    const origB = origData[i + 2];

    let r = origR;
    let g = origG;
    let b = origB;

    // Despill الصارم للألوان الثلاثة فقط: أخضر / أزرق / بنفسجي
    if (keyMode === 'green') {
      const targetG = Math.min(g, (r + b) * 0.5);
      g = g + (targetG - g) * despillStrength;
    } else if (keyMode === 'blue') {
      const targetB = Math.min(b, (r + g) * 0.5);
      b = b + (targetB - b) * despillStrength;
    } else {
      // magenta (بنفسجي)
      const spill = Math.max(0, Math.min(r, b) - g) * despillStrength;
      r = r - spill;
      b = b - spill;
    }

    // استعادة تشبع لون الإطار الأصلي (مثل الأزرق أو الزيتوني) بعد الـ Despill حتى لا يتحول لرمادي
    if (saturationRestoreStrength > 0) {
      const postLuma = 0.299 * r + 0.587 * g + 0.114 * b;
      const postSat = Math.max(r, g, b) - Math.min(r, g, b);
      const origSat = Math.max(origR, origG, origB) - Math.min(origR, origG, origB);

      if (keyMode === 'green' && origR > origB + 6 && origG > origR) {
        const oliveLift = Math.min(origG - origR, 24) * saturationRestoreStrength * 0.55;
        g = Math.min(255, g + oliveLift);
      } else if (keyMode === 'blue' && origR > origG + 6 && origB > origR) {
        const violetLift = Math.min(origB - origR, 24) * saturationRestoreStrength * 0.45;
        b = Math.min(255, b + violetLift);
      }

      if (postSat > 2 || origSat > 14) {
        const satBoost = 1 + saturationRestoreStrength * 0.65;
        r = postLuma + (r - postLuma) * satBoost;
        g = postLuma + (g - postLuma) * satBoost;
        b = postLuma + (b - postLuma) * satBoost;
      }
    }

    const outR = Math.max(0, Math.min(255, Math.round(r)));
    const outG = Math.max(0, Math.min(255, Math.round(g)));
    const outB = Math.max(0, Math.min(255, Math.round(b)));

    // 4ب) أي بكسل ناتج أسود تماماً/شبه أسود بسبب إزالة الكروما يتم تفريغه (دون مساس بالإطار الأسود الأصلي)
    const collapsedToBlack =
      (outR <= BLACK_ARTIFACT_RGB_THRESHOLD &&
        outG <= BLACK_ARTIFACT_RGB_THRESHOLD &&
        outB <= BLACK_ARTIFACT_RGB_THRESHOLD &&
        (origDominance[p] > 18 || origDist[p] <= tolerance + softness)) ||
      (outR === 0 && outG === 0 && outB === 0 && origDominance[p] > 8);

    if (collapsedToBlack) {
      skipDespill[p] = 1;
      if (includeLensSeeds && lensBg[p]) {
        isLensPixel[p] = 1;
        applySubtleLensSheen(p, i);
      } else {
        data[i] = 0;
        data[i + 1] = 0;
        data[i + 2] = 0;
        data[i + 3] = 0;
      }
      continue;
    }

    data[i] = outR;
    data[i + 1] = outG;
    data[i + 2] = outB;
  }

  // 5) تنظيف الحواف: حساب المسافة عن الخلفية/العدسات (1..2 بكسل erode خفيف) + استبدال لون الحافة بمتوسط البكسلات الداخلية
  const maxTrackDist = Math.max(3, edgeColorBleedRadius + 1);
  const edgeDist = new Uint8Array(total);
  const distQueue = new Int32Array(total);
  let dHead = 0;
  let dTail = 0;

  for (let p = 0; p < total; p++) {
    if (skipDespill[p] || isLensPixel[p] || data[p * 4 + 3] <= frameAlphaCutoff) {
      edgeDist[p] = 0;
      distQueue[dTail++] = p;
    } else {
      edgeDist[p] = 255;
    }
  }

  while (dHead < dTail) {
    const p = distQueue[dHead++];
    const nextD = edgeDist[p] + 1;
    if (nextD > maxTrackDist) continue;

    const px = p % width;
    const py = (p - px) / width;

    const tryStep = (nx: number, ny: number) => {
      if (nx < 0 || nx >= width || ny < 0 || ny >= height) return;
      const np = ny * width + nx;
      if (edgeDist[np] > nextD) {
        edgeDist[np] = nextD;
        distQueue[dTail++] = np;
      }
    };

    tryStep(px + 1, py);
    tryStep(px - 1, py);
    tryStep(px, py + 1);
    tryStep(px, py - 1);
  }

  // انسخ الألوان النظيفة قبل استبدال الحواف حتى لا نلوّث المتوسط بلون الحافة نفسها
  const cleanRgbCopy = new Uint8ClampedArray(data);
  const interiorThreshold = Math.min(maxTrackDist, Math.max(2, Math.ceil(edgeErodeRadius) + 1));

  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const p = y * width + x;
      if (skipDespill[p] || isLensPixel[p]) continue;
      const d = edgeDist[p];
      if (d === 0 || d > Math.ceil(edgeErodeRadius)) continue;

      const idx4 = p * 4;
      const a = data[idx4 + 3];
      if (a <= frameAlphaCutoff) continue;

      // أ) erode خفيف للـ alpha لبكسل واحد إلى اتنين عند حدود القص
      if (d === 1) {
        data[idx4 + 3] = Math.round(a * (1 - edgeAlphaErosion));
      } else if (d === 2 && edgeErodeRadius >= 2) {
        data[idx4 + 3] = Math.round(a * (1 - edgeAlphaErosion * 0.35));
      }

      // ب) استبدال لون بكسل الحافة بمتوسط أقرب بكسلات داخلية بعيدة عن الحافة
      let sumR = 0;
      let sumG = 0;
      let sumB = 0;
      let sumW = 0;

      const y0 = Math.max(0, y - edgeColorBleedRadius);
      const y1 = Math.min(height - 1, y + edgeColorBleedRadius);
      const x0 = Math.max(0, x - edgeColorBleedRadius);
      const x1 = Math.min(width - 1, x + edgeColorBleedRadius);

      for (let ny = y0; ny <= y1; ny++) {
        for (let nx = x0; nx <= x1; nx++) {
          const np = ny * width + nx;
          if (edgeDist[np] < interiorThreshold || cleanRgbCopy[np * 4 + 3] <= frameAlphaCutoff + 4) {
            continue;
          }
          const dist2 = (nx - x) * (nx - x) + (ny - y) * (ny - y);
          if (dist2 === 0 || dist2 > edgeColorBleedRadius * edgeColorBleedRadius) continue;

          const w = 1 / dist2;
          const nIdx4 = np * 4;
          sumR += cleanRgbCopy[nIdx4] * w;
          sumG += cleanRgbCopy[nIdx4 + 1] * w;
          sumB += cleanRgbCopy[nIdx4 + 2] * w;
          sumW += w;
        }
      }

      if (sumW > 0) {
        const avgR = sumR / sumW;
        const avgG = sumG / sumW;
        const avgB = sumB / sumW;
        const blend = d === 1 ? edgeColorReplaceStrength : edgeColorReplaceStrength * 0.65;

        data[idx4] = Math.round(data[idx4] * (1 - blend) + avgR * blend);
        data[idx4 + 1] = Math.round(data[idx4 + 1] * (1 - blend) + avgG * blend);
        data[idx4 + 2] = Math.round(data[idx4 + 2] * (1 - blend) + avgB * blend);
      }
    }
  }

  // 6) تنعيم خفيف للحواف بعد القص: feather بنصف بكسل إلى بكسل (0.5..1.0px) على قناع الألفا فقط بدون تغيير لون الإطار أو شفافية العدسات
  if (edgeFeatherStrength > 0) {
    const alphaMaskCopy = new Uint8Array(total);
    for (let p = 0; p < total; p++) {
      // العدسات والخلفية تُقرأ كحدود لصورة الإطار فقط دون تعديل شفافيتها الفعلية
      alphaMaskCopy[p] =
        skipDespill[p] || isLensPixel[p] || data[p * 4 + 3] <= frameAlphaCutoff
          ? 0
          : data[p * 4 + 3];
    }

    const twoSigmaSq = 2 * edgeFeatherSigma * edgeFeatherSigma;
    const kernel = new Float32Array(9);
    for (let dy = -1; dy <= 1; dy++) {
      for (let dx = -1; dx <= 1; dx++) {
        kernel[(dy + 1) * 3 + (dx + 1)] = Math.exp(-(dx * dx + dy * dy) / twoSigmaSq);
      }
    }

    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const p = y * width + x;
        if (skipDespill[p] || isLensPixel[p]) continue;
        const d = edgeDist[p];
        if (d === 0 || d > 2) continue;

        const baseA = alphaMaskCopy[p];
        if (baseA <= frameAlphaCutoff) continue;

        let weightedAlpha = 0;
        let weightSum = 0;

        for (let dy = -1; dy <= 1; dy++) {
          const ny = y + dy;
          if (ny < 0 || ny >= height) continue;
          for (let dx = -1; dx <= 1; dx++) {
            const nx = x + dx;
            if (nx < 0 || nx >= width) continue;
            const w = kernel[(dy + 1) * 3 + (dx + 1)];
            weightedAlpha += alphaMaskCopy[ny * width + nx] * w;
            weightSum += w;
          }
        }

        if (weightSum > 0) {
          const featheredAlpha = weightedAlpha / weightSum;
          const nextA = Math.round(
            baseA * (1 - edgeFeatherStrength) +
              Math.min(baseA, featheredAlpha) * edgeFeatherStrength,
          );
          data[p * 4 + 3] = Math.max(0, Math.min(255, nextA));
        }
      }
    }
  }

  ctx.putImageData(imgData, 0, 0);
  return workCanvas;
}

/**
 * Step 4: Side Temple Isolation.
 * Crops out the front frame portion on the left side, keeping only the straight
 * temple arm from hinge to ear tip so it attaches cleanly at 90 degrees in 3D space.
 */
export function isolateSideTemple(sourceCanvas: HTMLCanvasElement): HTMLCanvasElement {
  const trimmed = trimTransparentMargins(sourceCanvas, 0);
  const { width, height } = trimmed;
  if (width < 20 || height < 10) return trimmed;

  const ctx = trimmed.getContext('2d', { willReadFrequently: true })!;
  const data = ctx.getImageData(0, 0, width, height).data;

  const colSpan = new Float32Array(width);
  for (let x = 0; x < width; x++) {
    let minY = height;
    let maxY = -1;
    for (let y = 0; y < height; y++) {
      const a = data[(y * width + x) * 4 + 3];
      if (a > 40) {
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
      }
    }
    colSpan[x] = maxY >= minY ? maxY - minY + 1 : 0;
  }

  let leftPeak = 0;
  for (let x = 0; x < Math.floor(width * 0.35); x++) {
    if (colSpan[x] > leftPeak) leftPeak = colSpan[x];
  }
  let rightPeak = 0;
  for (let x = Math.floor(width * 0.65); x < width; x++) {
    if (colSpan[x] > rightPeak) rightPeak = colSpan[x];
  }

  const midSpans: number[] = [];
  for (let x = Math.floor(width * 0.45); x < Math.floor(width * 0.75); x++) {
    if (colSpan[x] > 0) midSpans.push(colSpan[x]);
  }
  midSpans.sort((a, b) => a - b);
  const armThickness =
    midSpans.length > 0 ? midSpans[Math.floor(midSpans.length * 0.5)] : height * 0.2;

  let workingCanvas = trimmed;

  if (rightPeak > armThickness * 1.9 && rightPeak > leftPeak * 1.35) {
    const flipped = createCanvas(width, height);
    const fCtx = flipped.getContext('2d')!;
    fCtx.translate(width, 0);
    fCtx.scale(-1, 1);
    fCtx.drawImage(trimmed, 0, 0);
    workingCanvas = flipped;
    colSpan.reverse();
    leftPeak = rightPeak;
  }

  let cropLeftX = 0;
  if (leftPeak > armThickness * 1.75) {
    const threshold = Math.max(armThickness * 1.45, leftPeak * 0.44);
    const searchEnd = Math.floor(width * 0.44);
    const minConsecutive = Math.max(6, Math.round(width * 0.008));
    let consecutiveThin = 0;

    for (let x = Math.floor(width * 0.06); x < searchEnd; x++) {
      if (colSpan[x] > 0 && colSpan[x] <= threshold) {
        consecutiveThin++;
        if (consecutiveThin >= minConsecutive) {
          cropLeftX = Math.max(0, x - Math.max(5, minConsecutive - 1));
          break;
        }
      } else {
        consecutiveThin = 0;
      }
    }

    if (cropLeftX === 0) {
      cropLeftX = Math.floor(width * 0.22);
    }
  }

  const cropWidth = Math.max(10, width - cropLeftX);
  const cropped = createCanvas(cropWidth, height);
  const cCtx = cropped.getContext('2d')!;
  cCtx.drawImage(workingCanvas, cropLeftX, 0, cropWidth, height, 0, 0, cropWidth, height);

  return trimTransparentMargins(cropped, 2);
}

/**
 * Step 5a: Auto-trim empty transparent margins around a PNG canvas.
 */
export function trimTransparentMargins(sourceCanvas: HTMLCanvasElement, padding = 2): HTMLCanvasElement {
  const { width, height } = sourceCanvas;
  const ctx = sourceCanvas.getContext('2d', { willReadFrequently: true })!;
  const data = ctx.getImageData(0, 0, width, height).data;

  let minX = width;
  let minY = height;
  let maxX = -1;
  let maxY = -1;

  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const a = data[(y * width + x) * 4 + 3];
      if (a > 6) {
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
      }
    }
  }

  if (maxX < minX || maxY < minY) {
    return sourceCanvas;
  }

  const padMinX = Math.max(0, minX - padding);
  const padMinY = Math.max(0, minY - padding);
  const padMaxX = Math.min(width - 1, maxX + padding);
  const padMaxY = Math.min(height - 1, maxY + padding);

  const outW = padMaxX - padMinX + 1;
  const outH = padMaxY - padMinY + 1;

  const out = createCanvas(outW, outH);
  const outCtx = out.getContext('2d')!;
  outCtx.drawImage(sourceCanvas, padMinX, padMinY, outW, outH, 0, 0, outW, outH);
  return out;
}

/**
 * Step 5b: Export full-resolution PNG (never shrinks below minCroppedWidth or original size).
 */
async function canvasToOptimizedPng(
  canvas: HTMLCanvasElement,
  maxBytes = DEFAULT_MAX_BYTES,
  minWidth = MIN_CROPPED_WIDTH,
): Promise<{ blob: Blob; width: number; height: number }> {
  let current = ensureMinimumWidth(canvas, minWidth);
  let blob = await canvasToBlob(current, 'image/png', 1.0);

  let attempts = 0;
  while (Number.isFinite(maxBytes) && blob.size > maxBytes && attempts < 4) {
    attempts++;
    const scale = Math.sqrt(maxBytes / blob.size) * 0.9;
    const nextW = Math.max(minWidth, Math.round(current.width * scale));
    if (nextW >= current.width) break;
    const nextH = Math.max(40, Math.round(current.height * (nextW / current.width)));
    const resized = createCanvas(nextW, nextH);
    const ctx = resized.getContext('2d')!;
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(current, 0, 0, nextW, nextH);
    current = resized;
    blob = await canvasToBlob(current, 'image/png', 1.0);
  }

  return { blob, width: current.width, height: current.height };
}

/**
 * Full pipeline for a Front Studio Image (صورة النظارة الأمامية).
 */
export async function processFrontGlassesImage(
  file: File | Blob | string,
  options: ProcessOptions = {},
): Promise<ProcessedAsset> {
  const start = performance.now();
  const maxDim = options.maxDimension ?? DEFAULT_MAX_DIM;
  const maxBytes = options.maxFileBytes ?? DEFAULT_MAX_BYTES;
  const minCroppedWidth = options.minCroppedWidth ?? MIN_CROPPED_WIDTH;

  options.onProgress?.('Loading full-resolution image...');
  const originalCanvas = await compressImageToCanvas(file, maxDim);
  const originalBlob = await canvasToBlob(originalCanvas, 'image/png', 1.0);
  const originalUrl = URL.createObjectURL(originalBlob);

  options.onProgress?.('Extracting chroma, despilling frame & smoothing alpha edges...');
  const extracted = extractEyewearChroma(originalCanvas, {
    ...options,
    includeLensSeeds: options.includeLensSeeds ?? true,
  });

  options.onProgress?.('Trimming margins & exporting full-res PNG (>= 1200px)...');
  const trimmed = trimTransparentMargins(extracted, 4);
  const { blob, width, height } = await canvasToOptimizedPng(trimmed, maxBytes, minCroppedWidth);

  return {
    url: URL.createObjectURL(blob),
    originalUrl,
    blob,
    width,
    height,
    sizeBytes: blob.size,
    method: 'edge-flood-fill',
    processingMs: Math.round(performance.now() - start),
  };
}

/**
 * Full pipeline for a Side Temple Image (صورة الذراع الجانبي).
 */
export async function processSideTempleImage(
  file: File | Blob | string,
  options: ProcessOptions = {},
): Promise<ProcessedAsset> {
  const start = performance.now();
  const maxDim = options.maxDimension ?? DEFAULT_MAX_DIM;
  const maxBytes = options.maxFileBytes ?? DEFAULT_MAX_BYTES;
  const minCroppedWidth = options.minCroppedWidth ?? MIN_CROPPED_WIDTH;

  options.onProgress?.('Loading full-resolution side image...');
  const originalCanvas = await compressImageToCanvas(file, maxDim);
  const originalBlob = await canvasToBlob(originalCanvas, 'image/png', 1.0);
  const originalUrl = URL.createObjectURL(originalBlob);

  options.onProgress?.('Extracting chroma, despilling temple & smoothing alpha edges...');
  const extracted = extractEyewearChroma(originalCanvas, {
    ...options,
    includeLensSeeds: options.includeLensSeeds ?? false,
  });

  options.onProgress?.('Isolating straight temple arm (>= 1200px)...');
  const isolated = isolateSideTemple(extracted);
  const { blob, width, height } = await canvasToOptimizedPng(isolated, maxBytes, minCroppedWidth);

  return {
    url: URL.createObjectURL(blob),
    originalUrl,
    blob,
    width,
    height,
    sizeBytes: blob.size,
    method: 'edge-flood-fill',
    processingMs: Math.round(performance.now() - start),
  };
}

export interface ChromaSheetSplitResult {
  frontCanvas: HTMLCanvasElement;
  sideCanvas: HTMLCanvasElement;
}

function assertSupportedCornerChroma(canvas: HTMLCanvasElement): [number, number, number] {
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  if (!ctx) {
    throw new Error('تعذر قراءة بيانات الصورة على المتصفح');
  }
  const px = ctx.getImageData(0, 0, 1, 1).data;
  const r = px[0];
  const g = px[1];
  const b = px[2];
  const a = px[3];
  const isGreen = g - Math.max(r, b) > 100;
  const isBlue = b - Math.max(r, g) > 100;
  const isMagenta = Math.min(r, b) - g > 100;
  if (a < 128 || (!isGreen && !isBlue && !isMagenta)) {
    throw new Error('لون الخلفية غير مدعوم، ارفع صورة بخلفية خضراء أو زرقاء أو ماجنتا');
  }
  return [r, g, b];
}

function disposeCanvas(canvas: HTMLCanvasElement | null | undefined, keep?: HTMLCanvasElement): void {
  if (!canvas || canvas === keep) return;
  canvas.width = 0;
  canvas.height = 0;
}

export async function splitAndCutChromaSheet(
  file: File | Blob | string,
): Promise<ChromaSheetSplitResult> {
  const sourceCanvas = await compressImageToCanvas(file, 0);
  const fullW = sourceCanvas.width;
  const fullH = sourceCanvas.height;

  if (fullW < 24 || fullH < 2) {
    disposeCanvas(sourceCanvas);
    throw new Error('حجم الصورة غير صالح لتقسيمها إلى لقطتين');
  }

  const midX = Math.floor(fullW / 2);
  const leftW = Math.max(1, midX - 6);
  const rightStartX = Math.min(fullW - 1, midX + 6);
  const rightW = Math.max(1, fullW - rightStartX);

  const leftRawCanvas = createCanvas(leftW, fullH);
  const rightRawCanvas = createCanvas(rightW, fullH);
  let frontExtracted: HTMLCanvasElement | null = null;
  let sideExtracted: HTMLCanvasElement | null = null;
  let frontCanvas: HTMLCanvasElement | null = null;
  let sideCanvas: HTMLCanvasElement | null = null;

  try {
    const leftCtx = leftRawCanvas.getContext('2d', { willReadFrequently: true })!;
    leftCtx.drawImage(sourceCanvas, 0, 0, leftW, fullH, 0, 0, leftW, fullH);

    const rightCtx = rightRawCanvas.getContext('2d', { willReadFrequently: true })!;
    rightCtx.drawImage(sourceCanvas, rightStartX, 0, rightW, fullH, 0, 0, rightW, fullH);

    const leftKey = assertSupportedCornerChroma(leftRawCanvas);
    const rightKey = assertSupportedCornerChroma(rightRawCanvas);

    frontExtracted = extractEyewearChroma(leftRawCanvas, {
      keyColor: leftKey,
      includeLensSeeds: true,
    });
    sideExtracted = extractEyewearChroma(rightRawCanvas, {
      keyColor: rightKey,
      includeLensSeeds: false,
    });

    frontCanvas = trimTransparentMargins(frontExtracted, 8);
    sideCanvas = trimTransparentMargins(sideExtracted, 8);

    return { frontCanvas, sideCanvas };
  } finally {
    disposeCanvas(sourceCanvas);
    disposeCanvas(leftRawCanvas);
    disposeCanvas(rightRawCanvas);
    disposeCanvas(frontExtracted, frontCanvas ?? undefined);
    disposeCanvas(sideExtracted, sideCanvas ?? undefined);
  }
}