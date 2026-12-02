import * as THREE from 'three';
import { RoomEnvironment } from 'three/examples/jsm/environments/RoomEnvironment.js';
import { FrameCat, FrameMaterial, FrameType, LensRegionBox, ModelCalibration } from '../types';
import {
  boostCrystalFrameVisibility,
  buildEdgeSeededExteriorMask,
  sampleOuterCornerMedianColor,
} from './glassesImagePipeline';

export interface Eyewear3DBuildOptions {
  frameWidthMm?: number;
  opticalDimensions?: string;
  material?: FrameMaterial;
  cat?: FrameCat;
  type?: FrameType;
  frameColor?: string;
  lensColor?: string;
  coatingId?: string;
  wrapCurvatureDeg?: number;
  aspectRatio?: number;
  cutoutUrl?: string;
  sideImageUrl?: string;
  lensMaskUrl?: string;
  calibration?: ModelCalibration;
}

export function detectSoftwareWebGL(gl: WebGLRenderingContext | WebGL2RenderingContext | null): boolean {
  if (!gl) return true;
  try {
    const ext = gl.getExtension('WEBGL_debug_renderer_info');
    if (!ext) return false;
    const renderer = String(gl.getParameter(ext.UNMASKED_RENDERER_WEBGL) || '').toLowerCase();
    return (
      renderer.includes('swiftshader') ||
      renderer.includes('llvmpipe') ||
      renderer.includes('softpipe') ||
      renderer.includes('software')
    );
  } catch {
    return false;
  }
}

export function parseOpticalDimensions(dim?: string): {
  lensMm: number;
  bridgeMm: number;
  templeMm: number;
} {
  const clean = (dim || '52-18-140').trim();
  const parts = clean.split(/[-/\s]+/).map((n) => parseFloat(n));
  const lensMm = Number.isFinite(parts[0]) && parts[0] >= 36 && parts[0] <= 70 ? parts[0] : 52;
  const bridgeMm = Number.isFinite(parts[1]) && parts[1] >= 12 && parts[1] <= 26 ? parts[1] : 18;
  const templeMm = Number.isFinite(parts[2]) && parts[2] >= 115 && parts[2] <= 165 ? parts[2] : 140;
  return { lensMm, bridgeMm, templeMm };
}

/**
 * Computes Z displacement for a given horizontal offset `x` (in Three.js units)
 * along a cylindrical 12° face-wrap arc centered at the nose bridge (0, 0, 0).
 */
export function computeWrapZ(x: number, totalWidth: number, wrapDeg = 12): number {
  const halfW = Math.max(0.25, totalWidth * 0.5);
  const clampedX = Math.max(-halfW * 1.15, Math.min(halfW * 1.15, x));
  const theta = (Math.max(4, Math.min(24, wrapDeg)) * Math.PI) / 180;
  const radius = halfW / Math.sin(theta);
  const under = Math.max(0, radius * radius - clampedX * clampedX);
  const dz = -(radius - Math.sqrt(under));
  return Math.abs(dz) < 1e-9 ? 0 : dz;
}

export interface TempleHingeAnchors {
  left: { x: number; y: number; z: number };
  right: { x: number; y: number; z: number };
  inwardOverlapUnits: number;
}

/**
 * Computes left & right 3D temple attachment anchors snapped directly to the strictly cropped frame edges
 * (`minX` and `maxX`) at upper-middle hinge height (`Y = +15%` from center) with `2mm` (`0.02` units) inward overlap.
 */
export function computeTempleHingeAnchors(
  frontWidth: number,
  frontHeight: number,
  offsetX = 0,
  offsetY = 0,
  thickness = 0.035,
  wrapDeg = 12
): TempleHingeAnchors {
  const inwardOverlapUnits = 0.02; // 2mm inward overlap into frame hinge (1 unit = 100mm)
  const leftEdgeX = -frontWidth * 0.5 + offsetX;
  const rightEdgeX = frontWidth * 0.5 + offsetX;
  const leftX = leftEdgeX + inwardOverlapUnits;
  const rightX = rightEdgeX - inwardOverlapUnits;
  const hingeY = frontHeight * 0.15 + offsetY;
  const leftZ = computeWrapZ(leftX, frontWidth, wrapDeg) - thickness * 0.2;
  const rightZ = computeWrapZ(rightX, frontWidth, wrapDeg) - thickness * 0.2;
  return {
    left: { x: leftX, y: hingeY, z: leftZ },
    right: { x: rightX, y: hingeY, z: rightZ },
    inwardOverlapUnits,
  };
}

/**
 * Bends any BufferGeometry smoothly around Y-axis using the 12° face-wrap cylindrical curve.
 */
export function applyFaceWrapCurvature(
  geometry: THREE.BufferGeometry,
  totalWidth: number,
  wrapDeg = 12
): void {
  const pos = geometry.attributes.position;
  for (let i = 0; i < pos.count; i++) {
    const x = pos.getX(i);
    const z = pos.getZ(i);
    const dz = computeWrapZ(x, totalWidth, wrapDeg);
    pos.setZ(i, z + dz);
  }
  pos.needsUpdate = true;
  geometry.computeVertexNormals();
}

function makeRoundedLensShape(w: number, h: number, type: FrameType): THREE.Shape {
  const hw = w * 0.5;
  const hh = h * 0.5;
  const shape = new THREE.Shape();

  if (type === 'round') {
    shape.absellipse(0, 0, hw, hh, 0, Math.PI * 2, false, 0);
    return shape;
  }

  if (type === 'aviator') {
    shape.moveTo(-hw * 0.88, hh * 0.82);
    shape.quadraticCurveTo(0, hh * 1.02, hw * 0.9, hh * 0.78);
    shape.bezierCurveTo(hw * 1.04, hh * 0.15, hw * 0.78, -hh * 0.88, hw * 0.18, -hh * 0.96);
    shape.quadraticCurveTo(-hw * 0.45, -hh * 1.0, -hw * 0.88, -hh * 0.35);
    shape.quadraticCurveTo(-hw * 1.02, hh * 0.35, -hw * 0.88, hh * 0.82);
    return shape;
  }

  if (type === 'cat') {
    shape.moveTo(-hw * 0.95, hh * 0.55);
    shape.quadraticCurveTo(0, hh * 0.95, hw * 1.02, hh * 0.98);
    shape.bezierCurveTo(hw * 0.94, 0, hw * 0.68, -hh * 0.88, 0, -hh * 0.9);
    shape.bezierCurveTo(-hw * 0.7, -hh * 0.88, -hw * 0.98, -hh * 0.1, -hw * 0.95, hh * 0.55);
    return shape;
  }

  // Wayfarer / classic rounded rectangle
  const r = Math.min(hw, hh) * 0.36;
  shape.moveTo(-hw + r, -hh);
  shape.lineTo(hw - r, -hh);
  shape.quadraticCurveTo(hw, -hh, hw, -hh + r);
  shape.lineTo(hw, hh - r);
  shape.quadraticCurveTo(hw, hh, hw - r, hh);
  shape.lineTo(-hw + r, hh);
  shape.quadraticCurveTo(-hw, hh, -hw, hh - r);
  shape.lineTo(-hw, -hh + r);
  shape.quadraticCurveTo(-hw, -hh, -hw + r, -hh);
  return shape;
}

/**
 * Mounts the hollowed front frame cutout (`frontTexture`, Alpha=0 inside lenses) on a
 * gently face-wrapped double-sided 3D curve preserving 100% of original crystal/patterned colors.
 */
function buildFrameMeshesFromImage(
  imgEl: HTMLImageElement,
  frontWidth: number,
  frontHeight: number,
  thickness: number,
  wrapDeg: number,
  bridgeXNorm: number,
  bridgeYNorm: number,
  frameMat: THREE.MeshPhysicalMaterial,
  leftBox: LensRegionBox,
  rightBox: LensRegionBox
): THREE.Group {
  const group = new THREE.Group();
  group.name = 'eyewear_front_group';

  const tex = new THREE.Texture(imgEl);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.anisotropy = 4;
  tex.needsUpdate = true;

  // Offset so nose bridge sits squarely at (0, 0, 0)
  const offsetX = (0.5 - bridgeXNorm) * frontWidth;
  const offsetY = (bridgeYNorm - 0.5) * frontHeight;

  // Keep material base tint strictly neutral white so live lens tinting NEVER alters frame colors
  const frontMat = new THREE.MeshPhysicalMaterial({
    color: new THREE.Color('#ffffff'),
    map: tex,
    transparent: true,
    alphaTest: 0.06,
    roughness: frameMat.roughness,
    metalness: frameMat.metalness,
    clearcoat: frameMat.clearcoat,
    clearcoatRoughness: frameMat.clearcoatRoughness,
    side: THREE.DoubleSide,
  });

  const planeGeoFront = new THREE.PlaneGeometry(frontWidth, frontHeight, 36, 16);
  planeGeoFront.translate(offsetX, offsetY, thickness * 0.32 + 0.0018);
  applyFaceWrapCurvature(planeGeoFront, frontWidth, wrapDeg);
  const frontMesh = new THREE.Mesh(planeGeoFront, frontMat);
  frontMesh.name = 'frame_texture_front';
  frontMesh.renderOrder = 3;
  group.add(frontMesh);

  // Subtle rear-bevel thickness using the exact same frame texture (no blocky single-color boxes)
  const planeGeoBack = new THREE.PlaneGeometry(frontWidth, frontHeight, 24, 12);
  planeGeoBack.translate(offsetX, offsetY, -thickness * 0.28);
  applyFaceWrapCurvature(planeGeoBack, frontWidth, wrapDeg);
  const backMesh = new THREE.Mesh(planeGeoBack, frontMat);
  backMesh.name = 'frame_texture_back';
  backMesh.renderOrder = 1;
  group.add(backMesh);

  // Keep userData so lenses and temples align accurately to detected boxes
  group.userData = {
    offsetX,
    offsetY,
    leftBox,
    rightBox,
  };

  return group;
}

function mergeBufferGeometries(geos: THREE.BufferGeometry[]): THREE.BufferGeometry | null {
  if (!geos.length) return null;
  let totalVerts = 0;
  for (const g of geos) {
    const nonIdx = g.index ? g.toNonIndexed() : g;
    totalVerts += nonIdx.attributes.position.count;
  }
  const positions = new Float32Array(totalVerts * 3);
  const normals = new Float32Array(totalVerts * 3);
  let offset = 0;
  for (const rawG of geos) {
    const g = rawG.index ? rawG.toNonIndexed() : rawG;
    if (!g.attributes.normal) g.computeVertexNormals();
    const pArr = g.attributes.position.array as Float32Array;
    const nArr = g.attributes.normal.array as Float32Array;
    positions.set(pArr, offset * 3);
    normals.set(nArr, offset * 3);
    offset += g.attributes.position.count;
    if (g !== rawG) g.dispose();
  }
  const out = new THREE.BufferGeometry();
  out.setAttribute('position', new THREE.BufferAttribute(positions, 3));
  out.setAttribute('normal', new THREE.BufferAttribute(normals, 3));
  return out;
}

function buildProceduralFrontGroup(
  frontWidth: number,
  frontHeight: number,
  thickness: number,
  wrapDeg: number,
  type: FrameType,
  frameMat: THREE.MeshPhysicalMaterial
): THREE.Group {
  const group = new THREE.Group();
  group.name = 'eyewear_front_group';

  const rimThick = type === 'rimless' ? 0.014 : thickness * 1.15 + 0.025;
  const lensW = frontWidth * 0.4;
  const lensH = frontHeight * 0.84;
  const lensCenterOffset = frontWidth * 0.255;

  const geos: THREE.BufferGeometry[] = [];

  if (type !== 'rimless') {
    for (const side of [-1, 1]) {
      const outer = makeRoundedLensShape(lensW + rimThick * 2, lensH + rimThick * 2, type);
      const inner = makeRoundedLensShape(lensW, lensH, type);
      outer.holes.push(inner);
      const g = new THREE.ExtrudeGeometry(outer, {
        depth: thickness,
        bevelEnabled: true,
        bevelThickness: thickness * 0.16,
        bevelSize: thickness * 0.12,
        bevelSegments: 2,
        curveSegments: 18,
      });
      g.translate(side * lensCenterOffset, 0, -thickness * 0.5);
      geos.push(g);
    }
  }

  // Nose bridge bar
  const bridgeShape = new THREE.Shape();
  const bw = Math.max(0.12, lensCenterOffset * 2 - lensW);
  const bh = rimThick * 0.9;
  bridgeShape.moveTo(-bw * 0.62, -bh * 0.5);
  bridgeShape.quadraticCurveTo(0, bh * 0.9, bw * 0.62, -bh * 0.5);
  bridgeShape.lineTo(bw * 0.62, bh * 0.5);
  bridgeShape.quadraticCurveTo(0, bh * 1.6, -bw * 0.62, bh * 0.5);
  bridgeShape.closePath();

  const bridgeGeo = new THREE.ExtrudeGeometry(bridgeShape, {
    depth: thickness,
    bevelEnabled: true,
    bevelThickness: thickness * 0.12,
    bevelSize: thickness * 0.1,
    bevelSegments: 1,
    curveSegments: 8,
  });
  bridgeGeo.translate(0, lensH * 0.1, -thickness * 0.5);
  geos.push(bridgeGeo);

  // Double brow bar for aviator
  if (type === 'aviator') {
    const brow = new THREE.BoxGeometry(lensCenterOffset * 2 + lensW * 0.35, 0.016, thickness * 0.95, 16, 1, 1);
    brow.translate(0, lensH * 0.44, 0);
    geos.push(brow);
  }

  const merged = mergeBufferGeometries(geos);
  geos.forEach((g) => g.dispose());
  if (merged) {
    applyFaceWrapCurvature(merged, frontWidth, wrapDeg);
    const mesh = new THREE.Mesh(merged, frameMat);
    mesh.name = 'frame_core_extrude';
    group.add(mesh);
  }

  group.userData = {
    offsetX: 0,
    offsetY: 0,
    leftBox: { cx: 0.245, cy: 0.5, w: 0.4, h: 0.84 },
    rightBox: { cx: 0.755, cy: 0.5, w: 0.4, h: 0.84 },
  };
  return group;
}

/**
 * Builds curved transparent glass lenses inside the hollowed lens apertures using `THREE.MeshPhysicalMaterial`.
 * When `lensMaskImg` is available, uses an exact NoColorSpace alphaMap matching the hollowed lens contours;
 * otherwise falls back cleanly to curved anatomical lens shapes.
 */
function buildLensPairGroup(
  frontWidth: number,
  frontHeight: number,
  wrapDeg: number,
  type: FrameType,
  leftBox: LensRegionBox,
  rightBox: LensRegionBox,
  offsetX: number,
  offsetY: number,
  lensMat: THREE.MeshPhysicalMaterial,
  lensMaskImg?: HTMLImageElement | null
): THREE.Group {
  const group = new THREE.Group();
  group.name = 'eyewear_lenses_group';

  if (lensMaskImg && lensMaskImg.naturalWidth > 0 && lensMaskImg.naturalHeight > 0) {
    const mw = Math.min(512, lensMaskImg.naturalWidth);
    const mh = Math.max(1, Math.round(mw * (lensMaskImg.naturalHeight / lensMaskImg.naturalWidth)));
    const mc = document.createElement('canvas');
    mc.width = mw;
    mc.height = mh;
    const mctx = mc.getContext('2d', { willReadFrequently: true });
    if (mctx) {
      mctx.drawImage(lensMaskImg, 0, 0, mw, mh);
      const id = mctx.getImageData(0, 0, mw, mh);
      const px = id.data;
      for (let i = 0; i < px.length; i += 4) {
        // Normalize alphaMap luminance: white (255) inside lens openings, black (0) elsewhere
        const lum = Math.max(px[i], px[i + 1], px[i + 2]);
        const v = px[i + 3] >= 64 && lum >= 64 ? 255 : 0;
        px[i] = v;
        px[i + 1] = v;
        px[i + 2] = v;
        px[i + 3] = 255;
      }
      mctx.putImageData(id, 0, 0);

      const alphaTex = new THREE.CanvasTexture(mc);
      alphaTex.colorSpace = THREE.NoColorSpace;
      alphaTex.minFilter = THREE.LinearFilter;
      alphaTex.magFilter = THREE.LinearFilter;
      alphaTex.needsUpdate = true;
      lensMat.alphaMap = alphaTex;
      lensMat.needsUpdate = true;

      const lensPlane = new THREE.PlaneGeometry(frontWidth, frontHeight, 32, 14);
      lensPlane.translate(offsetX, offsetY, 0.0005);
      applyFaceWrapCurvature(lensPlane, frontWidth, wrapDeg);

      const mesh = new THREE.Mesh(lensPlane, lensMat);
      mesh.name = 'lenses_pbr_masked';
      mesh.renderOrder = 2;
      group.add(mesh);
      return group;
    }
  }

  const makeOne = (box: LensRegionBox, name: string) => {
    const lw = Math.max(0.24, box.w * frontWidth * 0.96);
    const lh = Math.max(0.18, box.h * frontHeight * 0.96);
    const lx = (box.cx - 0.5) * frontWidth + offsetX;
    const ly = (0.5 - box.cy) * frontHeight + offsetY;

    const shp = makeRoundedLensShape(lw, lh, type);
    const geo = new THREE.ShapeGeometry(shp, 16);
    geo.translate(lx, ly, 0.0005);
    applyFaceWrapCurvature(geo, frontWidth, wrapDeg);

    const mesh = new THREE.Mesh(geo, lensMat);
    mesh.name = name;
    mesh.renderOrder = 2;
    return mesh;
  };

  group.add(makeOne(leftBox, 'lens_left'));
  group.add(makeOne(rightBox, 'lens_right'));
  return group;
}

interface ExtractedTempleTextureInfo {
  texture: THREE.CanvasTexture;
  planeAspectHOverW: number;
  hingeCenterNormY: number;
}

/**
 * Crops the side temple arm region from `sideImgEl`, applies edge-seeded transparent background
 * isolation + crystal visibility boost, and performs perspective rectification so the temple shaft
 * sits straight horizontally with the hinge pinned at left (`u=0`) and ear tip at right (`u=1`).
 */
function extractRectifiedTempleTexture(sideImgEl: HTMLImageElement): ExtractedTempleTextureInfo | null {
  const nw = sideImgEl.naturalWidth || sideImgEl.width;
  const nh = sideImgEl.naturalHeight || sideImgEl.height;
  if (!nw || !nh) return null;

  const maxSide = 640;
  const scale = Math.max(nw, nh) > maxSide ? maxSide / Math.max(nw, nh) : 1;
  const w = Math.max(16, Math.round(nw * scale));
  const h = Math.max(16, Math.round(nh * scale));

  const srcCanvas = document.createElement('canvas');
  srcCanvas.width = w;
  srcCanvas.height = h;
  const ctx = srcCanvas.getContext('2d', { willReadFrequently: true });
  if (!ctx) return null;
  ctx.drawImage(sideImgEl, 0, 0, w, h);

  const imgData = ctx.getImageData(0, 0, w, h);
  const raw = new Uint8ClampedArray(imgData.data);
  const outerBg = sampleOuterCornerMedianColor(raw, w, h);
  const { exterior, edgeMag } = buildEdgeSeededExteriorMask(raw, w, h, outerBg);

  // Isolate background strictly via border flood fill + clear soft drop shadows outside frame
  const isolated = imgData.data;
  for (let p = 0; p < w * h; p++) {
    const i = p * 4;
    if (exterior[p] || raw[i + 3] < 20) {
      isolated[i] = 0;
      isolated[i + 1] = 0;
      isolated[i + 2] = 0;
      isolated[i + 3] = 0;
    }
  }
  boostCrystalFrameVisibility(isolated, raw, w, h, exterior, outerBg, edgeMag);
  ctx.putImageData(imgData, 0, 0);

  // Tight bounds & per-column opaque span analysis
  let fgMinX = w;
  let fgMaxX = -1;
  let fgMinY = h;
  let fgMaxY = -1;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      if (isolated[(y * w + x) * 4 + 3] >= 40) {
        if (x < fgMinX) fgMinX = x;
        if (x > fgMaxX) fgMaxX = x;
        if (y < fgMinY) fgMinY = y;
        if (y > fgMaxY) fgMaxY = y;
      }
    }
  }
  const fgW = fgMaxX - fgMinX + 1;
  const fgH = fgMaxY - fgMinY + 1;
  if (fgW < 24 || fgH < 8) return null;

  // Determine which horizontal end is the taller front rim vs the slender side temple arm
  const colSpan = new Float32Array(fgW);
  const colMidY = new Float32Array(fgW);
  for (let lx = 0; lx < fgW; lx++) {
    const gx = fgMinX + lx;
    let cMinY = h;
    let cMaxY = -1;
    let sumY = 0;
    let cnt = 0;
    for (let gy = fgMinY; gy <= fgMaxY; gy++) {
      if (isolated[(gy * w + gx) * 4 + 3] >= 55) {
        if (gy < cMinY) cMinY = gy;
        if (gy > cMaxY) cMaxY = gy;
        sumY += gy;
        cnt++;
      }
    }
    colSpan[lx] = cMaxY >= cMinY ? cMaxY - cMinY + 1 : 0;
    colMidY[lx] = cnt > 0 ? sumY / cnt : (fgMinY + fgMaxY) * 0.5;
  }

  const probeW = Math.max(4, Math.floor(fgW * 0.28));
  let leftAvgSpan = 0;
  let rightAvgSpan = 0;
  for (let lx = 0; lx < probeW; lx++) {
    leftAvgSpan += colSpan[lx];
    rightAvgSpan += colSpan[fgW - 1 - lx];
  }
  leftAvgSpan /= probeW;
  rightAvgSpan /= probeW;

  // Normalize onto an intermediate upright canvas where HINGE is at left and EAR TIP is at right
  const flipHoriz = rightAvgSpan > leftAvgSpan * 1.18;
  const orientedCanvas = document.createElement('canvas');
  orientedCanvas.width = fgW;
  orientedCanvas.height = fgH;
  const oCtx = orientedCanvas.getContext('2d', { willReadFrequently: true });
  if (!oCtx) return null;
  if (flipHoriz) {
    oCtx.translate(fgW, 0);
    oCtx.scale(-1, 1);
  }
  oCtx.drawImage(srcCanvas, fgMinX, fgMinY, fgW, fgH, 0, 0, fgW, fgH);

  // Locate where the tall front lens rim transitions into the side temple bar
  const orientedSpan = (lx: number) => (flipHoriz ? colSpan[fgW - 1 - lx] : colSpan[lx]);
  const orientedMidY = (lx: number) => (flipHoriz ? colMidY[fgW - 1 - lx] : colMidY[lx]) - fgMinY;

  let maxFrontSpan = 0;
  for (let lx = 0; lx < Math.floor(fgW * 0.55); lx++) {
    if (orientedSpan(lx) > maxFrontSpan) maxFrontSpan = orientedSpan(lx);
  }
  let templeStartX = 0;
  if (maxFrontSpan > fgH * 0.55) {
    for (let lx = Math.floor(fgW * 0.14); lx < Math.floor(fgW * 0.72); lx++) {
      if (orientedSpan(lx) > 0 && orientedSpan(lx) <= maxFrontSpan * 0.52) {
        templeStartX = Math.max(0, lx - 3);
        break;
      }
    }
    if (templeStartX === 0) {
      templeStartX = Math.floor(fgW * 0.34);
    }
  }

  const cropW = Math.max(16, fgW - templeStartX);
  // Fit linear regression on the straight forward ~68% of the temple shaft to rectify perspective slant
  const shaftEnd = templeStartX + Math.max(8, Math.floor(cropW * 0.68));
  let nPts = 0;
  let sx = 0;
  let sy = 0;
  let sxx = 0;
  let sxy = 0;
  for (let lx = templeStartX; lx < shaftEnd; lx++) {
    if (orientedSpan(lx) <= 0) continue;
    const xRel = lx - templeStartX;
    const yRel = orientedMidY(lx);
    sx += xRel;
    sy += yRel;
    sxx += xRel * xRel;
    sxy += xRel * yRel;
    nPts++;
  }

  let slantRad = 0;
  if (nPts >= 6) {
    const denom = nPts * sxx - sx * sx;
    if (Math.abs(denom) > 1e-4) {
      const slope = (nPts * sxy - sx * sy) / denom;
      slantRad = Math.max(-0.42, Math.min(0.42, Math.atan(slope)));
    }
  }

  // Render cropped, de-rotated horizontally rectified temple arm onto clean canvas
  const rectRawW = Math.max(24, Math.round(cropW * 1.15));
  const rectRawH = Math.max(24, Math.round(fgH * 1.15));
  const rectCanvas = document.createElement('canvas');
  rectCanvas.width = rectRawW;
  rectCanvas.height = rectRawH;
  const rCtx = rectCanvas.getContext('2d', { willReadFrequently: true });
  if (!rCtx) return null;

  const hingeCenterY = orientedMidY(Math.min(fgW - 1, templeStartX + 4));
  rCtx.save();
  rCtx.translate(6, rectRawH * 0.38);
  rCtx.rotate(-slantRad);
  rCtx.drawImage(orientedCanvas, templeStartX, 0, cropW, fgH, 0, -hingeCenterY, cropW, fgH);
  rCtx.restore();

  // Tight-crop final rectified temple arm & output normalized 384x128 (hinge on left x=0, tip on right x=384)
  const rData = rCtx.getImageData(0, 0, rectRawW, rectRawH).data;
  let tMinX = rectRawW;
  let tMaxX = -1;
  let tMinY = rectRawH;
  let tMaxY = -1;
  for (let y = 0; y < rectRawH; y++) {
    for (let x = 0; x < rectRawW; x++) {
      if (rData[(y * rectRawW + x) * 4 + 3] >= 36) {
        if (x < tMinX) tMinX = x;
        if (x > tMaxX) tMaxX = x;
        if (y < tMinY) tMinY = y;
        if (y > tMaxY) tMaxY = y;
      }
    }
  }
  if (tMaxX <= tMinX || tMaxY <= tMinY) return null;

  const tw = tMaxX - tMinX + 1;
  const th = tMaxY - tMinY + 1;
  const outW = 384;
  // Perspective foreshortening compensation: gentle height aspect cap so real temple remains slender
  const rawAspect = th / Math.max(1, tw);
  const clampedAspect = Math.max(0.14, Math.min(0.46, rawAspect));
  const outH = Math.max(48, Math.round(outW * clampedAspect));

  const finalCanvas = document.createElement('canvas');
  finalCanvas.width = outW;
  finalCanvas.height = outH;
  const fCtx = finalCanvas.getContext('2d');
  if (!fCtx) return null;
  fCtx.imageSmoothingEnabled = true;
  fCtx.imageSmoothingQuality = 'high';
  fCtx.drawImage(rectCanvas, tMinX, tMinY, tw, th, 0, 2, outW, outH - 4);

  // Measure hinge vertical center along left 8% of final rectified texture
  const finalData = fCtx.getImageData(0, 0, outW, outH).data;
  let hSum = 0;
  let hCnt = 0;
  for (let x = 2; x < Math.min(outW, 24); x++) {
    for (let y = 0; y < outH; y++) {
      if (finalData[(y * outW + x) * 4 + 3] >= 48) {
        hSum += y;
        hCnt++;
      }
    }
  }
  const hingeCenterNormY = hCnt > 0 ? Math.max(0.15, Math.min(0.75, hSum / hCnt / outH)) : 0.34;

  const texture = new THREE.CanvasTexture(finalCanvas);
  texture.colorSpace = THREE.SRGBColorSpace;
  texture.anisotropy = 4;
  texture.needsUpdate = true;

  return {
    texture,
    planeAspectHOverW: outH / outW,
    hingeCenterNormY,
  };
}

/**
 * Builds 90° U-shape left & right 3D textured temple arms extracted from the uploaded `sideImagePath`.
 */
function buildTexturedTempleArmsGroup(
  templeInfo: ExtractedTempleTextureInfo,
  frontWidth: number,
  frontHeight: number,
  thickness: number,
  templeLen: number,
  wrapDeg: number,
  materialKind: FrameMaterial,
  offsetX = 0,
  offsetY = 0
): THREE.Group {
  const group = new THREE.Group();
  group.name = 'eyewear_temples_group';

  const anchors = computeTempleHingeAnchors(frontWidth, frontHeight, offsetX, offsetY, thickness, wrapDeg);
  const forwardLugOverlap = Math.max(0.016, thickness * 0.55);
  const fullPlaneLen = templeLen + forwardLugOverlap;
  const planeH = Math.max(0.12, fullPlaneLen * templeInfo.planeAspectHOverW);
  // Shift plane vertically so rectified hinge centerline aligns squarely with hinge anchor Y=0
  const hingeShiftY = (templeInfo.hingeCenterNormY - 0.5) * planeH;

  const templeMat = new THREE.MeshPhysicalMaterial({
    color: new THREE.Color('#ffffff'),
    map: templeInfo.texture,
    transparent: true,
    alphaTest: 0.06,
    roughness: materialKind === 'metal' ? 0.22 : 0.32,
    metalness: materialKind === 'metal' ? 0.72 : 0.06,
    clearcoat: 0.58,
    clearcoatRoughness: 0.14,
    side: THREE.DoubleSide,
  });

  const makeArmGeometry = (side: -1 | 1) => {
    const geo = new THREE.PlaneGeometry(fullPlaneLen, planeH, 14, 1);
    // Shift so x=0 is hinge anchor, x=+templeLen is ear tip
    geo.translate(fullPlaneLen * 0.5 - forwardLugOverlap, hingeShiftY, 0);
    // Rotate +90° around Y so +X points along -Z (90° U-shape backward toward ear)
    geo.rotateY(Math.PI * 0.5);

    // Subtle anatomical inward hug on the last 25% ear-tip section
    const pos = geo.attributes.position;
    for (let i = 0; i < pos.count; i++) {
      const z = pos.getZ(i);
      const tRear = Math.max(0, Math.min(1, (-z - templeLen * 0.72) / (templeLen * 0.28)));
      if (tRear > 0) {
        pos.setX(i, pos.getX(i) - side * tRear * tRear * 0.065);
      }
    }
    pos.needsUpdate = true;
    geo.computeVertexNormals();
    return geo;
  };

  for (const side of [-1, 1] as const) {
    const pos = side < 0 ? anchors.left : anchors.right;
    const armHolder = new THREE.Group();
    armHolder.name = side < 0 ? 'temple_left' : 'temple_right';
    armHolder.position.set(pos.x, pos.y, pos.z);
    // Subtle 2.5° outward anatomical temple splay
    armHolder.rotation.y = side * 0.045;

    const armMesh = new THREE.Mesh(makeArmGeometry(side), templeMat);
    armMesh.renderOrder = 2;
    armHolder.add(armMesh);
    group.add(armHolder);
  }

  return group;
}

/**
 * Builds matching 90° 3D temple arms (`THREE.ExtrudeGeometry` tapered side profile + metallic hinge lug).
 */
function buildTempleArmsGroup(
  frontWidth: number,
  frontHeight: number,
  thickness: number,
  templeLen: number,
  wrapDeg: number,
  materialKind: FrameMaterial,
  frameMat: THREE.MeshPhysicalMaterial,
  offsetX = 0,
  offsetY = 0
): THREE.Group {
  const group = new THREE.Group();
  group.name = 'eyewear_temples_group';

  const armThickness = materialKind === 'metal' ? 0.016 : 0.032;
  const frontLugH = materialKind === 'metal' ? 0.036 : 0.07;
  const midH = materialKind === 'metal' ? 0.022 : 0.044;
  const earDropY = -0.14;
  // 2mm forward engagement into frame thickness so hinge seats cleanly with zero 3D gap
  const forwardLugOverlap = Math.max(0.012, thickness * 0.45);

  // Profile drawn in XY where X = -forwardLugOverlap (inside hinge) -> templeLen (ear tip behind head)
  const armShape = new THREE.Shape();
  armShape.moveTo(-forwardLugOverlap, frontLugH * 0.5);
  armShape.lineTo(templeLen * 0.22, midH * 0.55);
  armShape.lineTo(templeLen * 0.72, midH * 0.45);
  armShape.quadraticCurveTo(templeLen * 0.9, midH * 0.35, templeLen, earDropY);
  armShape.lineTo(templeLen - 0.028, earDropY - 0.018);
  armShape.quadraticCurveTo(templeLen * 0.86, -midH * 0.45, templeLen * 0.72, -midH * 0.45);
  armShape.lineTo(templeLen * 0.22, -midH * 0.48);
  armShape.lineTo(-forwardLugOverlap, -frontLugH * 0.5);
  armShape.closePath();

  const armGeo = new THREE.ExtrudeGeometry(armShape, {
    depth: armThickness,
    bevelEnabled: true,
    bevelThickness: armThickness * 0.14,
    bevelSize: armThickness * 0.1,
    bevelSegments: 1,
    curveSegments: 10,
  });
  armGeo.translate(0, 0, -armThickness * 0.5);
  // Rotate profile from +X into -Z (exact 90° backward orientation)
  armGeo.rotateY(Math.PI * 0.5);

  const hingeMetalMat = new THREE.MeshStandardMaterial({
    color: 0xd4d4d8,
    metalness: 0.9,
    roughness: 0.22,
  });
  const hingeGeo = new THREE.CylinderGeometry(armThickness * 0.55, armThickness * 0.55, frontLugH * 0.9, 10);

  const anchors = computeTempleHingeAnchors(frontWidth, frontHeight, offsetX, offsetY, thickness, wrapDeg);

  for (const side of [-1, 1] as const) {
    const pos = side < 0 ? anchors.left : anchors.right;
    const armHolder = new THREE.Group();
    armHolder.name = side < 0 ? 'temple_left' : 'temple_right';
    armHolder.position.set(pos.x, pos.y, pos.z);
    // Subtle 2.5° outward anatomical temple splay
    armHolder.rotation.y = side * 0.045;

    const armMesh = new THREE.Mesh(armGeo.clone(), frameMat);
    armMesh.renderOrder = 1;
    armHolder.add(armMesh);

    const barrel = new THREE.Mesh(hingeGeo.clone(), hingeMetalMat);
    barrel.position.set(0, 0, -armThickness * 0.25);
    armHolder.add(barrel);

    group.add(armHolder);
  }

  armGeo.dispose();
  hingeGeo.dispose();
  return group;
}

export function createFramePBRMaterial(colorHex: string, materialKind: FrameMaterial): THREE.MeshPhysicalMaterial {
  const col = new THREE.Color(colorHex && colorHex !== 'transparent' ? colorHex : '#1f2937');
  if (materialKind === 'metal') {
    return new THREE.MeshPhysicalMaterial({
      color: col,
      metalness: 0.86,
      roughness: 0.22,
      clearcoat: 0.45,
      clearcoatRoughness: 0.14,
    });
  }
  return new THREE.MeshPhysicalMaterial({
    color: col,
    metalness: 0.08,
    roughness: 0.34,
    clearcoat: 0.65,
    clearcoatRoughness: 0.16,
  });
}

export function resolveLensMaterialAppearance(
  isSunglasses: boolean,
  lensColorHex?: string,
  coatingId?: string
): {
  color: string;
  opacity: number;
  metalness: number;
  roughness: number;
  envMapIntensity: number;
} {
  const rawHex = (lensColorHex || '').trim().toLowerCase();
  const isExplicitClear = rawHex === 'clear' || rawHex === 'transparent' || rawHex === '#e0f2fe' || rawHex === '#e6f4ff';
  const isReflective = rawHex === 'reflective' || rawHex === '#9fb0c4';

  if (isReflective) {
    return {
      color: '#9fb0c4',
      opacity: 0.62,
      metalness: 0.48,
      roughness: 0.06,
      envMapIntensity: 1.35,
    };
  }

  if (rawHex && !isExplicitClear) {
    return {
      color: lensColorHex!,
      opacity: isSunglasses ? 0.58 : 0.52,
      metalness: 0.05,
      roughness: 0.05,
      envMapIntensity: 0.95,
    };
  }

  if (isSunglasses) {
    return {
      color: '#334155',
      opacity: 0.56,
      metalness: 0.04,
      roughness: 0.05,
      envMapIntensity: 0.9,
    };
  }

  let clearTint = '#e6f4ff';
  if (coatingId === 'bluecut' || coatingId === 'bluectrl') clearTint = '#dbeafe';
  else if (coatingId === 'photo') clearTint = '#cbd5e1';
  else if (coatingId === 'ar') clearTint = '#d1fae5';

  return {
    color: clearTint,
    opacity: 0.16,
    metalness: 0.03,
    roughness: 0.04,
    envMapIntensity: 1.05,
  };
}

export function createLensPhysicalMaterial(
  isSunglasses: boolean,
  lensColorHex?: string,
  coatingId?: string
): THREE.MeshPhysicalMaterial {
  const spec = resolveLensMaterialAppearance(isSunglasses, lensColorHex, coatingId);
  return new THREE.MeshPhysicalMaterial({
    color: new THREE.Color(spec.color),
    transparent: true,
    opacity: spec.opacity,
    roughness: spec.roughness,
    metalness: spec.metalness,
    clearcoat: 1.0,
    clearcoatRoughness: 0.04,
    ior: 1.52,
    reflectivity: 0.94,
    envMapIntensity: spec.envMapIntensity,
    depthWrite: false,
    side: THREE.DoubleSide,
  });
}

function loadImageElement(src: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.crossOrigin = 'anonymous';
    img.onload = () => resolve(img);
    img.onerror = (e) => reject(e);
    img.src = src;
  });
}

/**
 * Builds the complete composite 3D eyewear group centered at the nose bridge `(0, 0, 0)`.
 * Scale convention: `1 Three.js unit = 100 mm` (e.g. `136 mm` = `1.36` units).
 */
export async function buildEyewear3DGroup(opts: Eyewear3DBuildOptions): Promise<THREE.Group> {
  const cal = opts.calibration || {};
  const frameWidthMm = opts.frameWidthMm ?? cal.frameWidthMm ?? 136;
  const { templeMm } = parseOpticalDimensions(opts.opticalDimensions || cal.opticalDimensions);
  const materialKind: FrameMaterial = opts.material || cal.material || 'tr_plastic';
  const cat: FrameCat = opts.cat || (cal.isSunglasses ? 'sun' : 'med');
  const isSunglasses = cat === 'sun';
  const frameType: FrameType = opts.type || 'wayfarer';
  const wrapDeg = cal.wrapCurvatureDeg ?? 12;

  const frontWidth = frameWidthMm / 100;
  const aspect = Math.max(0.24, Math.min(0.65, opts.aspectRatio ?? cal.aspectRatio ?? 0.4));
  const frontHeight = frontWidth * aspect;
  const thicknessMm = materialKind === 'metal' ? 1.8 : 3.5;
  const thickness = thicknessMm / 100;
  const templeLen = templeMm / 100;

  const frameColor = opts.frameColor || '#1e293b';
  const frameMat = createFramePBRMaterial(frameColor, materialKind);
  const lensMat = createLensPhysicalMaterial(isSunglasses, opts.lensColor, opts.coatingId);

  const root = new THREE.Group();
  root.name = 'eyewear_root';
  root.userData = {
    baseWidthMm: frameWidthMm,
    materialKind,
    isSunglasses,
    frameMat,
    lensMat,
  };

  let frontGroup: THREE.Group;
  let offsetX = 0;
  let offsetY = 0;
  let leftBox: LensRegionBox = cal.leftLensBox || { cx: 0.27, cy: 0.5, w: 0.34, h: 0.72 };
  let rightBox: LensRegionBox = cal.rightLensBox || { cx: 0.73, cy: 0.5, w: 0.34, h: 0.72 };

  const resolvedMaskUrl = opts.lensMaskUrl || cal.lensMaskUrl;

  const [imgRes, sideRes, maskRes] = await Promise.all([
    opts.cutoutUrl ? loadImageElement(opts.cutoutUrl).catch(() => null) : Promise.resolve(null),
    opts.sideImageUrl ? loadImageElement(opts.sideImageUrl).catch(() => null) : Promise.resolve(null),
    resolvedMaskUrl ? loadImageElement(resolvedMaskUrl).catch(() => null) : Promise.resolve(null),
  ]);

  const extractedTemple = sideRes ? extractRectifiedTempleTexture(sideRes) : null;

  if (imgRes) {
    const naturalAspect =
      imgRes.naturalWidth > 0 && imgRes.naturalHeight > 0 ? imgRes.naturalHeight / imgRes.naturalWidth : aspect;
    const resolvedH = frontWidth * naturalAspect;
    frontGroup = buildFrameMeshesFromImage(
      imgRes,
      frontWidth,
      resolvedH,
      thickness,
      wrapDeg,
      cal.bridgeCenterX ?? 0.5,
      cal.bridgeCenterY ?? 0.46,
      frameMat,
      leftBox,
      rightBox
    );
    offsetX = frontGroup.userData.offsetX || 0;
    offsetY = frontGroup.userData.offsetY || 0;

    const lensesGroup = buildLensPairGroup(
      frontWidth,
      resolvedH,
      wrapDeg,
      frameType,
      leftBox,
      rightBox,
      offsetX,
      offsetY,
      lensMat,
      maskRes
    );
    const templesGroup = extractedTemple
      ? buildTexturedTempleArmsGroup(
          extractedTemple,
          frontWidth,
          resolvedH,
          thickness,
          templeLen,
          wrapDeg,
          materialKind,
          offsetX,
          offsetY
        )
      : buildTempleArmsGroup(
          frontWidth,
          resolvedH,
          thickness,
          templeLen,
          wrapDeg,
          materialKind,
          frameMat,
          offsetX,
          offsetY
        );

    root.add(frontGroup);
    root.add(lensesGroup);
    root.add(templesGroup);
    return root;
  }

  frontGroup = buildProceduralFrontGroup(frontWidth, frontHeight, thickness, wrapDeg, frameType, frameMat);
  leftBox = frontGroup.userData.leftBox;
  rightBox = frontGroup.userData.rightBox;

  const lensesGroup = buildLensPairGroup(
    frontWidth,
    frontHeight,
    wrapDeg,
    frameType,
    leftBox,
    rightBox,
    0,
    0,
    lensMat,
    maskRes
  );
  const templesGroup = extractedTemple
    ? buildTexturedTempleArmsGroup(
        extractedTemple,
        frontWidth,
        frontHeight,
        thickness,
        templeLen,
        wrapDeg,
        materialKind,
        0,
        0
      )
    : buildTempleArmsGroup(
        frontWidth,
        frontHeight,
        thickness,
        templeLen,
        wrapDeg,
        materialKind,
        frameMat,
        0,
        0
      );

  root.add(frontGroup);
  root.add(lensesGroup);
  root.add(templesGroup);
  return root;
}

/**
 * Updates PBR material properties, width scale, and live glass lens tint in place without touching `frontTexture`.
 */
export function updateEyewear3DLive(
  root: THREE.Group,
  patch: {
    frameWidthMm?: number;
    material?: FrameMaterial;
    cat?: FrameCat;
    lensColor?: string;
    coatingId?: string;
  }
): void {
  const baseWidthMm = Number(root.userData?.baseWidthMm || 136);
  if (patch.frameWidthMm) {
    const s = Math.max(0.75, Math.min(1.25, patch.frameWidthMm / baseWidthMm));
    root.scale.set(s, s, s);
  }

  const frameMat = root.userData?.frameMat as THREE.MeshPhysicalMaterial | undefined;
  if (frameMat && patch.material) {
    if (patch.material === 'metal') {
      frameMat.metalness = 0.86;
      frameMat.roughness = 0.22;
      frameMat.clearcoat = 0.45;
    } else {
      frameMat.metalness = 0.08;
      frameMat.roughness = 0.34;
      frameMat.clearcoat = 0.65;
    }
    frameMat.needsUpdate = true;
  }

  const lensMat = root.userData?.lensMat as THREE.MeshPhysicalMaterial | undefined;
  if (lensMat && (patch.cat !== undefined || patch.lensColor !== undefined || patch.coatingId !== undefined)) {
    const isSun = patch.cat !== undefined ? patch.cat === 'sun' : Boolean(root.userData?.isSunglasses);
    const spec = resolveLensMaterialAppearance(isSun, patch.lensColor, patch.coatingId);
    lensMat.color.set(spec.color);
    lensMat.opacity = spec.opacity;
    lensMat.metalness = spec.metalness;
    lensMat.roughness = spec.roughness;
    lensMat.envMapIntensity = spec.envMapIntensity;
    lensMat.clearcoat = 1.0;
    lensMat.ior = 1.52;
    lensMat.needsUpdate = true;
  }
}

/**
 * Builds an invisible anatomical 3D Head Occluder (`colorWrite: false, depthWrite: true`)
 * that sits inside/behind the frame nose bridge so far temple arms vanish realistically
 * behind the user's ears and cheeks when turning their head sideways.
 */
export function createHeadOccluderMesh(): THREE.Mesh {
  const geo = new THREE.SphereGeometry(1, 28, 22);
  // Proportioned to average adult cranium at 1 unit = 100mm (head width ~142mm -> half-width 0.71)
  geo.scale(0.68, 0.96, 0.84);
  geo.translate(0, -0.06, -0.94);

  const mat = new THREE.MeshBasicMaterial({
    colorWrite: false,
    depthWrite: true,
    side: THREE.FrontSide,
  });

  const mesh = new THREE.Mesh(geo, mat);
  mesh.name = 'ar_head_occluder';
  mesh.renderOrder = 0;
  return mesh;
}

export function disposeThreeObject(obj: THREE.Object3D): void {
  obj.traverse((child) => {
    const mesh = child as THREE.Mesh;
    if (mesh.geometry) {
      mesh.geometry.dispose();
    }
    if (mesh.material) {
      const mats = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
      for (const m of mats) {
        const std = m as THREE.MeshStandardMaterial;
        if (std.map) std.map.dispose();
        if (std.alphaMap) std.alphaMap.dispose();
        m.dispose();
      }
    }
  });
}

// Single shared offscreen renderer for crisp 300+ Bulk Review Grid 3D thumbnails
let sharedThumbCtx: {
  renderer: THREE.WebGLRenderer;
  scene: THREE.Scene;
  camera: THREE.PerspectiveCamera;
  pmrem: THREE.PMREMGenerator;
  envRT: THREE.WebGLRenderTarget;
} | null = null;

function getSharedThumbContext() {
  if (sharedThumbCtx) return sharedThumbCtx;
  const renderer = new THREE.WebGLRenderer({
    alpha: true,
    antialias: true,
    preserveDrawingBuffer: true,
    powerPreference: 'default',
  });
  renderer.setSize(300, 210, false);
  renderer.setPixelRatio(1);
  renderer.outputColorSpace = THREE.SRGBColorSpace;
  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  renderer.toneMappingExposure = 1.08;

  const scene = new THREE.Scene();
  const pmrem = new THREE.PMREMGenerator(renderer);
  const envRT = pmrem.fromScene(new RoomEnvironment(), 0.04);
  scene.environment = envRT.texture;

  const hemi = new THREE.HemisphereLight(0xf0f6ff, 0x1e293b, 0.75);
  scene.add(hemi);

  const key = new THREE.DirectionalLight(0xfff4e2, 1.35);
  key.position.set(1.6, 2.2, 2.8);
  scene.add(key);

  const rim = new THREE.DirectionalLight(0x93c5fd, 0.45);
  rim.position.set(-2.0, 0.8, -1.5);
  scene.add(rim);

  const camera = new THREE.PerspectiveCamera(32, 300 / 210, 0.1, 20);
  camera.position.set(0.0, 0.18, 2.95);
  camera.lookAt(0, 0, -0.35);

  sharedThumbCtx = { renderer, scene, camera, pmrem, envRT };
  return sharedThumbCtx;
}

/**
 * Renders a crisp 3/4 angled 3D studio preview DataURL using a single shared offscreen WebGL context.
 * Prevents WebGL context exhaustion across 300+ Bulk Review Grid cards.
 */
export async function renderEyewear3DThumbnail(opts: Eyewear3DBuildOptions): Promise<string> {
  const ctx = getSharedThumbContext();
  const group = await buildEyewear3DGroup(opts);
  // Subtle 3/4 studio hero angle showing both front frame, transparent lenses, & 90° 3D temple arms
  group.rotation.set(0.12, -0.44, 0.02);
  group.position.set(0.08, 0.02, 0.18);
  ctx.scene.add(group);
  ctx.renderer.render(ctx.scene, ctx.camera);
  const dataUrl = ctx.renderer.domElement.toDataURL('image/webp', 0.88);
  ctx.scene.remove(group);
  disposeThreeObject(group);
  return dataUrl;
}
