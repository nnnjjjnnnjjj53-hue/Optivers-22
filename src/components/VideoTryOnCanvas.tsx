import React, { forwardRef, useEffect, useImperativeHandle, useRef, useState } from 'react';
import * as THREE from 'three';
import { WebGPURenderer } from 'three/webgpu';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { FrameSize, Product } from '../types';
import { resolveStoreFrontUrl, resolveTryOnFrontUrl } from '../utils/bulkFrameProcessor';
import { detectDeviceCapabilities } from '../utils/deviceCapabilities';
import { detectSoftwareWebGL } from '../utils/eyewear3DBuilder';
import {
  FRAME_SIZE_SCALE,
  OneEuroFilter,
  getFaceLandmarker,
  getLandmarkerRuntimeInfo,
} from '../utils/faceTracker';
import {
  assessOpticalFit,
  clampBridgeWidthMm,
  clampLensWidthMm,
  clampTempleLengthMm,
  computeTotalFrameWidthMm,
  resolveProductOpticalDimensions,
} from '../utils/opticalDimensions';
import { recordStoreCameraTryOn } from '../utils/storeAnalytics';
import { MiniGlasses } from './GlassesGraphics';
import { I } from './Icons';

export const USE_NEW_TRYON_ENGINE = true;

interface TryOnRenderer {
  domElement: HTMLCanvasElement;
  render: (scene: THREE.Scene, camera: THREE.Camera) => void;
  setSize: (width: number, height: number, updateStyle?: boolean) => void;
  setPixelRatio: (value: number) => void;
  setClearColor?: (color: THREE.ColorRepresentation, alpha?: number) => void;
  outputColorSpace?: string;
  dispose: () => void;
}

export interface OrthographicFacePose {
  anchor: THREE.Vector3;
  quaternion: THREE.Quaternion;
  faceWidth: number;
  yawDeg: number;
}

export type FrameFitStatus = 'ideal' | 'narrow' | 'oversized';

export interface PhysicalIrisFit {
  pixelIPD: number;
  pixelsPerMm: number;
  targetWidthPx: number;
  userFaceWidthMm: number;
  matchPct: number;
  fitStatus: FrameFitStatus;
  fitLabelAr: string;
}

export interface VideoTryOnHandle {
  getCanvas: () => HTMLCanvasElement | null;
  renderNow: () => HTMLCanvasElement | null;
}

interface VideoTryOnCanvasProps {
  videoRef: React.RefObject<HTMLVideoElement | null>;
  product: Product;
  frontImageUrl?: string;
  glbUrl?: string;
  frameSize?: FrameSize;
  fitScaleOverride?: number;
  eyeLineOffsetOverride?: number;
  active?: boolean;
  showDebugBadge?: boolean;
  onLandmarksFrame?: (landmarks: { x: number; y: number; z: number }[] | null) => void;
  carouselProducts?: Product[];
  onSelectProduct?: (productId: string) => void;
  onCaptureShot?: () => void;
  onQuickShare?: () => void;
  onOrderProduct?: (productId: string) => void;
  shotBusy?: boolean;
  showControlsOverlay?: boolean;
}

const ADULT_IPD_MM = 63;
const KIDS_IPD_MM = 54;
const IRIS_CALIBRATION_FACTOR = 0.92;
const HUMAN_IRIS_DIAMETER_MM = 11.7;

// Pre-allocated scratch math objects outside render loops to prevent per-frame GC churn
const _v3EyeAvg = new THREE.Vector3();
const _v3L33 = new THREE.Vector3();
const _v3L133 = new THREE.Vector3();
const _v3L263 = new THREE.Vector3();
const _v3L362 = new THREE.Vector3();
const _v3L10 = new THREE.Vector3();
const _v3L152 = new THREE.Vector3();
const _v3L127 = new THREE.Vector3();
const _v3L356 = new THREE.Vector3();
const _v3L168 = new THREE.Vector3();
const _v3XAxis = new THREE.Vector3();
const _v3ApproxUp = new THREE.Vector3();
const _v3YAxis = new THREE.Vector3();
const _v3ZAxis = new THREE.Vector3();
const _v3MatCol0 = new THREE.Vector3();
const _v3MatCol1 = new THREE.Vector3();
const _v3MatCol2 = new THREE.Vector3();
const _v3Anchor = new THREE.Vector3();
const _mat4Pose = new THREE.Matrix4();
const _mat4Basis = new THREE.Matrix4();
const _quatRaw = new THREE.Quaternion();
const _quatPrev = new THREE.Quaternion();
const _quatFiltered = new THREE.Quaternion();

interface ExplicitFrameDimensionsResult {
  hasDimensions: boolean;
  hasExplicitTempleLength: boolean;
  totalFrameWidthMm: number;
  templeLengthMm: number;
}

function resolveExplicitFrameDimensions(product: Product): ExplicitFrameDimensionsResult {
  const estimated = resolveProductOpticalDimensions(product);
  const cal = product.modelCalibration;
  const optStr = typeof cal?.opticalDimensions === 'string' ? cal.opticalDimensions : '';
  const optMatch = optStr.match(/(\d{2})\s*[□\[\]\-xX\/\s]\s*(\d{2})(?:\s*[-–\s]\s*(\d{3}))?/);

  const rawLens =
    typeof product.lensWidthMm === 'number' && product.lensWidthMm > 0
      ? product.lensWidthMm
      : typeof cal?.lensWidthMm === 'number' && cal.lensWidthMm > 0
      ? cal.lensWidthMm
      : optMatch
      ? clampLensWidthMm(Number(optMatch[1]))
      : null;

  const rawBridge =
    typeof product.bridgeWidthMm === 'number' && product.bridgeWidthMm > 0
      ? product.bridgeWidthMm
      : typeof cal?.bridgeWidthMm === 'number' && cal.bridgeWidthMm > 0
      ? cal.bridgeWidthMm
      : optMatch
      ? clampBridgeWidthMm(Number(optMatch[2]))
      : null;

  const rawTotal =
    typeof product.totalFrameWidthMm === 'number' && product.totalFrameWidthMm > 0
      ? product.totalFrameWidthMm
      : typeof cal?.totalFrameWidthMm === 'number' && cal.totalFrameWidthMm > 0
      ? cal.totalFrameWidthMm
      : typeof cal?.frameWidthMm === 'number' && cal.frameWidthMm > 0
      ? cal.frameWidthMm
      : rawLens !== null && rawBridge !== null
      ? computeTotalFrameWidthMm(rawLens, rawBridge)
      : rawLens !== null
      ? computeTotalFrameWidthMm(rawLens, estimated.bridgeWidthMm)
      : null;

  const rawTemple =
    typeof product.templeLengthMm === 'number' && product.templeLengthMm > 0
      ? product.templeLengthMm
      : typeof cal?.templeLengthMm === 'number' && cal.templeLengthMm > 0
      ? cal.templeLengthMm
      : optMatch?.[3]
      ? clampTempleLengthMm(Number(optMatch[3]))
      : null;

  return {
    hasDimensions: rawTotal !== null && rawTotal >= 90 && rawTotal <= 185,
    hasExplicitTempleLength: rawTemple !== null && rawTemple >= 105 && rawTemple <= 170,
    totalFrameWidthMm: rawTotal ?? estimated.totalFrameWidthMm,
    templeLengthMm: rawTemple ?? estimated.templeLengthMm,
  };
}

/**
 * Pure OrthographicCamera pose computation in un-mirrored video pixel space:
 *  - Maps normalized MediaPipe landmark `(l.x, l.y, l.z)` -> `((l.x - 0.5)*w, -(l.y - 0.5)*h, -l.z*w)`
 *  - Basis:
 *      x = normalize(L263 - L33)
 *      approxUp = normalize(L10 - L152)
 *      z = normalize(cross(x, approxUp))
 *      y = normalize(cross(z, x))
 *  - faceWidth = distance(L127, L356)
 *  - anchor = lerp(avg(L33, L133, L263, L362), L168, 0.25) + z * (faceWidth * 0.07)
 */
export function computeOrthographicPose(
  landmarks: { x: number; y: number; z: number }[],
  w: number,
  h: number
): OrthographicFacePose {
  const toVec = (idx: number) => {
    const l = landmarks[idx] || { x: 0.5, y: 0.5, z: 0 };
    return new THREE.Vector3((l.x - 0.5) * w, -(l.y - 0.5) * h, -l.z * w);
  };

  const L33 = toVec(33);
  const L133 = toVec(133);
  const L263 = toVec(263);
  const L362 = toVec(362);
  const L10 = toVec(10);
  const L152 = toVec(152);
  const L127 = toVec(127);
  const L356 = toVec(356);
  const L168 = toVec(168);

  const x = new THREE.Vector3().subVectors(L263, L33);
  if (x.lengthSq() < 1e-6) x.set(1, 0, 0);
  else x.normalize();

  const approxUp = new THREE.Vector3().subVectors(L10, L152);
  if (approxUp.lengthSq() < 1e-6) approxUp.set(0, 1, 0);
  else approxUp.normalize();

  const z = new THREE.Vector3().crossVectors(x, approxUp);
  if (z.lengthSq() < 1e-6) z.set(0, 0, 1);
  else z.normalize();

  const y = new THREE.Vector3().crossVectors(z, x).normalize();

  const basisMat = new THREE.Matrix4().makeBasis(x, y, z);
  const quaternion = new THREE.Quaternion().setFromRotationMatrix(basisMat);

  const faceWidth = Math.max(24, L127.distanceTo(L356));
  const eyeAvg = new THREE.Vector3().add(L33).add(L133).add(L263).add(L362).multiplyScalar(0.25);
  const anchor = eyeAvg.lerp(L168, 0.25).addScaledVector(z, faceWidth * 0.07);
  const yawDeg = Math.asin(Math.max(-1, Math.min(1, z.x))) * (180 / Math.PI);

  return { anchor, quaternion, faceWidth, yawDeg };
}

/**
 * Automatic True-to-Scale Physical Sizing using MediaPipe iris landmarks (468, 473)
 * with 63mm adult IPD or 54mm kids IPD and 0.92 perspective calibration factor.
 */
export function computePhysicalIrisFit(
  landmarks: { x: number; y: number; z: number }[],
  videoW: number,
  videoH: number,
  frameWidthMm = 136,
  fitScale = 1.0,
  isKids = false
): PhysicalIrisFit {
  const hasIrises = landmarks.length > 473 && landmarks[468] && landmarks[473];
  const leftIris = hasIrises
    ? landmarks[468]
    : {
        x: ((landmarks[33]?.x ?? 0.39) + (landmarks[133]?.x ?? 0.42)) * 0.5,
        y: ((landmarks[33]?.y ?? 0.44) + (landmarks[133]?.y ?? 0.44)) * 0.5,
      };
  const rightIris = hasIrises
    ? landmarks[473]
    : {
        x: ((landmarks[263]?.x ?? 0.61) + (landmarks[362]?.x ?? 0.58)) * 0.5,
        y: ((landmarks[263]?.y ?? 0.44) + (landmarks[362]?.y ?? 0.44)) * 0.5,
      };

  const pixelIPD = Math.max(
    18,
    Math.hypot((rightIris.x - leftIris.x) * videoW, (rightIris.y - leftIris.y) * videoH)
  );
  const referenceIpdMm = isKids ? KIDS_IPD_MM : ADULT_IPD_MM;
  const pixelsPerMm = Math.max(0.25, pixelIPD / referenceIpdMm);
  const targetWidthPx = frameWidthMm * pixelsPerMm * fitScale * IRIS_CALIBRATION_FACTOR;

  const l127 = landmarks[127] || { x: 0.28, y: 0.44, z: 0 };
  const l356 = landmarks[356] || { x: 0.72, y: 0.44, z: 0 };
  const faceWidthPx = Math.max(
    24,
    Math.hypot((l356.x - l127.x) * videoW, (l356.y - l127.y) * videoH, (l356.z - l127.z) * videoW)
  );
  const userFaceWidthMm = faceWidthPx / pixelsPerMm;
  const assessed = assessOpticalFit(userFaceWidthMm, frameWidthMm);

  return {
    pixelIPD,
    pixelsPerMm,
    targetWidthPx,
    userFaceWidthMm,
    matchPct: assessed.matchPct,
    fitStatus: assessed.status,
    fitLabelAr: assessed.badgeLabel,
  };
}

function buildSculptedTempleGeometry(): THREE.BufferGeometry {
  const shape = new THREE.Shape();
  shape.moveTo(0, 0.018);
  shape.lineTo(-0.44, 0.013);
  shape.quadraticCurveTo(-0.56, 0.01, -0.63, -0.058);
  shape.lineTo(-0.65, -0.072);
  shape.quadraticCurveTo(-0.57, -0.014, -0.44, -0.011);
  shape.lineTo(0, -0.015);
  shape.closePath();

  const geo = new THREE.ExtrudeGeometry(shape, {
    depth: 0.012,
    bevelEnabled: true,
    bevelSegments: 2,
    steps: 1,
    bevelSize: 0.002,
    bevelThickness: 0.002,
  });
  geo.translate(0, 0, -0.006);
  geo.rotateY(-Math.PI / 2);
  return geo;
}

function createSoftContactShadowTexture(maxAnisotropy = 1): THREE.CanvasTexture {
  const c = document.createElement('canvas');
  c.width = 256;
  c.height = 128;
  const ctx = c.getContext('2d')!;
  ctx.clearRect(0, 0, c.width, c.height);

  // Nasal bridge soft contact shadow
  const bridgeGrad = ctx.createRadialGradient(128, 44, 4, 128, 44, 46);
  bridgeGrad.addColorStop(0, 'rgba(15, 10, 8, 0.58)');
  bridgeGrad.addColorStop(0.55, 'rgba(15, 10, 8, 0.24)');
  bridgeGrad.addColorStop(1, 'rgba(15, 10, 8, 0)');
  ctx.fillStyle = bridgeGrad;
  ctx.fillRect(72, 0, 112, 96);

  // Upper cheek / under-rim ambient shadows
  const drawCheekShadow = (cx: number, cy: number) => {
    ctx.save();
    ctx.translate(cx, cy);
    ctx.scale(1.55, 0.85);
    const g = ctx.createRadialGradient(0, 0, 4, 0, 0, 44);
    g.addColorStop(0, 'rgba(12, 8, 6, 0.42)');
    g.addColorStop(0.6, 'rgba(12, 8, 6, 0.14)');
    g.addColorStop(1, 'rgba(12, 8, 6, 0)');
    ctx.fillStyle = g;
    ctx.beginPath();
    ctx.arc(0, 0, 44, 0, Math.PI * 2);
    ctx.fill();
    ctx.restore();
  };
  drawCheekShadow(70, 80);
  drawCheekShadow(186, 80);

  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.anisotropy = maxAnisotropy;
  tex.needsUpdate = true;
  return tex;
}

function sampleDominantRimColorFromTexture(tex: THREE.Texture, fallbackHex: string): string {
  try {
    const img = tex.image as CanvasImageSource & { width?: number; height?: number };
    const w = Number(img?.width) || 0;
    const h = Number(img?.height) || 0;
    if (!w || !h) return fallbackHex;

    const c = document.createElement('canvas');
    const sw = Math.min(160, w);
    const sh = Math.max(1, Math.round((h / w) * sw));
    c.width = sw;
    c.height = sh;
    const ctx = c.getContext('2d', { willReadFrequently: true });
    if (!ctx) return fallbackHex;
    ctx.drawImage(img, 0, 0, sw, sh);
    const d = ctx.getImageData(0, 0, sw, sh).data;

    let rSum = 0;
    let gSum = 0;
    let bSum = 0;
    let count = 0;
    for (let y = 0; y < sh; y++) {
      for (let x = 0; x < sw; x++) {
        if (x > sw * 0.14 && x < sw * 0.86 && y > sh * 0.25 && y < sh * 0.78) continue;
        const i = (y * sw + x) * 4;
        if (d[i + 3] < 200) continue;
        rSum += d[i];
        gSum += d[i + 1];
        bSum += d[i + 2];
        count++;
      }
    }
    if (count < 8) return fallbackHex;
    const r = Math.round(rSum / count);
    const g = Math.round(gSum / count);
    const b = Math.round(bSum / count);
    return `#${[r, g, b].map((v) => v.toString(16).padStart(2, '0')).join('')}`;
  } catch {
    return fallbackHex;
  }
}

function disposeObjectResources(obj: THREE.Object3D) {
  obj.traverse((child) => {
    const mesh = child as THREE.Mesh;
    if (mesh.geometry) mesh.geometry.dispose();
    if (mesh.material) {
      const mats = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
      for (const m of mats) {
        const std = m as THREE.MeshStandardMaterial;
        if (std.map) std.map.dispose();
        m.dispose();
      }
    }
  });
}

function createProceduralFallbackPngUrl(product: Product): string {
  const c = document.createElement('canvas');
  c.width = 640;
  c.height = 260;
  const ctx = c.getContext('2d')!;
  const frameCol = product.frame && product.frame !== 'transparent' ? product.frame : '#1e293b';
  const isSun = product.cat === 'sun';
  const lensFill = isSun ? `${product.lens || '#334155'}aa` : 'rgba(255,255,255,0.05)';

  ctx.lineWidth = product.type === 'rimless' ? 5 : 14;
  ctx.strokeStyle = frameCol;
  ctx.fillStyle = lensFill;

  const drawLens = (x: number, y: number, w: number, h: number) => {
    ctx.beginPath();
    if (product.type === 'round') {
      ctx.ellipse(x + w / 2, y + h / 2, w / 2, h / 2, 0, 0, Math.PI * 2);
    } else {
      ctx.roundRect(x, y, w, h, product.type === 'aviator' ? [18, 18, 68, 68] : 28);
    }
    ctx.fill();
    ctx.stroke();
  };

  drawLens(34, 30, 240, 185);
  drawLens(366, 30, 240, 185);

  ctx.beginPath();
  ctx.moveTo(274, 92);
  ctx.quadraticCurveTo(320, 62, 366, 92);
  ctx.stroke();

  return c.toDataURL('image/png');
}

function TryOnControlsOverlay({
  active,
  product,
  clipOnActive,
  onToggleClipOn,
  carouselProducts,
  onSelectProduct,
  onCaptureShot,
  onQuickShare,
  onOrderProduct,
  shotBusy,
  showControlsOverlay,
}: {
  active: boolean;
  product: Product;
  clipOnActive: boolean;
  onToggleClipOn: () => void;
  carouselProducts?: Product[];
  onSelectProduct?: (productId: string) => void;
  onCaptureShot?: () => void;
  onQuickShare?: () => void;
  onOrderProduct?: (productId: string) => void;
  shotBusy: boolean;
  showControlsOverlay: boolean;
}) {
  const carouselScrollRef = useRef<HTMLDivElement | null>(null);
  const carouselItemRefs = useRef<Record<string, HTMLButtonElement | null>>({});
  const scrollSwitchTimerRef = useRef<number | null>(null);
  const suppressScrollSyncRef = useRef(false);

  useEffect(() => {
    if (!showControlsOverlay) return;
    const btn = carouselItemRefs.current[product.id];
    if (btn) {
      suppressScrollSyncRef.current = true;
      btn.scrollIntoView({ inline: 'center', behavior: 'smooth', block: 'nearest' });
      const timer = window.setTimeout(() => {
        suppressScrollSyncRef.current = false;
      }, 360);
      return () => window.clearTimeout(timer);
    }
  }, [product.id, showControlsOverlay]);

  useEffect(() => {
    return () => {
      if (scrollSwitchTimerRef.current !== null) {
        window.clearTimeout(scrollSwitchTimerRef.current);
      }
    };
  }, []);

  const handleCarouselScroll = () => {
    if (suppressScrollSyncRef.current || !onSelectProduct || !carouselProducts || carouselProducts.length < 2) {
      return;
    }
    if (scrollSwitchTimerRef.current !== null) {
      window.clearTimeout(scrollSwitchTimerRef.current);
    }
    scrollSwitchTimerRef.current = window.setTimeout(() => {
      const container = carouselScrollRef.current;
      if (!container) return;
      const cRect = container.getBoundingClientRect();
      const centerX = cRect.left + cRect.width / 2;
      let bestId = product.id;
      let bestDist = Number.POSITIVE_INFINITY;
      for (const item of carouselProducts) {
        const el = carouselItemRefs.current[item.id];
        if (!el) continue;
        const r = el.getBoundingClientRect();
        const dist = Math.abs(r.left + r.width / 2 - centerX);
        if (dist < bestDist) {
          bestDist = dist;
          bestId = item.id;
        }
      }
      if (bestId !== product.id) {
        onSelectProduct(bestId);
      }
    }, 130);
  };

  return (
    <>
      {active && product.frameType === 'clip_on' && Boolean(product.clipOnImagePath) && (
        <div
          className={
            'absolute inset-x-0 z-20 flex justify-center pointer-events-none px-3 ' +
            (showControlsOverlay ? 'bottom-56 sm:bottom-52' : 'bottom-3')
          }
        >
          <button
            type="button"
            onClick={onToggleClipOn}
            className="pointer-events-auto min-h-[44px] px-4 py-2 rounded-xl bg-white/95 hover:bg-white text-slate-900 border border-slate-200 shadow-lg text-xs font-extrabold flex items-center gap-2 transition-transform duration-150 active:scale-[0.97] cursor-pointer"
          >
            <span>{clipOnActive ? 'إزالة الغيار 👓' : 'تركيب غيار الشمس 🕶️'}</span>
          </button>
        </div>
      )}

      {showControlsOverlay && carouselProducts && carouselProducts.length > 0 && (
        <div className="absolute bottom-0 inset-x-0 z-30 pt-10 pb-[max(1rem,env(safe-area-inset-bottom))] px-3 bg-gradient-to-t from-black/70 via-black/25 to-transparent flex flex-col items-center gap-3 pointer-events-none">
          {active && (onCaptureShot || onQuickShare || onOrderProduct) && (
            <div className="pointer-events-auto flex flex-wrap items-center justify-center gap-2 sm:gap-3.5">
              {onQuickShare && (
                <button
                  type="button"
                  disabled={shotBusy}
                  onClick={onQuickShare}
                  className="h-11 min-w-[44px] px-3.5 rounded-full bg-black/65 hover:bg-black/80 disabled:opacity-60 border border-white/25 text-white font-extrabold text-xs shadow-lg flex items-center justify-center gap-1.5 cursor-pointer whitespace-nowrap transition-transform duration-150 active:scale-[0.97]"
                >
                  <span>📸 شارك شكلي بالنظارة</span>
                </button>
              )}

              {onCaptureShot && (
                <button
                  type="button"
                  disabled={shotBusy}
                  onClick={onCaptureShot}
                  aria-label="التقاط صورة"
                  className="w-16 h-16 rounded-full border-[3px] border-white/95 bg-white/20 flex items-center justify-center shadow-2xl transition-transform duration-150 active:scale-[0.95] cursor-pointer shrink-0"
                >
                  <span className="w-11 h-11 rounded-full bg-white flex items-center justify-center text-[#0F172A] shadow-inner">
                    <I n="camera" s={20} />
                  </span>
                </button>
              )}

              {onOrderProduct && (
                <button
                  type="button"
                  onClick={() => onOrderProduct(product.id)}
                  className="h-11 min-w-[44px] px-3.5 rounded-full bg-[#FAF8F5] hover:bg-white text-[#0F172A] border border-white/40 font-extrabold text-xs shadow-lg flex items-center justify-center gap-1.5 cursor-pointer whitespace-nowrap transition-transform duration-150 active:scale-[0.97]"
                >
                  <I n="bag" s={14} /> <span>اطلب الآن</span>
                </button>
              )}
            </div>
          )}

          <div
            ref={carouselScrollRef}
            onScroll={handleCarouselScroll}
            className="pointer-events-auto w-full max-w-2xl flex items-center gap-2.5 overflow-x-auto noscroll snap-x snap-mandatory px-[calc(50%-3.25rem)] py-1"
          >
            {carouselProducts.map((item) => {
              const selected = item.id === product.id;
              const thumbUrl =
                resolveStoreFrontUrl(item) ||
                item.images?.find((im) => im.kind === 'front_tryon' || Math.abs(im.angleYaw) <= 15)?.imageUrl ||
                item.images?.[0]?.imageUrl;
              return (
                <button
                  key={item.id}
                  ref={(el) => {
                    carouselItemRefs.current[item.id] = el;
                  }}
                  type="button"
                  onClick={() => onSelectProduct?.(item.id)}
                  className={
                    'shrink-0 w-26 snap-center rounded-2xl p-2 flex flex-col items-center gap-1 transition-all duration-150 active:scale-[0.97] cursor-pointer border ' +
                    (selected
                      ? 'bg-[#FAF8F5]/95 border-white text-[#0F172A] shadow-xl scale-[1.04]'
                      : 'bg-black/55 border-white/20 text-white/90 hover:bg-black/70')
                  }
                >
                  <div className="h-10 w-full rounded-xl bg-white/95 flex items-center justify-center px-1 overflow-hidden">
                    <MiniGlasses
                      type={item.type}
                      frame={item.frame}
                      lens={item.lens}
                      w={68}
                      imageUrl={thumbUrl}
                    />
                  </div>
                  <span className="text-[0.68rem] font-extrabold truncate w-full text-center">
                    {item.name}
                  </span>
                  <span
                    className={
                      'text-[0.62rem] font-bold tabular-nums ' +
                      (selected ? 'text-slate-600' : 'text-white/75')
                    }
                  >
                    {item.price} ج.م
                  </span>
                </button>
              );
            })}
          </div>
        </div>
      )}
    </>
  );
}

/**
 * New Stabilized WebGL / Three.js Try-On Engine:
 * - Render loop decoupled from React useState (requestVideoFrameCallback + requestAnimationFrame)
 * - One-Euro Filter on MediaPipe facialTransformationMatrixes + anchor at Landmark 168 & eye corners
 * - Iris-based metric calibration (mmPerPixel = 11.7 / irisDiameterPx from landmarks 468–477)
 * - Invisible 3D head occluder + procedural soft contact shadow + automatic FPS/device-tier degradation
 */
const NewVideoTryOnCanvas = forwardRef<
  VideoTryOnHandle,
  VideoTryOnCanvasProps & { onFallbackToLegacy: () => void }
>(function NewVideoTryOnCanvas(
  {
    videoRef,
    product,
    frontImageUrl,
    glbUrl,
    frameSize = 'Medium',
    fitScaleOverride,
    eyeLineOffsetOverride,
    active = true,
    showDebugBadge = true,
    onLandmarksFrame,
    carouselProducts,
    onSelectProduct,
    onCaptureShot,
    onQuickShare,
    onOrderProduct,
    shotBusy = false,
    showControlsOverlay = false,
    onFallbackToLegacy,
  },
  ref
) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);

  // Direct DOM refs so the tracking & render loop NEVER triggers React useState re-renders
  const faceDotRef = useRef<HTMLSpanElement | null>(null);
  const faceTextRef = useRef<HTMLSpanElement | null>(null);
  const fitBadgeRef = useRef<HTMLDivElement | null>(null);
  const fitMainTextRef = useRef<HTMLSpanElement | null>(null);
  const fitTempleTextRef = useRef<HTMLSpanElement | null>(null);
  const debugBoxRef = useRef<HTMLDivElement | null>(null);
  const debugOpenRef = useRef(
    typeof window !== 'undefined' && new URLSearchParams(window.location.search).get('debug') === '1'
  );
  const [debugOpenUi, setDebugOpenUi] = useState<boolean>(debugOpenRef.current);
  const [clipOnActive, setClipOnActive] = useState(false);

  const threeRef = useRef<{
    renderer: THREE.WebGLRenderer;
    scene: THREE.Scene;
    camera: THREE.OrthographicCamera;
    glassesGroup: THREE.Group;
    assetHolder: THREE.Group;
    leftTemple: THREE.Mesh;
    rightTemple: THREE.Mesh;
    leftTempleMat: THREE.MeshStandardMaterial;
    rightTempleMat: THREE.MeshStandardMaterial;
    occluder: THREE.Mesh;
    contactShadow: THREE.Mesh;
    videoW: number;
    videoH: number;
    isSoftwareGl: boolean;
  } | null>(null);

  const [rendererReadyTick, setRendererReadyTick] = useState(0);
  const loadTokenRef = useRef(0);
  const planeHeightRef = useRef(0.42);
  const trackedTryOnProductsRef = useRef<Set<string>>(new Set());
  const onFallbackRef = useRef(onFallbackToLegacy);
  onFallbackRef.current = onFallbackToLegacy;

  useEffect(() => {
    setClipOnActive(false);
  }, [product.id]);

  const explicitDims = resolveExplicitFrameDimensions(product);
  const resolvedFitScale = fitScaleOverride ?? product.modelCalibration?.fitScale ?? 1.0;
  const resolvedEyeLineOffset = eyeLineOffsetOverride ?? product.modelCalibration?.eyeLineOffset ?? 0.04;
  const sizeMultiplier = FRAME_SIZE_SCALE[frameSize] ?? 1.0;
  const isKidsFrame = product.frameType === 'kids';

  const latestPropsRef = useRef({
    active,
    productId: product.id,
    shopId: product.shopId,
    productName: product.name,
    frontImageUrl,
    hasGlb: Boolean((glbUrl || product.glbUrl || product.model3dUrl || '').trim()),
    frameOpacity: product.frameOpacity ?? 0.96,
    frameWidthMm: explicitDims.totalFrameWidthMm,
    templeLengthMm: explicitDims.templeLengthMm,
    hasExplicitDimensions: explicitDims.hasDimensions,
    hasExplicitTempleLength: explicitDims.hasExplicitTempleLength,
    fitScale: resolvedFitScale,
    eyeLineOffset: resolvedEyeLineOffset,
    sizeMultiplier,
    isKidsFrame,
    onLandmarksFrame,
  });
  latestPropsRef.current = {
    active,
    productId: product.id,
    shopId: product.shopId,
    productName: product.name,
    frontImageUrl,
    hasGlb: Boolean((glbUrl || product.glbUrl || product.model3dUrl || '').trim()),
    frameOpacity: product.frameOpacity ?? 0.96,
    frameWidthMm: explicitDims.totalFrameWidthMm,
    templeLengthMm: explicitDims.templeLengthMm,
    hasExplicitDimensions: explicitDims.hasDimensions,
    hasExplicitTempleLength: explicitDims.hasExplicitTempleLength,
    fitScale: resolvedFitScale,
    eyeLineOffset: resolvedEyeLineOffset,
    sizeMultiplier,
    isKidsFrame,
    onLandmarksFrame,
  };

  useImperativeHandle(ref, () => ({
    getCanvas: () => canvasRef.current,
    renderNow: () => {
      const t = threeRef.current;
      if (!t) return null;
      t.renderer.render(t.scene, t.camera);
      return canvasRef.current;
    },
  }));

  // One-Euro filter bank + rolling performance & calibration state (no React state!)
  const engineStateRef = useRef({
    hasFace: false,
    hasPrevQuat: false,
    fAnchorX: new OneEuroFilter(1.9, 0.085, 1.2),
    fAnchorY: new OneEuroFilter(1.9, 0.085, 1.2),
    fAnchorZ: new OneEuroFilter(1.9, 0.085, 1.2),
    fQuatX: new OneEuroFilter(1.7, 0.065, 1.2),
    fQuatY: new OneEuroFilter(1.7, 0.065, 1.2),
    fQuatZ: new OneEuroFilter(1.7, 0.065, 1.2),
    fQuatW: new OneEuroFilter(1.7, 0.065, 1.2),
    fIrisPx: new OneEuroFilter(0.65, 0.008, 1.0),
    fFaceWidthMm: new OneEuroFilter(0.65, 0.008, 1.0),
    fScale: new OneEuroFilter(1.45, 0.04, 1.0),
    realPdMm: 63,
    realFaceWidthMm: 136,
    lastFitBucket: '' as '' | 'ideal' | 'narrow' | 'oversized',
    lastTempleWarn: '' as '' | 'long' | 'short',
    shadowAutoDisabled: false,
    occluderAutoDisabled: false,
    lowFpsAccumMs: 0,
    lastLoopPerfAt: performance.now(),
    fpsFrames: 0,
    fpsLastAt: performance.now(),
    fps: 0,
    lastError: 'none',
    consecutiveErrors: 0,
    lastVideoTime: -1,
    rvfcDirty: false,
    uiLastFaceVisible: null as boolean | null,
    lastRenderHadFrame: false,
    realWidthHistorySampled: false,
  });

  // 1. Initialize pure WebGLRenderer scene + Head Occluder + Soft Contact Shadow + 3D Temples
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    let disposed = false;

    const handleContextLost = (e: Event) => {
      e.preventDefault();
      if (!disposed) {
        console.warn('[TryOn] WebGL context lost in new engine, falling back to legacy engine');
        onFallbackRef.current();
      }
    };
    canvas.addEventListener('webglcontextlost', handleContextLost, false);

    try {
      const caps = detectDeviceCapabilities();
      const renderer = new THREE.WebGLRenderer({
        canvas,
        alpha: true,
        antialias: caps.memoryTier !== 'low',
        preserveDrawingBuffer: true,
        powerPreference: 'high-performance',
      });
      const isSoftwareGl = detectSoftwareWebGL(renderer.getContext()) || !caps.isHardwareWebGL;
      renderer.setClearColor(0x000000, 0);
      renderer.outputColorSpace = THREE.SRGBColorSpace;
      renderer.setPixelRatio(
        isSoftwareGl || caps.memoryTier === 'low' ? 1 : Math.min(window.devicePixelRatio || 1, 1.5)
      );
      renderer.setSize(640, 480, false);

      const scene = new THREE.Scene();
      scene.add(new THREE.AmbientLight(0xffffff, 1.25));
      const dirLight = new THREE.DirectionalLight(0xfff8ee, 0.95);
      dirLight.position.set(1, 2, 3);
      scene.add(dirLight);

      const camera = new THREE.OrthographicCamera(-320, 320, 240, -240, 1, 20000);
      camera.position.set(0, 0, 10000);
      camera.lookAt(0, 0, 0);

      const glassesGroup = new THREE.Group();
      glassesGroup.visible = false;
      scene.add(glassesGroup);

      // Invisible 3D Head Occluder (colorWrite=false, depthWrite=true) hides rear portion of temples
      const occGeo = new THREE.SphereGeometry(0.5, 28, 20);
      occGeo.scale(0.92, 1.3, 0.96);
      occGeo.translate(0, -0.06, -0.62);
      const occMat = new THREE.MeshBasicMaterial({
        colorWrite: false,
        depthWrite: true,
        side: THREE.FrontSide,
      });
      const occluder = new THREE.Mesh(occGeo, occMat);
      occluder.renderOrder = 0;
      glassesGroup.add(occluder);

      // Soft Contact Shadow under nasal bridge and upper cheeks
      const shadowTex = createSoftContactShadowTexture(
        Math.min(4, renderer.capabilities.getMaxAnisotropy())
      );
      const shadowGeo = new THREE.PlaneGeometry(0.96, 0.42);
      const shadowMat = new THREE.MeshBasicMaterial({
        map: shadowTex,
        transparent: true,
        opacity: 0.36,
        depthWrite: false,
        depthTest: true,
        side: THREE.FrontSide,
      });
      const contactShadow = new THREE.Mesh(shadowGeo, shadowMat);
      contactShadow.position.set(0, -0.075, -0.028);
      contactShadow.renderOrder = 1;
      glassesGroup.add(contactShadow);

      // Disable contact shadow proactively on low-end devices
      if (caps.memoryTier === 'low' || isSoftwareGl) {
        engineStateRef.current.shadowAutoDisabled = true;
        contactShadow.visible = false;
      }

      // Sculpted 3D side temple arms
      const templeGeo = buildSculptedTempleGeometry();
      const initialHex =
        product.frameHexColor ||
        (product.frame && product.frame !== 'transparent' ? product.frame : '#1e293b');
      const isMetal = product.frameType === 'metal' || product.modelCalibration?.material === 'metal';
      const leftTempleMat = new THREE.MeshStandardMaterial({
        color: new THREE.Color(initialHex),
        roughness: isMetal ? 0.25 : 0.35,
        metalness: isMetal ? 0.85 : 0.25,
        transparent: true,
        opacity: 0,
      });
      const rightTempleMat = leftTempleMat.clone();

      const leftTemple = new THREE.Mesh(templeGeo, leftTempleMat);
      leftTemple.position.set(-0.48, 0.04, 0);
      leftTemple.renderOrder = 2;
      leftTemple.visible = false;
      glassesGroup.add(leftTemple);

      const rightTemple = new THREE.Mesh(templeGeo.clone(), rightTempleMat);
      rightTemple.position.set(0.48, 0.04, 0);
      rightTemple.renderOrder = 2;
      rightTemple.visible = false;
      glassesGroup.add(rightTemple);

      const assetHolder = new THREE.Group();
      glassesGroup.add(assetHolder);

      threeRef.current = {
        renderer,
        scene,
        camera,
        glassesGroup,
        assetHolder,
        leftTemple,
        rightTemple,
        leftTempleMat,
        rightTempleMat,
        occluder,
        contactShadow,
        videoW: 640,
        videoH: 480,
        isSoftwareGl,
      };
      setRendererReadyTick((n) => n + 1);

      return () => {
        disposed = true;
        canvas.removeEventListener('webglcontextlost', handleContextLost);
        disposeObjectResources(glassesGroup);
        renderer.dispose();
        threeRef.current = null;
      };
    } catch (initErr) {
      console.warn('[TryOn] New WebGL engine init failed, falling back seamlessly:', initErr);
      canvas.removeEventListener('webglcontextlost', handleContextLost);
      onFallbackRef.current();
      return;
    }
  }, []);

  // 2. Load hollowed Try-On PNG plane OR optional .glb model
  useEffect(() => {
    const t = threeRef.current;
    if (!t) return;
    const token = ++loadTokenRef.current;

    // Reset fit threshold hysteresis when switching frames
    engineStateRef.current.lastFitBucket = '';
    engineStateRef.current.lastTempleWarn = '';

    const fallbackHex =
      product.frameHexColor ||
      (product.frame && product.frame !== 'transparent' ? product.frame : '#1e293b');
    const isMetal = product.frameType === 'metal' || product.modelCalibration?.material === 'metal';
    const isKids = product.frameType === 'kids';

    t.leftTempleMat.color.set(fallbackHex);
    t.rightTempleMat.color.set(fallbackHex);
    t.leftTempleMat.metalness = isMetal ? 0.85 : 0.25;
    t.leftTempleMat.roughness = isMetal ? 0.25 : 0.35;
    t.rightTempleMat.metalness = isMetal ? 0.85 : 0.25;
    t.rightTempleMat.roughness = isMetal ? 0.25 : 0.35;
    const templeScaleZ = (explicitDims.templeLengthMm / 140) * (isKids ? 0.72 : 1);
    t.leftTemple.scale.set(1, 1, templeScaleZ);
    t.rightTemple.scale.set(1, 1, templeScaleZ);

    const hasClipOn = product.frameType === 'clip_on' && Boolean(product.clipOnImagePath);
    const resolvedGlb = (glbUrl || product.glbUrl || product.model3dUrl || '').trim();
    const resolvedPng = (
      clipOnActive && hasClipOn
        ? product.clipOnImagePath || ''
        : frontImageUrl || resolveTryOnFrontUrl(product) || ''
    ).trim();

    const clearAssetHolder = () => {
      while (t.assetHolder.children.length > 0) {
        const ch = t.assetHolder.children[0];
        t.assetHolder.remove(ch);
        disposeObjectResources(ch);
      }
    };

    const loadPngPlane = (url: string) => {
      const texLoader = new THREE.TextureLoader();
      texLoader.setCrossOrigin('anonymous');
      texLoader.load(
        url,
        (tex) => {
          if (token !== loadTokenRef.current || !threeRef.current) {
            tex.dispose();
            return;
          }
          clearAssetHolder();
          tex.colorSpace = THREE.SRGBColorSpace;
          tex.anisotropy = Math.min(4, t.renderer.capabilities.getMaxAnisotropy());
          tex.needsUpdate = true;

          const rimHex = product.frameHexColor || sampleDominantRimColorFromTexture(tex, fallbackHex);
          t.leftTempleMat.color.set(rimHex);
          t.rightTempleMat.color.set(rimHex);

          const imgEl = tex.image as
            | { naturalWidth?: number; naturalHeight?: number; width?: number; height?: number }
            | undefined;
          const nw = imgEl?.naturalWidth || imgEl?.width || 800;
          const nh = imgEl?.naturalHeight || imgEl?.height || 340;
          const aspect = product.aspectRatio || nw / Math.max(1, nh);
          const planeH = 1 / Math.max(0.2, aspect);
          planeHeightRef.current = planeH;

          const geo = new THREE.PlaneGeometry(1, planeH);
          const mat = new THREE.MeshBasicMaterial({
            map: tex,
            transparent: true,
            depthWrite: false,
            depthTest: true,
            toneMapped: false,
            side: THREE.DoubleSide,
          });
          const mesh = new THREE.Mesh(geo, mat);
          mesh.renderOrder = 3;
          mesh.position.set(0, -latestPropsRef.current.eyeLineOffset * planeH, 0.01);
          t.assetHolder.add(mesh);

          t.contactShadow.position.y = -0.07 - latestPropsRef.current.eyeLineOffset * planeH;
          t.contactShadow.scale.set(1, Math.max(0.85, planeH / 0.42), 1);

          const hingeY = planeH * 0.14 - latestPropsRef.current.eyeLineOffset * planeH;
          t.leftTemple.position.set(-0.48, hingeY, 0);
          t.rightTemple.position.set(0.48, hingeY, 0);
        },
        undefined,
        () => {
          engineStateRef.current.lastError = 'Texture load error';
        }
      );
    };

    if (resolvedGlb) {
      const loader = new GLTFLoader();
      loader.setCrossOrigin('anonymous');
      loader.load(
        resolvedGlb,
        (gltf) => {
          if (token !== loadTokenRef.current || !threeRef.current) {
            disposeObjectResources(gltf.scene);
            return;
          }
          clearAssetHolder();
          const model = gltf.scene;
          const box = new THREE.Box3().setFromObject(model);
          const size = new THREE.Vector3();
          const center = new THREE.Vector3();
          box.getSize(size);
          box.getCenter(center);
          const normScale = 1 / Math.max(1e-4, size.x);
          model.scale.setScalar(normScale);
          model.position.set(-center.x * normScale, -center.y * normScale, -box.max.z * normScale);
          const normH = size.y * normScale;
          planeHeightRef.current = normH;
          model.position.y -= latestPropsRef.current.eyeLineOffset * normH;
          model.traverse((ch) => {
            if ((ch as THREE.Mesh).isMesh) {
              ch.renderOrder = 2;
            }
          });
          t.leftTemple.visible = false;
          t.rightTemple.visible = false;
          t.contactShadow.position.y = -0.07 - latestPropsRef.current.eyeLineOffset * normH;
          t.assetHolder.add(model);
        },
        undefined,
        () => {
          if (token === loadTokenRef.current) {
            loadPngPlane(resolvedPng || createProceduralFallbackPngUrl(product));
          }
        }
      );
      return;
    }

    loadPngPlane(resolvedPng || createProceduralFallbackPngUrl(product));
  }, [product, frontImageUrl, glbUrl, clipOnActive, rendererReadyTick, explicitDims.templeLengthMm]);

  // Apply live eyeLineOffset changes cleanly without reloading texture
  useEffect(() => {
    const t = threeRef.current;
    if (!t || t.assetHolder.children.length === 0) return;
    const mesh = t.assetHolder.children[0];
    const planeH = planeHeightRef.current;
    mesh.position.y = -resolvedEyeLineOffset * planeH;
    t.contactShadow.position.y = -0.07 - resolvedEyeLineOffset * planeH;
    const hingeY = planeH * 0.14 - resolvedEyeLineOffset * planeH;
    t.leftTemple.position.y = hingeY;
    t.rightTemple.position.y = hingeY;
  }, [resolvedEyeLineOffset]);

  // 3. Pre-load MediaPipe FaceLandmarker (with outputFacialTransformationMatrixes: true)
  const landmarkerRef = useRef<Awaited<ReturnType<typeof getFaceLandmarker>> | null>(null);
  useEffect(() => {
    let cancelled = false;
    getFaceLandmarker()
      .then((lm) => {
        if (!cancelled) {
          landmarkerRef.current = lm;
        }
      })
      .catch((err) => {
        if (!cancelled) {
          console.warn('[TryOn] Landmarker init error in new engine, falling back:', err);
          onFallbackRef.current();
        }
      });
    return () => {
      cancelled = true;
    };
  }, []);

  // 4. Decoupled rAF + requestVideoFrameCallback loop (zero React useState updates)
  useEffect(() => {
    let rafId = 0;
    let rvfcId = 0;
    let rvfcVideo: HTMLVideoElement | null = null;
    let disposed = false;

    const resetAllFilters = () => {
      const s = engineStateRef.current;
      s.hasFace = false;
      s.hasPrevQuat = false;
      s.fAnchorX.reset();
      s.fAnchorY.reset();
      s.fAnchorZ.reset();
      s.fQuatX.reset();
      s.fQuatY.reset();
      s.fQuatZ.reset();
      s.fQuatW.reset();
      s.fIrisPx.reset();
      s.fFaceWidthMm.reset();
      s.fScale.reset();
    };

    const updateTopBadgeDom = (faceVisible: boolean) => {
      const s = engineStateRef.current;
      const props = latestPropsRef.current;

      if (s.uiLastFaceVisible !== faceVisible) {
        s.uiLastFaceVisible = faceVisible;
        if (faceDotRef.current) {
          faceDotRef.current.className =
            'w-2 h-2 rounded-full shrink-0 ' + (faceVisible ? 'bg-emerald-400' : 'bg-amber-400');
        }
        if (faceTextRef.current) {
          faceTextRef.current.textContent = faceVisible
            ? 'تم اكتشاف الوجه ✓'
            : 'وجّه الكاميرا لوجهك في إضاءة واضحة 👓';
        }
      }

      const badgeEl = fitBadgeRef.current;
      if (!badgeEl) return;

      if (!faceVisible || !props.hasExplicitDimensions) {
        badgeEl.hidden = true;
        return;
      }

      const diffMm = props.frameWidthMm - s.realFaceWidthMm;
      const absDiff = Math.abs(diffMm);
      const hys = 1.5;

      let nextBucket: 'ideal' | 'narrow' | 'oversized';
      if (s.lastFitBucket === 'ideal') {
        nextBucket = absDiff <= 10 + hys ? 'ideal' : diffMm < 0 ? 'narrow' : 'oversized';
      } else {
        nextBucket = absDiff <= 10 ? 'ideal' : diffMm < 0 ? 'narrow' : 'oversized';
      }
      s.lastFitBucket = nextBucket;

      let mainLabel = '✅ مقاس مثالي لوجهك · تقريبي';
      let badgeTone = 'bg-[#059669]/95 border-emerald-300 text-white';
      if (nextBucket === 'narrow') {
        mainLabel = '⚠️ إطار ضيق نسبياً · تقريبي';
        badgeTone = 'bg-[#D97706]/95 border-amber-300 text-white';
      } else if (nextBucket === 'oversized') {
        mainLabel = '⚠️ إطار عريض نسبياً · تقريبي';
        badgeTone = 'bg-[#D97706]/95 border-amber-300 text-white';
      }

      let templeLabel = '';
      if (props.hasExplicitTempleLength) {
        const expectedTempleMm = Math.max(122, Math.min(154, s.realFaceWidthMm * 1.02));
        const templeDiff = props.templeLengthMm - expectedTempleMm;
        let nextTempleWarn: '' | 'long' | 'short' = '';
        if (s.lastTempleWarn === 'long') {
          nextTempleWarn = templeDiff > 8.5 ? 'long' : '';
        } else if (s.lastTempleWarn === 'short') {
          nextTempleWarn = templeDiff < -8.5 ? 'short' : '';
        } else {
          nextTempleWarn = templeDiff > 10 ? 'long' : templeDiff < -10 ? 'short' : '';
        }
        s.lastTempleWarn = nextTempleWarn;
        if (nextTempleWarn === 'long') {
          templeLabel = '⚠️ الذراع قد يكون طويلاً لوجهك (تقريبي)';
        } else if (nextTempleWarn === 'short') {
          templeLabel = '⚠️ الذراع قد يكون قصيراً لوجهك (تقريبي)';
        }
      }

      badgeEl.hidden = false;
      badgeEl.className =
        'inline-flex flex-col items-start gap-0.5 px-3 py-1.5 rounded-2xl text-xs font-extrabold border shadow-lg max-w-full ' +
        badgeTone;

      if (fitMainTextRef.current && fitMainTextRef.current.textContent !== mainLabel) {
        fitMainTextRef.current.textContent = mainLabel;
      }
      if (fitTempleTextRef.current) {
        fitTempleTextRef.current.hidden = !templeLabel;
        if (templeLabel && fitTempleTextRef.current.textContent !== templeLabel) {
          fitTempleTextRef.current.textContent = templeLabel;
        }
      }
    };

    const scheduleRvfc = (video: HTMLVideoElement) => {
      const vAny = video as HTMLVideoElement & {
        requestVideoFrameCallback?: (cb: () => void) => number;
      };
      if (typeof vAny.requestVideoFrameCallback !== 'function') return;
      rvfcVideo = video;
      rvfcId = vAny.requestVideoFrameCallback(() => {
        if (disposed) return;
        engineStateRef.current.rvfcDirty = true;
        if (rvfcVideo === video) scheduleRvfc(video);
      });
    };

    const processFrame = () => {
      const t = threeRef.current;
      const video = videoRef.current;
      const props = latestPropsRef.current;
      const s = engineStateRef.current;

      if (!t || !props.active || !video || video.readyState < 2 || video.videoWidth <= 0 || video.videoHeight <= 0) {
        return;
      }

      if (rvfcVideo !== video) {
        scheduleRvfc(video);
      }

      const w = video.videoWidth;
      const h = video.videoHeight;

      if (w !== t.videoW || h !== t.videoH) {
        t.videoW = w;
        t.videoH = h;
        t.camera.left = -w / 2;
        t.camera.right = w / 2;
        t.camera.top = h / 2;
        t.camera.bottom = -h / 2;
        t.camera.updateProjectionMatrix();
        t.renderer.setSize(w, h, false);
      }

      const lm = landmarkerRef.current;
      const curTime = video.currentTime;
      const hasRvfc = typeof (video as unknown as { requestVideoFrameCallback?: unknown }).requestVideoFrameCallback === 'function';
      const frameReady = hasRvfc ? s.rvfcDirty || curTime !== s.lastVideoTime : curTime !== s.lastVideoTime;

      if (lm && frameReady) {
        s.rvfcDirty = false;
        s.lastVideoTime = curTime;
        const now = performance.now();
        const tSec = now / 1000;
        const dtMs = Math.max(0, Math.min(500, now - s.lastLoopPerfAt));
        s.lastLoopPerfAt = now;

        // Rolling FPS calculation + dynamic realism degradation (< 20 FPS -> shadow off first, then occluder)
        s.fpsFrames += 1;
        if (now - s.fpsLastAt >= 500) {
          s.fps = Math.round((s.fpsFrames * 1000) / Math.max(1, now - s.fpsLastAt));
          s.fpsFrames = 0;
          s.fpsLastAt = now;

          if (debugOpenRef.current && debugBoxRef.current) {
            const info = getLandmarkerRuntimeInfo();
            debugBoxRef.current.textContent =
              `engine: v2-webgl (${t.isSoftwareGl ? 'sw' : 'hw'})\n` +
              `delegate: ${info.delegate}\n` +
              `video: ${w}x${h}\n` +
              `FPS: ${s.fps}\n` +
              `shadow: ${!s.shadowAutoDisabled} | occ: ${!s.occluderAutoDisabled}\n` +
              `lastError: ${s.lastError}`;
          }
        }

        if (s.fps > 0 && s.fps < 20) {
          s.lowFpsAccumMs += dtMs;
          if (s.lowFpsAccumMs >= 2500) {
            if (!s.shadowAutoDisabled) {
              s.shadowAutoDisabled = true;
              t.contactShadow.visible = false;
              s.lowFpsAccumMs = 0;
            } else if (!s.occluderAutoDisabled) {
              s.occluderAutoDisabled = true;
              t.occluder.visible = false;
              s.lowFpsAccumMs = 0;
            }
          }
        } else if (s.fps >= 24) {
          s.lowFpsAccumMs = 0;
        }

        try {
          const res = lm.detectForVideo(video, now);
          const faces = res.faceLandmarks;

          if (faces && faces.length > 0 && faces[0].length > 362) {
            const pts = faces[0];

            // Record store analytics once per session/product without React state coupling
            if (props.productId && props.shopId) {
              const trackKey = `${props.shopId}:${props.productId}`;
              if (!trackedTryOnProductsRef.current.has(trackKey)) {
                trackedTryOnProductsRef.current.add(trackKey);
                recordStoreCameraTryOn(props.shopId, {
                  id: props.productId,
                  name: props.productName,
                  imageUrl: props.frontImageUrl,
                });
              }
            }

            // Map landmarks into un-mirrored orthographic video pixel coordinates
            const setVec = (out: THREE.Vector3, idx: number) => {
              const l = pts[idx] || { x: 0.5, y: 0.5, z: 0 };
              out.set((l.x - 0.5) * w, -(l.y - 0.5) * h, -l.z * w);
            };
            setVec(_v3L33, 33);
            setVec(_v3L133, 133);
            setVec(_v3L263, 263);
            setVec(_v3L362, 362);
            setVec(_v3L10, 10);
            setVec(_v3L152, 152);
            setVec(_v3L127, 127);
            setVec(_v3L356, 356);
            setVec(_v3L168, 168);

            // Landmark geometric basis for orientation fallback & axis sign validation
            _v3XAxis.subVectors(_v3L263, _v3L33);
            if (_v3XAxis.lengthSq() < 1e-6) _v3XAxis.set(1, 0, 0);
            else _v3XAxis.normalize();

            _v3ApproxUp.subVectors(_v3L10, _v3L152);
            if (_v3ApproxUp.lengthSq() < 1e-6) _v3ApproxUp.set(0, 1, 0);
            else _v3ApproxUp.normalize();

            _v3ZAxis.crossVectors(_v3XAxis, _v3ApproxUp);
            if (_v3ZAxis.lengthSq() < 1e-6) _v3ZAxis.set(0, 0, 1);
            else _v3ZAxis.normalize();

            _v3YAxis.crossVectors(_v3ZAxis, _v3XAxis).normalize();

            // Extract 3D rotation from MediaPipe facialTransformationMatrixes (preferred)
            const matData = res.facialTransformationMatrixes?.[0]?.data;
            if (matData && matData.length >= 16) {
              _mat4Pose.fromArray(matData);
              const el = _mat4Pose.elements;
              _v3MatCol0.set(el[0], el[1], el[2]);
              _v3MatCol1.set(el[4], el[5], el[6]);
              if (_v3MatCol0.lengthSq() > 1e-6 && _v3MatCol1.lengthSq() > 1e-6) {
                _v3MatCol0.normalize();
                _v3MatCol1.normalize();
                if (_v3MatCol0.dot(_v3XAxis) < 0) _v3MatCol0.negate();
                if (_v3MatCol1.dot(_v3YAxis) < 0) _v3MatCol1.negate();
                _v3MatCol2.crossVectors(_v3MatCol0, _v3MatCol1).normalize();
                _v3MatCol1.crossVectors(_v3MatCol2, _v3MatCol0).normalize();
                _mat4Basis.makeBasis(_v3MatCol0, _v3MatCol1, _v3MatCol2);
                _quatRaw.setFromRotationMatrix(_mat4Basis);
              } else {
                _mat4Basis.makeBasis(_v3XAxis, _v3YAxis, _v3ZAxis);
                _quatRaw.setFromRotationMatrix(_mat4Basis);
              }
            } else {
              _mat4Basis.makeBasis(_v3XAxis, _v3YAxis, _v3ZAxis);
              _quatRaw.setFromRotationMatrix(_mat4Basis);
            }

            if (s.hasPrevQuat && _quatRaw.dot(_quatPrev) < 0) {
              _quatRaw.set(-_quatRaw.x, -_quatRaw.y, -_quatRaw.z, -_quatRaw.w);
            }
            _quatPrev.copy(_quatRaw);
            s.hasPrevQuat = true;

            // One-Euro filter on rotation quaternion
            _quatFiltered
              .set(
                s.fQuatX.filter(_quatRaw.x, tSec),
                s.fQuatY.filter(_quatRaw.y, tSec),
                s.fQuatZ.filter(_quatRaw.z, tSec),
                s.fQuatW.filter(_quatRaw.w, tSec)
              )
              .normalize();

            // Compute yaw & face forward normal from filtered rotation
            _v3ZAxis.set(0, 0, 1).applyQuaternion(_quatFiltered);
            const yawDeg = Math.asin(Math.max(-1, Math.min(1, _v3ZAxis.x))) * (180 / Math.PI);
            const cosYaw = Math.max(0.58, Math.cos((yawDeg * Math.PI) / 180));

            // Anchor at Landmark 168 (nasal bridge) + eye corners (33, 133, 263, 362)
            const faceWidthPx = Math.max(24, _v3L127.distanceTo(_v3L356));
            _v3EyeAvg.copy(_v3L33).add(_v3L133).add(_v3L263).add(_v3L362).multiplyScalar(0.25);
            _v3Anchor
              .copy(_v3EyeAvg)
              .lerp(_v3L168, 0.72)
              .addScaledVector(_v3ZAxis, faceWidthPx * 0.065);

            const ax = s.fAnchorX.filter(_v3Anchor.x, tSec);
            const ay = s.fAnchorY.filter(_v3Anchor.y, tSec);
            const az = s.fAnchorZ.filter(_v3Anchor.z, tSec);
            t.glassesGroup.position.set(ax, ay, az);
            t.glassesGroup.quaternion.copy(_quatFiltered);

            // Iris-based metric calibration from landmarks 468–477: mmPerPixel = 11.7 / irisDiameterPx
            const hasFullIrises = pts.length > 477 && pts[469] && pts[471] && pts[474] && pts[476];
            const leftCenter = pts[468] || {
              x: ((pts[33]?.x ?? 0.39) + (pts[133]?.x ?? 0.42)) * 0.5,
              y: ((pts[33]?.y ?? 0.44) + (pts[133]?.y ?? 0.44)) * 0.5,
            };
            const rightCenter = pts[473] || {
              x: ((pts[263]?.x ?? 0.61) + (pts[362]?.x ?? 0.58)) * 0.5,
              y: ((pts[263]?.y ?? 0.44) + (pts[362]?.y ?? 0.44)) * 0.5,
            };
            const pixelIPD =
              Math.max(
                18,
                Math.hypot((rightCenter.x - leftCenter.x) * w, (rightCenter.y - leftCenter.y) * h)
              ) / cosYaw;

            let rawIrisDiamPx = pixelIPD * (HUMAN_IRIS_DIAMETER_MM / (props.isKidsFrame ? KIDS_IPD_MM : ADULT_IPD_MM));
            if (hasFullIrises) {
              const lHoriz =
                Math.hypot((pts[469].x - pts[471].x) * w, (pts[469].y - pts[471].y) * h) / cosYaw;
              const lVert = Math.hypot((pts[470].x - pts[472].x) * w, (pts[470].y - pts[472].y) * h);
              const rHoriz =
                Math.hypot((pts[474].x - pts[476].x) * w, (pts[474].y - pts[476].y) * h) / cosYaw;
              const rVert = Math.hypot((pts[475].x - pts[477].x) * w, (pts[475].y - pts[477].y) * h);

              const lDiam = lHoriz * 0.68 + lVert * 0.32;
              const rDiam = rHoriz * 0.68 + rVert * 0.32;
              // Prefer the less-foreshortened side when turning head sideways
              const avgDiam =
                yawDeg > 10 ? lDiam * 0.7 + rDiam * 0.3 : yawDeg < -10 ? rDiam * 0.7 + lDiam * 0.3 : (lDiam + rDiam) * 0.5;
              const minPlausible = Math.max(5, pixelIPD * 0.09);
              const maxPlausible = Math.max(18, pixelIPD * 0.34);
              if (Number.isFinite(avgDiam) && avgDiam >= minPlausible && avgDiam <= maxPlausible) {
                rawIrisDiamPx = avgDiam;
              }
            }

            const smoothIrisDiamPx = Math.max(4, s.fIrisPx.filter(rawIrisDiamPx, tSec));
            const mmPerPixel = HUMAN_IRIS_DIAMETER_MM / smoothIrisDiamPx;
            const pxPerMm = 1 / mmPerPixel;

            // Background biometrics (not shown as merchant PD ruler)
            s.realPdMm = Math.max(48, Math.min(78, pixelIPD * mmPerPixel));
            const rawFaceWidthMm = Math.max(98, Math.min(182, faceWidthPx * mmPerPixel));
            s.realFaceWidthMm = s.fFaceWidthMm.filter(rawFaceWidthMm, tSec);

            const targetWidthPx = props.frameWidthMm * pxPerMm * props.fitScale * props.sizeMultiplier;
            const smoothScale = Math.max(24, s.fScale.filter(targetWidthPx, tSec));
            t.glassesGroup.scale.setScalar(smoothScale);

            // Dynamic Side Temple Arms + Head Occluder + Soft Contact Shadow
            const absYaw = Math.abs(yawDeg);
            const baseTempleOpacity = Math.max(0.25, Math.min(1, props.frameOpacity));
            if (!props.hasGlb && absYaw >= 11) {
              const revealAlpha = Math.min(baseTempleOpacity, Math.max(0.18, (absYaw - 11) / 12));
              t.leftTemple.visible = yawDeg >= 11;
              t.rightTemple.visible = yawDeg <= -11;
              t.leftTempleMat.opacity = yawDeg >= 11 ? revealAlpha : 0;
              t.rightTempleMat.opacity = yawDeg <= -11 ? revealAlpha : 0;
            } else {
              t.leftTemple.visible = false;
              t.rightTemple.visible = false;
              t.leftTempleMat.opacity = 0;
              t.rightTempleMat.opacity = 0;
            }

            t.occluder.visible = !s.occluderAutoDisabled;
            t.contactShadow.visible = !s.shadowAutoDisabled;
            t.glassesGroup.visible = true;
            s.hasFace = true;

            updateTopBadgeDom(true);
            s.consecutiveErrors = 0;
            props.onLandmarksFrame?.(pts);
          } else {
            t.glassesGroup.visible = false;
            if (s.hasFace) {
              resetAllFilters();
            }
            updateTopBadgeDom(false);
            s.consecutiveErrors = 0;
            props.onLandmarksFrame?.(null);
          }
        } catch (err) {
          s.lastError = err instanceof Error ? err.message : String(err);
          s.consecutiveErrors += 1;
          if (s.consecutiveErrors >= 15) {
            onFallbackRef.current();
          }
        }
      }

      t.renderer.render(t.scene, t.camera);
    };

    const tick = () => {
      if (disposed) return;
      processFrame();
      rafId = requestAnimationFrame(tick);
    };
    rafId = requestAnimationFrame(tick);

    return () => {
      disposed = true;
      cancelAnimationFrame(rafId);
      if (rvfcVideo && rvfcId) {
        const vAny = rvfcVideo as HTMLVideoElement & {
          cancelVideoFrameCallback?: (id: number) => void;
        };
        vAny.cancelVideoFrameCallback?.(rvfcId);
      }
    };
  }, [videoRef]);

  const handleToggleDebug = () => {
    const next = !debugOpenRef.current;
    debugOpenRef.current = next;
    setDebugOpenUi(next);
  };

  return (
    <>
      <canvas
        ref={canvasRef}
        className="absolute inset-0 w-full h-full object-cover pointer-events-none z-10 -scale-x-100"
      />

      {active && showDebugBadge && (
        <div
          dir="rtl"
          className="absolute top-16 inset-x-3 z-20 flex flex-wrap items-start justify-between gap-1.5 pointer-events-none"
        >
          <div className="flex flex-col items-start gap-1.5 pointer-events-auto max-w-full">
            <button
              type="button"
              onClick={handleToggleDebug}
              className="flex items-center gap-1.5 px-2.5 py-1.5 min-h-[36px] rounded-lg bg-black/70 border border-white/15 text-[0.7rem] font-semibold text-white cursor-pointer max-w-full"
            >
              <span ref={faceDotRef} className="w-2 h-2 rounded-full shrink-0 bg-amber-400" />
              <span ref={faceTextRef} className="truncate">
                وجّه الكاميرا لوجهك في إضاءة واضحة 👓
              </span>
            </button>

            {debugOpenUi && (
              <div
                ref={debugBoxRef}
                dir="ltr"
                className="px-2.5 py-2 rounded-lg bg-slate-950/90 border border-white/15 text-[0.68rem] font-mono text-slate-200 whitespace-pre-line shadow-lg"
              >
                engine: v2-webgl
              </div>
            )}
          </div>

          <div
            ref={fitBadgeRef}
            hidden
            className="inline-flex flex-col items-start gap-0.5 px-3 py-1.5 rounded-2xl text-xs font-extrabold border shadow-lg max-w-full bg-[#059669]/95 border-emerald-300 text-white"
          >
            <span ref={fitMainTextRef} className="truncate" />
            <span ref={fitTempleTextRef} hidden className="text-[0.68rem] font-bold opacity-95 truncate" />
          </div>
        </div>
      )}

      <TryOnControlsOverlay
        active={active}
        product={product}
        clipOnActive={clipOnActive}
        onToggleClipOn={() => setClipOnActive((v) => !v)}
        carouselProducts={carouselProducts}
        onSelectProduct={onSelectProduct}
        onCaptureShot={onCaptureShot}
        onQuickShare={onQuickShare}
        onOrderProduct={onOrderProduct}
        shotBusy={shotBusy}
        showControlsOverlay={showControlsOverlay}
      />
    </>
  );
});

const LegacyVideoTryOnCanvas = forwardRef<VideoTryOnHandle, VideoTryOnCanvasProps>(function LegacyVideoTryOnCanvas(
  {
    videoRef,
    product,
    frontImageUrl,
    glbUrl,
    frameSize = 'Medium',
    fitScaleOverride,
    eyeLineOffsetOverride,
    active = true,
    showDebugBadge = true,
    onLandmarksFrame,
    carouselProducts,
    onSelectProduct,
    onCaptureShot,
    onQuickShare,
    onOrderProduct,
    shotBusy = false,
    showControlsOverlay = false,
  },
  ref
) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const threeRef = useRef<{
    renderer: TryOnRenderer;
    backend: 'webgpu' | 'webgl';
    scene: THREE.Scene;
    camera: THREE.OrthographicCamera;
    glassesGroup: THREE.Group;
    assetHolder: THREE.Group;
    leftTemple: THREE.Mesh;
    rightTemple: THREE.Mesh;
    leftTempleMat: THREE.MeshStandardMaterial;
    rightTempleMat: THREE.MeshStandardMaterial;
    occluder: THREE.Mesh;
    videoW: number;
    videoH: number;
  } | null>(null);

  const [rendererReadyTick, setRendererReadyTick] = useState(0);
  const [clipOnActive, setClipOnActive] = useState(false);

  useEffect(() => {
    setClipOnActive(false);
  }, [product.id]);

  const loadTokenRef = useRef(0);
  const wasFaceVisibleRef = useRef(false);
  const lastVideoTimeRef = useRef(-1);
  const planeHeightRef = useRef(0.42);
  const lastNoFaceWarnAtRef = useRef(0);
  const firstNoFaceAtRef = useRef<number | null>(null);
  const fpsCounterRef = useRef({ frames: 0, lastAt: performance.now(), fps: 0 });
  const lastFitStatusRef = useRef<FrameFitStatus | null>(null);
  const trackedTryOnProductsRef = useRef<Set<string>>(new Set());

  const [fitIndicator, setFitIndicator] = useState<{
    status: FrameFitStatus;
    label: PhysicalIrisFit['fitLabelAr'];
  } | null>(null);

  const [debugOpen, setDebugOpen] = useState<boolean>(() => {
    if (typeof window === 'undefined') return false;
    return new URLSearchParams(window.location.search).get('debug') === '1';
  });
  const [debugStats, setDebugStats] = useState<{
    faceDetected: boolean;
    delegate: string;
    backend: string;
    videoW: number;
    videoH: number;
    fps: number;
    landmarksCount: number;
    lastError: string;
  }>({
    faceDetected: false,
    delegate: getLandmarkerRuntimeInfo().delegate,
    backend: 'webgl',
    videoW: 0,
    videoH: 0,
    fps: 0,
    landmarksCount: 0,
    lastError: 'none',
  });

  useEffect(() => {
    if (!active || !debugStats.faceDetected || !product.id || !product.shopId) return;
    const trackKey = `${product.shopId}:${product.id}`;
    if (trackedTryOnProductsRef.current.has(trackKey)) return;
    trackedTryOnProductsRef.current.add(trackKey);
    recordStoreCameraTryOn(product.shopId, {
      id: product.id,
      name: product.name,
      imageUrl: resolveStoreFrontUrl(product) || frontImageUrl,
    });
  }, [active, debugStats.faceDetected, product.id, product.shopId, product.name, frontImageUrl]);

  const opticalSpec = resolveProductOpticalDimensions(product);
  const frameWidthMm =
    product.totalFrameWidthMm ??
    product.modelCalibration?.totalFrameWidthMm ??
    product.modelCalibration?.frameWidthMm ??
    opticalSpec.totalFrameWidthMm;
  const templeLengthMm = opticalSpec.templeLengthMm;
  const resolvedFitScale = fitScaleOverride ?? product.modelCalibration?.fitScale ?? 1.0;
  const resolvedEyeLineOffset = eyeLineOffsetOverride ?? product.modelCalibration?.eyeLineOffset ?? 0.04;
  const sizeMultiplier = FRAME_SIZE_SCALE[frameSize] ?? 1.0;
  const isKidsFrame = product.frameType === 'kids';

  const latestPropsRef = useRef({
    active,
    frameWidthMm,
    fitScale: resolvedFitScale,
    eyeLineOffset: resolvedEyeLineOffset,
    sizeMultiplier,
    isKidsFrame,
    onLandmarksFrame,
  });
  latestPropsRef.current = {
    active,
    frameWidthMm,
    fitScale: resolvedFitScale,
    eyeLineOffset: resolvedEyeLineOffset,
    sizeMultiplier,
    isKidsFrame,
    onLandmarksFrame,
  };

  useImperativeHandle(ref, () => ({
    getCanvas: () => canvasRef.current,
    renderNow: () => {
      const t = threeRef.current;
      if (!t) return null;
      t.renderer.render(t.scene, t.camera);
      return canvasRef.current;
    },
  }));

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    let disposed = false;
    let activeRenderer: TryOnRenderer | null = null;

    const scene = new THREE.Scene();
    scene.add(new THREE.AmbientLight(0xffffff, 1.25));
    const dirLight = new THREE.DirectionalLight(0xffffff, 0.95);
    dirLight.position.set(1, 2, 3);
    scene.add(dirLight);

    const camera = new THREE.OrthographicCamera(-320, 320, 240, -240, 1, 20000);
    camera.position.set(0, 0, 10000);
    camera.lookAt(0, 0, 0);

    const glassesGroup = new THREE.Group();
    glassesGroup.visible = false;
    scene.add(glassesGroup);

    const occGeo = new THREE.SphereGeometry(0.5, 24, 18);
    occGeo.scale(0.94, 1.32, 0.98);
    occGeo.translate(0, -0.05, -0.64);
    const occMat = new THREE.MeshBasicMaterial({
      colorWrite: false,
      depthWrite: true,
      side: THREE.FrontSide,
    });
    const occluder = new THREE.Mesh(occGeo, occMat);
    occluder.renderOrder = 0;
    glassesGroup.add(occluder);

    const templeGeo = buildSculptedTempleGeometry();
    const initialHex =
      product.frameHexColor ||
      (product.frame && product.frame !== 'transparent' ? product.frame : '#1e293b');
    const isMetal = product.frameType === 'metal' || product.modelCalibration?.material === 'metal';
    const leftTempleMat = new THREE.MeshStandardMaterial({
      color: new THREE.Color(initialHex),
      roughness: isMetal ? 0.25 : 0.35,
      metalness: isMetal ? 0.85 : 0.25,
      transparent: true,
      opacity: 0,
    });
    const rightTempleMat = leftTempleMat.clone();

    const leftTemple = new THREE.Mesh(templeGeo, leftTempleMat);
    leftTemple.position.set(-0.48, 0.04, 0);
    leftTemple.renderOrder = 1;
    leftTemple.visible = false;
    glassesGroup.add(leftTemple);

    const rightTemple = new THREE.Mesh(templeGeo.clone(), rightTempleMat);
    rightTemple.position.set(0.48, 0.04, 0);
    rightTemple.renderOrder = 1;
    rightTemple.visible = false;
    glassesGroup.add(rightTemple);

    const assetHolder = new THREE.Group();
    glassesGroup.add(assetHolder);

    const createWebGLFallback = (): { renderer: TryOnRenderer; backend: 'webgl' } => {
      const gl = new THREE.WebGLRenderer({
        canvas,
        alpha: true,
        antialias: true,
        preserveDrawingBuffer: true,
        powerPreference: 'high-performance',
      });
      gl.setClearColor(0x000000, 0);
      gl.outputColorSpace = THREE.SRGBColorSpace;
      gl.setPixelRatio(1);
      gl.setSize(640, 480, false);
      return { renderer: gl, backend: 'webgl' };
    };

    const initRenderer = async () => {
      let chosenRenderer: TryOnRenderer | null = null;
      let chosenBackend: 'webgpu' | 'webgl' = 'webgl';

      const gpuApi =
        typeof navigator !== 'undefined'
          ? (navigator as { gpu?: { requestAdapter?: () => Promise<unknown> } }).gpu
          : undefined;
      if (gpuApi?.requestAdapter) {
        try {
          const adapter = await gpuApi.requestAdapter();
          if (adapter && !disposed) {
            const gpuRenderer = new WebGPURenderer({
              canvas,
              alpha: true,
              antialias: true,
            });
            await gpuRenderer.init();
            if (disposed) {
              gpuRenderer.dispose();
              return;
            }
            gpuRenderer.setClearColor?.(0x000000, 0);
            if ('outputColorSpace' in gpuRenderer) {
              (gpuRenderer as unknown as { outputColorSpace: THREE.ColorSpace }).outputColorSpace =
                THREE.SRGBColorSpace;
            }
            gpuRenderer.setPixelRatio(1);
            gpuRenderer.setSize(640, 480, false);
            chosenRenderer = gpuRenderer as unknown as TryOnRenderer;
            chosenBackend = 'webgpu';
          }
        } catch (gpuErr) {
          console.info('[TryOn] WebGPURenderer unavailable, falling back to WebGLRenderer:', gpuErr);
          chosenRenderer = null;
        }
      }

      if (!chosenRenderer) {
        if (disposed) return;
        const fb = createWebGLFallback();
        chosenRenderer = fb.renderer;
        chosenBackend = fb.backend;
      }

      if (disposed) {
        chosenRenderer.dispose();
        return;
      }

      activeRenderer = chosenRenderer;
      threeRef.current = {
        renderer: chosenRenderer,
        backend: chosenBackend,
        scene,
        camera,
        glassesGroup,
        assetHolder,
        leftTemple,
        rightTemple,
        leftTempleMat,
        rightTempleMat,
        occluder,
        videoW: 640,
        videoH: 480,
      };
      setDebugStats((prev) => ({ ...prev, backend: chosenBackend }));
      setRendererReadyTick((n) => n + 1);
    };

    void initRenderer();

    return () => {
      disposed = true;
      disposeObjectResources(glassesGroup);
      activeRenderer?.dispose();
      threeRef.current = null;
    };
  }, []);

  useEffect(() => {
    const t = threeRef.current;
    if (!t) return;
    const token = ++loadTokenRef.current;

    const fallbackHex =
      product.frameHexColor ||
      (product.frame && product.frame !== 'transparent' ? product.frame : '#1e293b');
    const isMetal = product.frameType === 'metal' || product.modelCalibration?.material === 'metal';
    const isKids = product.frameType === 'kids';

    t.leftTempleMat.color.set(fallbackHex);
    t.rightTempleMat.color.set(fallbackHex);
    t.leftTempleMat.metalness = isMetal ? 0.85 : 0.25;
    t.leftTempleMat.roughness = isMetal ? 0.25 : 0.35;
    t.rightTempleMat.metalness = isMetal ? 0.85 : 0.25;
    t.rightTempleMat.roughness = isMetal ? 0.25 : 0.35;
    const templeScaleZ = (templeLengthMm / 140) * (isKids ? 0.72 : 1);
    t.leftTemple.scale.set(1, 1, templeScaleZ);
    t.rightTemple.scale.set(1, 1, templeScaleZ);

    const hasClipOn = product.frameType === 'clip_on' && Boolean(product.clipOnImagePath);
    const resolvedGlb = (glbUrl || product.glbUrl || product.model3dUrl || '').trim();
    const resolvedPng = (
      clipOnActive && hasClipOn
        ? product.clipOnImagePath || ''
        : frontImageUrl || resolveTryOnFrontUrl(product) || ''
    ).trim();

    const clearAssetHolder = () => {
      while (t.assetHolder.children.length > 0) {
        const ch = t.assetHolder.children[0];
        t.assetHolder.remove(ch);
        disposeObjectResources(ch);
      }
    };

    const loadPngPlane = (url: string) => {
      const texLoader = new THREE.TextureLoader();
      texLoader.setCrossOrigin('anonymous');
      texLoader.load(
        url,
        (tex) => {
          if (token !== loadTokenRef.current || !threeRef.current) {
            tex.dispose();
            return;
          }
          clearAssetHolder();
          tex.colorSpace = THREE.SRGBColorSpace;
          tex.needsUpdate = true;

          const rimHex = product.frameHexColor || sampleDominantRimColorFromTexture(tex, fallbackHex);
          t.leftTempleMat.color.set(rimHex);
          t.rightTempleMat.color.set(rimHex);

          const imgEl = tex.image as
            | { naturalWidth?: number; naturalHeight?: number; width?: number; height?: number }
            | undefined;
          const nw = imgEl?.naturalWidth || imgEl?.width || 800;
          const nh = imgEl?.naturalHeight || imgEl?.height || 340;
          const aspect = product.aspectRatio || nw / Math.max(1, nh);
          const planeH = 1 / Math.max(0.2, aspect);
          planeHeightRef.current = planeH;

          const geo = new THREE.PlaneGeometry(1, planeH);
          const mat = new THREE.MeshBasicMaterial({
            map: tex,
            transparent: true,
            depthWrite: false,
            toneMapped: false,
            side: THREE.DoubleSide,
          });
          const mesh = new THREE.Mesh(geo, mat);
          mesh.renderOrder = 2;
          mesh.position.y = -latestPropsRef.current.eyeLineOffset * planeH;
          t.assetHolder.add(mesh);

          const hingeY = planeH * 0.14 - latestPropsRef.current.eyeLineOffset * planeH;
          t.leftTemple.position.set(-0.48, hingeY, 0);
          t.rightTemple.position.set(0.48, hingeY, 0);
        },
        undefined,
        (err) => {
          console.warn('[TryOn] Texture load error:', err);
          setDebugStats((prev) => ({ ...prev, lastError: 'Texture load error' }));
        }
      );
    };

    if (resolvedGlb) {
      const loader = new GLTFLoader();
      loader.setCrossOrigin('anonymous');
      loader.load(
        resolvedGlb,
        (gltf) => {
          if (token !== loadTokenRef.current || !threeRef.current) {
            disposeObjectResources(gltf.scene);
            return;
          }
          clearAssetHolder();
          const model = gltf.scene;
          const box = new THREE.Box3().setFromObject(model);
          const size = new THREE.Vector3();
          const center = new THREE.Vector3();
          box.getSize(size);
          box.getCenter(center);
          const normScale = 1 / Math.max(1e-4, size.x);
          model.scale.setScalar(normScale);
          model.position.set(-center.x * normScale, -center.y * normScale, -box.max.z * normScale);
          const normH = size.y * normScale;
          planeHeightRef.current = normH;
          model.position.y -= latestPropsRef.current.eyeLineOffset * normH;
          t.leftTemple.visible = false;
          t.rightTemple.visible = false;
          t.assetHolder.add(model);
        },
        undefined,
        (err) => {
          console.warn('[TryOn] GLB load failed, falling back to PNG plane:', err);
          if (token === loadTokenRef.current) {
            loadPngPlane(resolvedPng || createProceduralFallbackPngUrl(product));
          }
        }
      );
      return;
    }

    loadPngPlane(resolvedPng || createProceduralFallbackPngUrl(product));
  }, [product, frontImageUrl, glbUrl, clipOnActive, rendererReadyTick]);

  useEffect(() => {
    const t = threeRef.current;
    if (!t || t.assetHolder.children.length === 0) return;
    const mesh = t.assetHolder.children[0];
    const planeH = planeHeightRef.current;
    mesh.position.y = -resolvedEyeLineOffset * planeH;
    const hingeY = planeH * 0.14 - resolvedEyeLineOffset * planeH;
    t.leftTemple.position.y = hingeY;
    t.rightTemple.position.y = hingeY;
  }, [resolvedEyeLineOffset]);

  const loopRef = useRef<() => void>(() => {});
  const landmarkerRef = useRef<Awaited<ReturnType<typeof getFaceLandmarker>> | null>(null);

  useEffect(() => {
    let cancelled = false;
    getFaceLandmarker()
      .then((lm) => {
        if (!cancelled) {
          landmarkerRef.current = lm;
          const info = getLandmarkerRuntimeInfo();
          setDebugStats((prev) => ({ ...prev, delegate: info.delegate }));
        }
      })
      .catch((err) => {
        console.warn('[TryOn] Landmarker init error:', err);
        if (!cancelled) {
          setDebugStats((prev) => ({
            ...prev,
            lastError: err instanceof Error ? err.message : String(err),
          }));
        }
      });

    return () => {
      cancelled = true;
    };
  }, []);

  loopRef.current = () => {
    const t = threeRef.current;
    const video = videoRef.current;
    const {
      active: isActive,
      frameWidthMm: activeFrameWidthMm,
      fitScale,
      sizeMultiplier: szMult,
      isKidsFrame: isKids,
      onLandmarksFrame: emitLm,
    } = latestPropsRef.current;

    if (!t || !isActive || !video || video.readyState < 2 || video.videoWidth <= 0 || video.videoHeight <= 0) {
      return;
    }

    const w = video.videoWidth;
    const h = video.videoHeight;

    if (w !== t.videoW || h !== t.videoH) {
      t.videoW = w;
      t.videoH = h;
      t.camera.left = -w / 2;
      t.camera.right = w / 2;
      t.camera.top = h / 2;
      t.camera.bottom = -h / 2;
      t.camera.updateProjectionMatrix();
      t.renderer.setPixelRatio(1);
      t.renderer.setSize(w, h, false);
      setDebugStats((prev) => ({ ...prev, videoW: w, videoH: h, backend: t.backend }));
    }

    const lm = landmarkerRef.current;
    const curTime = video.currentTime;

    if (lm && curTime !== lastVideoTimeRef.current) {
      lastVideoTimeRef.current = curTime;
      const now = performance.now();

      try {
        const res = lm.detectForVideo(video, now);
        const fc = fpsCounterRef.current;
        fc.frames += 1;
        if (now - fc.lastAt >= 500) {
          const fps = Math.round((fc.frames * 1000) / Math.max(1, now - fc.lastAt));
          fc.frames = 0;
          fc.lastAt = now;
          setDebugStats((prev) => ({ ...prev, fps }));
        }

        const faces = res.faceLandmarks;
        if (faces && faces.length > 0 && faces[0].length > 362) {
          const pts = faces[0];
          firstNoFaceAtRef.current = null;

          const pose = computeOrthographicPose(pts, w, h);
          const physicalFit = computePhysicalIrisFit(pts, w, h, activeFrameWidthMm, fitScale, isKids);
          const targetScale = physicalFit.targetWidthPx * szMult;

          if (!wasFaceVisibleRef.current) {
            t.glassesGroup.position.copy(pose.anchor);
            t.glassesGroup.quaternion.copy(pose.quaternion);
            t.glassesGroup.scale.setScalar(targetScale);
            wasFaceVisibleRef.current = true;
          } else {
            t.glassesGroup.position.lerp(pose.anchor, 0.55);
            t.glassesGroup.quaternion.slerp(pose.quaternion, 0.55);
            const nextScale = THREE.MathUtils.lerp(t.glassesGroup.scale.x, targetScale, 0.55);
            t.glassesGroup.scale.setScalar(nextScale);
          }

          if (
            !fitIndicator ||
            lastFitStatusRef.current !== physicalFit.fitStatus ||
            fitIndicator.label !== physicalFit.fitLabelAr
          ) {
            lastFitStatusRef.current = physicalFit.fitStatus;
            setFitIndicator({ status: physicalFit.fitStatus, label: physicalFit.fitLabelAr });
          }

          const hasGlb = Boolean((product.glbUrl || product.model3dUrl || '').trim());
          const absYaw = Math.abs(pose.yawDeg);
          const baseTempleOpacity = Math.max(0.25, Math.min(1, product.frameOpacity ?? 0.96));
          if (!hasGlb && absYaw >= 12) {
            const revealAlpha = Math.min(baseTempleOpacity, Math.max(0.18, (absYaw - 12) / 12));
            t.leftTemple.visible = pose.yawDeg >= 12;
            t.rightTemple.visible = pose.yawDeg <= -12;
            t.leftTempleMat.opacity = pose.yawDeg >= 12 ? revealAlpha : 0;
            t.rightTempleMat.opacity = pose.yawDeg <= -12 ? revealAlpha : 0;
          } else {
            t.leftTemple.visible = false;
            t.rightTemple.visible = false;
            t.leftTempleMat.opacity = 0;
            t.rightTempleMat.opacity = 0;
          }

          t.glassesGroup.visible = true;
          emitLm?.(pts);

          setDebugStats((prev) =>
            prev.faceDetected && prev.landmarksCount === pts.length
              ? prev
              : {
                  ...prev,
                  faceDetected: true,
                  landmarksCount: pts.length,
                  videoW: w,
                  videoH: h,
                  delegate: getLandmarkerRuntimeInfo().delegate,
                }
          );
        } else {
          t.glassesGroup.visible = false;
          wasFaceVisibleRef.current = false;
          emitLm?.(null);

          if (lastFitStatusRef.current !== null) {
            lastFitStatusRef.current = null;
            setFitIndicator(null);
          }

          if (firstNoFaceAtRef.current === null) {
            firstNoFaceAtRef.current = now;
          } else if (now - firstNoFaceAtRef.current > 2500 && now - lastNoFaceWarnAtRef.current > 5000) {
            lastNoFaceWarnAtRef.current = now;
            console.warn('[TryOn] No face detected for >2.5s — move closer or improve lighting');
          }

          setDebugStats((prev) =>
            !prev.faceDetected && prev.landmarksCount === 0
              ? prev
              : { ...prev, faceDetected: false, landmarksCount: 0 }
          );
        }
      } catch (err) {
        console.warn('[TryOn] detectForVideo error:', err);
        setDebugStats((prev) => ({
          ...prev,
          lastError: err instanceof Error ? err.message : String(err),
        }));
      }
    }

    t.renderer.render(t.scene, t.camera);
  };

  useEffect(() => {
    let rafId = 0;
    const tick = () => {
      loopRef.current();
      rafId = requestAnimationFrame(tick);
    };
    rafId = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(rafId);
  }, []);

  return (
    <>
      <canvas
        ref={canvasRef}
        className="absolute inset-0 w-full h-full object-cover pointer-events-none z-10 -scale-x-100"
      />

      {active && showDebugBadge && (
        <div
          dir="rtl"
          className="absolute top-16 inset-x-3 z-20 flex flex-wrap items-start justify-between gap-1.5 pointer-events-none"
        >
          <div className="flex flex-col items-start gap-1.5 pointer-events-auto max-w-full">
            <button
              type="button"
              onClick={() => setDebugOpen((o) => !o)}
              className="flex items-center gap-1.5 px-2.5 py-1.5 min-h-[36px] rounded-lg bg-black/65 backdrop-blur-md border border-white/15 text-[0.7rem] font-semibold text-white cursor-pointer max-w-full"
            >
              <span
                className={
                  'w-2 h-2 rounded-full shrink-0 ' +
                  (debugStats.faceDetected ? 'bg-emerald-400' : 'bg-amber-400')
                }
              />
              <span className="truncate">
                {debugStats.faceDetected ? 'تم اكتشاف الوجه ✓' : 'وجّه الكاميرا لوجهك في إضاءة واضحة 👓'}
              </span>
            </button>

            {debugOpen && (
              <div
                dir="ltr"
                className="px-2.5 py-2 rounded-lg bg-slate-950/88 border border-white/15 text-[0.68rem] font-mono text-slate-200 space-y-0.5 shadow-lg"
              >
                <div>renderer: {debugStats.backend}</div>
                <div>delegate: {debugStats.delegate}</div>
                <div>
                  video: {debugStats.videoW}x{debugStats.videoH}
                </div>
                <div>FPS: {debugStats.fps}</div>
                <div>landmarks: {debugStats.landmarksCount}</div>
                <div>lastError: {debugStats.lastError}</div>
              </div>
            )}
          </div>

          {fitIndicator && (
            <span
              className={
                'inline-flex items-center gap-1.5 px-3 py-1.5 rounded-full text-xs font-extrabold backdrop-blur-md border shadow-lg max-w-full ' +
                (fitIndicator.status === 'ideal'
                  ? 'bg-[#059669]/95 border-emerald-300 text-white'
                  : 'bg-[#D97706]/95 border-amber-300 text-white')
              }
            >
              <span className="w-2 h-2 rounded-full shrink-0 bg-white" />
              <span className="truncate">{fitIndicator.label}</span>
            </span>
          )}
        </div>
      )}

      <TryOnControlsOverlay
        active={active}
        product={product}
        clipOnActive={clipOnActive}
        onToggleClipOn={() => setClipOnActive((v) => !v)}
        carouselProducts={carouselProducts}
        onSelectProduct={onSelectProduct}
        onCaptureShot={onCaptureShot}
        onQuickShare={onQuickShare}
        onOrderProduct={onOrderProduct}
        shotBusy={shotBusy}
        showControlsOverlay={showControlsOverlay}
      />
    </>
  );
});

class NewEngineErrorBoundary extends React.Component<
  { onError: () => void; children: React.ReactNode },
  { hasError: boolean }
> {
  state = { hasError: false };

  static getDerivedStateFromError() {
    return { hasError: true };
  }

  componentDidCatch(err: unknown) {
    console.warn('[TryOn] New engine error caught, falling back to legacy engine:', err);
    this.props.onError();
  }

  render() {
    if (this.state.hasError) return null;
    return this.props.children;
  }
}

export const VideoTryOnCanvas = forwardRef<VideoTryOnHandle, VideoTryOnCanvasProps>(
  function VideoTryOnCanvas(props, ref) {
    const [fallbackToLegacy, setFallbackToLegacy] = useState(false);

    if (USE_NEW_TRYON_ENGINE && !fallbackToLegacy) {
      return (
        <NewEngineErrorBoundary onError={() => setFallbackToLegacy(true)}>
          <NewVideoTryOnCanvas
            ref={ref}
            {...props}
            onFallbackToLegacy={() => setFallbackToLegacy(true)}
          />
        </NewEngineErrorBoundary>
      );
    }

    return <LegacyVideoTryOnCanvas ref={ref} {...props} />;
  }
);
