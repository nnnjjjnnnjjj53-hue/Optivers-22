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
import {
  BRIDGE_OFFSET_DOWN_MM,
  PANTOSCOPIC_TILT_DEG,
  TEMPLE_TIP_BEND_DEG,
  TRYON_FLAGS,
  resolveTryOnHardwareProfile,
} from '../config/tryonFlags';
import { MiniGlasses } from './GlassesGraphics';
import { I } from './Icons';

export const USE_NEW_TRYON_ENGINE = TRYON_FLAGS.useNewTryOnEngine;

export type LensTintPresetKey = 'clear' | 'brown' | 'green' | 'blue' | 'reflective';

interface LensTintPresetSpec {
  key: LensTintPresetKey;
  label: string;
  swatchColor: string;
  color: string;
  opacity: number;
  transmission: number;
  metalness: number;
  roughness: number;
  envMapIntensity: number;
}

const LENS_PRESETS: LensTintPresetSpec[] = [
  {
    key: 'clear',
    label: 'شفاف',
    swatchColor: '#e0f2fe',
    color: '#e6f4ff',
    opacity: 0.14,
    transmission: 0.88,
    metalness: 0.0,
    roughness: 0.04,
    envMapIntensity: 0.42,
  },
  {
    key: 'brown',
    label: 'بني',
    swatchColor: '#78350f',
    color: '#6b3a19',
    opacity: 0.56,
    transmission: 0.48,
    metalness: 0.04,
    roughness: 0.06,
    envMapIntensity: 0.48,
  },
  {
    key: 'green',
    label: 'أخضر',
    swatchColor: '#14532d',
    color: '#175436',
    opacity: 0.54,
    transmission: 0.50,
    metalness: 0.04,
    roughness: 0.06,
    envMapIntensity: 0.48,
  },
  {
    key: 'blue',
    label: 'أزرق',
    swatchColor: '#1d4ed8',
    color: '#1e449c',
    opacity: 0.52,
    transmission: 0.52,
    metalness: 0.05,
    roughness: 0.06,
    envMapIntensity: 0.52,
  },
  {
    key: 'reflective',
    label: 'عاكس',
    swatchColor: '#94a3b8',
    color: '#9fb0c4',
    opacity: 0.62,
    transmission: 0.24,
    metalness: 0.44,
    roughness: 0.07,
    envMapIntensity: 1.18,
  },
];

function productHasLenses(product: Product): boolean {
  const lensStr = (product.lens || '').trim().toLowerCase();
  if (lensStr === 'none' || lensStr === 'empty') return false;
  if (
    product.cat === 'sun' ||
    product.frameType === 'sunglasses' ||
    product.frameType === 'clip_on' ||
    product.frameType === 'prescription' ||
    product.frameType === 'kids' ||
    product.frameType === 'metal'
  ) {
    return true;
  }
  if (product.modelCalibration?.lensMaskUrl || product.modelCalibration?.leftLensBox) {
    return true;
  }
  if (product.images?.some((im) => Boolean(im.lensMaskUrl))) {
    return true;
  }
  return Boolean(lensStr);
}

function resolveLensMaskUrl(product: Product): string | undefined {
  const calUrl = product.modelCalibration?.lensMaskUrl;
  if (calUrl) return calUrl;
  const imgMask = product.images?.find((im) => Boolean(im.lensMaskUrl))?.lensMaskUrl;
  return imgMask || undefined;
}

function createFallbackLensAlphaTexture(product: Product): THREE.CanvasTexture {
  const c = document.createElement('canvas');
  c.width = 256;
  c.height = 128;
  const ctx = c.getContext('2d')!;
  ctx.fillStyle = '#000000';
  ctx.fillRect(0, 0, c.width, c.height);
  ctx.fillStyle = '#ffffff';

  const leftBox = product.modelCalibration?.leftLensBox || { cx: 0.27, cy: 0.5, w: 0.34, h: 0.7 };
  const rightBox = product.modelCalibration?.rightLensBox || { cx: 0.73, cy: 0.5, w: 0.34, h: 0.7 };

  const drawBox = (box: { cx: number; cy: number; w: number; h: number }) => {
    const bw = Math.max(24, box.w * c.width * 0.94);
    const bh = Math.max(20, box.h * c.height * 0.9);
    const x = box.cx * c.width - bw / 2;
    const y = box.cy * c.height - bh / 2;
    ctx.beginPath();
    if (product.type === 'round') {
      ctx.ellipse(box.cx * c.width, box.cy * c.height, bw / 2, bh / 2, 0, 0, Math.PI * 2);
    } else if (product.type === 'aviator') {
      ctx.roundRect(x, y, bw, bh, [14, 14, 34, 34]);
    } else {
      ctx.roundRect(x, y, bw, bh, 18);
    }
    ctx.fill();
  };

  drawBox(leftBox);
  drawBox(rightBox);

  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.NoColorSpace;
  tex.minFilter = THREE.LinearFilter;
  tex.magFilter = THREE.LinearFilter;
  tex.needsUpdate = true;
  return tex;
}

function createAlphaMapFromMaskImage(img: CanvasImageSource & { width?: number; height?: number }): THREE.CanvasTexture {
  const c = document.createElement('canvas');
  c.width = 256;
  c.height = 128;
  const ctx = c.getContext('2d')!;
  ctx.fillStyle = '#000000';
  ctx.fillRect(0, 0, c.width, c.height);
  ctx.drawImage(img, 0, 0, c.width, c.height);
  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.NoColorSpace;
  tex.minFilter = THREE.LinearFilter;
  tex.magFilter = THREE.LinearFilter;
  tex.needsUpdate = true;
  return tex;
}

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
const _v3L6 = new THREE.Vector3();
const _v3L197 = new THREE.Vector3();
const _v3L195 = new THREE.Vector3();
const _v3L5 = new THREE.Vector3();
const _v3L4 = new THREE.Vector3();
const _v3L234 = new THREE.Vector3();
const _v3L454 = new THREE.Vector3();
const _v3XAxis = new THREE.Vector3();
const _v3ApproxUp = new THREE.Vector3();
const _v3YAxis = new THREE.Vector3();
const _v3ZAxis = new THREE.Vector3();
const _v3MatCol0 = new THREE.Vector3();
const _v3MatCol1 = new THREE.Vector3();
const _v3MatCol2 = new THREE.Vector3();
const _v3Anchor = new THREE.Vector3();
const _v3Backward = new THREE.Vector3();
const _v3HingeWorld = new THREE.Vector3();
const _v3DeltaEar = new THREE.Vector3();
const _v3EarAnchor = new THREE.Vector3();
const _v3EarAxis = new THREE.Vector3();
const _v3LockedX = new THREE.Vector3();
const _v3LockedY = new THREE.Vector3();
const _v3NosePt = new THREE.Vector3();
const _v3NoseLeft = new THREE.Vector3();
const _v3NoseRight = new THREE.Vector3();
const _v3NoseBack = new THREE.Vector3();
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

/**
 * Segmented temple geometry:
 *  - shaftGeo: horizontal temple arm covering the first 75% (0 -> -0.75 along -Z), scaled dynamically to ear top (234/454)
 *  - tipGeo:   curved ear-hook covering the final 25% of length, bending smoothly downward at bendDeg (default 40°)
 */
function buildSegmentedTempleGeometries(bendDeg = TEMPLE_TIP_BEND_DEG): {
  shaftGeo: THREE.BufferGeometry;
  tipGeo: THREE.BufferGeometry;
} {
  const shaftShape = new THREE.Shape();
  shaftShape.moveTo(0, 0.018);
  shaftShape.lineTo(-0.42, 0.014);
  shaftShape.lineTo(-0.75, 0.012);
  shaftShape.lineTo(-0.75, -0.01);
  shaftShape.lineTo(-0.42, -0.011);
  shaftShape.lineTo(0, -0.015);
  shaftShape.closePath();

  const shaftGeo = new THREE.ExtrudeGeometry(shaftShape, {
    depth: 0.012,
    bevelEnabled: true,
    bevelSegments: 2,
    steps: 1,
    bevelSize: 0.002,
    bevelThickness: 0.002,
  });
  shaftGeo.translate(0, 0, -0.006);
  shaftGeo.rotateY(-Math.PI / 2);

  // Curved tip (25% = 0.25 unit arc length) starting at local (0, 0, 0) & bending down to bendDeg
  const totalTipArc = 0.25;
  const maxBendRad = THREE.MathUtils.degToRad(Math.max(5, Math.min(70, bendDeg)));
  const segs = 10;
  const topPts: THREE.Vector2[] = [];
  const botPts: THREE.Vector2[] = [];
  let cx = 0;
  let cy = 0;
  const ds = totalTipArc / segs;

  for (let i = 0; i <= segs; i++) {
    const t = i / segs;
    const halfTop = 0.012 * (1 - t * 0.28) + Math.sin(t * Math.PI) * 0.003;
    const halfBot = 0.01 * (1 - t * 0.24) + Math.sin(t * Math.PI) * 0.003;
    const angle = maxBendRad * (t * t * (1.35 - 0.35 * t));
    const nx = -Math.sin(angle);
    const ny = Math.cos(angle);
    topPts.push(new THREE.Vector2(cx + nx * halfTop, cy + ny * halfTop));
    botPts.push(new THREE.Vector2(cx - nx * halfBot, cy - ny * halfBot));
    if (i < segs) {
      const nextT = (i + 0.5) / segs;
      const stepAngle = maxBendRad * (nextT * nextT * (1.35 - 0.35 * nextT));
      cx -= Math.cos(stepAngle) * ds;
      cy -= Math.sin(stepAngle) * ds;
    }
  }

  const tipShape = new THREE.Shape();
  tipShape.moveTo(topPts[0].x, topPts[0].y);
  for (let i = 1; i < topPts.length; i++) {
    tipShape.lineTo(topPts[i].x, topPts[i].y);
  }
  const endTop = topPts[topPts.length - 1];
  const endBot = botPts[botPts.length - 1];
  tipShape.quadraticCurveTo(
    (endTop.x + endBot.x) * 0.5 - 0.008,
    (endTop.y + endBot.y) * 0.5 - 0.008,
    endBot.x,
    endBot.y
  );
  for (let i = botPts.length - 2; i >= 0; i--) {
    tipShape.lineTo(botPts[i].x, botPts[i].y);
  }
  tipShape.closePath();

  const tipGeo = new THREE.ExtrudeGeometry(tipShape, {
    depth: 0.012,
    bevelEnabled: true,
    bevelSegments: 2,
    steps: 1,
    bevelSize: 0.002,
    bevelThickness: 0.002,
  });
  tipGeo.translate(0, 0, -0.006);
  tipGeo.rotateY(-Math.PI / 2);

  return { shaftGeo, tipGeo };
}

interface EarFeatherUniforms {
  uEarPlaneOrigin: { value: THREE.Vector3 };
  uEarAxisDir: { value: THREE.Vector3 };
  uEarFeatherWidth: { value: number };
  uEarOccStrength: { value: number };
}

function attachEarFeatherShader(
  mat: THREE.MeshPhysicalMaterial,
  uniforms: EarFeatherUniforms
) {
  mat.customProgramCacheKey = () => 'ear-feather-temple-tip-v1';
  mat.onBeforeCompile = (shader) => {
    shader.uniforms.uEarPlaneOrigin = uniforms.uEarPlaneOrigin;
    shader.uniforms.uEarAxisDir = uniforms.uEarAxisDir;
    shader.uniforms.uEarFeatherWidth = uniforms.uEarFeatherWidth;
    shader.uniforms.uEarOccStrength = uniforms.uEarOccStrength;

    shader.vertexShader =
      `varying vec3 vTempleWorldPos;\n` +
      shader.vertexShader.replace(
        '#include <worldpos_vertex>',
        `#include <worldpos_vertex>
         vTempleWorldPos = (modelMatrix * vec4(transformed, 1.0)).xyz;`
      );

    shader.fragmentShader =
      `uniform vec3 uEarPlaneOrigin;
       uniform vec3 uEarAxisDir;
       uniform float uEarFeatherWidth;
       uniform float uEarOccStrength;
       varying vec3 vTempleWorldPos;\n` +
      shader.fragmentShader.replace(
        '#include <opaque_fragment>',
        `#include <opaque_fragment>
         float earDepth = dot(vTempleWorldPos - uEarPlaneOrigin, normalize(uEarAxisDir));
         float featherSpan = max(1.0, uEarFeatherWidth);
         float earFade = 1.0 - smoothstep(-0.35 * featherSpan, featherSpan, earDepth) * clamp(uEarOccStrength, 0.0, 1.0);
         gl_FragColor.a *= earFade;
         if (gl_FragColor.a < 0.004) discard;`
      );
  };
  mat.needsUpdate = true;
}

const NOSE_OCCLUDER_STATIONS = 5;
const NOSE_STATION_HALF_WIDTHS = [0.036, 0.045, 0.055, 0.064, 0.068];
const NOSE_STATION_FRONT_Z_BIAS = [-0.024, 0.008, 0.018, 0.022, 0.016];
const NOSE_STATION_SIDE_Z_BIAS = [-0.036, -0.012, -0.006, -0.004, -0.008];

function createNoseOccluderGeometry(): THREE.BufferGeometry {
  const geo = new THREE.BufferGeometry();
  const positions = new Float32Array(NOSE_OCCLUDER_STATIONS * 4 * 3);
  const indices: number[] = [];

  // Top cap (station 0: landmark 6)
  indices.push(0, 1, 3, 1, 2, 3);
  // Bottom cap (station 4: landmark 4)
  const b4 = (NOSE_OCCLUDER_STATIONS - 1) * 4;
  indices.push(b4 + 0, b4 + 3, b4 + 1, b4 + 1, b4 + 3, b4 + 2);

  for (let i = 0; i < NOSE_OCCLUDER_STATIONS - 1; i++) {
    const a = i * 4;
    const b = (i + 1) * 4;
    // Left nasal bridge slope (0-1)
    indices.push(a + 0, b + 0, b + 1, a + 0, b + 1, a + 1);
    // Right nasal bridge slope (1-2)
    indices.push(a + 1, b + 1, b + 2, a + 1, b + 2, a + 2);
    // Left lateral back wall (3-0)
    indices.push(a + 3, b + 3, b + 0, a + 3, b + 0, a + 0);
    // Right lateral back wall (2-3)
    indices.push(a + 2, b + 2, b + 3, a + 2, b + 3, a + 3);
  }

  geo.setAttribute('position', new THREE.BufferAttribute(positions, 3));
  geo.setIndex(indices);
  return geo;
}

function updateNoseOccluderGeometry(
  geo: THREE.BufferGeometry,
  pts: THREE.Vector3[],
  xAxis: THREE.Vector3,
  zAxis: THREE.Vector3,
  faceWidthPx: number
) {
  const posAttr = geo.getAttribute('position') as THREE.BufferAttribute;
  const arr = posAttr.array as Float32Array;
  const backDepth = faceWidthPx * 0.22;

  for (let i = 0; i < NOSE_OCCLUDER_STATIONS; i++) {
    const p = pts[i];
    const hw = NOSE_STATION_HALF_WIDTHS[i] * faceWidthPx;
    const frontZ = NOSE_STATION_FRONT_Z_BIAS[i] * faceWidthPx;
    const sideZ = NOSE_STATION_SIDE_Z_BIAS[i] * faceWidthPx;

    _v3NoseLeft.copy(p).addScaledVector(xAxis, -hw).addScaledVector(zAxis, sideZ);
    _v3NosePt.copy(p).addScaledVector(zAxis, frontZ);
    _v3NoseRight.copy(p).addScaledVector(xAxis, hw).addScaledVector(zAxis, sideZ);
    _v3NoseBack.copy(p).addScaledVector(zAxis, -backDepth);

    const base = i * 12;
    arr[base + 0] = _v3NoseLeft.x;
    arr[base + 1] = _v3NoseLeft.y;
    arr[base + 2] = _v3NoseLeft.z;

    arr[base + 3] = _v3NosePt.x;
    arr[base + 4] = _v3NosePt.y;
    arr[base + 5] = _v3NosePt.z;

    arr[base + 6] = _v3NoseRight.x;
    arr[base + 7] = _v3NoseRight.y;
    arr[base + 8] = _v3NoseRight.z;

    arr[base + 9] = _v3NoseBack.x;
    arr[base + 10] = _v3NoseBack.y;
    arr[base + 11] = _v3NoseBack.z;
  }

  posAttr.needsUpdate = true;
}

function createSoftContactShadowTexture(maxAnisotropy = 1): THREE.CanvasTexture {
  const c = document.createElement('canvas');
  c.width = 256;
  c.height = 128;
  const ctx = c.getContext('2d')!;
  ctx.clearRect(0, 0, c.width, c.height);

  // Nasal bridge soft contact shadow
  const bridgeGrad = ctx.createRadialGradient(128, 44, 4, 128, 44, 46);
  bridgeGrad.addColorStop(0, 'rgba(15, 10, 8, 0.56)');
  bridgeGrad.addColorStop(0.55, 'rgba(15, 10, 8, 0.22)');
  bridgeGrad.addColorStop(1, 'rgba(15, 10, 8, 0)');
  ctx.fillStyle = bridgeGrad;
  ctx.fillRect(72, 0, 112, 96);

  // Twin soft nose-pad contact shadows
  const drawNosePadShadow = (cx: number, cy: number) => {
    ctx.save();
    ctx.translate(cx, cy);
    ctx.scale(0.85, 1.35);
    const g = ctx.createRadialGradient(0, 0, 2, 0, 0, 16);
    g.addColorStop(0, 'rgba(12, 8, 6, 0.58)');
    g.addColorStop(0.55, 'rgba(12, 8, 6, 0.22)');
    g.addColorStop(1, 'rgba(12, 8, 6, 0)');
    ctx.fillStyle = g;
    ctx.beginPath();
    ctx.arc(0, 0, 16, 0, Math.PI * 2);
    ctx.fill();
    ctx.restore();
  };
  drawNosePadShadow(111, 48);
  drawNosePadShadow(145, 48);

  // Upper cheek / under-rim ambient shadows
  const drawCheekShadow = (cx: number, cy: number) => {
    ctx.save();
    ctx.translate(cx, cy);
    ctx.scale(1.55, 0.85);
    const g = ctx.createRadialGradient(0, 0, 4, 0, 0, 44);
    g.addColorStop(0, 'rgba(12, 8, 6, 0.40)');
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
        if (std.alphaMap) std.alphaMap.dispose();
        std.envMap = null;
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
  hasLenses = false,
  selectedLensPreset,
  onSelectLensPreset,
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
  hasLenses?: boolean;
  selectedLensPreset?: LensTintPresetKey | null;
  onSelectLensPreset?: (preset: LensTintPresetKey) => void;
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
            (showControlsOverlay ? 'bottom-64 sm:bottom-60' : 'bottom-3')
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
        <div className="absolute bottom-0 inset-x-0 z-30 pt-8 pb-[max(0.75rem,env(safe-area-inset-bottom))] px-3 bg-gradient-to-t from-black/80 via-black/35 to-transparent flex flex-col items-center gap-2 pointer-events-none">
          {active && TRYON_FLAGS.instantLensColors && hasLenses && onSelectLensPreset && (
            <div
              dir="rtl"
              className="pointer-events-auto flex items-center justify-center gap-1.5 flex-wrap px-2.5 py-1.5 rounded-2xl bg-black/55 backdrop-blur-md border border-white/15"
            >
              {LENS_PRESETS.map((preset) => {
                const isSelected = selectedLensPreset === preset.key;
                return (
                  <button
                    key={preset.key}
                    type="button"
                    onClick={() => onSelectLensPreset(preset.key)}
                    className={
                      'inline-flex items-center gap-1.5 px-2.5 py-1 rounded-xl text-[0.7rem] font-extrabold transition cursor-pointer border ' +
                      (isSelected
                        ? 'bg-white text-[#0F172A] border-white shadow-md scale-[1.03]'
                        : 'bg-white/10 hover:bg-white/20 text-white border-white/20')
                    }
                  >
                    <span
                      className="w-3 h-3 rounded-full border border-white/60 shrink-0"
                      style={{
                        background:
                          preset.key === 'reflective'
                            ? 'linear-gradient(135deg,#e2e8f0,#64748b)'
                            : preset.swatchColor,
                      }}
                    />
                    <span>{preset.label}</span>
                  </button>
                );
              })}
            </div>
          )}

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
                  className="w-15 h-15 rounded-full border-[3px] border-white/95 bg-white/20 flex items-center justify-center shadow-2xl transition-transform duration-150 active:scale-[0.95] cursor-pointer shrink-0"
                >
                  <span className="w-10.5 h-10.5 rounded-full bg-white flex items-center justify-center text-[#0F172A] shadow-inner">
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
            className="pointer-events-auto w-full max-w-2xl flex items-center gap-2.5 overflow-x-auto noscroll snap-x snap-mandatory px-[calc(50%-3.25rem)] py-0.5"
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

          {active && TRYON_FLAGS.privacyNotice && (
            <p className="text-[0.68rem] text-white/85 text-center leading-4 px-2">
              🔒 تتم معالجة الكاميرا لحظياً على جهازك فقط، ولا يتم تصوير أو تخزين أي بيانات لوجهك على السيرفر
            </p>
          )}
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
  const [selectedLensPreset, setSelectedLensPreset] = useState<LensTintPresetKey | null>(() =>
    product.cat === 'sun' ? null : 'clear'
  );
  const hasLensesForProduct = productHasLenses(product);

  const threeRef = useRef<{
    renderer: THREE.WebGLRenderer;
    scene: THREE.Scene;
    camera: THREE.OrthographicCamera;
    ambientLight: THREE.AmbientLight;
    dirLight: THREE.DirectionalLight;
    glassesGroup: THREE.Group;
    assetHolder: THREE.Group;
    leftTemple: THREE.Mesh;
    rightTemple: THREE.Mesh;
    leftTempleTip: THREE.Mesh;
    rightTempleTip: THREE.Mesh;
    leftTempleMat: THREE.MeshPhysicalMaterial;
    rightTempleMat: THREE.MeshPhysicalMaterial;
    leftTempleTipMat: THREE.MeshPhysicalMaterial;
    rightTempleTipMat: THREE.MeshPhysicalMaterial;
    earFeatherUniformsL: EarFeatherUniforms;
    earFeatherUniformsR: EarFeatherUniforms;
    leftHinge: THREE.Group;
    rightHinge: THREE.Group;
    hingeMat: THREE.MeshStandardMaterial;
    lensMat: THREE.MeshPhysicalMaterial | null;
    frontMat: THREE.MeshPhysicalMaterial | THREE.MeshStandardMaterial | THREE.MeshBasicMaterial | null;
    envCanvas: HTMLCanvasElement;
    envScratchCanvas: HTMLCanvasElement;
    envTexture: THREE.CanvasTexture;
    lightSampleCanvas: HTMLCanvasElement;
    occluder: THREE.Mesh;
    noseOccluder: THREE.Mesh;
    leftEarOccluder: THREE.Mesh;
    rightEarOccluder: THREE.Mesh;
    contactShadow: THREE.Mesh;
    videoW: number;
    videoH: number;
    isSoftwareGl: boolean;
    isStrongDevice: boolean;
    isWeakDevice: boolean;
  } | null>(null);

  const [rendererReadyTick, setRendererReadyTick] = useState(0);
  const loadTokenRef = useRef(0);
  const planeHeightRef = useRef(0.42);
  const shadowBaseYRef = useRef(-0.075);
  const hingeYRef = useRef(0.04);
  const trackedTryOnProductsRef = useRef<Set<string>>(new Set());
  const onFallbackRef = useRef(onFallbackToLegacy);
  onFallbackRef.current = onFallbackToLegacy;

  useEffect(() => {
    setClipOnActive(false);
    setSelectedLensPreset(product.cat === 'sun' ? null : 'clear');
  }, [product.id, product.cat]);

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
    isCrystalFrame: Boolean(product.isCrystalFrame),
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
    isCrystalFrame: Boolean(product.isCrystalFrame),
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
    fRollRad: new OneEuroFilter(1.65, 0.045, 1.0),
    fTempleScaleL: new OneEuroFilter(1.2, 0.03, 1.0),
    fTempleScaleR: new OneEuroFilter(1.2, 0.03, 1.0),
    hasPrevRoll: false,
    lastRollRad: 0,
    hasPrevEars: false,
    prevEar234: new THREE.Vector3(),
    prevEar454: new THREE.Vector3(),
    earOccStrengthL: 0,
    earOccStrengthR: 0,
    nosePtsSmooth: [
      new THREE.Vector3(),
      new THREE.Vector3(),
      new THREE.Vector3(),
      new THREE.Vector3(),
      new THREE.Vector3(),
    ] as [THREE.Vector3, THREE.Vector3, THREE.Vector3, THREE.Vector3, THREE.Vector3],
    realPdMm: 63,
    realFaceWidthMm: 136,
    lastFitBucket: '' as '' | 'ideal' | 'narrow' | 'oversized',
    lastTempleWarn: '' as '' | 'long' | 'short',
    reflectionAutoDisabled: false,
    refractionAutoDisabled: false,
    shadowAutoDisabled: false,
    earFeatherAutoDisabled: false,
    noseOcclusionAutoDisabled: false,
    templeEarCurveAutoDisabled: false,
    nasalPantoscopicAutoDisabled: false,
    rollOneEuroAutoDisabled: false,
    occluderAutoDisabled: false,
    lowFpsAccumMs: 0,
    lastLoopPerfAt: performance.now(),
    lastLightSampleAt: 0,
    lastEnvUpdateAt: 0,
    lightBiasX: 0,
    lightBiasY: 0.2,
    lightColorR: 1,
    lightColorG: 1,
    lightColorB: 1,
    ambientTargetIntensity: 1.25,
    dirTargetIntensity: 0.95,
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

  // Helper to apply lens preset & current hardware/FPS degradation state to lens material cleanly
  const syncLensMaterialAppearance = (
    t: NonNullable<typeof threeRef.current>,
    presetKey: LensTintPresetKey | null,
    cat: Product['cat']
  ) => {
    const lensMat = t.lensMat;
    if (!lensMat) return;
    const s = engineStateRef.current;
    const refractionOn =
      TRYON_FLAGS.glassRefraction && t.isStrongDevice && !s.refractionAutoDisabled;
    const reflectionOn =
      TRYON_FLAGS.liveEnvReflection && !t.isWeakDevice && !s.reflectionAutoDisabled;

    if (!presetKey && cat === 'sun') {
      // Preserve authentic sunglasses tint baked into frame cutout while adding subtle glass optics
      lensMat.color.set('#ffffff');
      lensMat.opacity = 0.08;
      lensMat.transmission = refractionOn ? 0.92 : 0;
      lensMat.ior = 1.52;
      lensMat.reflectivity = 0.9;
      lensMat.metalness = 0.02;
      lensMat.roughness = 0.05;
      lensMat.clearcoat = 1.0;
      lensMat.clearcoatRoughness = 0.06;
      lensMat.envMap = reflectionOn ? t.envTexture : null;
      lensMat.envMapIntensity = reflectionOn ? 0.35 : 0;
    } else {
      const spec = LENS_PRESETS.find((p) => p.key === (presetKey || 'clear')) || LENS_PRESETS[0];
      lensMat.color.set(spec.color);
      lensMat.opacity = spec.opacity;
      lensMat.transmission = refractionOn ? spec.transmission : 0;
      lensMat.ior = 1.52;
      lensMat.thickness = 0.32;
      lensMat.reflectivity = 0.94;
      lensMat.metalness = spec.metalness;
      lensMat.roughness = spec.roughness;
      lensMat.clearcoat = 1.0;
      lensMat.clearcoatRoughness = 0.05;
      lensMat.envMap = reflectionOn ? t.envTexture : null;
      lensMat.envMapIntensity = reflectionOn ? spec.envMapIntensity : 0;
    }
    lensMat.needsUpdate = true;
  };

  // 1. Initialize pure WebGLRenderer scene + Head Occluder + Soft Contact Shadow + 3D Temples + Metallic Hinges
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
      const hwProfile = resolveTryOnHardwareProfile(isSoftwareGl);

      renderer.setClearColor(0x000000, 0);
      renderer.outputColorSpace = THREE.SRGBColorSpace;
      renderer.setPixelRatio(
        hwProfile.isWeakDevice ? 1 : Math.min(window.devicePixelRatio || 1, 1.5)
      );
      renderer.setSize(640, 480, false);

      const scene = new THREE.Scene();
      const ambientLight = new THREE.AmbientLight(0xffffff, 1.28);
      scene.add(ambientLight);
      const hemiLight = new THREE.HemisphereLight(0xffffff, 0xe2e8f0, 0.35);
      scene.add(hemiLight);
      const dirLight = new THREE.DirectionalLight(0xfff8ee, 0.95);
      dirLight.position.set(1, 2, 3);
      scene.add(dirLight);

      // Reusable offscreen canvases for room lighting capture & blurred live envMap reflection
      const lightSampleCanvas = document.createElement('canvas');
      lightSampleCanvas.width = 16;
      lightSampleCanvas.height = 16;

      const envScratchCanvas = document.createElement('canvas');
      envScratchCanvas.width = 16;
      envScratchCanvas.height = 8;

      const envCanvas = document.createElement('canvas');
      envCanvas.width = 64;
      envCanvas.height = 32;
      const envCtx = envCanvas.getContext('2d');
      if (envCtx) {
        envCtx.fillStyle = '#dce7f3';
        envCtx.fillRect(0, 0, 64, 32);
      }
      const envTexture = new THREE.CanvasTexture(envCanvas);
      envTexture.mapping = THREE.EquirectangularReflectionMapping;
      envTexture.colorSpace = THREE.SRGBColorSpace;
      envTexture.generateMipmaps = false;
      envTexture.minFilter = THREE.LinearFilter;
      envTexture.magFilter = THREE.LinearFilter;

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

      // Soft Contact Shadow under nose pads, nasal bridge and upper cheeks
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

      // Apply proactive hardware profile gating for heavy & anatomical features
      engineStateRef.current.reflectionAutoDisabled = !hwProfile.initialReflectionEnabled;
      engineStateRef.current.refractionAutoDisabled = !hwProfile.initialRefractionEnabled;
      engineStateRef.current.shadowAutoDisabled = !hwProfile.initialSoftShadowsEnabled;
      engineStateRef.current.noseOcclusionAutoDisabled = !hwProfile.initialNoseOcclusionEnabled;
      engineStateRef.current.templeEarCurveAutoDisabled = !hwProfile.initialTempleEarCurveEnabled;
      engineStateRef.current.earFeatherAutoDisabled = !hwProfile.initialEarFeatherOcclusionEnabled;
      engineStateRef.current.nasalPantoscopicAutoDisabled = !hwProfile.initialNasalPantoscopicEnabled;
      engineStateRef.current.rollOneEuroAutoDisabled = !hwProfile.initialRollOneEuroEnabled;
      if (engineStateRef.current.shadowAutoDisabled) {
        contactShadow.visible = false;
      }

      // Dynamic Anatomical Nose Occluder (colorWrite=false, depthWrite=true) tracking landmarks 6, 197, 195, 5, 4
      const noseOccGeo = createNoseOccluderGeometry();
      const noseOccMat = new THREE.MeshBasicMaterial({
        colorWrite: false,
        depthWrite: true,
        side: THREE.DoubleSide,
      });
      const noseOccluder = new THREE.Mesh(noseOccGeo, noseOccMat);
      noseOccluder.renderOrder = 0;
      noseOccluder.frustumCulled = false;
      noseOccluder.visible = false;
      scene.add(noseOccluder);

      // Approximate Ear Pinna Depth Occluders (positioned slightly behind feathered transition so edge never looks jagged)
      const earOccGeo = new THREE.SphereGeometry(0.5, 14, 12);
      earOccGeo.scale(0.36, 0.85, 0.62);
      const earOccMat = new THREE.MeshBasicMaterial({
        colorWrite: false,
        depthWrite: true,
        side: THREE.FrontSide,
      });
      const leftEarOccluder = new THREE.Mesh(earOccGeo, earOccMat);
      leftEarOccluder.renderOrder = 0;
      leftEarOccluder.visible = false;
      scene.add(leftEarOccluder);

      const rightEarOccluder = new THREE.Mesh(earOccGeo.clone(), earOccMat.clone());
      rightEarOccluder.renderOrder = 0;
      rightEarOccluder.visible = false;
      scene.add(rightEarOccluder);

      // Segmented 3D side temple arms (75% horizontal to ear 234/454 + 25% 40° curved behind-ear hook) with acetate clearcoat + feathered behind-ear occlusion
      const { shaftGeo, tipGeo } = buildSegmentedTempleGeometries(TEMPLE_TIP_BEND_DEG);
      const initialHex =
        product.frameHexColor ||
        (product.frame && product.frame !== 'transparent' ? product.frame : '#1e293b');
      const isMetal = product.frameType === 'metal' || product.modelCalibration?.material === 'metal';
      const useClearcoat = !isMetal && TRYON_FLAGS.acetateClearcoatAlpha;

      const leftTempleMat = new THREE.MeshPhysicalMaterial({
        color: new THREE.Color(initialHex),
        roughness: isMetal ? 0.22 : 0.26,
        metalness: isMetal ? 0.86 : 0.08,
        clearcoat: useClearcoat ? 0.72 : 0,
        clearcoatRoughness: 0.16,
        reflectivity: isMetal ? 0.9 : 0.7,
        transparent: true,
        opacity: 0,
      });
      const rightTempleMat = leftTempleMat.clone();

      const leftTempleTipMat = leftTempleMat.clone();
      leftTempleTipMat.transparent = true;
      const rightTempleTipMat = leftTempleMat.clone();
      rightTempleTipMat.transparent = true;

      const earFeatherUniformsL: EarFeatherUniforms = {
        uEarPlaneOrigin: { value: new THREE.Vector3() },
        uEarAxisDir: { value: new THREE.Vector3(0, -0.45, -0.89).normalize() },
        uEarFeatherWidth: { value: 24 },
        uEarOccStrength: { value: 0 },
      };
      const earFeatherUniformsR: EarFeatherUniforms = {
        uEarPlaneOrigin: { value: new THREE.Vector3() },
        uEarAxisDir: { value: new THREE.Vector3(0, -0.45, -0.89).normalize() },
        uEarFeatherWidth: { value: 24 },
        uEarOccStrength: { value: 0 },
      };
      attachEarFeatherShader(leftTempleTipMat, earFeatherUniformsL);
      attachEarFeatherShader(rightTempleTipMat, earFeatherUniformsR);

      const leftTemple = new THREE.Mesh(shaftGeo, leftTempleMat);
      leftTemple.position.set(-0.48, 0.04, 0);
      leftTemple.renderOrder = 2;
      leftTemple.visible = false;
      glassesGroup.add(leftTemple);

      const rightTemple = new THREE.Mesh(shaftGeo.clone(), rightTempleMat);
      rightTemple.position.set(0.48, 0.04, 0);
      rightTemple.renderOrder = 2;
      rightTemple.visible = false;
      glassesGroup.add(rightTemple);

      const leftTempleTip = new THREE.Mesh(tipGeo, leftTempleTipMat);
      leftTempleTip.position.set(-0.48, 0.04, -0.75);
      leftTempleTip.rotation.y = -0.14;
      leftTempleTip.renderOrder = 2;
      leftTempleTip.visible = false;
      glassesGroup.add(leftTempleTip);

      const rightTempleTip = new THREE.Mesh(tipGeo.clone(), rightTempleTipMat);
      rightTempleTip.position.set(0.48, 0.04, -0.75);
      rightTempleTip.rotation.y = 0.14;
      rightTempleTip.renderOrder = 2;
      rightTempleTip.visible = false;
      glassesGroup.add(rightTempleTip);

      // Tiny lightweight metallic hinges at temple-frame joints
      const hingeMat = new THREE.MeshStandardMaterial({
        color: 0xd8dee9,
        metalness: 0.92,
        roughness: 0.2,
      });
      const hingePlateGeo = new THREE.BoxGeometry(0.018, 0.02, 0.01);
      const hingePinGeo = new THREE.CylinderGeometry(0.005, 0.005, 0.025, 6);

      const buildHinge = (side: -1 | 1) => {
        const g = new THREE.Group();
        const plate = new THREE.Mesh(hingePlateGeo, hingeMat);
        plate.renderOrder = 2;
        const pin = new THREE.Mesh(hingePinGeo, hingeMat);
        pin.position.set(side * 0.004, 0, 0.002);
        pin.renderOrder = 2;
        g.add(plate, pin);
        g.position.set(side * 0.476, 0.04, 0.003);
        g.visible = TRYON_FLAGS.metallicHinges;
        return g;
      };
      const leftHinge = buildHinge(-1);
      const rightHinge = buildHinge(1);
      glassesGroup.add(leftHinge, rightHinge);

      const assetHolder = new THREE.Group();
      if (hwProfile.initialNasalPantoscopicEnabled) {
        assetHolder.rotation.x = THREE.MathUtils.degToRad(PANTOSCOPIC_TILT_DEG);
      }
      glassesGroup.add(assetHolder);

      threeRef.current = {
        renderer,
        scene,
        camera,
        ambientLight,
        dirLight,
        glassesGroup,
        assetHolder,
        leftTemple,
        rightTemple,
        leftTempleTip,
        rightTempleTip,
        leftTempleMat,
        rightTempleMat,
        leftTempleTipMat,
        rightTempleTipMat,
        earFeatherUniformsL,
        earFeatherUniformsR,
        leftHinge,
        rightHinge,
        hingeMat,
        lensMat: null,
        frontMat: null,
        envCanvas,
        envScratchCanvas,
        envTexture,
        lightSampleCanvas,
        occluder,
        noseOccluder,
        leftEarOccluder,
        rightEarOccluder,
        contactShadow,
        videoW: 640,
        videoH: 480,
        isSoftwareGl,
        isStrongDevice: hwProfile.isStrongDevice,
        isWeakDevice: hwProfile.isWeakDevice,
      };
      setRendererReadyTick((n) => n + 1);

      return () => {
        disposed = true;
        canvas.removeEventListener('webglcontextlost', handleContextLost);
        envTexture.dispose();
        envCanvas.width = 0;
        envCanvas.height = 0;
        envScratchCanvas.width = 0;
        envScratchCanvas.height = 0;
        lightSampleCanvas.width = 0;
        lightSampleCanvas.height = 0;
        disposeObjectResources(noseOccluder);
        disposeObjectResources(leftEarOccluder);
        disposeObjectResources(rightEarOccluder);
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

  // Sync instant lens color button selection directly to Three.js lens material (zero reloads)
  useEffect(() => {
    const t = threeRef.current;
    if (!t) return;
    syncLensMaterialAppearance(t, selectedLensPreset, product.cat);
  }, [selectedLensPreset, product.cat, rendererReadyTick]);

  // 2. Load hollowed Try-On PNG plane (+ lens mesh) OR optional .glb model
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
    const useClearcoat = !isMetal && TRYON_FLAGS.acetateClearcoatAlpha;

    const syncTempleStyle = (m: THREE.MeshPhysicalMaterial) => {
      m.color.set(fallbackHex);
      m.metalness = isMetal ? 0.86 : 0.08;
      m.roughness = isMetal ? 0.22 : 0.26;
      m.clearcoat = useClearcoat ? 0.72 : 0;
      m.clearcoatRoughness = 0.16;
    };
    syncTempleStyle(t.leftTempleMat);
    syncTempleStyle(t.rightTempleMat);
    syncTempleStyle(t.leftTempleTipMat);
    syncTempleStyle(t.rightTempleTipMat);

    // Warm gold hinge tone for gold/amber frames, silver otherwise
    const hexNorm = fallbackHex.replace('#', '');
    const rVal = parseInt(hexNorm.slice(0, 2), 16) || 30;
    const gVal = parseInt(hexNorm.slice(2, 4), 16) || 41;
    const bVal = parseInt(hexNorm.slice(4, 6), 16) || 59;
    const isGoldTone = rVal > bVal + 28 && gVal > bVal + 12;
    t.hingeMat.color.set(isGoldTone ? 0xd4af37 : 0xd8dee9);

    const templeScaleZ = (explicitDims.templeLengthMm / 140) * (isKids ? 0.72 : 1);
    t.leftTemple.scale.set(1, 1, templeScaleZ);
    t.rightTemple.scale.set(1, 1, templeScaleZ);
    t.leftTempleTip.scale.set(1, 1, templeScaleZ);
    t.rightTempleTip.scale.set(1, 1, templeScaleZ);

    const hasClipOn = product.frameType === 'clip_on' && Boolean(product.clipOnImagePath);
    const resolvedGlb = (glbUrl || product.glbUrl || product.model3dUrl || '').trim();
    const resolvedPng = (
      clipOnActive && hasClipOn
        ? product.clipOnImagePath || ''
        : frontImageUrl || resolveTryOnFrontUrl(product) || ''
    ).trim();

    const clearAssetHolder = () => {
      t.lensMat = null;
      t.frontMat = null;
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
          t.leftTempleTipMat.color.set(rimHex);
          t.rightTempleTipMat.color.set(rimHex);

          const imgEl = tex.image as
            | { naturalWidth?: number; naturalHeight?: number; width?: number; height?: number }
            | undefined;
          const nw = imgEl?.naturalWidth || imgEl?.width || 800;
          const nh = imgEl?.naturalHeight || imgEl?.height || 340;
          const aspect = product.aspectRatio || nw / Math.max(1, nh);
          const planeH = 1 / Math.max(0.2, aspect);
          planeHeightRef.current = planeH;

          const yOffset = -latestPropsRef.current.eyeLineOffset * planeH;
          const reflectionOn =
            TRYON_FLAGS.liveEnvReflection &&
            !t.isWeakDevice &&
            !engineStateRef.current.reflectionAutoDisabled;

          // 1) Optical Lens Mesh (renderOrder = 3, behind front rim at renderOrder = 4 & in front of far temple at renderOrder = 2)
          if (hasLensesForProduct) {
            const lensAlphaTex = createFallbackLensAlphaTexture(product);
            const lensGeo = new THREE.PlaneGeometry(1, planeH);
            const lensMat = new THREE.MeshPhysicalMaterial({
              color: new THREE.Color('#e6f4ff'),
              alphaMap: lensAlphaTex,
              transparent: true,
              opacity: product.cat === 'sun' && !selectedLensPreset ? 0.08 : 0.14,
              alphaTest: 0.015,
              depthWrite: false,
              depthTest: true,
              ior: 1.52,
              thickness: 0.32,
              reflectivity: 0.94,
              clearcoat: 1.0,
              clearcoatRoughness: 0.05,
              roughness: 0.04,
              metalness: 0.0,
              envMap: reflectionOn ? t.envTexture : null,
              envMapIntensity: reflectionOn ? 0.42 : 0,
              side: THREE.DoubleSide,
            });
            const lensMesh = new THREE.Mesh(lensGeo, lensMat);
            lensMesh.renderOrder = 3;
            lensMesh.position.set(0, yOffset, 0.002);
            t.assetHolder.add(lensMesh);
            t.lensMat = lensMat;
            syncLensMaterialAppearance(t, selectedLensPreset, product.cat);

            // Upgrade alphaMap asynchronously if dedicated pixel-accurate lensMaskUrl exists
            const maskUrl = resolveLensMaskUrl(product);
            if (maskUrl) {
              const maskImg = new Image();
              maskImg.crossOrigin = 'anonymous';
              maskImg.onload = () => {
                if (token !== loadTokenRef.current || t.lensMat !== lensMat) return;
                const refinedAlpha = createAlphaMapFromMaskImage(maskImg);
                const oldAlpha = lensMat.alphaMap;
                lensMat.alphaMap = refinedAlpha;
                lensMat.needsUpdate = true;
                oldAlpha?.dispose();
              };
              maskImg.src = maskUrl;
            }
          }

          // 2) Front Frame Rim Mesh (renderOrder = 4, preserves PNG alpha channel + acetate clearcoat sheen)
          const geo = new THREE.PlaneGeometry(1, planeH);
          const frontMat = TRYON_FLAGS.acetateClearcoatAlpha
            ? new THREE.MeshPhysicalMaterial({
                map: tex,
                transparent: true,
                opacity: product.isCrystalFrame ? Math.min(0.84, latestPropsRef.current.frameOpacity) : 1.0,
                alphaTest: 0.015,
                depthWrite: false,
                depthTest: true,
                roughness: isMetal ? 0.24 : 0.25,
                metalness: isMetal ? 0.82 : 0.05,
                clearcoat: !isMetal ? 0.72 : 0.15,
                clearcoatRoughness: 0.16,
                reflectivity: 0.68,
                envMap: reflectionOn ? t.envTexture : null,
                envMapIntensity: reflectionOn ? 0.28 : 0,
                side: THREE.DoubleSide,
              })
            : new THREE.MeshBasicMaterial({
                map: tex,
                transparent: true,
                depthWrite: false,
                depthTest: true,
                toneMapped: false,
                side: THREE.DoubleSide,
              });
          const mesh = new THREE.Mesh(geo, frontMat);
          mesh.renderOrder = 4;
          mesh.position.set(0, yOffset, 0.01);
          t.assetHolder.add(mesh);
          t.frontMat = frontMat;

          const baseShadowY = -0.07 + yOffset;
          shadowBaseYRef.current = baseShadowY;
          t.contactShadow.position.y = baseShadowY;
          t.contactShadow.scale.set(1, Math.max(0.85, planeH / 0.42), 1);

          const hingeY = planeH * 0.14 + yOffset;
          hingeYRef.current = hingeY;
          const pantoOn =
            TRYON_FLAGS.nasalBridgePantoscopicLock &&
            !engineStateRef.current.nasalPantoscopicAutoDisabled;
          const hingeZ = pantoOn
            ? Math.sin(THREE.MathUtils.degToRad(PANTOSCOPIC_TILT_DEG)) * hingeY
            : 0;
          t.leftTemple.position.set(-0.48, hingeY, hingeZ);
          t.rightTemple.position.set(0.48, hingeY, hingeZ);
          t.leftTempleTip.position.set(-0.48, hingeY, hingeZ - 0.75 * t.leftTemple.scale.z);
          t.rightTempleTip.position.set(0.48, hingeY, hingeZ - 0.75 * t.rightTemple.scale.z);
          t.leftHinge.position.set(-0.476, hingeY, hingeZ + 0.003);
          t.rightHinge.position.set(0.476, hingeY, hingeZ + 0.003);
          t.leftHinge.visible = TRYON_FLAGS.metallicHinges;
          t.rightHinge.visible = TRYON_FLAGS.metallicHinges;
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
          t.leftTempleTip.visible = false;
          t.rightTempleTip.visible = false;
          t.leftHinge.visible = false;
          t.rightHinge.visible = false;
          shadowBaseYRef.current = -0.07 - latestPropsRef.current.eyeLineOffset * normH;
          t.contactShadow.position.y = shadowBaseYRef.current;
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
    const planeH = planeHeightRef.current;
    const yOffset = -resolvedEyeLineOffset * planeH;
    t.assetHolder.children.forEach((ch) => {
      ch.position.y = yOffset;
    });
    shadowBaseYRef.current = -0.07 + yOffset;
    t.contactShadow.position.y = shadowBaseYRef.current;
    const hingeY = planeH * 0.14 + yOffset;
    hingeYRef.current = hingeY;
    const pantoOn =
      TRYON_FLAGS.nasalBridgePantoscopicLock &&
      !engineStateRef.current.nasalPantoscopicAutoDisabled;
    const hingeZ = pantoOn
      ? Math.sin(THREE.MathUtils.degToRad(PANTOSCOPIC_TILT_DEG)) * hingeY
      : 0;
    t.leftTemple.position.set(-0.48, hingeY, hingeZ);
    t.rightTemple.position.set(0.48, hingeY, hingeZ);
    t.leftTempleTip.position.set(-0.48, hingeY, hingeZ - 0.75 * t.leftTemple.scale.z);
    t.rightTempleTip.position.set(0.48, hingeY, hingeZ - 0.75 * t.rightTemple.scale.z);
    t.leftHinge.position.set(-0.476, hingeY, hingeZ + 0.003);
    t.rightHinge.position.set(0.476, hingeY, hingeZ + 0.003);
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
      s.hasPrevRoll = false;
      s.hasPrevEars = false;
      s.earOccStrengthL = 0;
      s.earOccStrengthR = 0;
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
      s.fRollRad.reset();
      s.fTempleScaleL.reset();
      s.fTempleScaleR.reset();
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

        // 1) Room lighting capture every ~1000ms (color, intensity, directional bias — zero React useState)
        if (TRYON_FLAGS.roomLightingCapture && now - s.lastLightSampleAt >= 1000) {
          s.lastLightSampleAt = now;
          try {
            const lCtx = t.lightSampleCanvas.getContext('2d', { willReadFrequently: true });
            if (lCtx) {
              lCtx.drawImage(video, 0, 0, 16, 16);
              const px = lCtx.getImageData(0, 0, 16, 16).data;
              let rSum = 0;
              let gSum = 0;
              let bSum = 0;
              let leftLum = 0;
              let rightLum = 0;
              let topLum = 0;
              let botLum = 0;
              for (let y = 0; y < 16; y++) {
                for (let x = 0; x < 16; x++) {
                  const idx = (y * 16 + x) * 4;
                  const r = px[idx];
                  const g = px[idx + 1];
                  const b = px[idx + 2];
                  const lum = (0.299 * r + 0.587 * g + 0.114 * b) / 255;
                  rSum += r;
                  gSum += g;
                  bSum += b;
                  if (x < 8) leftLum += lum;
                  else rightLum += lum;
                  if (y < 8) topLum += lum;
                  else botLum += lum;
                }
              }
              const avgR = rSum / (256 * 255);
              const avgG = gSum / (256 * 255);
              const avgB = bSum / (256 * 255);
              const avgLum = Math.max(0.15, Math.min(1, (0.299 * avgR + 0.587 * avgG + 0.114 * avgB)));
              const maxCh = Math.max(0.01, avgR, avgG, avgB);
              // Gentle normalized room tint (keeps glasses color faithful while echoing warm/cool ambient light)
              s.lightColorR = 0.68 + 0.32 * (avgR / maxCh);
              s.lightColorG = 0.68 + 0.32 * (avgG / maxCh);
              s.lightColorB = 0.68 + 0.32 * (avgB / maxCh);
              s.ambientTargetIntensity = 0.92 + avgLum * 0.55;
              s.dirTargetIntensity = 0.65 + avgLum * 0.55;
              s.lightBiasX = Math.max(-1, Math.min(1, ((rightLum - leftLum) / 128) * 2.5));
              s.lightBiasY = Math.max(-0.5, Math.min(0.8, ((topLum - botLum) / 128) * 2.0 + 0.2));
            }
          } catch {
            // Non-blocking video lighting probe
          }
        }

        // Smoothly interpolate scene lighting & shadow offset
        if (TRYON_FLAGS.roomLightingCapture) {
          t.ambientLight.color.setRGB(
            THREE.MathUtils.lerp(t.ambientLight.color.r, s.lightColorR, 0.12),
            THREE.MathUtils.lerp(t.ambientLight.color.g, s.lightColorG, 0.12),
            THREE.MathUtils.lerp(t.ambientLight.color.b, s.lightColorB, 0.12)
          );
          t.ambientLight.intensity = THREE.MathUtils.lerp(t.ambientLight.intensity, s.ambientTargetIntensity, 0.12);
          t.dirLight.color.copy(t.ambientLight.color);
          t.dirLight.intensity = THREE.MathUtils.lerp(t.dirLight.intensity, s.dirTargetIntensity, 0.12);
          t.dirLight.position.set(s.lightBiasX * 2.2, 1.6 + s.lightBiasY * 0.9, 3.0);
        }

        // 2) Live blurred camera environment reflection texture (~6Hz, disabled 1st if FPS < 20 or weak device)
        if (
          TRYON_FLAGS.liveEnvReflection &&
          !t.isWeakDevice &&
          !s.reflectionAutoDisabled &&
          now - s.lastEnvUpdateAt >= 170
        ) {
          s.lastEnvUpdateAt = now;
          try {
            const sCtx = t.envScratchCanvas.getContext('2d');
            const eCtx = t.envCanvas.getContext('2d');
            if (sCtx && eCtx) {
              sCtx.drawImage(video, 0, 0, 16, 8);
              eCtx.imageSmoothingEnabled = true;
              eCtx.imageSmoothingQuality = 'low';
              eCtx.drawImage(t.envScratchCanvas, 0, 0, 64, 32);
              t.envTexture.needsUpdate = true;
            }
          } catch {
            // Ignore transient frame copy errors
          }
        }

        // Rolling FPS calculation + ordered heavy-feature degradation (< 20 FPS -> 1. envReflection, 2. glassRefraction, 3. softShadows)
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
              `refl: ${!s.reflectionAutoDisabled} | refr: ${!s.refractionAutoDisabled} | shadow: ${!s.shadowAutoDisabled}\n` +
              `lastError: ${s.lastError}`;
          }
        }

        if (s.fps > 0 && s.fps < 20) {
          s.lowFpsAccumMs += dtMs;
          if (s.lowFpsAccumMs >= 2000) {
            if (!s.reflectionAutoDisabled) {
              s.reflectionAutoDisabled = true;
              if (t.lensMat) {
                t.lensMat.envMap = null;
                t.lensMat.envMapIntensity = 0;
                t.lensMat.needsUpdate = true;
              }
              if (t.frontMat && 'envMap' in t.frontMat) {
                t.frontMat.envMap = null;
                t.frontMat.needsUpdate = true;
              }
              s.lowFpsAccumMs = 0;
            } else if (!s.refractionAutoDisabled) {
              s.refractionAutoDisabled = true;
              if (t.lensMat) {
                t.lensMat.transmission = 0;
                t.lensMat.needsUpdate = true;
              }
              s.lowFpsAccumMs = 0;
            } else if (!s.shadowAutoDisabled) {
              s.shadowAutoDisabled = true;
              t.contactShadow.visible = false;
              s.lowFpsAccumMs = 0;
            } else if (!s.earFeatherAutoDisabled) {
              s.earFeatherAutoDisabled = true;
              t.leftEarOccluder.visible = false;
              t.rightEarOccluder.visible = false;
              t.earFeatherUniformsL.uEarOccStrength.value = 0;
              t.earFeatherUniformsR.uEarOccStrength.value = 0;
              s.lowFpsAccumMs = 0;
            } else if (!s.noseOcclusionAutoDisabled) {
              s.noseOcclusionAutoDisabled = true;
              t.noseOccluder.visible = false;
              s.lowFpsAccumMs = 0;
            } else if (!s.templeEarCurveAutoDisabled) {
              s.templeEarCurveAutoDisabled = true;
              t.leftTempleTip.visible = false;
              t.rightTempleTip.visible = false;
              s.lowFpsAccumMs = 0;
            } else if (!s.nasalPantoscopicAutoDisabled) {
              s.nasalPantoscopicAutoDisabled = true;
              s.rollOneEuroAutoDisabled = true;
              t.assetHolder.rotation.x = 0;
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

          if (faces && faces.length > 0 && faces[0].length > 454) {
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
            setVec(_v3L6, 6);
            setVec(_v3L197, 197);
            setVec(_v3L195, 195);
            setVec(_v3L5, 5);
            setVec(_v3L4, 4);
            setVec(_v3L234, 234);
            setVec(_v3L454, 454);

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
            _v3ZAxis.set(0, 0, 1).applyQuaternion(_quatFiltered).normalize();
            const yawDeg = Math.asin(Math.max(-1, Math.min(1, _v3ZAxis.x))) * (180 / Math.PI);
            const cosYaw = Math.max(0.58, Math.cos((yawDeg * Math.PI) / 180));
            const faceWidthPx = Math.max(24, _v3L127.distanceTo(_v3L356));

            // 3b) Lock lateral Roll to eye corners (33 & 263) + ear points (234 & 454) via One-Euro Filter
            const earDx = _v3L454.x - _v3L234.x;
            const earDy = _v3L454.y - _v3L234.y;
            const eyeDx = _v3L263.x - _v3L33.x;
            const eyeDy = _v3L263.y - _v3L33.y;
            const eyeLen2D = Math.hypot(eyeDx, eyeDy);
            const earLen2D = Math.hypot(earDx, earDy);

            const earJumpL = s.hasPrevEars ? _v3L234.distanceTo(s.prevEar234) : 0;
            const earJumpR = s.hasPrevEars ? _v3L454.distanceTo(s.prevEar454) : 0;
            const p234 = pts[234];
            const p454 = pts[454];
            const earValidL =
              Number.isFinite(_v3L234.x) &&
              p234 &&
              p234.x > 0.015 &&
              p234.x < 0.985 &&
              p234.y > 0.015 &&
              p234.y < 0.985 &&
              earJumpL <= faceWidthPx * 0.16;
            const earValidR =
              Number.isFinite(_v3L454.x) &&
              p454 &&
              p454.x > 0.015 &&
              p454.x < 0.985 &&
              p454.y > 0.015 &&
              p454.y < 0.985 &&
              earJumpR <= faceWidthPx * 0.16;
            s.prevEar234.copy(_v3L234);
            s.prevEar454.copy(_v3L454);
            s.hasPrevEars = true;

            if (
              TRYON_FLAGS.rollOneEuroAlignment &&
              !s.rollOneEuroAutoDisabled &&
              eyeLen2D > 8 &&
              Math.abs(_v3ZAxis.z) > 0.25
            ) {
              const eyeUx = eyeDx / eyeLen2D;
              const eyeUy = eyeDy / eyeLen2D;
              let blendUx = eyeUx;
              let blendUy = eyeUy;
              if (earValidL && earValidR && earLen2D > eyeLen2D * 0.85) {
                const earUx = earDx / earLen2D;
                const earUy = earDy / earLen2D;
                blendUx = eyeUx * 0.62 + earUx * 0.38;
                blendUy = eyeUy * 0.62 + earUy * 0.38;
              }
              let rawRoll = Math.atan2(blendUy, blendUx);
              if (s.hasPrevRoll) {
                while (rawRoll - s.lastRollRad > Math.PI) rawRoll -= Math.PI * 2;
                while (rawRoll - s.lastRollRad < -Math.PI) rawRoll += Math.PI * 2;
              }
              const smoothRoll = s.fRollRad.filter(rawRoll, tSec);
              s.lastRollRad = smoothRoll;
              s.hasPrevRoll = true;

              const rx = Math.cos(smoothRoll);
              const ry = Math.sin(smoothRoll);
              const rz = -(rx * _v3ZAxis.x + ry * _v3ZAxis.y) / _v3ZAxis.z;
              _v3LockedX.set(rx, ry, rz).normalize();
              if (_v3LockedX.dot(_v3XAxis) < 0) _v3LockedX.negate();
              _v3LockedY.crossVectors(_v3ZAxis, _v3LockedX).normalize();
              _mat4Basis.makeBasis(_v3LockedX, _v3LockedY, _v3ZAxis);
              _quatFiltered.setFromRotationMatrix(_mat4Basis);
            }

            // Refresh orthonormal Y & Z from final filtered quaternion
            _v3YAxis.set(0, 1, 0).applyQuaternion(_quatFiltered).normalize();
            _v3XAxis.set(1, 0, 0).applyQuaternion(_quatFiltered).normalize();
            _v3ZAxis.set(0, 0, 1).applyQuaternion(_quatFiltered).normalize();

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

            // 3a) Anchor at Landmark 168 with configurable downward offset (BRIDGE_OFFSET_DOWN_MM = 3.5mm) + Pantoscopic Tilt (10°)
            const pantoLockOn =
              TRYON_FLAGS.nasalBridgePantoscopicLock && !s.nasalPantoscopicAutoDisabled;
            if (pantoLockOn) {
              _v3Anchor
                .copy(_v3L168)
                .addScaledVector(_v3YAxis, -(BRIDGE_OFFSET_DOWN_MM * pxPerMm))
                .addScaledVector(_v3ZAxis, faceWidthPx * 0.065);
              t.assetHolder.rotation.x = THREE.MathUtils.degToRad(PANTOSCOPIC_TILT_DEG);
            } else {
              _v3EyeAvg.copy(_v3L33).add(_v3L133).add(_v3L263).add(_v3L362).multiplyScalar(0.25);
              _v3Anchor
                .copy(_v3EyeAvg)
                .lerp(_v3L168, 0.72)
                .addScaledVector(_v3ZAxis, faceWidthPx * 0.065);
              t.assetHolder.rotation.x = 0;
            }

            const ax = s.fAnchorX.filter(_v3Anchor.x, tSec);
            const ay = s.fAnchorY.filter(_v3Anchor.y, tSec);
            const az = s.fAnchorZ.filter(_v3Anchor.z, tSec);
            t.glassesGroup.position.set(ax, ay, az);
            t.glassesGroup.quaternion.copy(_quatFiltered);
            t.glassesGroup.scale.setScalar(smoothScale);

            // 1) Dynamic Anatomical Nose Occlusion tracking landmarks 6, 197, 195, 5, 4
            const noseOccOn = TRYON_FLAGS.noseOcclusion && !s.noseOcclusionAutoDisabled && !props.hasGlb;
            if (noseOccOn) {
              const rawNose = [_v3L6, _v3L197, _v3L195, _v3L5, _v3L4];
              for (let ni = 0; ni < 5; ni++) {
                if (!s.hasFace) s.nosePtsSmooth[ni].copy(rawNose[ni]);
                else s.nosePtsSmooth[ni].lerp(rawNose[ni], 0.62);
              }
              updateNoseOccluderGeometry(t.noseOccluder.geometry, s.nosePtsSmooth, _v3XAxis, _v3ZAxis, faceWidthPx);
              t.noseOccluder.visible = true;
            } else {
              t.noseOccluder.visible = false;
            }

            // 2) Segmented Temples (75% horizontal to ear 234/454 + 25% 40° hook) + Feathered Behind-Ear Occlusion
            const absYaw = Math.abs(yawDeg);
            const baseTempleOpacity = props.isCrystalFrame
              ? Math.max(0.45, Math.min(0.84, props.frameOpacity))
              : 1.0;
            const usingRefraction = Boolean(t.lensMat && t.lensMat.transmission > 0);
            const curveEnabled = TRYON_FLAGS.templeEarCurve && !s.templeEarCurveAutoDisabled;
            const defaultTempleScaleZ = (props.templeLengthMm / 140) * (props.isKidsFrame ? 0.72 : 1);
            const minTempleScale = defaultTempleScaleZ * 0.68;
            const maxTempleScale = defaultTempleScaleZ * 1.35;

            _v3Backward.copy(_v3ZAxis).negate();
            const hingeY = hingeYRef.current;
            const hingeZ = pantoLockOn
              ? Math.sin(THREE.MathUtils.degToRad(PANTOSCOPIC_TILT_DEG)) * hingeY
              : 0;

            let scaleL = defaultTempleScaleZ;
            let scaleR = defaultTempleScaleZ;

            if (curveEnabled && !props.hasGlb && absYaw >= 11) {
              if (yawDeg >= 11 && earValidL) {
                _v3HingeWorld
                  .copy(_v3XAxis).multiplyScalar(-0.48 * smoothScale)
                  .addScaledVector(_v3YAxis, hingeY * smoothScale)
                  .addScaledVector(_v3ZAxis, hingeZ * smoothScale)
                  .add(t.glassesGroup.position);
                const earDistL = _v3DeltaEar.subVectors(_v3L234, _v3HingeWorld).dot(_v3Backward);
                if (earDistL > faceWidthPx * 0.16 && earDistL < faceWidthPx * 1.35) {
                  const targetScaleL = THREE.MathUtils.clamp(
                    earDistL / (0.75 * smoothScale),
                    minTempleScale,
                    maxTempleScale
                  );
                  scaleL = s.fTempleScaleL.filter(targetScaleL, tSec);
                }
              }
              if (yawDeg <= -11 && earValidR) {
                _v3HingeWorld
                  .copy(_v3XAxis).multiplyScalar(0.48 * smoothScale)
                  .addScaledVector(_v3YAxis, hingeY * smoothScale)
                  .addScaledVector(_v3ZAxis, hingeZ * smoothScale)
                  .add(t.glassesGroup.position);
                const earDistR = _v3DeltaEar.subVectors(_v3L454, _v3HingeWorld).dot(_v3Backward);
                if (earDistR > faceWidthPx * 0.16 && earDistR < faceWidthPx * 1.35) {
                  const targetScaleR = THREE.MathUtils.clamp(
                    earDistR / (0.75 * smoothScale),
                    minTempleScale,
                    maxTempleScale
                  );
                  scaleR = s.fTempleScaleR.filter(targetScaleR, tSec);
                }
              }
            }

            t.leftTemple.position.set(-0.48, hingeY, hingeZ);
            t.rightTemple.position.set(0.48, hingeY, hingeZ);
            t.leftTemple.scale.set(1, 1, scaleL);
            t.rightTemple.scale.set(1, 1, scaleR);
            t.leftTempleTip.position.set(-0.48, hingeY, hingeZ - 0.75 * scaleL);
            t.rightTempleTip.position.set(0.48, hingeY, hingeZ - 0.75 * scaleR);
            t.leftTempleTip.scale.set(1, 1, scaleL);
            t.rightTempleTip.scale.set(1, 1, scaleR);

            // Ear Pinna Feather Occlusion + Anomalous Frame Gradual Softening
            const earFeatherOn =
              TRYON_FLAGS.earFeatherOcclusion && !s.earFeatherAutoDisabled && curveEnabled;
            const featherPx = Math.max(12, faceWidthPx * 0.095);
            _v3EarAxis
              .copy(_v3ZAxis)
              .multiplyScalar(-0.88)
              .addScaledVector(_v3YAxis, -0.47)
              .normalize();

            const leftStable = earValidL && absYaw <= 50;
            const rightStable = earValidR && absYaw <= 50;
            const targetStrengthL = earFeatherOn && yawDeg >= 11 ? (leftStable ? 0.94 : 0.12) : 0;
            const targetStrengthR = earFeatherOn && yawDeg <= -11 ? (rightStable ? 0.94 : 0.12) : 0;
            s.earOccStrengthL = THREE.MathUtils.lerp(
              s.earOccStrengthL,
              targetStrengthL,
              targetStrengthL < s.earOccStrengthL ? 0.16 : 0.12
            );
            s.earOccStrengthR = THREE.MathUtils.lerp(
              s.earOccStrengthR,
              targetStrengthR,
              targetStrengthR < s.earOccStrengthR ? 0.16 : 0.12
            );

            t.earFeatherUniformsL.uEarAxisDir.value.copy(_v3EarAxis);
            t.earFeatherUniformsL.uEarFeatherWidth.value = featherPx;
            t.earFeatherUniformsL.uEarOccStrength.value = s.earOccStrengthL;

            t.earFeatherUniformsR.uEarAxisDir.value.copy(_v3EarAxis);
            t.earFeatherUniformsR.uEarFeatherWidth.value = featherPx;
            t.earFeatherUniformsR.uEarOccStrength.value = s.earOccStrengthR;

            if (!props.hasGlb && absYaw >= 11) {
              const revealAlpha = Math.min(baseTempleOpacity, Math.max(0.22, (absYaw - 11) / 10));
              const showLeftTemple = yawDeg >= 11;
              const showRightTemple = yawDeg <= -11;
              t.leftTemple.visible = showLeftTemple;
              t.rightTemple.visible = showRightTemple;
              t.leftTempleTip.visible = curveEnabled && showLeftTemple;
              t.rightTempleTip.visible = curveEnabled && showRightTemple;

              // Keep horizontal shaft opaque when glass refraction is active so it enters transmissionRenderTarget behind the lens
              const shouldBeOpaqueForRefraction = usingRefraction && !props.isCrystalFrame;
              if (t.leftTempleMat.transparent === shouldBeOpaqueForRefraction) {
                t.leftTempleMat.transparent = !shouldBeOpaqueForRefraction;
                t.leftTempleMat.needsUpdate = true;
              }
              if (t.rightTempleMat.transparent === shouldBeOpaqueForRefraction) {
                t.rightTempleMat.transparent = !shouldBeOpaqueForRefraction;
                t.rightTempleMat.needsUpdate = true;
              }
              t.leftTempleMat.opacity = shouldBeOpaqueForRefraction
                ? 1
                : showLeftTemple
                ? revealAlpha
                : 0;
              t.rightTempleMat.opacity = shouldBeOpaqueForRefraction
                ? 1
                : showRightTemple
                ? revealAlpha
                : 0;
              t.leftTempleTipMat.opacity = showLeftTemple ? revealAlpha : 0;
              t.rightTempleTipMat.opacity = showRightTemple ? revealAlpha : 0;

              if (earFeatherOn && showLeftTemple && s.earOccStrengthL > 0.35 && earValidL) {
                _v3EarAnchor
                  .copy(_v3L234)
                  .addScaledVector(_v3YAxis, -faceWidthPx * 0.02);
                t.earFeatherUniformsL.uEarPlaneOrigin.value.copy(_v3EarAnchor);
                t.leftEarOccluder.position
                  .copy(_v3EarAnchor)
                  .addScaledVector(_v3EarAxis, featherPx * 0.85)
                  .addScaledVector(_v3XAxis, -faceWidthPx * 0.015);
                t.leftEarOccluder.quaternion.copy(_quatFiltered);
                t.leftEarOccluder.scale.setScalar(faceWidthPx * 0.17);
                t.leftEarOccluder.visible = s.earOccStrengthL > 0.45;
              } else {
                t.leftEarOccluder.visible = false;
              }

              if (earFeatherOn && showRightTemple && s.earOccStrengthR > 0.35 && earValidR) {
                _v3EarAnchor
                  .copy(_v3L454)
                  .addScaledVector(_v3YAxis, -faceWidthPx * 0.02);
                t.earFeatherUniformsR.uEarPlaneOrigin.value.copy(_v3EarAnchor);
                t.rightEarOccluder.position
                  .copy(_v3EarAnchor)
                  .addScaledVector(_v3EarAxis, featherPx * 0.85)
                  .addScaledVector(_v3XAxis, faceWidthPx * 0.015);
                t.rightEarOccluder.quaternion.copy(_quatFiltered);
                t.rightEarOccluder.scale.setScalar(faceWidthPx * 0.17);
                t.rightEarOccluder.visible = s.earOccStrengthR > 0.45;
              } else {
                t.rightEarOccluder.visible = false;
              }
            } else {
              t.leftTemple.visible = false;
              t.rightTemple.visible = false;
              t.leftTempleTip.visible = false;
              t.rightTempleTip.visible = false;
              t.leftEarOccluder.visible = false;
              t.rightEarOccluder.visible = false;
              t.leftTempleMat.opacity = 0;
              t.rightTempleMat.opacity = 0;
              t.leftTempleTipMat.opacity = 0;
              t.rightTempleTipMat.opacity = 0;
            }

            const showHinges = TRYON_FLAGS.metallicHinges && !props.hasGlb;
            t.leftHinge.position.set(-0.476, hingeY, hingeZ + 0.003);
            t.rightHinge.position.set(0.476, hingeY, hingeZ + 0.003);
            t.leftHinge.visible = showHinges;
            t.rightHinge.visible = showHinges;

            t.occluder.visible = !s.occluderAutoDisabled;
            const shadowEnabled = TRYON_FLAGS.softShadows && !s.shadowAutoDisabled;
            t.contactShadow.visible = shadowEnabled;
            if (shadowEnabled) {
              // Shift nose-pad & frame contact shadow slightly opposite detected room lighting
              t.contactShadow.position.x = -s.lightBiasX * 0.032;
              t.contactShadow.position.y = shadowBaseYRef.current - s.lightBiasY * 0.012;
            }
            t.glassesGroup.visible = true;
            s.hasFace = true;

            updateTopBadgeDom(true);
            s.consecutiveErrors = 0;
            props.onLandmarksFrame?.(pts);
          } else {
            t.glassesGroup.visible = false;
            t.noseOccluder.visible = false;
            t.leftEarOccluder.visible = false;
            t.rightEarOccluder.visible = false;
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
        hasLenses={hasLensesForProduct}
        selectedLensPreset={selectedLensPreset}
        onSelectLensPreset={(preset) => setSelectedLensPreset(preset)}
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
