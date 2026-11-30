export interface MerchantQualityCheckResult {
  width: number;
  height: number;
  rejected: boolean;
  rejectMessage?: string;
  warnings: string[];
  isLowResWarn: boolean;
  isLightingOrGlareWarn: boolean;
}

export interface HorizontalTiltDetectionResult {
  detectedAngleDeg: number;
  correctionDeg: number;
  shouldSuggest: boolean;
  afterPreviewUrl?: string;
}

const MSG_TOO_SMALL = '⚠️ الصورة صغيرة ومبكسلة؛ اختر صورة أوضح';
const MSG_LOW_RES = 'الصورة أقل من الأفضل، الجودة ممكن تتأثر';
const MSG_LIGHT_OR_GLARE = '💡 الإضاءة ضعيفة أو يوجد انعكاس فلاش قوي على العدسة';

function sampleCornerBackgroundRgb(
  data: Uint8ClampedArray,
  w: number,
  h: number
): { r: number; g: number; b: number; lum: number; hasAlphaBg: boolean } {
  const pts = [
    [1, 1],
    [w - 2, 1],
    [1, h - 2],
    [w - 2, h - 2],
  ];
  let rSum = 0;
  let gSum = 0;
  let bSum = 0;
  let alphaZeroCount = 0;
  for (const [px, py] of pts) {
    const i = (Math.max(0, py) * w + Math.max(0, px)) * 4;
    if (data[i + 3] < 40) alphaZeroCount++;
    rSum += data[i];
    gSum += data[i + 1];
    bSum += data[i + 2];
  }
  const r = rSum / 4;
  const g = gSum / 4;
  const b = bSum / 4;
  return {
    r,
    g,
    b,
    lum: 0.299 * r + 0.587 * g + 0.114 * b,
    hasAlphaBg: alphaZeroCount >= 2,
  };
}

function buildBorderBgMask(
  data: Uint8ClampedArray,
  w: number,
  h: number,
  bg: { r: number; g: number; b: number; hasAlphaBg: boolean }
): Uint8Array {
  const n = w * h;
  const isBg = new Uint8Array(n);
  const visited = new Uint8Array(n);
  const queue = new Int32Array(n);
  let head = 0;
  let tail = 0;

  const matchesBg = (idx: number): boolean => {
    const i = idx * 4;
    if (data[i + 3] < 45) return true;
    if (bg.hasAlphaBg) return false;
    const dr = data[i] - bg.r;
    const dg = data[i + 1] - bg.g;
    const db = data[i + 2] - bg.b;
    return dr * dr + dg * dg + db * db <= 42 * 42;
  };

  for (let x = 0; x < w; x++) {
    const top = x;
    const bot = (h - 1) * w + x;
    if (!visited[top] && matchesBg(top)) {
      visited[top] = 1;
      isBg[top] = 1;
      queue[tail++] = top;
    }
    if (!visited[bot] && matchesBg(bot)) {
      visited[bot] = 1;
      isBg[bot] = 1;
      queue[tail++] = bot;
    }
  }
  for (let y = 1; y < h - 1; y++) {
    const left = y * w;
    const right = y * w + (w - 1);
    if (!visited[left] && matchesBg(left)) {
      visited[left] = 1;
      isBg[left] = 1;
      queue[tail++] = left;
    }
    if (!visited[right] && matchesBg(right)) {
      visited[right] = 1;
      isBg[right] = 1;
      queue[tail++] = right;
    }
  }

  while (head < tail) {
    const p = queue[head++];
    const x = p % w;
    const y = (p - x) / w;
    if (x > 0) {
      const np = p - 1;
      if (!visited[np] && matchesBg(np)) {
        visited[np] = 1;
        isBg[np] = 1;
        queue[tail++] = np;
      }
    }
    if (x + 1 < w) {
      const np = p + 1;
      if (!visited[np] && matchesBg(np)) {
        visited[np] = 1;
        isBg[np] = 1;
        queue[tail++] = np;
      }
    }
    if (y > 0) {
      const np = p - w;
      if (!visited[np] && matchesBg(np)) {
        visited[np] = 1;
        isBg[np] = 1;
        queue[tail++] = np;
      }
    }
    if (y + 1 < h) {
      const np = p + w;
      if (!visited[np] && matchesBg(np)) {
        visited[np] = 1;
        isBg[np] = 1;
        queue[tail++] = np;
      }
    }
  }
  return isBg;
}

export async function analyzeMerchantImageQuality(file: Blob): Promise<MerchantQualityCheckResult> {
  let bm: ImageBitmap | null = null;
  try {
    bm = typeof createImageBitmap === 'function' ? await createImageBitmap(file) : null;
  } catch {
    bm = null;
  }

  let width = bm?.width ?? 0;
  let height = bm?.height ?? 0;

  if (!bm && typeof Image !== 'undefined') {
    const url = URL.createObjectURL(file);
    try {
      const img = await new Promise<HTMLImageElement>((resolve, reject) => {
        const el = new Image();
        el.onload = () => resolve(el);
        el.onerror = () => reject(new Error('image decode failed'));
        el.src = url;
      });
      width = img.naturalWidth || img.width;
      height = img.naturalHeight || img.height;
      const scale = Math.min(1, 160 / Math.max(1, width, height));
      const sw = Math.max(24, Math.round(width * scale));
      const sh = Math.max(24, Math.round(height * scale));
      const c = document.createElement('canvas');
      c.width = sw;
      c.height = sh;
      const ctx = c.getContext('2d', { willReadFrequently: true });
      if (ctx) {
        ctx.drawImage(img, 0, 0, sw, sh);
        const result = evaluateQualityPixels(
          ctx.getImageData(0, 0, sw, sh).data,
          sw,
          sh,
          width,
          height
        );
        c.width = 0;
        c.height = 0;
        return result;
      }
      c.width = 0;
      c.height = 0;
    } finally {
      URL.revokeObjectURL(url);
    }
  }

  if (!bm) {
    return {
      width: 0,
      height: 0,
      rejected: false,
      warnings: [],
      isLowResWarn: false,
      isLightingOrGlareWarn: false,
    };
  }

  try {
    if (width < 500 || height < 500) {
      return {
        width,
        height,
        rejected: true,
        rejectMessage: MSG_TOO_SMALL,
        warnings: [],
        isLowResWarn: false,
        isLightingOrGlareWarn: false,
      };
    }

    const scale = Math.min(1, 160 / Math.max(1, width, height));
    const sw = Math.max(24, Math.round(width * scale));
    const sh = Math.max(24, Math.round(height * scale));
    const c = document.createElement('canvas');
    c.width = sw;
    c.height = sh;
    const ctx = c.getContext('2d', { willReadFrequently: true });
    if (!ctx) {
      c.width = 0;
      c.height = 0;
      return {
        width,
        height,
        rejected: false,
        warnings: width <= 800 || height <= 800 ? [MSG_LOW_RES] : [],
        isLowResWarn: width <= 800 || height <= 800,
        isLightingOrGlareWarn: false,
      };
    }
    ctx.drawImage(bm, 0, 0, sw, sh);
    const data = ctx.getImageData(0, 0, sw, sh).data;
    c.width = 0;
    c.height = 0;
    return evaluateQualityPixels(data, sw, sh, width, height);
  } finally {
    bm.close();
  }
}

function evaluateQualityPixels(
  data: Uint8ClampedArray,
  sw: number,
  sh: number,
  naturalW: number,
  naturalH: number
): MerchantQualityCheckResult {
  if (naturalW < 500 || naturalH < 500) {
    return {
      width: naturalW,
      height: naturalH,
      rejected: true,
      rejectMessage: MSG_TOO_SMALL,
      warnings: [],
      isLowResWarn: false,
      isLightingOrGlareWarn: false,
    };
  }

  const warnings: string[] = [];
  const isLowResWarn = naturalW <= 800 || naturalH <= 800;
  if (isLowResWarn) {
    warnings.push(MSG_LOW_RES);
  }

  const bg = sampleCornerBackgroundRgb(data, sw, sh);
  const bgMask = buildBorderBgMask(data, sw, sh, bg);
  const isLightStudioBg = !bg.hasAlphaBg && bg.lum > 225;

  let fgCount = 0;
  let fgLumSum = 0;
  let allLumSum = 0;
  let lensInteriorCount = 0;
  let lensGlareCount = 0;
  let fgDarkCount = 0;

  for (let y = 0; y < sh; y++) {
    const ny = y / Math.max(1, sh - 1);
    for (let x = 0; x < sw; x++) {
      const p = y * sw + x;
      const i = p * 4;
      const r = data[i];
      const g = data[i + 1];
      const b = data[i + 2];
      const a = data[i + 3];
      const lum = 0.299 * r + 0.587 * g + 0.114 * b;
      allLumSum += lum;

      if (bgMask[p] === 1 || a < 60) continue;

      fgCount++;
      fgLumSum += lum;
      if (lum < 85) fgDarkCount++;

      // Enclosed central lens zone (avoid rim/studio corners)
      const nx = x / Math.max(1, sw - 1);
      const inLensBand =
        ny >= 0.24 &&
        ny <= 0.78 &&
        ((nx >= 0.16 && nx <= 0.44) || (nx >= 0.56 && nx <= 0.84));
      if (inLensBand) {
        lensInteriorCount++;
        const maxC = Math.max(r, g, b);
        const minC = Math.min(r, g, b);
        // Specular flash hotspot: blown-out near-white highlight inside foreground lens region
        if (lum >= 247 && maxC - minC <= 14) {
          lensGlareCount++;
        }
      }
    }
  }

  const totalPx = Math.max(1, sw * sh);
  const overallAvgLum = allLumSum / totalPx;
  const fgAvgLum = fgCount > 24 ? fgLumSum / fgCount : overallAvgLum;

  // Very dark scene (either whole scene is dim or non-studio foreground is under-exposed)
  const veryDark =
    overallAvgLum < 46 ||
    (!isLightStudioBg && fgAvgLum < 52) ||
    (isLightStudioBg && fgCount > 40 && fgAvgLum < 26 && overallAvgLum < 175);

  // Harsh flash glare inside the lens band (only when frame isn't already a pure white crystal/clear lens pass-through)
  const glareRatio = lensInteriorCount > 25 ? lensGlareCount / lensInteriorCount : 0;
  const darkRimFraction = fgCount > 24 ? fgDarkCount / fgCount : 0;
  const harshFlashGlare =
    glareRatio > 0.16 && (!isLightStudioBg || darkRimFraction > 0.35);

  const isLightingOrGlareWarn = veryDark || harshFlashGlare;
  if (isLightingOrGlareWarn) {
    warnings.push(MSG_LIGHT_OR_GLARE);
  }

  return {
    width: naturalW,
    height: naturalH,
    rejected: false,
    warnings,
    isLowResWarn,
    isLightingOrGlareWarn,
  };
}

export async function detectHorizontalGlassesTilt(
  file: Blob
): Promise<HorizontalTiltDetectionResult> {
  let bm: ImageBitmap | null = null;
  try {
    bm = typeof createImageBitmap === 'function' ? await createImageBitmap(file) : null;
  } catch {
    bm = null;
  }
  if (!bm) {
    return { detectedAngleDeg: 0, correctionDeg: 0, shouldSuggest: false };
  }

  try {
    const scale = Math.min(1, 240 / Math.max(1, bm.width, bm.height));
    const sw = Math.max(48, Math.round(bm.width * scale));
    const sh = Math.max(32, Math.round(bm.height * scale));
    const c = document.createElement('canvas');
    c.width = sw;
    c.height = sh;
    const ctx = c.getContext('2d', { willReadFrequently: true });
    if (!ctx) {
      c.width = 0;
      c.height = 0;
      return { detectedAngleDeg: 0, correctionDeg: 0, shouldSuggest: false };
    }
    ctx.drawImage(bm, 0, 0, sw, sh);
    const data = ctx.getImageData(0, 0, sw, sh).data;
    const bg = sampleCornerBackgroundRgb(data, sw, sh);
    const bgMask = buildBorderBgMask(data, sw, sh, bg);

    // Measure horizontal upper-rim / centroid Y on left half vs right half
    const leftTopYs: number[] = [];
    const rightTopYs: number[] = [];
    let leftXSum = 0;
    let leftYSum = 0;
    let leftCnt = 0;
    let rightXSum = 0;
    let rightYSum = 0;
    let rightCnt = 0;

    const minX = Math.floor(sw * 0.08);
    const maxX = Math.ceil(sw * 0.92);
    const midLeftMax = Math.floor(sw * 0.45);
    const midRightMin = Math.ceil(sw * 0.55);

    for (let x = minX; x < maxX; x++) {
      let colTopY = -1;
      for (let y = Math.floor(sh * 0.08); y < Math.ceil(sh * 0.92); y++) {
        const p = y * sw + x;
        if (bgMask[p] === 1 || data[p * 4 + 3] < 80) continue;
        if (colTopY < 0) colTopY = y;
        if (x <= midLeftMax) {
          leftXSum += x;
          leftYSum += y;
          leftCnt++;
        } else if (x >= midRightMin) {
          rightXSum += x;
          rightYSum += y;
          rightCnt++;
        }
      }
      if (colTopY >= 0) {
        if (x <= midLeftMax) leftTopYs.push(colTopY);
        else if (x >= midRightMin) rightTopYs.push(colTopY);
      }
    }

    if (leftCnt < 30 || rightCnt < 30 || leftTopYs.length < 8 || rightTopYs.length < 8) {
      c.width = 0;
      c.height = 0;
      return { detectedAngleDeg: 0, correctionDeg: 0, shouldSuggest: false };
    }

    leftTopYs.sort((a, b) => a - b);
    rightTopYs.sort((a, b) => a - b);
    const leftTopMed = leftTopYs[Math.floor(leftTopYs.length * 0.3)];
    const rightTopMed = rightTopYs[Math.floor(rightTopYs.length * 0.3)];

    const lx = leftXSum / leftCnt;
    const rx = rightXSum / rightCnt;
    const lyCentroid = leftYSum / leftCnt;
    const ryCentroid = rightYSum / rightCnt;

    const ly = lyCentroid * 0.6 + leftTopMed * 0.4;
    const ry = ryCentroid * 0.6 + rightTopMed * 0.4;

    const dx = Math.max(12, rx - lx);
    const angleDeg = Number(((Math.atan2(ry - ly, dx) * 180) / Math.PI).toFixed(1));
    const absAngle = Math.abs(angleDeg);

    // Only suggest if tilt is strictly between 1° and 15°
    if (absAngle < 1 || absAngle > 15) {
      c.width = 0;
      c.height = 0;
      return { detectedAngleDeg: angleDeg, correctionDeg: 0, shouldSuggest: false };
    }

    const correctionDeg = Number((-angleDeg).toFixed(1));
    const previewCanvas = document.createElement('canvas');
    previewCanvas.width = sw;
    previewCanvas.height = sh;
    const pCtx = previewCanvas.getContext('2d');
    let afterPreviewUrl: string | undefined;
    if (pCtx) {
      if (!bg.hasAlphaBg) {
        pCtx.fillStyle = `rgb(${Math.round(bg.r)}, ${Math.round(bg.g)}, ${Math.round(bg.b)})`;
        pCtx.fillRect(0, 0, sw, sh);
      }
      pCtx.translate(sw / 2, sh / 2);
      pCtx.rotate((correctionDeg * Math.PI) / 180);
      pCtx.drawImage(c, -sw / 2, -sh / 2);
      const blob = await new Promise<Blob | null>((resolve) =>
        previewCanvas.toBlob((b) => resolve(b), 'image/webp', 0.85)
      );
      if (blob) {
        afterPreviewUrl = URL.createObjectURL(blob);
      }
    }
    previewCanvas.width = 0;
    previewCanvas.height = 0;
    c.width = 0;
    c.height = 0;

    return {
      detectedAngleDeg: angleDeg,
      correctionDeg,
      shouldSuggest: true,
      afterPreviewUrl,
    };
  } finally {
    bm.close();
  }
}

export async function rotateImageFileByDegrees(
  file: File,
  degrees: number
): Promise<File> {
  if (Math.abs(degrees) < 0.5) return file;
  const bm = await createImageBitmap(file);
  try {
    const w = bm.width;
    const h = bm.height;
    const c = document.createElement('canvas');
    c.width = w;
    c.height = h;
    const ctx = c.getContext('2d', { willReadFrequently: true });
    if (!ctx) return file;

    // Sample corner color to fill edges cleanly without introducing dark borders
    ctx.drawImage(bm, 0, 0, Math.min(32, w), Math.min(32, h));
    const tl = ctx.getImageData(0, 0, 1, 1).data;
    ctx.clearRect(0, 0, w, h);
    if (tl[3] > 220) {
      ctx.fillStyle = `rgb(${tl[0]}, ${tl[1]}, ${tl[2]})`;
      ctx.fillRect(0, 0, w, h);
    }

    ctx.save();
    ctx.translate(w / 2, h / 2);
    ctx.rotate((degrees * Math.PI) / 180);
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(bm, -w / 2, -h / 2, w, h);
    ctx.restore();

    const mime = file.type === 'image/png' ? 'image/png' : 'image/webp';
    const ext = mime === 'image/png' ? 'png' : 'webp';
    const blob = await new Promise<Blob | null>((resolve) => c.toBlob((b) => resolve(b), mime, 0.92));
    c.width = 0;
    c.height = 0;
    if (!blob) return file;
    const stem = file.name.replace(/\.[^/.]+$/, '');
    return new File([blob], `${stem}-leveled.${ext}`, { type: mime });
  } finally {
    bm.close();
  }
}

/**
 * Light 3x3 Unsharp Mask + subtle Alpha channel cleanup without altering original frame RGB colors.
 */
export function enhanceCapturedStencilCanvas(canvas: HTMLCanvasElement): void {
  const w = canvas.width;
  const h = canvas.height;
  if (w < 8 || h < 8) return;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  if (!ctx) return;

  const imgData = ctx.getImageData(0, 0, w, h);
  const src = imgData.data;
  const out = new Uint8ClampedArray(src);
  const amount = 0.34;
  const threshold = 5;

  for (let y = 1; y < h - 1; y++) {
    for (let x = 1; x < w - 1; x++) {
      const idx = (y * w + x) * 4;
      const a = src[idx + 3];

      // Gentle alpha channel cleanup (snap stray weak specks / soft fringes cleanly without changing RGB hues)
      if (a < 18) {
        out[idx + 3] = 0;
        continue;
      }
      if (a > 240) {
        out[idx + 3] = 255;
      }

      // 3x3 box-gaussian light Unsharp Mask preserving original hue balance
      for (let c = 0; c < 3; c++) {
        const center = src[idx + c];
        const blur =
          (src[((y - 1) * w + (x - 1)) * 4 + c] +
            src[((y - 1) * w + x) * 4 + c] * 2 +
            src[((y - 1) * w + (x + 1)) * 4 + c] +
            src[(y * w + (x - 1)) * 4 + c] * 2 +
            center * 4 +
            src[(y * w + (x + 1)) * 4 + c] * 2 +
            src[((y + 1) * w + (x - 1)) * 4 + c] +
            src[((y + 1) * w + x) * 4 + c] * 2 +
            src[((y + 1) * w + (x + 1)) * 4 + c]) /
          16;
        const diff = center - blur;
        if (Math.abs(diff) > threshold) {
          out[idx + c] = Math.max(0, Math.min(255, Math.round(center + diff * amount)));
        }
      }
    }
  }

  imgData.data.set(out);
  ctx.putImageData(imgData, 0, 0);
}
