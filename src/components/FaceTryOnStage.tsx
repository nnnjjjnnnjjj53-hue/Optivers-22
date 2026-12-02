import React, { forwardRef, useCallback, useEffect, useImperativeHandle, useMemo, useRef, useState } from 'react';
import * as THREE from 'three';
import { RoomEnvironment } from 'three/examples/jsm/environments/RoomEnvironment.js';
import { FaceShape, FrameSize, Product, ProductImage } from '../types';
import { useDeviceCapabilities } from '../utils/deviceCapabilities';
import {
  FaceLightingEstimate,
  analyzeFaceLighting,
  selectGlassesAngleLayers,
} from '../ai';
import {
  EMASmoother,
  FRAME_SIZE_SCALE,
  FaceTrackingFrame,
  FaceTrackingSmoother,
  Metric3DPlacement,
  PlacementGeometry,
  computeCalibratedPlacement,
  computeMetric3DPlacement,
  extractTrackingFromLandmarks,
  getFaceLandmarker,
} from '../utils/faceTracker';
import { Eyewear3DARHandle, Eyewear3DARStage } from './Eyewear3DARStage';
import { CustomerPhotoTryOn } from './CustomerPhotoTryOn';
import { VideoTryOnCanvas, VideoTryOnHandle } from './VideoTryOnCanvas';
import { Glasses, MiniGlasses, getCoatingStyle } from './GlassesGraphics';
import { I } from './Icons';
import { resolveStoreFrontUrl, resolveTryOnFrontUrl } from '../utils/bulkFrameProcessor';
import { resolveProductOpticalDimensions } from '../utils/opticalDimensions';
import { recordStoreFriendShare } from '../utils/storeAnalytics';
import {
  buildEyewear3DGroup,
  createHeadOccluderMesh,
  detectSoftwareWebGL,
  disposeThreeObject,
  updateEyewear3DLive,
} from '../utils/eyewear3DBuilder';
import {
  BRIDGE_OFFSET_DOWN_MM,
  PANTOSCOPIC_TILT_DEG,
  TEMPLE_TIP_BEND_DEG,
  TRYON_FLAGS,
  resolveTryOnHardwareProfile,
} from '../config/tryonFlags';

const LENS_COLOR_SWATCHES: Array<{ id: string; label: string; color: string; bg: string }> = [
  { id: 'clear', label: 'شفاف', color: 'clear', bg: 'linear-gradient(135deg,#f8fafc,#cbd5e1)' },
  { id: 'brown', label: 'بني', color: '#6b3a19', bg: '#6b3a19' },
  { id: 'green', label: 'أخضر', color: '#175436', bg: '#175436' },
  { id: 'blue', label: 'أزرق', color: '#1e449c', bg: '#1e449c' },
  {
    id: 'reflective',
    label: 'عاكس',
    color: '#9fb0c4',
    bg: 'linear-gradient(135deg,#64748b,#f1f5f9,#475569)',
  },
  { id: 'amber', label: 'كهرماني', color: '#b45309', bg: '#b45309' },
];

function createSoftShadowCanvasTexture(): THREE.CanvasTexture {
  const c = document.createElement('canvas');
  c.width = 128;
  c.height = 64;
  const ctx = c.getContext('2d');
  if (ctx) {
    const g = ctx.createRadialGradient(64, 32, 4, 64, 32, 58);
    g.addColorStop(0, 'rgba(0,0,0,0.42)');
    g.addColorStop(0.55, 'rgba(0,0,0,0.16)');
    g.addColorStop(1, 'rgba(0,0,0,0)');
    ctx.fillStyle = g;
    ctx.fillRect(0, 0, 128, 64);
  }
  const tex = new THREE.CanvasTexture(c);
  tex.needsUpdate = true;
  return tex;
}

interface UShapeEyewear3DStageProps {
  product: Product;
  frontImageUrl?: string;
  sideImageUrl?: string;
  lensMaskUrl?: string;
  frameColor: string;
  lensColor: string;
  frameSize: FrameSize;
  coatingId?: string;
  stageW: number;
  stageH: number;
  videoRef?: React.RefObject<HTMLVideoElement | null>;
  active?: boolean;
  onLandmarksFrame?: (pts: { x: number; y: number; z: number }[] | null) => void;
  placement?: Metric3DPlacement;
  lightingBiasX?: number;
  lightingExposure?: number;
  onWebGLFailed?: () => void;
}

const UShapeEyewear3DStage = forwardRef<Eyewear3DARHandle, UShapeEyewear3DStageProps>(
  function UShapeEyewear3DStage(
    {
      product,
      frontImageUrl,
      sideImageUrl,
      lensMaskUrl,
      frameColor,
      lensColor,
      frameSize,
      coatingId = 'ar',
      stageW,
      stageH,
      videoRef,
      active = true,
      onLandmarksFrame,
      placement,
      lightingBiasX = 0,
      lightingExposure = 1.05,
      onWebGLFailed,
    },
    ref
  ) {
    const containerRef = useRef<HTMLDivElement | null>(null);
    const threeRef = useRef<{
      renderer: THREE.WebGLRenderer;
      scene: THREE.Scene;
      camera: THREE.PerspectiveCamera;
      pmrem: THREE.PMREMGenerator;
      envRT: THREE.WebGLRenderTarget;
      anchorGroup: THREE.Group;
      eyewearGroup: THREE.Group | null;
      headOccluder: THREE.Mesh;
      noseOccluder: THREE.Mesh;
      leftEarOccluder: THREE.Mesh;
      rightEarOccluder: THREE.Mesh;
      softShadowMesh: THREE.Mesh;
      keyLight: THREE.DirectionalLight;
      isSoftwareGl: boolean;
      hwProfile: ReturnType<typeof resolveTryOnHardwareProfile>;
      degraded: { reflection: boolean; shadows: boolean; ear: boolean; nose: boolean };
    } | null>(null);

    const buildTokenRef = useRef(0);
    const smootherRef = useRef(new FaceTrackingSmoother());
    const emaRef = useRef(new EMASmoother(0.38, 0.32));
    const latestPropsRef = useRef({
      product,
      frameSize,
      stageW: Math.max(1, stageW),
      stageH: Math.max(1, stageH),
      active,
      onLandmarksFrame,
      placement,
      lightingBiasX,
      lightingExposure,
      onWebGLFailed,
    });
    latestPropsRef.current = {
      product,
      frameSize,
      stageW: Math.max(1, stageW),
      stageH: Math.max(1, stageH),
      active,
      onLandmarksFrame,
      placement,
      lightingBiasX,
      lightingExposure,
      onWebGLFailed,
    };

    const opticalSpec = resolveProductOpticalDimensions(product);
    const cal = product.modelCalibration || {};
    const frameWidthMm =
      product.totalFrameWidthMm ?? cal.totalFrameWidthMm ?? cal.frameWidthMm ?? opticalSpec.totalFrameWidthMm;
    const fitScale = cal.fitScale ?? 1.0;
    const eyeLineOffset = cal.eyeLineOffset ?? 0.04;
    const resolvedAspect = cal.aspectRatio || product.aspectRatio || 0.41;

    const applyPoseAndRender = useCallback(
      (
        pose: {
          cx: number;
          cy: number;
          glassesWidth: number;
          cheekSpanPx: number;
          yawDeg: number;
          pitchDeg: number;
          rollDeg: number;
          pxPerMm: number;
          noseOffsetPx?: { dx: number; dy: number };
          earOffsetY?: { left: number; right: number };
        },
        useEma: boolean
      ) => {
        const t = threeRef.current;
        if (!t || !t.eyewearGroup) return;

        const w = Math.max(1, latestPropsRef.current.stageW);
        const h = Math.max(1, latestPropsRef.current.stageH);
        const sm = useEma
          ? emaRef.current.update({
              cx: pose.cx,
              cy: pose.cy,
              pxPerMm: pose.pxPerMm,
              glassesWidth: pose.glassesWidth,
              cheekSpanPx: pose.cheekSpanPx,
              yaw: pose.yawDeg,
              pitch: pose.pitchDeg,
              roll: pose.rollDeg,
            })
          : {
              cx: pose.cx,
              cy: pose.cy,
              pxPerMm: pose.pxPerMm,
              glassesWidth: pose.glassesWidth,
              cheekSpanPx: pose.cheekSpanPx,
              yaw: pose.yawDeg,
              pitch: pose.pitchDeg,
              roll: pose.rollDeg,
            };

        const fovRad = (t.camera.fov * Math.PI) / 180;
        const modelWidthUnits = frameWidthMm / 100;
        const safeGlassesW = Math.max(24, sm.glassesWidth);
        const worldPerPx = modelWidthUnits / safeGlassesW;
        const worldStageH = Math.max(0.4, h * worldPerPx);
        const camDist = Math.max(1.2, worldStageH / (2 * Math.tan(fovRad * 0.5)));

        t.camera.aspect = Math.max(0.2, w / h);
        t.camera.position.set(0, 0, camDist);
        t.camera.updateProjectionMatrix();

        const worldX = (sm.cx - w * 0.5) * worldPerPx;
        const worldY = -(sm.cy - h * 0.5) * worldPerPx;
        t.anchorGroup.position.set(worldX, worldY, 0);

        const pantoRad =
          t.hwProfile.initialNasalPantoscopicEnabled && !t.degraded.nose
            ? (PANTOSCOPIC_TILT_DEG * Math.PI) / 180
            : 0;
        t.anchorGroup.rotation.order = 'YXZ';
        t.anchorGroup.rotation.set(
          (sm.pitch * 0.72 * Math.PI) / 180 + pantoRad,
          (sm.yaw * 0.94 * Math.PI) / 180,
          (-sm.roll * Math.PI) / 180
        );
        t.anchorGroup.visible = true;

        // Anatomical head sphere occluder
        t.headOccluder.visible = true;
        const occScaleX = Math.max(0.74, Math.min(1.36, (sm.cheekSpanPx * worldPerPx) / 1.38));
        t.headOccluder.scale.set(occScaleX, 1, occScaleX);

        // Nose bridge occluder following MediaPipe nose landmarks [6, 197, 195, 5, 4]
        const noseEnabled = t.hwProfile.initialNoseOcclusionEnabled && !t.degraded.nose;
        t.noseOccluder.visible = noseEnabled;
        if (noseEnabled) {
          const ndx = pose.noseOffsetPx
            ? Math.max(-0.14, Math.min(0.14, pose.noseOffsetPx.dx * worldPerPx))
            : 0;
          const ndy = pose.noseOffsetPx
            ? Math.max(-0.22, Math.min(0.08, -pose.noseOffsetPx.dy * worldPerPx))
            : -0.09;
          t.noseOccluder.position.set(ndx, ndy, -0.115);
        }

        // Ear pinna occluders so curved temple rear tips tuck cleanly behind ears
        const earEnabled = t.hwProfile.initialEarFeatherOcclusionEnabled && !t.degraded.ear;
        t.leftEarOccluder.visible = earEnabled;
        t.rightEarOccluder.visible = earEnabled;
        if (earEnabled) {
          const templeLenUnits = opticalSpec.templeLengthMm / 100;
          const earOffsetX = modelWidthUnits * 0.5 + 0.045;
          const earZ = -templeLenUnits * 0.88;
          const leftY = pose.earOffsetY
            ? Math.max(-0.18, Math.min(0.16, -pose.earOffsetY.left * worldPerPx))
            : 0.02;
          const rightY = pose.earOffsetY
            ? Math.max(-0.18, Math.min(0.16, -pose.earOffsetY.right * worldPerPx))
            : 0.02;
          t.leftEarOccluder.position.set(-earOffsetX, leftY, earZ);
          t.rightEarOccluder.position.set(earOffsetX, rightY, earZ);
        }

        // Soft nasal contact shadow
        t.softShadowMesh.visible = t.hwProfile.initialSoftShadowsEnabled && !t.degraded.shadows;
        t.keyLight.position.x = 1.4 + latestPropsRef.current.lightingBiasX * 2.2;
        t.renderer.toneMappingExposure = Math.max(
          0.82,
          Math.min(1.42, latestPropsRef.current.lightingExposure)
        );
        t.scene.environment =
          t.hwProfile.initialReflectionEnabled && !t.degraded.reflection ? t.envRT.texture : null;

        t.renderer.render(t.scene, t.camera);
      },
      [frameWidthMm, opticalSpec.templeLengthMm]
    );

    useImperativeHandle(ref, () => ({
      renderAndCapture: () => {
        const t = threeRef.current;
        if (!t) return null;
        t.renderer.render(t.scene, t.camera);
        return t.renderer.domElement;
      },
    }));

    // Initialize WebGLRenderer, RoomEnvironment, and anatomical occluders once
    useEffect(() => {
      const container = containerRef.current;
      if (!container) return;

      let renderer: THREE.WebGLRenderer;
      try {
        renderer = new THREE.WebGLRenderer({
          alpha: true,
          antialias: true,
          preserveDrawingBuffer: true,
          powerPreference: 'high-performance',
        });
      } catch {
        latestPropsRef.current.onWebGLFailed?.();
        return;
      }

      const gl = renderer.getContext();
      if (!gl) {
        renderer.dispose();
        latestPropsRef.current.onWebGLFailed?.();
        return;
      }

      const isSoftwareGl = detectSoftwareWebGL(gl);
      const hwProfile = resolveTryOnHardwareProfile(isSoftwareGl);
      const maxDpr = isSoftwareGl ? 1 : Math.min(window.devicePixelRatio || 1, 2);
      renderer.setPixelRatio(maxDpr);
      renderer.setSize(latestPropsRef.current.stageW, latestPropsRef.current.stageH, false);
      renderer.outputColorSpace = THREE.SRGBColorSpace;
      renderer.toneMapping = THREE.ACESFilmicToneMapping;
      renderer.toneMappingExposure = 1.06;
      renderer.domElement.style.width = '100%';
      renderer.domElement.style.height = '100%';
      renderer.domElement.style.display = 'block';
      renderer.domElement.style.pointerEvents = 'none';

      container.innerHTML = '';
      container.appendChild(renderer.domElement);

      const scene = new THREE.Scene();
      const pmrem = new THREE.PMREMGenerator(renderer);
      const envRT = pmrem.fromScene(new RoomEnvironment(), 0.04);
      scene.environment = hwProfile.initialReflectionEnabled ? envRT.texture : null;

      scene.add(new THREE.HemisphereLight(0xf0f7ff, 0x1e293b, 0.78));
      const keyLight = new THREE.DirectionalLight(0xfff6eb, 1.32);
      keyLight.position.set(1.4, 2.0, 2.8);
      scene.add(keyLight);

      const camera = new THREE.PerspectiveCamera(
        34,
        Math.max(0.2, latestPropsRef.current.stageW / latestPropsRef.current.stageH),
        0.1,
        40
      );

      const anchorGroup = new THREE.Group();
      anchorGroup.visible = false;
      scene.add(anchorGroup);

      const headOccluder = createHeadOccluderMesh();
      anchorGroup.add(headOccluder);

      const noseGeo = new THREE.SphereGeometry(1, 18, 14);
      noseGeo.scale(0.095, 0.24, 0.115);
      const occMat = new THREE.MeshBasicMaterial({
        colorWrite: false,
        depthWrite: true,
        side: THREE.FrontSide,
      });
      const noseOccluder = new THREE.Mesh(noseGeo, occMat);
      noseOccluder.name = 'ar_nose_occluder';
      noseOccluder.renderOrder = 0;
      noseOccluder.position.set(0, -0.09, -0.115);
      noseOccluder.visible = hwProfile.initialNoseOcclusionEnabled;
      anchorGroup.add(noseOccluder);

      const earGeo = new THREE.SphereGeometry(1, 14, 12);
      earGeo.scale(0.065, 0.23, 0.19);
      const leftEarOccluder = new THREE.Mesh(earGeo, occMat.clone());
      leftEarOccluder.name = 'ar_ear_left_occluder';
      leftEarOccluder.renderOrder = 0;
      leftEarOccluder.visible = hwProfile.initialEarFeatherOcclusionEnabled;
      anchorGroup.add(leftEarOccluder);

      const rightEarOccluder = new THREE.Mesh(earGeo.clone(), occMat.clone());
      rightEarOccluder.name = 'ar_ear_right_occluder';
      rightEarOccluder.renderOrder = 0;
      rightEarOccluder.visible = hwProfile.initialEarFeatherOcclusionEnabled;
      anchorGroup.add(rightEarOccluder);

      const softShadowTex = createSoftShadowCanvasTexture();
      const softShadowMesh = new THREE.Mesh(
        new THREE.PlaneGeometry(0.46, 0.22),
        new THREE.MeshBasicMaterial({
          map: softShadowTex,
          transparent: true,
          depthWrite: false,
          opacity: 0.55,
          side: THREE.DoubleSide,
        })
      );
      softShadowMesh.position.set(0, -0.08, -0.025);
      softShadowMesh.renderOrder = 1;
      softShadowMesh.visible = hwProfile.initialSoftShadowsEnabled;
      anchorGroup.add(softShadowMesh);

      threeRef.current = {
        renderer,
        scene,
        camera,
        pmrem,
        envRT,
        anchorGroup,
        eyewearGroup: null,
        headOccluder,
        noseOccluder,
        leftEarOccluder,
        rightEarOccluder,
        softShadowMesh,
        keyLight,
        isSoftwareGl,
        hwProfile,
        degraded: { reflection: false, shadows: false, ear: false, nose: false },
      };

      return () => {
        const t = threeRef.current;
        if (t) {
          if (t.eyewearGroup) {
            t.anchorGroup.remove(t.eyewearGroup);
            disposeThreeObject(t.eyewearGroup);
          }
          disposeThreeObject(t.headOccluder);
          disposeThreeObject(t.noseOccluder);
          disposeThreeObject(t.leftEarOccluder);
          disposeThreeObject(t.rightEarOccluder);
          disposeThreeObject(t.softShadowMesh);
          t.envRT.dispose();
          t.pmrem.dispose();
          t.renderer.dispose();
        }
        threeRef.current = null;
        container.innerHTML = '';
      };
    }, []);

    // Resize renderer when container bounds change
    useEffect(() => {
      const t = threeRef.current;
      if (!t) return;
      const w = Math.max(1, Math.round(stageW));
      const h = Math.max(1, Math.round(stageH));
      const maxDpr = t.isSoftwareGl ? 1 : Math.min(window.devicePixelRatio || 1, 2);
      t.renderer.setPixelRatio(maxDpr);
      t.renderer.setSize(w, h, false);
      if (latestPropsRef.current.placement) {
        const pl = latestPropsRef.current.placement;
        applyPoseAndRender(
          {
            cx: pl.cx,
            cy: pl.cy,
            glassesWidth: pl.glassesWidth,
            cheekSpanPx: pl.cheekSpanPx || pl.glassesWidth * 0.96,
            yawDeg: pl.yawDeg,
            pitchDeg: pl.pitchDeg,
            rollDeg: pl.rollDeg,
            pxPerMm: pl.pxPerMm || pl.glassesWidth / frameWidthMm,
          },
          false
        );
      }
    }, [stageW, stageH, applyPoseAndRender, frameWidthMm]);

    // Build U-shape composite eyewear group whenever frame/side/cutout changes
    useEffect(() => {
      const t = threeRef.current;
      if (!t) return;
      const token = ++buildTokenRef.current;
      emaRef.current.reset();

      let cancelled = false;
      buildEyewear3DGroup({
        cutoutUrl: frontImageUrl,
        sideImageUrl,
        lensMaskUrl,
        frameWidthMm,
        opticalDimensions: `${opticalSpec.lensWidthMm}-${opticalSpec.bridgeWidthMm}-${opticalSpec.templeLengthMm}`,
        material: cal.material || (product.frameType === 'metal' ? 'metal' : 'tr_plastic'),
        cat: product.cat,
        type: product.type,
        frameColor,
        lensColor,
        coatingId,
        aspectRatio: resolvedAspect,
        calibration: product.modelCalibration,
      })
        .then((group) => {
          if (cancelled || token !== buildTokenRef.current || !threeRef.current) {
            disposeThreeObject(group);
            return;
          }
          if (t.eyewearGroup) {
            t.anchorGroup.remove(t.eyewearGroup);
            disposeThreeObject(t.eyewearGroup);
          }
          t.eyewearGroup = group;
          t.anchorGroup.add(group);

          if (latestPropsRef.current.placement) {
            const pl = latestPropsRef.current.placement;
            applyPoseAndRender(
              {
                cx: pl.cx,
                cy: pl.cy,
                glassesWidth: pl.glassesWidth,
                cheekSpanPx: pl.cheekSpanPx || pl.glassesWidth * 0.96,
                yawDeg: pl.yawDeg,
                pitchDeg: pl.pitchDeg,
                rollDeg: pl.rollDeg,
                pxPerMm: pl.pxPerMm || pl.glassesWidth / frameWidthMm,
              },
              false
            );
          }
        })
        .catch(() => {
          if (!cancelled && token === buildTokenRef.current) {
            latestPropsRef.current.onWebGLFailed?.();
          }
        });

      return () => {
        cancelled = true;
      };
      // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [
      product.id,
      frontImageUrl,
      sideImageUrl,
      lensMaskUrl,
      frameWidthMm,
      frameColor,
      product.cat,
      product.type,
      resolvedAspect,
    ]);

    // Live instant lens tint update (zero rebuild of front or temple textures)
    useEffect(() => {
      const t = threeRef.current;
      if (!t?.eyewearGroup) return;
      updateEyewear3DLive(t.eyewearGroup, {
        lensColor,
        coatingId,
        cat: product.cat,
        frameWidthMm,
      });
      if (latestPropsRef.current.placement) {
        t.renderer.render(t.scene, t.camera);
      }
    }, [lensColor, coatingId, product.cat, frameWidthMm]);

    // Photo mode: render whenever placement or lighting changes
    useEffect(() => {
      if (videoRef || !placement) return;
      applyPoseAndRender(
        {
          cx: placement.cx,
          cy: placement.cy,
          glassesWidth: placement.glassesWidth,
          cheekSpanPx: placement.cheekSpanPx || placement.glassesWidth * 0.96,
          yawDeg: placement.yawDeg,
          pitchDeg: placement.pitchDeg,
          rollDeg: placement.rollDeg,
          pxPerMm: placement.pxPerMm || placement.glassesWidth / frameWidthMm,
        },
        false
      );
    }, [videoRef, placement, lightingBiasX, lightingExposure, applyPoseAndRender, frameWidthMm]);

    // Live Camera mode: MediaPipe tracking + FPS degradation + U-shape 3D render loop
    useEffect(() => {
      if (!videoRef) return;
      let cancelled = false;
      let rafId = 0;
      let lastVideoTime = -1;
      let landmarker: Awaited<ReturnType<typeof getFaceLandmarker>> | null = null;
      let fpsFrames = 0;
      let fpsWindowStart = performance.now();
      let lowFpsStreak = 0;

      getFaceLandmarker()
        .then((lm) => {
          if (!cancelled) landmarker = lm;
        })
        .catch(() => {});

      const tick = () => {
        if (cancelled) return;
        rafId = requestAnimationFrame(tick);

        const t = threeRef.current;
        const video = videoRef.current;
        const lp = latestPropsRef.current;
        if (!t || !lp.active || !video || video.readyState < 2 || video.videoWidth <= 0 || video.videoHeight <= 0) {
          return;
        }
        if (!t.eyewearGroup) return;

        const curTime = video.currentTime;
        if (!landmarker || curTime === lastVideoTime) return;
        lastVideoTime = curTime;

        const now = performance.now();
        fpsFrames++;
        if (now - fpsWindowStart >= 1000) {
          const fps = (fpsFrames * 1000) / Math.max(1, now - fpsWindowStart);
          fpsFrames = 0;
          fpsWindowStart = now;
          if (fps < 20) {
            lowFpsStreak++;
            if (lowFpsStreak >= 2) {
              lowFpsStreak = 0;
              if (!t.degraded.reflection && t.hwProfile.initialReflectionEnabled) t.degraded.reflection = true;
              else if (!t.degraded.shadows && t.hwProfile.initialSoftShadowsEnabled) t.degraded.shadows = true;
              else if (!t.degraded.ear && t.hwProfile.initialEarFeatherOcclusionEnabled) t.degraded.ear = true;
              else if (!t.degraded.nose && t.hwProfile.initialNoseOcclusionEnabled) t.degraded.nose = true;
            }
          } else {
            lowFpsStreak = 0;
          }
        }

        try {
          const res = landmarker.detectForVideo(video, now);
          const faces = res.faceLandmarks;
          if (faces && faces.length > 0 && faces[0].length > 362) {
            const pts = faces[0];
            lp.onLandmarksFrame?.(pts);

            const mat = res.facialTransformationMatrixes?.[0]?.data;
            const raw = extractTrackingFromLandmarks(pts, mat ? Array.from(mat) : undefined);
            const smoothed = smootherRef.current.smooth(raw, now);

            const w = lp.stageW;
            const h = lp.stageH;
            const vw = video.videoWidth;
            const vh = video.videoHeight;
            const scaleCover = Math.max(w / vw, h / vh);
            const drawW = vw * scaleCover;
            const drawH = vh * scaleCover;
            const ox = (w - drawW) * 0.5;
            const oy = (h - drawH) * 0.5;
            const mapFn = (nx: number, ny: number) => ({
              x: w - (ox + nx * drawW),
              y: oy + ny * drawH,
            });

            const p = computeMetric3DPlacement(
              smoothed,
              mapFn,
              frameWidthMm,
              lp.frameSize,
              resolvedAspect
            );
            const scaledW = p.glassesWidth * fitScale;
            const scaledH = scaledW * resolvedAspect;
            let alignedCx = p.cx;
            let alignedCy = p.cy + scaledH * eyeLineOffset;
            let alignedRollDeg = p.rollDeg;

            if (t.hwProfile.initialNasalPantoscopicEnabled) {
              alignedCx = p.bridgePx.x;
              alignedCy = p.bridgePx.y + BRIDGE_OFFSET_DOWN_MM * p.pxPerMm + scaledH * eyeLineOffset;
            }
            if (t.hwProfile.initialRollOneEuroEnabled && p.leftEar && p.rightEar) {
              const earLen = Math.hypot(p.rightEar.x - p.leftEar.x, p.rightEar.y - p.leftEar.y);
              if (earLen > p.eyeDistPx * 0.85) {
                const earRollDeg =
                  Math.atan2(p.rightEar.y - p.leftEar.y, p.rightEar.x - p.leftEar.x) * (180 / Math.PI);
                let delta = earRollDeg - p.rollDeg;
                if (delta > 180) delta -= 360;
                if (delta < -180) delta += 360;
                alignedRollDeg = p.rollDeg + delta * 0.38;
              }
            }

            // Nose landmarks [6, 197, 195, 5, 4] for nose occlusion alignment
            let nSumX = 0;
            let nSumY = 0;
            let nCnt = 0;
            for (const idx of [6, 197, 195, 5, 4]) {
              if (pts[idx]) {
                const mp = mapFn(pts[idx].x, pts[idx].y);
                nSumX += mp.x;
                nSumY += mp.y;
                nCnt++;
              }
            }
            const noseOffsetPx =
              nCnt > 0 ? { dx: nSumX / nCnt - alignedCx, dy: nSumY / nCnt - alignedCy } : undefined;
            const earOffsetY =
              p.leftEar && p.rightEar
                ? { left: p.leftEar.y - alignedCy, right: p.rightEar.y - alignedCy }
                : undefined;

            applyPoseAndRender(
              {
                cx: alignedCx,
                cy: alignedCy,
                glassesWidth: scaledW,
                cheekSpanPx: p.cheekSpanPx,
                yawDeg: p.yawDeg,
                pitchDeg: p.pitchDeg,
                rollDeg: alignedRollDeg,
                pxPerMm: p.pxPerMm,
                noseOffsetPx,
                earOffsetY,
              },
              true
            );
          } else {
            lp.onLandmarksFrame?.(null);
            t.anchorGroup.visible = false;
            t.renderer.render(t.scene, t.camera);
          }
        } catch {
          // Ignore transient MediaPipe frame errors
        }
      };

      rafId = requestAnimationFrame(tick);
      return () => {
        cancelled = true;
        cancelAnimationFrame(rafId);
        smootherRef.current.reset();
        emaRef.current.reset();
      };
    }, [videoRef, applyPoseAndRender, frameWidthMm, resolvedAspect, fitScale, eyeLineOffset]);

    return <div ref={containerRef} className="absolute inset-0 w-full h-full pointer-events-none z-10" />;
  }
);

export type TryOnMode = 'camera' | 'photo';

interface FaceTryOnStageProps {
  product: Product;
  products?: Product[];
  onSelectProduct?: (productId: string) => void;
  onOrderProduct?: (productId: string) => void;
  onRxAttached?: (rxDataUrl: string | null) => void;
  initialRxUrl?: string | null;
  compareProduct?: Product;
  splitMode?: boolean;
  frameColor: string;
  lensColor: string;
  frameSize?: FrameSize;
  coatingId?: string;
  faceShape: FaceShape;
  onFaceShapeDetected: (shape: FaceShape) => void;
  onPdDetected?: (pdMm: number) => void;
  camOn: boolean;
  onStartCam: () => void;
  onModeChange?: (mode: TryOnMode) => void;
  yawManual?: number;
  onYawManualChange?: (y: number) => void;
  showLauncherWhenIdle?: boolean;
  storeName?: string;
  storeSlug?: string;
}

interface PhotoManualTransform {
  dx: number;
  dy: number;
  scale: number;
  rotDeg: number;
}

function getContainRect(boxW: number, boxH: number, imgW: number, imgH: number) {
  const bw = Math.max(1, boxW);
  const bh = Math.max(1, boxH);
  const iw = Math.max(1, imgW);
  const ih = Math.max(1, imgH);
  const scale = Math.min(bw / iw, bh / ih);
  const rw = iw * scale;
  const rh = ih * scale;
  return {
    x: (bw - rw) / 2,
    y: (bh - rh) / 2,
    w: rw,
    h: rh,
  };
}

function mapContainPoint(
  normX: number,
  normY: number,
  imgW: number,
  imgH: number,
  boxW: number,
  boxH: number
) {
  const rect = getContainRect(boxW, boxH, imgW, imgH);
  return {
    x: normX * rect.w + rect.x,
    y: normY * rect.h + rect.y,
  };
}

function Glasses25DOverlay({
  product,
  frontImage,
  sideImage,
  placement,
  frameColor,
  lensColor,
  coatingId,
  stageW,
  stageH,
  slotId,
  svgRef,
  manualTransform,
  lighting,
  isWeakDevice = false,
}: {
  product: Product;
  frontImage?: ProductImage;
  sideImage?: ProductImage;
  placement: PlacementGeometry;
  frameColor: string;
  lensColor: string;
  coatingId?: string;
  stageW: number;
  stageH: number;
  slotId: string;
  svgRef?: React.RefObject<SVGSVGElement | null>;
  manualTransform?: PhotoManualTransform;
  lighting?: FaceLightingEstimate;
  isWeakDevice?: boolean;
}) {
  const dx = manualTransform?.dx || 0;
  const dy = manualTransform?.dy || 0;
  const scale = manualTransform?.scale || 1;
  const extraRot = manualTransform?.rotDeg || 0;

  const cx = placement.cx + dx;
  const cy = placement.cy + dy;
  const gw = placement.glassesWidth * scale;
  const gh = placement.glassesHeight * scale;
  const rollDeg = placement.rollDeg + extraRot;
  const yaw = placement.screenYawDeg;
  const pitch = placement.pitchDeg;

  const coat = getCoatingStyle(coatingId, yaw);
  const glintPercent = Math.max(12, Math.min(88, 50 + yaw * 0.85));

  const yawRad = (yaw * Math.PI) / 180;
  const cosYaw = Math.max(0.55, Math.cos(yawRad));
  const rollRad = (rollDeg * Math.PI) / 180;
  const rotC = Math.cos(rollRad);
  const rotS = Math.sin(rollRad);

  const halfProjectedW = (gw * cosYaw) / 2;
  const hingeYOffset = -gh * 0.14;
  const hingeLeft = {
    x: cx + -halfProjectedW * 0.92 * rotC - hingeYOffset * rotS,
    y: cy + -halfProjectedW * 0.92 * rotS + hingeYOffset * rotC,
  };
  const hingeRight = {
    x: cx + halfProjectedW * 0.92 * rotC - hingeYOffset * rotS,
    y: cy + halfProjectedW * 0.92 * rotS + hingeYOffset * rotC,
  };

  // Strict Single-Visible-Side Occlusion Rule:
  // Keep temples hidden when looking straight (|yaw| < 12°) and reveal smoothly when turning head.
  const showLeftArm = yaw >= 12;
  const showRightArm = yaw <= -12;
  const armOpacity = Math.min(0.96, Math.max(0.25, (Math.abs(yaw) - 10) / 14));

  const maskId = `head-occ-${slotId}`;
  const armColor = frameColor && frameColor !== 'transparent' ? frameColor : product.frame || '#C9A24B';
  const armThickness =
    product.type === 'rimless'
      ? Math.max(1.8, placement.eyeDistPx * scale * 0.025)
      : product.type === 'wayfarer'
      ? Math.max(3.4, placement.eyeDistPx * scale * 0.05)
      : Math.max(2.3, placement.eyeDistPx * scale * 0.035);

  const renderVisibleSideArm = (
    hinge: { x: number; y: number },
    ear: { x: number; y: number } | undefined,
    side: 'left' | 'right',
    visible: boolean
  ) => {
    if (!ear || !visible) return null;

    if (sideImage) {
      const vecX = ear.x - hinge.x;
      const vecY = ear.y - hinge.y;
      const armLen = Math.max(18, Math.hypot(vecX, vecY) * 1.06);
      const armH = Math.max(14, gh * 0.46);
      const anchorY = armH * 0.34;

      if (side === 'right') {
        const deg = (Math.atan2(vecY, vecX) * 180) / Math.PI;
        return (
          <g
            key={side}
            mask={placement.occluderPolygon ? `url(#${maskId})` : undefined}
            opacity={armOpacity}
          >
            <g transform={`translate(${hinge.x.toFixed(1)}, ${hinge.y.toFixed(1)}) rotate(${deg.toFixed(2)})`}>
              <image
                href={sideImage.imageUrl}
                x={-armLen * 0.04}
                y={-anchorY}
                width={armLen}
                height={armH}
                preserveAspectRatio="none"
                style={{ filter: 'drop-shadow(0 3px 4px rgba(0,0,0,0.34))' }}
              />
            </g>
          </g>
        );
      }

      // Left arm: mirror horizontally so hinge aligns on the right edge (0,0) pointing leftward toward ear
      const degLeft = (Math.atan2(-vecY, -vecX) * 180) / Math.PI;
      return (
        <g
          key={side}
          mask={placement.occluderPolygon ? `url(#${maskId})` : undefined}
          opacity={armOpacity}
        >
          <g
            transform={`translate(${hinge.x.toFixed(1)}, ${hinge.y.toFixed(1)}) rotate(${degLeft.toFixed(2)}) scale(-1, 1)`}
          >
            <image
              href={sideImage.imageUrl}
              x={-armLen * 0.04}
              y={-anchorY}
              width={armLen}
              height={armH}
              preserveAspectRatio="none"
              style={{ filter: 'drop-shadow(0 3px 4px rgba(0,0,0,0.34))' }}
            />
          </g>
        </g>
      );
    }

    const dxArm = ear.x - hinge.x;
    const dyArm = ear.y - hinge.y;
    const armHorizLen = Math.max(16, Math.hypot(dxArm, dyArm));
    const useCurvedHook = TRYON_FLAGS.templeEarCurve && !isWeakDevice;
    const bendRad = (TEMPLE_TIP_BEND_DEG * Math.PI) / 180;
    const tipArcLen = armHorizLen * (0.25 / 0.75);
    const dirSign = side === 'left' ? -1 : 1;
    const ctrlX = hinge.x + dxArm * 0.56;
    const ctrlY = hinge.y + dyArm * 0.34;
    const tipX = useCurvedHook
      ? ear.x + dirSign * Math.cos(bendRad) * tipArcLen
      : ear.x + (side === 'left' ? -armThickness * 0.55 : armThickness * 0.55);
    const tipY = useCurvedHook
      ? ear.y + Math.sin(bendRad) * tipArcLen
      : ear.y + armThickness * 1.9;
    const tipCtrlX = useCurvedHook ? ear.x + dirSign * (tipArcLen * 0.45) : tipX;
    const tipCtrlY = useCurvedHook ? ear.y + tipArcLen * 0.12 : ear.y + armThickness * 0.85;
    const armPath = `M${hinge.x.toFixed(1)},${hinge.y.toFixed(1)} Q${ctrlX.toFixed(1)},${ctrlY.toFixed(1)} ${ear.x.toFixed(1)},${ear.y.toFixed(1)} Q${tipCtrlX.toFixed(1)},${tipCtrlY.toFixed(1)} ${tipX.toFixed(1)},${tipY.toFixed(1)}`;

    return (
      <g
        key={side}
        mask={placement.occluderPolygon ? `url(#${maskId})` : undefined}
        opacity={armOpacity}
      >
        <path
          d={armPath}
          stroke="rgba(8,5,3,0.34)"
          strokeWidth={armThickness + 1.4}
          strokeLinecap="round"
          fill="none"
          transform="translate(0, 2)"
        />
        <path d={armPath} stroke={armColor} strokeWidth={armThickness} strokeLinecap="round" fill="none" />
        <path
          d={armPath}
          stroke="rgba(255,255,255,0.28)"
          strokeWidth={Math.max(0.7, armThickness * 0.32)}
          strokeLinecap="round"
          fill="none"
          transform="translate(0, -0.5)"
        />
      </g>
    );
  };

  const angleLayers = selectGlassesAngleLayers(product.images, yaw);
  const hasDedicatedSideViews = (product.images || []).some(
    (im) => Math.abs(im.angleYaw) >= 25 && Math.abs(im.angleYaw) <= 95
  );
  const shadowOffsetX = (lighting?.directionalBiasX || 0) * -4.5;
  const shadowAlpha = lighting?.shadowAlpha ?? 0.28;
  const ambientFilter = lighting?.ambientCssFilter ? ` ${lighting.ambientCssFilter}` : '';
  const pantoCssDeg =
    TRYON_FLAGS.nasalBridgePantoscopicLock && !isWeakDevice ? PANTOSCOPIC_TILT_DEG : 0;
  const useEarFeather = TRYON_FLAGS.earFeatherOcclusion && !isWeakDevice;
  const earFeatherGradId = `ear-feather-${slotId}`;
  const maskBlurFilterId = `occ-feather-${slotId}`;

  if (frontImage && angleLayers.length > 0) {
    return (
      <>
        {!hasDedicatedSideViews && placement.leftEar && placement.rightEar && (showLeftArm || showRightArm) && (
          <svg
            className="absolute inset-0 w-full h-full pointer-events-none"
            viewBox={`0 0 ${stageW} ${stageH}`}
          >
            <defs>
              {useEarFeather && (
                <filter id={maskBlurFilterId} x="-15%" y="-15%" width="130%" height="130%">
                  <feGaussianBlur stdDeviation="3.2" />
                </filter>
              )}
              {useEarFeather && (
                <radialGradient id={earFeatherGradId} cx="50%" cy="50%" r="50%">
                  <stop offset="0%" stopColor="black" stopOpacity="0.92" />
                  <stop offset="55%" stopColor="black" stopOpacity="0.55" />
                  <stop offset="100%" stopColor="black" stopOpacity="0" />
                </radialGradient>
              )}
              <mask id={maskId}>
                <rect x="0" y="0" width={stageW} height={stageH} fill="white" />
                {placement.occluderPolygon && (
                  <polygon
                    points={placement.occluderPolygon}
                    fill="black"
                    filter={useEarFeather ? `url(#${maskBlurFilterId})` : undefined}
                  />
                )}
                {useEarFeather && placement.leftEar && showLeftArm && (
                  <ellipse
                    cx={placement.leftEar.x - Math.max(8, gw * 0.04)}
                    cy={placement.leftEar.y + Math.max(8, gw * 0.04)}
                    rx={Math.max(14, gw * 0.09)}
                    ry={Math.max(20, gw * 0.13)}
                    fill={`url(#${earFeatherGradId})`}
                  />
                )}
                {useEarFeather && placement.rightEar && showRightArm && (
                  <ellipse
                    cx={placement.rightEar.x + Math.max(8, gw * 0.04)}
                    cy={placement.rightEar.y + Math.max(8, gw * 0.04)}
                    rx={Math.max(14, gw * 0.09)}
                    ry={Math.max(20, gw * 0.13)}
                    fill={`url(#${earFeatherGradId})`}
                  />
                )}
              </mask>
            </defs>
            {renderVisibleSideArm(hingeLeft, placement.leftEar, 'left', showLeftArm)}
            {renderVisibleSideArm(hingeRight, placement.rightEar, 'right', showRightArm)}
          </svg>
        )}

        {/* Soft nasal & cheek skin-contact drop shadow */}
        <div
          className="absolute pointer-events-none"
          style={{
            left: cx - gw * 0.22 + shadowOffsetX,
            top: cy + gh * 0.04,
            width: gw * 0.44,
            height: gh * 0.36,
            transform: `rotate(${rollDeg.toFixed(2)}deg)`,
            background: `radial-gradient(ellipse at center, rgba(0,0,0,${shadowAlpha.toFixed(2)}) 0%, rgba(0,0,0,${(shadowAlpha * 0.4).toFixed(2)}) 55%, transparent 100%)`,
            filter: 'blur(5px)',
          }}
        />

        {angleLayers.map(({ img: layerImg, weight }, idx) => {
          const residualYaw = Math.abs(layerImg.angleYaw) > 20 ? (yaw - layerImg.angleYaw) * 0.35 : yaw * 0.88;
          return (
            <div
              key={`${layerImg.id}-${idx}`}
              className="absolute pointer-events-none"
              style={{
                left: cx - gw / 2,
                top: cy - gh / 2,
                width: gw,
                height: gh,
                opacity: weight,
                transform: `perspective(720px) rotateZ(${rollDeg.toFixed(2)}deg) rotateY(${residualYaw.toFixed(2)}deg) rotateX(${(-pitch * 0.65 - pantoCssDeg).toFixed(2)}deg)`,
                transformOrigin: 'center center',
                filter: `drop-shadow(${shadowOffsetX.toFixed(1)}px 6px 8px rgba(0,0,0,0.36)) drop-shadow(0 2px 3px rgba(0,0,0,0.22))${ambientFilter}`,
              }}
            >
              {layerImg.lensMaskUrl && (
                <>
                  {product.cat === 'sun' && (
                    <div
                      className="absolute inset-0 z-[1]"
                      style={{
                        background: `linear-gradient(180deg, ${lensColor}aa, ${lensColor}66)`,
                        opacity: 0.56,
                        WebkitMaskImage: `url(${layerImg.lensMaskUrl})`,
                        maskImage: `url(${layerImg.lensMaskUrl})`,
                        WebkitMaskSize: 'contain',
                        maskSize: 'contain',
                        WebkitMaskPosition: 'center',
                        maskPosition: 'center',
                        WebkitMaskRepeat: 'no-repeat',
                        maskRepeat: 'no-repeat',
                        mixBlendMode: 'multiply',
                      }}
                    />
                  )}
                  <div
                    className="absolute inset-0 z-[3]"
                    style={{
                      background: `linear-gradient(${115 + yaw * 0.7}deg, transparent ${Math.max(4, glintPercent - 26)}%, ${coat.secondary} ${glintPercent - 6}%, ${coat.color} ${glintPercent + 6}%, transparent ${Math.min(96, glintPercent + 26)}%)`,
                      opacity: coatingId === 'ar' || coatingId === 'bluecut' || coatingId === 'bluectrl' ? 0.16 : 0.09,
                      WebkitMaskImage: `url(${layerImg.lensMaskUrl})`,
                      maskImage: `url(${layerImg.lensMaskUrl})`,
                      WebkitMaskSize: 'contain',
                      maskSize: 'contain',
                      WebkitMaskPosition: 'center',
                      maskPosition: 'center',
                      WebkitMaskRepeat: 'no-repeat',
                      maskRepeat: 'no-repeat',
                      mixBlendMode: 'screen',
                    }}
                  />
                </>
              )}
              <img
                src={layerImg.imageUrl}
                alt={product.name}
                crossOrigin="anonymous"
                className="w-full h-full object-contain relative z-[2]"
              />
            </div>
          );
        })}
      </>
    );
  }

  // Template SVG Glasses fallback (when product uses a built-in frame template)
  const svgW = (gw / cosYaw) * (230 / 168);
  const svgH = svgW * (88 / 230);

  return (
    <>
      {placement.leftEar && placement.rightEar && (showLeftArm || showRightArm) && (
        <svg
          className="absolute inset-0 w-full h-full pointer-events-none"
          viewBox={`0 0 ${stageW} ${stageH}`}
        >
          <defs>
            {useEarFeather && (
              <filter id={maskBlurFilterId} x="-15%" y="-15%" width="130%" height="130%">
                <feGaussianBlur stdDeviation="3.2" />
              </filter>
            )}
            <mask id={maskId}>
              <rect x="0" y="0" width={stageW} height={stageH} fill="white" />
              {placement.occluderPolygon && (
                <polygon
                  points={placement.occluderPolygon}
                  fill="black"
                  filter={useEarFeather ? `url(#${maskBlurFilterId})` : undefined}
                />
              )}
            </mask>
          </defs>
          {renderVisibleSideArm(hingeLeft, placement.leftEar, 'left', showLeftArm)}
          {renderVisibleSideArm(hingeRight, placement.rightEar, 'right', showRightArm)}
        </svg>
      )}
      <div
        className="absolute pointer-events-none"
        style={{
          left: cx - svgW / 2,
          top: cy - svgH * (33 / 88),
          width: svgW,
          height: svgH,
          transform: `perspective(720px) rotateZ(${rollDeg.toFixed(2)}deg) rotateY(${(yaw * 0.88).toFixed(2)}deg) rotateX(${(-pitch * 0.65 - pantoCssDeg).toFixed(2)}deg)`,
          transformOrigin: 'center 37%',
          filter: 'drop-shadow(0 6px 8px rgba(0,0,0,0.36)) drop-shadow(0 2px 3px rgba(0,0,0,0.22))',
        }}
      >
        <svg ref={svgRef} viewBox="-115 -33 230 88" className="w-full h-full overflow-visible">
          <Glasses
            type={product.type}
            frame={frameColor}
            lens={lensColor}
            isSun={product.cat === 'sun'}
            coatingId={coatingId}
            yaw={yaw}
            pitch={pitch}
            castShadow={false}
            hideTemples
          />
        </svg>
      </div>
    </>
  );
}

function formatCameraError(err: unknown): { title: string; detail: string } {
  const e = err as { name?: string; message?: string };
  const name = e?.name || '';
  const msg = (e?.message || '').toLowerCase();

  if (name === 'NotAllowedError' || name === 'PermissionDeniedError' || msg.includes('permission')) {
    return {
      title: 'تعذر تشغيل الكاميرا الآن',
      detail: 'اسمح بالوصول للكاميرا من المتصفح، أو ارفع صورة شخصية واضحة لوجهك لتجربة النظارة فوراً.',
    };
  }
  if (name === 'NotFoundError' || name === 'DevicesNotFoundError') {
    return {
      title: 'الكاميرا غير متوفرة على هذا الجهاز',
      detail: 'يمكنك تجربة النظارة فوراً برفع صورة شخصية واضحة لوجهك.',
    };
  }
  return {
    title: 'تعذّر فتح الكاميرا',
    detail: 'يمكنك التجربة فوراً برفع صورة شخصية واضحة لوجهك.',
  };
}

function drawStoreCornerWatermark(
  ctx: CanvasRenderingContext2D,
  outW: number,
  outH: number,
  storeName?: string
) {
  const label = `👓 ${(storeName || '').trim() || 'OptiVerse'}`;
  ctx.save();
  const fontSize = Math.max(16, Math.min(26, Math.round(outW * 0.026)));
  ctx.font = `700 ${fontSize}px Cairo, Tajawal, system-ui, -apple-system, sans-serif`;
  if ('direction' in ctx) {
    (ctx as CanvasRenderingContext2D & { direction: CanvasDirection }).direction = 'rtl';
  }
  ctx.textBaseline = 'middle';
  ctx.textAlign = 'right';

  const textWidth = ctx.measureText(label).width;
  const padX = Math.round(fontSize * 0.75);
  const padY = Math.round(fontSize * 0.42);
  const boxW = Math.min(outW - 24, Math.ceil(textWidth + padX * 2));
  const boxH = Math.ceil(fontSize + padY * 2);
  const margin = Math.max(14, Math.round(outW * 0.024));
  const x = outW - margin - boxW;
  const y = outH - margin - boxH;
  const radius = Math.min(14, Math.round(boxH / 2));

  ctx.fillStyle = 'rgba(15, 23, 42, 0.68)';
  ctx.strokeStyle = 'rgba(255, 255, 255, 0.28)';
  ctx.lineWidth = 1.5;
  ctx.beginPath();
  ctx.moveTo(x + radius, y);
  ctx.lineTo(x + boxW - radius, y);
  ctx.quadraticCurveTo(x + boxW, y, x + boxW, y + radius);
  ctx.lineTo(x + boxW, y + boxH - radius);
  ctx.quadraticCurveTo(x + boxW, y + boxH, x + boxW - radius, y + boxH);
  ctx.lineTo(x + radius, y + boxH);
  ctx.quadraticCurveTo(x, y + boxH, x, y + boxH - radius);
  ctx.lineTo(x, y + radius);
  ctx.quadraticCurveTo(x, y, x + radius, y);
  ctx.closePath();
  ctx.fill();
  ctx.stroke();

  ctx.fillStyle = '#FFFFFF';
  ctx.fillText(label, x + boxW - padX, y + boxH / 2 + 1, boxW - padX * 2);
  ctx.restore();
}

export function FaceTryOnStage({
  product,
  products,
  onSelectProduct,
  onOrderProduct,
  onRxAttached,
  initialRxUrl,
  compareProduct,
  splitMode = false,
  frameColor,
  lensColor,
  frameSize = 'Medium',
  coatingId = 'ar',
  faceShape,
  onFaceShapeDetected,
  onPdDetected,
  camOn,
  onStartCam,
  onModeChange,
  yawManual = 0,
  onYawManualChange,
  showLauncherWhenIdle = false,
  storeName,
  storeSlug,
}: FaceTryOnStageProps) {
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const compareVideoRef = useRef<HTMLVideoElement | null>(null);
  const fullStageRef = useRef<HTMLDivElement | null>(null);
  const fullHalfStageRef = useRef<HTMLDivElement | null>(null);
  const inlineStageRef = useRef<HTMLDivElement | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const smootherRef = useRef<FaceTrackingSmoother>(new FaceTrackingSmoother());
  const lastEmittedShapeRef = useRef<FaceShape | null>(null);
  const lastEmittedPdRef = useRef<number | null>(null);
  const lastPdEmitMsRef = useRef<number>(0);
  const lastLightProbeMsRef = useRef<number>(0);
  const mainSvgRef = useRef<SVGSVGElement | null>(null);
  const ar3dRef = useRef<Eyewear3DARHandle | null>(null);
  const uShapeRef = useRef<Eyewear3DARHandle | null>(null);
  const videoTryOnRef = useRef<VideoTryOnHandle | null>(null);
  const deviceCaps = useDeviceCapabilities();
  const [photoLighting, setPhotoLighting] = useState<FaceLightingEstimate | undefined>(undefined);
  const [activeLensColor, setActiveLensColor] = useState<string>(lensColor);
  const [clipOnActive, setClipOnActive] = useState(false);
  const [uShapeFailed, setUShapeFailed] = useState(false);

  useEffect(() => {
    setActiveLensColor(lensColor);
  }, [lensColor]);

  useEffect(() => {
    setClipOnActive(false);
  }, [product.id]);

  const inlineDragRef = useRef<{ active: boolean; startX: number; baseYaw: number }>({
    active: false,
    startX: 0,
    baseYaw: 0,
  });
  const [halfStageSize, setHalfStageSize] = useState({ w: 220, h: 640 });

  const [fullscreen, setFullscreen] = useState(false);
  const [photoCanvasModalOpen, setPhotoCanvasModalOpen] = useState(false);
  const [mode, setMode] = useState<TryOnMode>('camera');
  const [camStatus, setCamStatus] = useState<'idle' | 'starting' | 'streaming' | 'error'>('idle');
  const [camError, setCamError] = useState<{ title: string; detail: string } | null>(null);
  const [stageSize, setStageSize] = useState({ w: 420, h: 640 });
  const [inlineSize, setInlineSize] = useState({ w: 420, h: 420 });
  const [frontAspect, setFrontAspect] = useState<number>(0.41);

  // Screenshot capture preview state
  const [flashActive, setFlashActive] = useState(false);
  const [shotBusy, setShotBusy] = useState(false);
  const [capturedShot, setCapturedShot] = useState<{ url: string; blob: Blob } | null>(null);
  const [shotToast, setShotToast] = useState<string | null>(null);

  // Uploaded / Photo try-on state (when user picks a photo instead of live stream)
  const [photoSrc, setPhotoSrc] = useState<string | null>(null);
  const [photoNaturalSize, setPhotoNaturalSize] = useState({ w: 600, h: 720 });
  const [photoTracking, setPhotoTracking] = useState<FaceTrackingFrame | null>(null);
  const [manualTransform, setManualTransform] = useState<PhotoManualTransform>({
    dx: 0,
    dy: 0,
    scale: 1,
    rotDeg: 0,
  });

  const pointersRef = useRef<Map<number, { x: number; y: number }>>(new Map());
  const gestureRef = useRef<{
    type: 'none' | 'drag' | 'pinch';
    startX: number;
    startY: number;
    baseDx: number;
    baseDy: number;
    startDist: number;
    startAngle: number;
    startMidX: number;
    startMidY: number;
    baseScale: number;
    baseRot: number;
  }>({
    type: 'none',
    startX: 0,
    startY: 0,
    baseDx: 0,
    baseDy: 0,
    startDist: 1,
    startAngle: 0,
    startMidX: 0,
    startMidY: 0,
    baseScale: 1,
    baseRot: 0,
  });

  const carouselItems = products && products.length > 0 ? products : [product];
  const frontImgOf = (p: Product): ProductImage | undefined => {
    const tryOnUrl = resolveTryOnFrontUrl(p);
    const matching = p.images?.find((im) => im.kind === 'front_tryon' || Math.abs(im.angleYaw) <= 15) || p.images?.[0];
    if (tryOnUrl) {
      return {
        ...(matching || {
          id: 'tryon-' + p.id,
          productId: p.id,
          angleYaw: 0,
          label: 'أمامية للتجربة',
          kind: 'front_tryon' as const,
          sortOrder: 0,
        }),
        imageUrl: tryOnUrl,
      };
    }
    return matching;
  };
  const sideImgOf = (p: Product): ProductImage | undefined => {
    const directSide = (p.sideImagePath || '').trim();
    if (directSide) {
      return {
        id: 'side-' + p.id,
        productId: p.id,
        angleYaw: 45,
        label: 'الذراع الجانبي',
        kind: 'gallery',
        sortOrder: 1,
        imageUrl: directSide,
      };
    }
    const angled = p.images?.find((im) => Math.abs(im.angleYaw) >= 25 && Math.abs(im.angleYaw) <= 95);
    if (angled) return angled;
    const addSide = (p.additionalImages?.[0] || '').trim();
    if (addSide) {
      return {
        id: 'side-add-' + p.id,
        productId: p.id,
        angleYaw: 45,
        label: 'الذراع الجانبي',
        kind: 'gallery',
        sortOrder: 2,
        imageUrl: addSide,
      };
    }
    return undefined;
  };
  const lensMaskOf = (p: Product, frontImg?: ProductImage): string | undefined =>
    frontImg?.lensMaskUrl ||
    p.modelCalibration?.lensMaskUrl ||
    p.images?.find((im) => im.lensMaskUrl)?.lensMaskUrl ||
    undefined;

  const mainFrontImg = frontImgOf(product);
  const mainSideImg = sideImgOf(product);
  const mainClipOnFrontUrl =
    clipOnActive && product.frameType === 'clip_on' && product.clipOnImagePath
      ? product.clipOnImagePath
      : mainFrontImg?.imageUrl;
  const mainLensMaskUrl = lensMaskOf(product, mainFrontImg);

  // Measure real aspect ratio of front glasses cutout PNG so dimensions never distort
  useEffect(() => {
    if (!mainFrontImg?.imageUrl) {
      setFrontAspect(0.41);
      return;
    }
    let cancelled = false;
    const im = new Image();
    im.crossOrigin = 'anonymous';
    im.onload = () => {
      if (!cancelled && im.naturalWidth > 0 && im.naturalHeight > 0) {
        setFrontAspect(im.naturalHeight / im.naturalWidth);
      }
    };
    im.src = mainFrontImg.imageUrl;
    return () => {
      cancelled = true;
    };
  }, [mainFrontImg?.imageUrl]);

  const stopLiveCamera = useCallback(() => {
    if (streamRef.current) {
      streamRef.current.getTracks().forEach((t) => t.stop());
      streamRef.current = null;
    }
    if (videoRef.current) videoRef.current.srcObject = null;
    smootherRef.current.reset();
    setCamStatus('idle');
  }, []);

  const attachStreamToVideo = useCallback(() => {
    const stream = streamRef.current;
    if (!stream) return;
    if (videoRef.current && videoRef.current.srcObject !== stream) {
      videoRef.current.srcObject = stream;
      videoRef.current.play().catch(() => {});
    }
    if (compareVideoRef.current && compareVideoRef.current.srcObject !== stream) {
      compareVideoRef.current.srcObject = stream;
      compareVideoRef.current.play().catch(() => {});
    }
  }, []);

  const openAndroidFriendlyStream = async (): Promise<MediaStream> => {
    const attempts: MediaStreamConstraints[] = [
      { video: { facingMode: { ideal: 'user' }, width: { ideal: 1280 }, height: { ideal: 720 } }, audio: false },
      { video: { facingMode: 'user' }, audio: false },
      { video: true, audio: false },
    ];
    let lastErr: unknown;
    for (const c of attempts) {
      try {
        return await navigator.mediaDevices.getUserMedia(c);
      } catch (err) {
        lastErr = err;
        const errName = (err as { name?: string })?.name || '';
        if (errName === 'NotAllowedError' || errName === 'PermissionDeniedError') throw err;
      }
    }
    throw lastErr;
  };

  const handleLandmarksFrame = useCallback(
    (pts: { x: number; y: number; z: number }[] | null) => {
      if (!pts) {
        return;
      }
      const now = performance.now();
      if (now - lastLightProbeMsRef.current < 450) return;
      lastLightProbeMsRef.current = now;

      const raw = extractTrackingFromLandmarks(pts);
      const smoothed = smootherRef.current.smooth(raw, now);

      if (lastEmittedShapeRef.current !== smoothed.faceShape) {
        lastEmittedShapeRef.current = smoothed.faceShape;
        onFaceShapeDetected(smoothed.faceShape);
      }
      void onPdDetected;
      void lastEmittedPdRef;
      void lastPdEmitMsRef;
    },
    [onFaceShapeDetected, onPdDetected]
  );

  const startLiveCamera = useCallback(async () => {
    stopLiveCamera();
    setFullscreen(true);
    setMode('camera');
    onModeChange?.('camera');
    onStartCam();
    setCamError(null);
    setCamStatus('starting');

    if (typeof navigator === 'undefined' || !navigator.mediaDevices?.getUserMedia) {
      setCamError(formatCameraError(new Error('getUserMedia unsupported')));
      setCamStatus('error');
      return;
    }

    try {
      const stream = await openAndroidFriendlyStream();
      streamRef.current = stream;
      setCamStatus('streaming');
      attachStreamToVideo();
      requestAnimationFrame(attachStreamToVideo);
    } catch (err) {
      setCamError(formatCameraError(err));
      setCamStatus('error');
    }
  }, [attachStreamToVideo, onModeChange, onStartCam, stopLiveCamera]);

  // Allow external trigger (e.g. clicking "جرّب" button in product catalog or PDP)
  useEffect(() => {
    if (camOn && !fullscreen && camStatus === 'idle') {
      startLiveCamera();
    }
  }, [camOn, camStatus, fullscreen, startLiveCamera]);

  const closeFullscreen = useCallback(() => {
    stopLiveCamera();
    setFullscreen(false);
    setCapturedShot((prev) => {
      if (prev) URL.revokeObjectURL(prev.url);
      return null;
    });
    onModeChange?.('photo');
  }, [onModeChange, stopLiveCamera]);

  const handleGalleryUpload = useCallback(
    async (file: File) => {
      stopLiveCamera();
      setFullscreen(true);
      setMode('photo');
      onModeChange?.('photo');

      const dataUrl = await new Promise<string>((resolve) => {
        const r = new FileReader();
        r.onload = () => resolve(String(r.result || ''));
        r.readAsDataURL(file);
      });
      if (!dataUrl) return;

      setPhotoSrc(dataUrl);
      setPhotoTracking(null);
      setPhotoLighting(undefined);
      setManualTransform({ dx: 0, dy: 0, scale: 1, rotDeg: 0 });

      const img = new Image();
      img.crossOrigin = 'anonymous';
      await new Promise<void>((res) => {
        img.onload = () => res();
        img.onerror = () => res();
        img.src = dataUrl;
      });
      const nw = img.naturalWidth || 600;
      const nh = img.naturalHeight || 720;
      setPhotoNaturalSize({ w: nw, h: nh });

      let detectedFace: FaceTrackingFrame | null = null;
      try {
        const { detectFaceOnImage } = await import('../utils/faceTracker');
        detectedFace = await detectFaceOnImage(img);
        if (detectedFace) {
          setPhotoTracking(detectedFace);
          onFaceShapeDetected(detectedFace.faceShape);
        }
      } catch {
        // user can drag/pinch adjust
      }

      setPhotoLighting(
        analyzeFaceLighting(
          img,
          detectedFace ? { x: detectedFace.noseBridge.x, y: detectedFace.noseBridge.y } : undefined,
          detectedFace ? detectedFace.eyeDistance * 1.9 : undefined
        )
      );
    },
    [onFaceShapeDetected, onModeChange, stopLiveCamera]
  );

  useEffect(() => {
    if (mode === 'camera' && camStatus === 'streaming') {
      attachStreamToVideo();
    }
  }, [mode, camStatus, fullscreen, splitMode, attachStreamToVideo]);

  useEffect(() => {
    const updateSizes = () => {
      if (fullStageRef.current) {
        const r = fullStageRef.current.getBoundingClientRect();
        if (r.width > 0 && r.height > 0) setStageSize({ w: r.width, h: r.height });
      }
      if (fullHalfStageRef.current) {
        const r = fullHalfStageRef.current.getBoundingClientRect();
        if (r.width > 0 && r.height > 0) setHalfStageSize({ w: r.width, h: r.height });
      }
      if (inlineStageRef.current) {
        const r = inlineStageRef.current.getBoundingClientRect();
        if (r.width > 0 && r.height > 0) setInlineSize({ w: r.width, h: r.height });
      }
    };
    updateSizes();

    let ro: ResizeObserver | null = null;
    if (typeof ResizeObserver !== 'undefined') {
      ro = new ResizeObserver(updateSizes);
      if (fullStageRef.current) ro.observe(fullStageRef.current);
      if (fullHalfStageRef.current) ro.observe(fullHalfStageRef.current);
      if (inlineStageRef.current) ro.observe(inlineStageRef.current);
    }
    window.addEventListener('resize', updateSizes);
    return () => {
      ro?.disconnect();
      window.removeEventListener('resize', updateSizes);
    };
  }, [fullscreen, mode, camStatus, photoSrc, splitMode]);

  useEffect(() => {
    return () => {
      stopLiveCamera();
    };
  }, [stopLiveCamera]);

  const activeStageW = splitMode && compareProduct ? halfStageSize.w : stageSize.w;
  const activeStageH = splitMode && compareProduct ? halfStageSize.h : stageSize.h;

  const isProduct3D = (p: Product) =>
    Boolean((p.glbUrl || p.model3dUrl || '').trim());

  const mainIs3D = isProduct3D(product);
  const activeFrameWidthMm = resolveProductOpticalDimensions(product).totalFrameWidthMm;
  const activeAspectRatio = product.modelCalibration?.aspectRatio || frontAspect;
  const activeFitScale = product.modelCalibration?.fitScale ?? 1.0;
  const activeEyeLineOffset = product.modelCalibration?.eyeLineOffset ?? 0.04;

  const isWeakTryOnDevice =
    deviceCaps.memoryTier === 'low' || !deviceCaps.isHardwareWebGL || !deviceCaps.is3DCapable;

  const photoBasePlacement = useMemo<Metric3DPlacement>(() => {
    const bw = activeStageW;
    const bh = activeStageH;
    if (photoTracking) {
      const p = computeMetric3DPlacement(
        photoTracking,
        (nx, ny) => mapContainPoint(nx, ny, photoNaturalSize.w, photoNaturalSize.h, bw, bh),
        activeFrameWidthMm,
        frameSize,
        activeAspectRatio
      );
      const scaledW = p.glassesWidth * activeFitScale;
      const scaledH = scaledW * activeAspectRatio;

      let alignedCx = p.cx;
      let alignedCy = p.cy + scaledH * activeEyeLineOffset;
      let alignedRollDeg = p.rollDeg;

      if (TRYON_FLAGS.nasalBridgePantoscopicLock && !isWeakTryOnDevice) {
        alignedCx = p.bridgePx.x;
        alignedCy = p.bridgePx.y + BRIDGE_OFFSET_DOWN_MM * p.pxPerMm + scaledH * activeEyeLineOffset;
      }

      if (TRYON_FLAGS.rollOneEuroAlignment && !isWeakTryOnDevice && p.leftEar && p.rightEar) {
        const earLen = Math.hypot(p.rightEar.x - p.leftEar.x, p.rightEar.y - p.leftEar.y);
        if (earLen > p.eyeDistPx * 0.85) {
          const earRollDeg =
            Math.atan2(p.rightEar.y - p.leftEar.y, p.rightEar.x - p.leftEar.x) * (180 / Math.PI);
          let delta = earRollDeg - p.rollDeg;
          if (delta > 180) delta -= 360;
          if (delta < -180) delta += 360;
          alignedRollDeg = p.rollDeg + delta * 0.38;
        }
      }

      return {
        ...p,
        cx: alignedCx,
        cy: alignedCy,
        rollDeg: alignedRollDeg,
        glassesWidth: scaledW,
        glassesHeight: scaledH,
      };
    }
    const defaultW = Math.min(bw, bh) * 0.46 * (FRAME_SIZE_SCALE[frameSize] ?? 1.0) * activeFitScale;
    const defaultH = defaultW * activeAspectRatio;
    return {
      cx: bw / 2,
      cy: bh * 0.42 + defaultH * activeEyeLineOffset,
      glassesWidth: defaultW,
      glassesHeight: defaultH,
      rollDeg: 0,
      screenYawDeg: 0,
      yawDeg: 0,
      pitchDeg: 0,
      eyeDistPx: defaultW / 2.34,
      pxPerMm: defaultW / activeFrameWidthMm,
      frameWidthMm: activeFrameWidthMm,
      cheekSpanPx: defaultW * 0.96,
      bridgePx: { x: bw / 2, y: bh * 0.42 },
    };
  }, [
    activeAspectRatio,
    activeEyeLineOffset,
    activeFitScale,
    activeFrameWidthMm,
    frameSize,
    photoNaturalSize.h,
    photoNaturalSize.w,
    photoTracking,
    activeStageH,
    activeStageW,
    isWeakTryOnDevice,
  ]);

  // Multi-touch pointer handlers for Photo mode
  const beginGestureFromPointers = (map: Map<number, { x: number; y: number }>, cur: PhotoManualTransform) => {
    const pts = Array.from(map.values());
    if (pts.length === 1) {
      gestureRef.current = {
        ...gestureRef.current,
        type: 'drag',
        startX: pts[0].x,
        startY: pts[0].y,
        baseDx: cur.dx,
        baseDy: cur.dy,
      };
    } else if (pts.length >= 2) {
      const dist = Math.max(12, Math.hypot(pts[1].x - pts[0].x, pts[1].y - pts[0].y));
      const angle = Math.atan2(pts[1].y - pts[0].y, pts[1].x - pts[0].x) * (180 / Math.PI);
      const midX = (pts[0].x + pts[1].x) / 2;
      const midY = (pts[0].y + pts[1].y) / 2;
      gestureRef.current = {
        type: 'pinch',
        startX: midX,
        startY: midY,
        baseDx: cur.dx,
        baseDy: cur.dy,
        startDist: dist,
        startAngle: angle,
        startMidX: midX,
        startMidY: midY,
        baseScale: cur.scale,
        baseRot: cur.rotDeg,
      };
    }
  };

  const handlePhotoPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!photoSrc) return;
    e.currentTarget.setPointerCapture(e.pointerId);
    pointersRef.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
    beginGestureFromPointers(pointersRef.current, manualTransform);
  };

  const handlePhotoPointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!pointersRef.current.has(e.pointerId)) return;
    pointersRef.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
    const pts = Array.from(pointersRef.current.values());
    const g = gestureRef.current;

    if (g.type === 'drag' && pts.length === 1) {
      setManualTransform((prev) => ({
        ...prev,
        dx: g.baseDx + (pts[0].x - g.startX),
        dy: g.baseDy + (pts[0].y - g.startY),
      }));
    } else if (g.type === 'pinch' && pts.length >= 2) {
      const dist = Math.max(12, Math.hypot(pts[1].x - pts[0].x, pts[1].y - pts[0].y));
      const angle = Math.atan2(pts[1].y - pts[0].y, pts[1].x - pts[0].x) * (180 / Math.PI);
      const midX = (pts[0].x + pts[1].x) / 2;
      const midY = (pts[0].y + pts[1].y) / 2;

      let dAngle = angle - g.startAngle;
      if (dAngle > 180) dAngle -= 360;
      if (dAngle < -180) dAngle += 360;

      setManualTransform({
        dx: g.baseDx + (midX - g.startMidX),
        dy: g.baseDy + (midY - g.startMidY),
        scale: Math.max(0.42, Math.min(2.4, g.baseScale * (dist / g.startDist))),
        rotDeg: Math.max(-45, Math.min(45, g.baseRot + dAngle)),
      });
    }
  };

  const handlePhotoPointerUp = (e: React.PointerEvent<HTMLDivElement>) => {
    pointersRef.current.delete(e.pointerId);
    if (pointersRef.current.size === 0) gestureRef.current.type = 'none';
    else beginGestureFromPointers(pointersRef.current, manualTransform);
  };

  // High-Res Screenshot Composite Builder (works seamlessly in both Live Camera & Photo mode)
  const captureTryOnComposite = async (openPreview = true): Promise<{ url: string; blob: Blob } | null> => {
    if (shotBusy) return null;
    setShotBusy(true);
    setFlashActive(true);
    setTimeout(() => setFlashActive(false), 160);

    try {
      const dpr = Math.min(2, window.devicePixelRatio || 1.5);
      const outW = Math.max(480, Math.round(stageSize.w * dpr));
      const outH = Math.max(640, Math.round(stageSize.h * dpr));
      const out = document.createElement('canvas');
      out.width = outW;
      out.height = outH;
      const ctx = out.getContext('2d')!;

      let activePlacement: PlacementGeometry;
      let tDx = 0;
      let tDy = 0;
      let tScale = 1;
      let tRot = 0;

      if (mode === 'camera' && videoRef.current && videoRef.current.videoWidth > 0) {
        const v = videoRef.current;
        const vw = v.videoWidth;
        const vh = v.videoHeight;
        const scaleCover = Math.max(outW / vw, outH / vh);
        const rw = vw * scaleCover;
        const rh = vh * scaleCover;
        const ox = (outW - rw) / 2;
        const oy = (outH - rh) / 2;
        const liveCanvas = videoTryOnRef.current?.renderNow() || null;
        const uShapeCanvas = uShapeRef.current?.renderAndCapture() || null;

        ctx.save();
        ctx.translate(outW, 0);
        ctx.scale(-1, 1);
        ctx.drawImage(v, outW - (ox + rw), oy, rw, rh);
        if (liveCanvas && liveCanvas.width > 0 && liveCanvas.height > 0) {
          ctx.drawImage(liveCanvas, outW - (ox + rw), oy, rw, rh);
        }
        ctx.restore();
        if (uShapeCanvas && uShapeCanvas.width > 0 && uShapeCanvas.height > 0) {
          ctx.drawImage(uShapeCanvas, 0, 0, outW, outH);
        }

        drawStoreCornerWatermark(ctx, outW, outH, storeName);

        const blob = await new Promise<Blob | null>((resolve) => out.toBlob((b) => resolve(b), 'image/png', 0.96));
        if (blob) {
          const url = URL.createObjectURL(blob);
          const shot = { url, blob };
          if (openPreview) {
            setCapturedShot((prev) => {
              if (prev) URL.revokeObjectURL(prev.url);
              return shot;
            });
            setShotToast(null);
          }
          return shot;
        }
        return null;
      } else if (mode === 'photo' && photoSrc) {
        const baseImg = new Image();
        baseImg.crossOrigin = 'anonymous';
        await new Promise<void>((res) => {
          baseImg.onload = () => res();
          baseImg.onerror = () => res();
          baseImg.src = photoSrc;
        });
        ctx.fillStyle = '#050911';
        ctx.fillRect(0, 0, outW, outH);
        const cr = getContainRect(outW, outH, baseImg.naturalWidth || 600, baseImg.naturalHeight || 720);
        ctx.drawImage(baseImg, cr.x, cr.y, cr.w, cr.h);

        activePlacement = photoBasePlacement;
        tDx = manualTransform.dx;
        tDy = manualTransform.dy;
        tScale = manualTransform.scale;
        tRot = manualTransform.rotDeg;
      } else {
        return null;
      }

      const capturedWebgl = mainIs3D
        ? ar3dRef.current?.renderAndCapture()
        : uShapeRef.current?.renderAndCapture() || null;
      if (capturedWebgl && capturedWebgl.width > 0 && capturedWebgl.height > 0) {
        ctx.drawImage(capturedWebgl, 0, 0, outW, outH);
      } else {
      ctx.save();
      ctx.scale(dpr, dpr);

      const cx = activePlacement.cx + tDx;
      const cy = activePlacement.cy + tDy;
      const gw = activePlacement.glassesWidth * tScale;
      const gh = activePlacement.glassesHeight * tScale;
      const rollDeg = activePlacement.rollDeg + tRot;
      const yaw = activePlacement.screenYawDeg;
      const cosYaw = Math.max(0.55, Math.cos((yaw * Math.PI) / 180));

      // Draw exposed side temple arm (with head contour occlusion) when head is turned >= 12°
      const showLeftArm = yaw >= 12;
      const showRightArm = yaw <= -12;
      if ((showLeftArm || showRightArm) && activePlacement.leftEar && activePlacement.rightEar && mainSideImg) {
        const sideImgEl = new Image();
        sideImgEl.crossOrigin = 'anonymous';
        await new Promise<void>((res) => {
          sideImgEl.onload = () => res();
          sideImgEl.onerror = () => res();
          sideImgEl.src = mainSideImg.imageUrl;
        });

        const rollRad = (rollDeg * Math.PI) / 180;
        const rotC = Math.cos(rollRad);
        const rotS = Math.sin(rollRad);
        const halfProjectedW = (gw * cosYaw) / 2;
        const hingeYOffset = -gh * 0.14;
        const hinge = showLeftArm
          ? {
              x: cx + -halfProjectedW * 0.92 * rotC - hingeYOffset * rotS,
              y: cy + -halfProjectedW * 0.92 * rotS + hingeYOffset * rotC,
            }
          : {
              x: cx + halfProjectedW * 0.92 * rotC - hingeYOffset * rotS,
              y: cy + halfProjectedW * 0.92 * rotS + hingeYOffset * rotC,
            };
        const ear = showLeftArm ? activePlacement.leftEar : activePlacement.rightEar;
        const vecX = ear.x - hinge.x;
        const vecY = ear.y - hinge.y;
        const armLen = Math.max(18, Math.hypot(vecX, vecY) * 1.06);
        const armH = Math.max(14, gh * 0.46);
        const anchorY = armH * 0.34;

        ctx.save();
        if (activePlacement.contourScreenPoints && activePlacement.contourScreenPoints.length > 5) {
          ctx.beginPath();
          ctx.rect(0, 0, stageSize.w, stageSize.h);
          const pts = activePlacement.contourScreenPoints;
          ctx.moveTo(pts[0].x, pts[0].y);
          for (let i = 1; i < pts.length; i++) ctx.lineTo(pts[i].x, pts[i].y);
          ctx.closePath();
          ctx.clip('evenodd');
        }
        ctx.globalAlpha = Math.min(0.96, Math.max(0.25, (Math.abs(yaw) - 3.5) / 12));
        ctx.shadowColor = 'rgba(0,0,0,0.34)';
        ctx.shadowBlur = 4;
        ctx.shadowOffsetY = 3;
        ctx.translate(hinge.x, hinge.y);
        if (showRightArm) {
          ctx.rotate(Math.atan2(vecY, vecX));
        } else {
          ctx.rotate(Math.atan2(-vecY, -vecX));
          ctx.scale(-1, 1);
        }
        ctx.drawImage(sideImgEl, -armLen * 0.04, -anchorY, armLen, armH);
        ctx.restore();
      }

      // Soft nasal contact shadow adaptive to facial illumination
      const activeShotShadow = photoLighting?.shadowAlpha ?? 0.28;
      ctx.save();
      ctx.translate(cx, cy + gh * 0.16);
      ctx.rotate((rollDeg * Math.PI) / 180);
      const grad = ctx.createRadialGradient(0, 0, 2, 0, 0, gw * 0.22);
      grad.addColorStop(0, `rgba(0,0,0,${activeShotShadow.toFixed(2)})`);
      grad.addColorStop(1, 'rgba(0,0,0,0)');
      ctx.fillStyle = grad;
      ctx.beginPath();
      ctx.ellipse(0, 0, gw * 0.22, gh * 0.14, 0, 0, Math.PI * 2);
      ctx.fill();
      ctx.restore();

      // Front glasses frame (with foreshortening & soft drop shadow)
      ctx.save();
      ctx.translate(cx, cy);
      ctx.rotate((rollDeg * Math.PI) / 180);
      ctx.scale(cosYaw, 1);
      ctx.shadowColor = 'rgba(0,0,0,0.36)';
      ctx.shadowBlur = Math.max(8, gw * 0.032);
      ctx.shadowOffsetY = Math.max(5, gw * 0.018);

      if (mainFrontImg) {
        const gImg = new Image();
        gImg.crossOrigin = 'anonymous';
        await new Promise<void>((res) => {
          gImg.onload = () => res();
          gImg.onerror = () => res();
          gImg.src = mainFrontImg.imageUrl;
        });

        if (product.cat === 'sun' && mainFrontImg.lensMaskUrl) {
          const mImg = new Image();
          mImg.crossOrigin = 'anonymous';
          await new Promise<void>((res) => {
            mImg.onload = () => res();
            mImg.onerror = () => res();
            mImg.src = mainFrontImg.lensMaskUrl!;
          });
          const tc = document.createElement('canvas');
          tc.width = Math.max(1, Math.round(gw));
          tc.height = Math.max(1, Math.round(gh));
          const tCtx = tc.getContext('2d')!;
          tCtx.drawImage(mImg, 0, 0, tc.width, tc.height);
          tCtx.globalCompositeOperation = 'source-in';
          tCtx.fillStyle = lensColor || '#334155';
          tCtx.globalAlpha = 0.54;
          tCtx.fillRect(0, 0, tc.width, tc.height);
          ctx.drawImage(tc, -gw / 2, -gh / 2, gw, gh);
        }
        ctx.drawImage(gImg, -gw / 2, -gh / 2, gw, gh);
      } else if (mainSvgRef.current) {
        const xml = new XMLSerializer().serializeToString(mainSvgRef.current);
        const svgBlob = new Blob([xml], { type: 'image/svg+xml;charset=utf-8' });
        const svgUrl = URL.createObjectURL(svgBlob);
        const svgImg = new Image();
        await new Promise<void>((res) => {
          svgImg.onload = () => res();
          svgImg.onerror = () => res();
          svgImg.src = svgUrl;
        });
        const svgW = (gw / cosYaw) * (230 / 168);
        const svgH = svgW * (88 / 230);
        ctx.drawImage(svgImg, -svgW / 2, -svgH * (33 / 88), svgW, svgH);
        URL.revokeObjectURL(svgUrl);
      }

      ctx.restore();
      ctx.restore();
      }

      drawStoreCornerWatermark(ctx, outW, outH, storeName);

      const blob = await new Promise<Blob | null>((resolve) => out.toBlob((b) => resolve(b), 'image/png', 0.96));
      if (blob) {
        const url = URL.createObjectURL(blob);
        const shot = { url, blob };
        if (openPreview) {
          setCapturedShot((prev) => {
            if (prev) URL.revokeObjectURL(prev.url);
            return shot;
          });
          setShotToast(null);
        }
        return shot;
      }
      return null;
    } finally {
      setShotBusy(false);
    }
  };

  const captureTryOnScreenshot = async () => {
    await captureTryOnComposite(true);
  };

  const handleSaveScreenshot = (shotArg?: { url: string; blob: Blob }, silentToast = false) => {
    const targetShot = shotArg || capturedShot;
    if (!targetShot) return;
    const a = document.createElement('a');
    a.href = targetShot.url;
    a.download = `optiverse-${product.code || product.id || 'tryon'}.png`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    if (!silentToast) {
      setShotToast('تم حفظ الصورة في جهازك ✓');
    }
  };

  const buildShareTextAndUrl = () => {
    const storeLabel = (storeName || '').trim();
    const cleanSlug = (storeSlug || '').trim();
    const pageUrl =
      typeof window !== 'undefined'
        ? cleanSlug
          ? `${window.location.origin}/s/${encodeURIComponent(cleanSlug)}/f/${encodeURIComponent(product.id)}`
          : (() => {
              const u = new URL(window.location.href);
              u.searchParams.set('frame', product.id);
              return u.toString();
            })()
        : cleanSlug
        ? `https://optiverse.app/s/${encodeURIComponent(cleanSlug)}/f/${encodeURIComponent(product.id)}`
        : `https://optiverse.app/?frame=${encodeURIComponent(product.id)}`;
    const title = storeLabel ? `${product.name} — ${storeLabel}` : product.name;
    const text = `شوف نظارة "${product.name}" عليّ بالكاميرا 3D${
      storeLabel ? ` من ${storeLabel}` : ''
    } — ما رأيك؟ 👓${pageUrl ? `\n${pageUrl}` : ''}`;
    return { title, text, pageUrl };
  };

  const handleCopyProductLink = async () => {
    const { pageUrl } = buildShareTextAndUrl();
    recordStoreFriendShare(product.shopId);
    try {
      await navigator.clipboard?.writeText(pageUrl);
      setShotToast('تم نسخ رابط النظارة ✓');
    } catch {
      setShotToast(`انسخ الرابط: ${pageUrl}`);
    }
  };

  const shareShotWithFriends = async (shotArg?: { url: string; blob: Blob }) => {
    const targetShot = shotArg || capturedShot;
    if (!targetShot) return;
    const { title, text } = buildShareTextAndUrl();
    try {
      const file = new File([targetShot.blob], `optiverse-${product.code || product.id || 'tryon'}.png`, {
        type: 'image/png',
      });
      const fileShareData: ShareData = {
        files: [file],
        title,
        text,
      };
      if (
        typeof navigator !== 'undefined' &&
        typeof navigator.share === 'function' &&
        navigator.canShare?.(fileShareData)
      ) {
        await navigator.share(fileShareData);
        recordStoreFriendShare(product.shopId);
        setShotToast('تمت مشاركة الصورة والرابط مع أصدقائك ✓');
        return;
      }
    } catch (err) {
      if ((err as { name?: string })?.name === 'AbortError') {
        return;
      }
    }

    // Fallback when browser does not support Web Share API with files:
    // Auto-download locally + show preview sheet with Save Image & Copy Link
    setCapturedShot((prev) => {
      if (prev && prev.url !== targetShot.url) URL.revokeObjectURL(prev.url);
      return targetShot;
    });
    handleSaveScreenshot(targetShot, true);
    setShotToast('تم تنزيل الصورة على جهازك — يمكنك نسخ رابط النظارة ومشاركتهما الآن 📤');
  };

  const handleQuickShareFromCamera = async () => {
    const shot = await captureTryOnComposite(false);
    if (!shot) return;
    setCapturedShot((prev) => {
      if (prev) URL.revokeObjectURL(prev.url);
      return shot;
    });
    await shareShotWithFriends(shot);
  };

  const handleShareScreenshot = async () => {
    await shareShotWithFriends();
  };

  const showSplit = Boolean(splitMode && compareProduct && compareProduct.id !== product.id);
  const cmpFrontImg = compareProduct ? frontImgOf(compareProduct) : undefined;
  const cmpSideImg = compareProduct ? sideImgOf(compareProduct) : undefined;
  const cmpLensMaskUrl = compareProduct ? lensMaskOf(compareProduct, cmpFrontImg) : undefined;
  const useUShapeMain = Boolean(TRYON_FLAGS.useNewTryOnEngine && !uShapeFailed && !mainIs3D);
  const useUShapeCompare = Boolean(
    compareProduct && TRYON_FLAGS.useNewTryOnEngine && !uShapeFailed && !isProduct3D(compareProduct)
  );

  // Direct real-face try-on only: no static dummy model portrait is rendered outside LandingPage
  if (!fullscreen) {
    return (
      <>
        {showLauncherWhenIdle && (
          <div className="rounded-2xl bg-[#F8F9FA] border border-[#E2E8F0] p-4 flex flex-col items-center gap-2.5">
            <div className="text-xs font-extrabold text-[#0F172A]">
              اختر طريقة المعاينة المباشرة على وجهك الحقيقي:
            </div>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 w-full max-w-sm">
              <button
                type="button"
                onClick={startLiveCamera}
                className="btn bg-[#0284C7] hover:bg-[#0369A1] text-white !px-2.5 !py-2.5 min-h-[44px] shadow-sm text-xs sm:text-sm font-bold justify-center whitespace-nowrap active:scale-[0.97] transition-transform duration-150"
              >
                <I n="camera" s={15} />{' '}
                <span>
                  الكاميرا الحية <span dir="ltr">3D</span>
                </span>
              </button>
              <button
                type="button"
                onClick={() => setPhotoCanvasModalOpen(true)}
                className="px-2.5 py-2.5 min-h-[44px] rounded-xl bg-white hover:bg-slate-50 text-[#0F172A] border border-[#E2E8F0] shadow-sm text-xs sm:text-sm font-extrabold flex items-center justify-center gap-1.5 cursor-pointer whitespace-nowrap active:scale-[0.97] transition-transform duration-150"
              >
                <I n="upload" s={15} /> <span>جرّب على صورتك</span>
              </button>
            </div>
            <label className="min-h-[44px] inline-flex items-center text-xs font-bold text-[#0F172A] hover:text-[#0284C7] bg-white px-4 py-2 rounded-full border border-[#E2E8F0] shadow-sm cursor-pointer whitespace-nowrap">
              أو ارفع صورة سريعاً
              <input
                type="file"
                accept="image/*"
                className="hidden"
                onChange={(e) => {
                  const f = e.target.files?.[0];
                  e.target.value = '';
                  if (f) handleGalleryUpload(f);
                }}
              />
            </label>
            {TRYON_FLAGS.privacyNotice && (
              <p className="text-[0.7rem] text-slate-600 text-center leading-5 pt-0.5">
                🔒 تتم معالجة الكاميرا لحظياً على جهازك فقط، ولا يتم تصوير أو تخزين أي بيانات لوجهك على السيرفر
              </p>
            )}
          </div>
        )}

        {photoCanvasModalOpen && (
          <div className="fixed inset-0 z-[90] bg-black/75 backdrop-blur-sm p-2.5 sm:p-6 overflow-y-auto flex items-center justify-center">
            <div className="w-full max-w-[95vw] sm:max-w-2xl max-h-[90dvh] overflow-y-auto my-auto rounded-3xl">
              <CustomerPhotoTryOn
                product={product}
                initialSubMode="tryon"
                initialRxUrl={initialRxUrl}
                onRxAttached={onRxAttached}
                onOrderProduct={(pid) => {
                  setPhotoCanvasModalOpen(false);
                  onOrderProduct?.(pid);
                }}
                onClose={() => setPhotoCanvasModalOpen(false)}
              />
            </div>
          </div>
        )}
      </>
    );
  }

  // FULL-SCREEN CLEAN AI VIRTUAL TRY-ON EXPERIENCE
  return (
    <div ref={fullStageRef} className="fixed inset-0 z-[85] h-[100dvh] bg-black overflow-hidden select-none flex flex-col">
      {/* Main Full-Screen Camera or Photo Canvas */}
      {mode === 'camera' ? (
        <div className="relative flex-1 min-h-0 w-full overflow-hidden flex items-center justify-center bg-black">
          {showSplit && compareProduct ? (
            <div className="grid grid-cols-2 w-full h-full divide-x divide-x-reverse divide-white/25">
              <div ref={fullHalfStageRef} className="relative w-full h-full overflow-hidden flex items-center justify-center">
                <div className="relative w-full h-full overflow-hidden">
                  <video
                    ref={videoRef}
                    playsInline
                    muted
                    autoPlay
                    className="absolute inset-0 w-full h-full object-cover z-0"
                    style={{ transform: 'scaleX(-1)' }}
                  />
                  {useUShapeMain ? (
                    <UShapeEyewear3DStage
                      ref={uShapeRef}
                      videoRef={videoRef}
                      product={product}
                      frontImageUrl={mainClipOnFrontUrl}
                      sideImageUrl={mainSideImg?.imageUrl}
                      lensMaskUrl={mainLensMaskUrl}
                      frameColor={frameColor}
                      lensColor={activeLensColor}
                      frameSize={frameSize}
                      coatingId={coatingId}
                      stageW={activeStageW}
                      stageH={activeStageH}
                      active={camStatus === 'streaming'}
                      onLandmarksFrame={handleLandmarksFrame}
                      onWebGLFailed={() => setUShapeFailed(true)}
                    />
                  ) : (
                    <VideoTryOnCanvas
                      ref={videoTryOnRef}
                      videoRef={videoRef}
                      product={product}
                      frontImageUrl={mainClipOnFrontUrl}
                      glbUrl={product.glbUrl || product.model3dUrl}
                      frameSize={frameSize}
                      active={camStatus === 'streaming'}
                      onLandmarksFrame={handleLandmarksFrame}
                      showDebugBadge={true}
                    />
                  )}
                </div>
                <div className="absolute top-16 inset-x-2 z-20 flex justify-center pointer-events-none">
                  <span className="px-2.5 py-0.5 rounded-full bg-black/65 border border-white/15 text-xs font-bold text-white truncate">
                    {product.name}
                  </span>
                </div>
              </div>
              <div className="relative w-full h-full overflow-hidden flex items-center justify-center">
                <div className="relative w-full h-full overflow-hidden">
                  <video
                    ref={compareVideoRef}
                    playsInline
                    muted
                    autoPlay
                    className="absolute inset-0 w-full h-full object-cover z-0"
                    style={{ transform: 'scaleX(-1)' }}
                  />
                  {useUShapeCompare ? (
                    <UShapeEyewear3DStage
                      videoRef={compareVideoRef}
                      product={compareProduct}
                      frontImageUrl={cmpFrontImg?.imageUrl}
                      sideImageUrl={cmpSideImg?.imageUrl}
                      lensMaskUrl={cmpLensMaskUrl}
                      frameColor={compareProduct.frame}
                      lensColor={compareProduct.lens}
                      frameSize={frameSize}
                      coatingId={coatingId}
                      stageW={activeStageW}
                      stageH={activeStageH}
                      active={camStatus === 'streaming'}
                      onWebGLFailed={() => setUShapeFailed(true)}
                    />
                  ) : (
                    <VideoTryOnCanvas
                      videoRef={compareVideoRef}
                      product={compareProduct}
                      frontImageUrl={cmpFrontImg?.imageUrl}
                      glbUrl={compareProduct.glbUrl || compareProduct.model3dUrl}
                      frameSize={frameSize}
                      active={camStatus === 'streaming'}
                      showDebugBadge={false}
                    />
                  )}
                </div>
                <div className="absolute top-16 inset-x-2 z-20 flex justify-center pointer-events-none">
                  <span className="px-2.5 py-0.5 rounded-full bg-black/65 border border-white/15 text-xs font-bold text-white truncate">
                    {compareProduct.name}
                  </span>
                </div>
              </div>
            </div>
          ) : (
            <div className="relative w-full h-full overflow-hidden">
              <video
                ref={videoRef}
                playsInline
                muted
                autoPlay
                className="absolute inset-0 w-full h-full object-cover z-0"
                style={{ transform: 'scaleX(-1)' }}
              />
              {useUShapeMain ? (
                <UShapeEyewear3DStage
                  ref={uShapeRef}
                  videoRef={videoRef}
                  product={product}
                  frontImageUrl={mainClipOnFrontUrl}
                  sideImageUrl={mainSideImg?.imageUrl}
                  lensMaskUrl={mainLensMaskUrl}
                  frameColor={frameColor}
                  lensColor={activeLensColor}
                  frameSize={frameSize}
                  coatingId={coatingId}
                  stageW={stageSize.w}
                  stageH={stageSize.h}
                  active={camStatus === 'streaming'}
                  onLandmarksFrame={handleLandmarksFrame}
                  onWebGLFailed={() => setUShapeFailed(true)}
                />
              ) : (
                <VideoTryOnCanvas
                  ref={videoTryOnRef}
                  videoRef={videoRef}
                  product={product}
                  frontImageUrl={mainClipOnFrontUrl}
                  glbUrl={product.glbUrl || product.model3dUrl}
                  frameSize={frameSize}
                  active={camStatus === 'streaming'}
                  onLandmarksFrame={handleLandmarksFrame}
                  showDebugBadge={true}
                  carouselProducts={carouselItems}
                  onSelectProduct={onSelectProduct}
                  onCaptureShot={captureTryOnScreenshot}
                  onQuickShare={handleQuickShareFromCamera}
                  onOrderProduct={
                    onOrderProduct
                      ? (pid) => {
                          onOrderProduct(pid);
                          closeFullscreen();
                        }
                      : undefined
                  }
                  shotBusy={shotBusy}
                  showControlsOverlay={true}
                />
              )}
            </div>
          )}

          {camStatus === 'starting' && (
            <div className="absolute inset-0 z-20 flex flex-col items-center justify-center text-center p-6 bg-black/80 gap-3">
              <span className="w-16 h-16 rounded-full b-acc flex items-center justify-center">
                <I n="camera" s={30} />
              </span>
              <div className="font-bold text-base">جاري تشغيل الكاميرا...</div>
            </div>
          )}

          {camStatus === 'error' && camError && (
            <div className="absolute inset-0 z-20 flex flex-col items-center justify-center text-center p-6 bg-black/90 gap-3">
              <div className="font-extrabold text-lg text-white">{camError.title}</div>
              <p className="text-sm text-white/80 max-w-sm leading-6">{camError.detail}</p>
              <div className="flex flex-wrap gap-2.5 justify-center mt-2">
                <label className="btn btn-p cursor-pointer">
                  <I n="upload" s={15} /> رفع صورة شخصية للتجربة
                  <input
                    type="file"
                    accept="image/*"
                    className="hidden"
                    onChange={(e) => {
                      const f = e.target.files?.[0];
                      e.target.value = '';
                      if (f) handleGalleryUpload(f);
                    }}
                  />
                </label>
                <button type="button" className="btn btn-g" onClick={startLiveCamera}>
                  <I n="refresh" s={15} /> إعادة محاولة الكاميرا
                </button>
              </div>
            </div>
          )}
        </div>
      ) : (
        <div
          className="relative flex-1 min-h-0 w-full touch-none cursor-move overflow-hidden bg-slate-950"
          onPointerDown={handlePhotoPointerDown}
          onPointerMove={handlePhotoPointerMove}
          onPointerUp={handlePhotoPointerUp}
          onPointerCancel={handlePhotoPointerUp}
          onWheel={(e) => {
            e.preventDefault();
            const factor = e.deltaY < 0 ? 1.06 : 0.94;
            setManualTransform((prev) => ({
              ...prev,
              scale: Math.max(0.42, Math.min(2.4, prev.scale * factor)),
            }));
          }}
        >
          {photoSrc && showSplit && compareProduct ? (
            <div className="grid grid-cols-2 w-full h-full divide-x divide-x-reverse divide-white/25">
              <div ref={fullHalfStageRef} className="relative w-full h-full overflow-hidden">
                <img
                  src={photoSrc}
                  alt="صورتك للتجربة"
                  className="w-full h-full object-contain pointer-events-none select-none"
                />
                {mainIs3D ? (
                  <Eyewear3DARStage
                    ref={ar3dRef}
                    product={product}
                    frontImageUrl={mainClipOnFrontUrl}
                    placement={{
                      ...photoBasePlacement,
                      cx: photoBasePlacement.cx + manualTransform.dx,
                      cy: photoBasePlacement.cy + manualTransform.dy,
                      glassesWidth: photoBasePlacement.glassesWidth * manualTransform.scale,
                      glassesHeight: photoBasePlacement.glassesHeight * manualTransform.scale,
                      rollDeg: photoBasePlacement.rollDeg + manualTransform.rotDeg,
                    }}
                    frameColor={frameColor}
                    lensColor={activeLensColor}
                    coatingId={coatingId}
                    stageW={activeStageW}
                    stageH={activeStageH}
                    lightingBiasX={photoLighting?.directionalBiasX || 0}
                    enableHeadOccluder={true}
                    useEmaStabilizer={false}
                  />
                ) : useUShapeMain ? (
                  <UShapeEyewear3DStage
                    ref={uShapeRef}
                    product={product}
                    frontImageUrl={mainClipOnFrontUrl}
                    sideImageUrl={mainSideImg?.imageUrl}
                    lensMaskUrl={mainLensMaskUrl}
                    frameColor={frameColor}
                    lensColor={activeLensColor}
                    frameSize={frameSize}
                    coatingId={coatingId}
                    stageW={activeStageW}
                    stageH={activeStageH}
                    placement={{
                      ...photoBasePlacement,
                      cx: photoBasePlacement.cx + manualTransform.dx,
                      cy: photoBasePlacement.cy + manualTransform.dy,
                      glassesWidth: photoBasePlacement.glassesWidth * manualTransform.scale,
                      glassesHeight: photoBasePlacement.glassesHeight * manualTransform.scale,
                      rollDeg: photoBasePlacement.rollDeg + manualTransform.rotDeg,
                    }}
                    lightingBiasX={photoLighting?.directionalBiasX || 0}
                    onWebGLFailed={() => setUShapeFailed(true)}
                  />
                ) : (
                  <Glasses25DOverlay
                    product={product}
                    frontImage={mainFrontImg}
                    sideImage={mainSideImg}
                    placement={photoBasePlacement}
                    frameColor={frameColor}
                    lensColor={activeLensColor}
                    coatingId={coatingId}
                    stageW={activeStageW}
                    stageH={activeStageH}
                    slotId="fullscreen-photo-a"
                    svgRef={mainSvgRef}
                    manualTransform={manualTransform}
                    lighting={photoLighting}
                    isWeakDevice={isWeakTryOnDevice}
                  />
                )}
              </div>
              <div className="relative w-full h-full overflow-hidden">
                <img
                  src={photoSrc}
                  alt="صورتك للتجربة"
                  className="w-full h-full object-contain pointer-events-none select-none"
                />
                {isProduct3D(compareProduct) ? (
                  <Eyewear3DARStage
                    product={compareProduct}
                    frontImageUrl={cmpFrontImg?.imageUrl}
                    placement={{
                      ...photoBasePlacement,
                      cx: photoBasePlacement.cx + manualTransform.dx,
                      cy: photoBasePlacement.cy + manualTransform.dy,
                      glassesWidth:
                        photoBasePlacement.glassesWidth *
                        manualTransform.scale *
                        (resolveProductOpticalDimensions(compareProduct).totalFrameWidthMm / activeFrameWidthMm),
                      glassesHeight:
                        photoBasePlacement.glassesHeight *
                        manualTransform.scale *
                        (resolveProductOpticalDimensions(compareProduct).totalFrameWidthMm / activeFrameWidthMm),
                      rollDeg: photoBasePlacement.rollDeg + manualTransform.rotDeg,
                    }}
                    frameColor={compareProduct.frame}
                    lensColor={compareProduct.lens}
                    coatingId={coatingId}
                    stageW={activeStageW}
                    stageH={activeStageH}
                    lightingBiasX={photoLighting?.directionalBiasX || 0}
                    enableHeadOccluder={true}
                    useEmaStabilizer={false}
                  />
                ) : useUShapeCompare ? (
                  <UShapeEyewear3DStage
                    product={compareProduct}
                    frontImageUrl={cmpFrontImg?.imageUrl}
                    sideImageUrl={cmpSideImg?.imageUrl}
                    lensMaskUrl={cmpLensMaskUrl}
                    frameColor={compareProduct.frame}
                    lensColor={compareProduct.lens}
                    frameSize={frameSize}
                    coatingId={coatingId}
                    stageW={activeStageW}
                    stageH={activeStageH}
                    placement={{
                      ...photoBasePlacement,
                      cx: photoBasePlacement.cx + manualTransform.dx,
                      cy: photoBasePlacement.cy + manualTransform.dy,
                      glassesWidth:
                        photoBasePlacement.glassesWidth *
                        manualTransform.scale *
                        (resolveProductOpticalDimensions(compareProduct).totalFrameWidthMm / activeFrameWidthMm),
                      glassesHeight:
                        photoBasePlacement.glassesHeight *
                        manualTransform.scale *
                        (resolveProductOpticalDimensions(compareProduct).totalFrameWidthMm / activeFrameWidthMm),
                      rollDeg: photoBasePlacement.rollDeg + manualTransform.rotDeg,
                    }}
                    lightingBiasX={photoLighting?.directionalBiasX || 0}
                    onWebGLFailed={() => setUShapeFailed(true)}
                  />
                ) : (
                  <Glasses25DOverlay
                    product={compareProduct}
                    frontImage={cmpFrontImg}
                    sideImage={cmpSideImg}
                    placement={photoBasePlacement}
                    frameColor={compareProduct.frame}
                    lensColor={compareProduct.lens}
                    coatingId={coatingId}
                    stageW={activeStageW}
                    stageH={activeStageH}
                    slotId="fullscreen-photo-b"
                    manualTransform={manualTransform}
                    lighting={photoLighting}
                    isWeakDevice={isWeakTryOnDevice}
                  />
                )}
              </div>
            </div>
          ) : photoSrc ? (
            <>
              <img
                src={photoSrc}
                alt="صورتك للتجربة"
                className="w-full h-full object-contain pointer-events-none select-none"
              />
              {mainIs3D ? (
                <Eyewear3DARStage
                  ref={ar3dRef}
                  product={product}
                  frontImageUrl={mainClipOnFrontUrl}
                  placement={{
                    ...photoBasePlacement,
                    cx: photoBasePlacement.cx + manualTransform.dx,
                    cy: photoBasePlacement.cy + manualTransform.dy,
                    glassesWidth: photoBasePlacement.glassesWidth * manualTransform.scale,
                    glassesHeight: photoBasePlacement.glassesHeight * manualTransform.scale,
                    rollDeg: photoBasePlacement.rollDeg + manualTransform.rotDeg,
                  }}
                  frameColor={frameColor}
                  lensColor={activeLensColor}
                  coatingId={coatingId}
                  stageW={activeStageW}
                  stageH={activeStageH}
                  lightingBiasX={photoLighting?.directionalBiasX || 0}
                  enableHeadOccluder={true}
                  useEmaStabilizer={false}
                />
              ) : useUShapeMain ? (
                <UShapeEyewear3DStage
                  ref={uShapeRef}
                  product={product}
                  frontImageUrl={mainClipOnFrontUrl}
                  sideImageUrl={mainSideImg?.imageUrl}
                  lensMaskUrl={mainLensMaskUrl}
                  frameColor={frameColor}
                  lensColor={activeLensColor}
                  frameSize={frameSize}
                  coatingId={coatingId}
                  stageW={activeStageW}
                  stageH={activeStageH}
                  placement={{
                    ...photoBasePlacement,
                    cx: photoBasePlacement.cx + manualTransform.dx,
                    cy: photoBasePlacement.cy + manualTransform.dy,
                    glassesWidth: photoBasePlacement.glassesWidth * manualTransform.scale,
                    glassesHeight: photoBasePlacement.glassesHeight * manualTransform.scale,
                    rollDeg: photoBasePlacement.rollDeg + manualTransform.rotDeg,
                  }}
                  lightingBiasX={photoLighting?.directionalBiasX || 0}
                  onWebGLFailed={() => setUShapeFailed(true)}
                />
              ) : (
                <Glasses25DOverlay
                  product={product}
                  frontImage={mainFrontImg}
                  sideImage={mainSideImg}
                  placement={photoBasePlacement}
                  frameColor={frameColor}
                  lensColor={activeLensColor}
                  coatingId={coatingId}
                  stageW={activeStageW}
                  stageH={activeStageH}
                  slotId="fullscreen-photo"
                  svgRef={mainSvgRef}
                  manualTransform={manualTransform}
                  lighting={photoLighting}
                  isWeakDevice={isWeakTryOnDevice}
                />
              )}
            </>
          ) : null}
        </div>
      )}

      {/* Brief Capture Flash */}
      {flashActive && <div className="fixed inset-0 bg-white/75 pointer-events-none z-40 transition-opacity" />}

      {/* Ultra-Clean Top Bar (Exit + Frame Name + Photo Switch) */}
      <div className="fixed top-0 inset-x-0 z-30 px-3 sm:px-4 pt-[max(0.75rem,env(safe-area-inset-top))] pb-3 bg-gradient-to-b from-black/75 via-black/35 to-transparent flex items-center justify-between gap-3">
        <button
          type="button"
          onClick={closeFullscreen}
          className="w-11 h-11 rounded-full bg-black/50 backdrop-blur-md border border-white/15 text-white flex items-center justify-center hover:bg-black/75 transition cursor-pointer shrink-0"
          aria-label="إغلاق الكاميرا"
        >
          <I n="x" s={20} />
        </button>

        <div className="text-center min-w-0">
          <div className="font-bold text-sm sm:text-base text-white truncate">{product.name}</div>
          <div className="text-xs text-white/75 tabular-nums">{product.price} ج.م</div>
        </div>

        <div className="shrink-0">
          {mode === 'photo' ? (
            <button
              type="button"
              onClick={startLiveCamera}
              className="h-11 min-w-[44px] px-3 rounded-full bg-black/50 backdrop-blur-md border border-white/15 text-white text-xs font-semibold flex items-center gap-1.5 cursor-pointer"
            >
              <I n="camera" s={15} /> الكاميرا
            </button>
          ) : (
            <label className="h-11 min-w-[44px] px-3 rounded-full bg-black/50 backdrop-blur-md border border-white/15 text-white text-xs font-semibold flex items-center gap-1.5 cursor-pointer">
              <I n="upload" s={15} /> صورة
              <input
                type="file"
                accept="image/*"
                className="hidden"
                onChange={(e) => {
                  const f = e.target.files?.[0];
                  e.target.value = '';
                  if (f) handleGalleryUpload(f);
                }}
              />
            </label>
          )}
        </div>
      </div>

      {/* Bottom Dock for Photo / Split Comparison / U-Shape 3D Camera Mode */}
      {(mode !== 'camera' || showSplit || useUShapeMain) && (
        <div className="shrink-0 w-full z-30 pt-2.5 pb-[max(1.25rem,env(safe-area-inset-bottom))] px-3 bg-gradient-to-t from-black via-black/95 to-black/80 border-t border-white/10 flex flex-col items-center gap-2.5">
          {/* Instant PBR Glass Lens Tint Bar (modifies lens layer only, never frame texture) */}
          {TRYON_FLAGS.instantLensColors && (camStatus === 'streaming' || (mode === 'photo' && photoSrc)) && (
            <div className="flex items-center gap-1.5 overflow-x-auto noscroll max-w-full px-1">
              <span className="text-[0.68rem] font-bold text-white/70 whitespace-nowrap ml-1">لون العدسة:</span>
              {LENS_COLOR_SWATCHES.map((sw) => {
                const isSelected = activeLensColor.toLowerCase() === sw.color.toLowerCase();
                return (
                  <button
                    key={sw.id}
                    type="button"
                    onClick={() => setActiveLensColor(sw.color)}
                    className={
                      'shrink-0 h-7 px-2 rounded-full border text-[0.68rem] font-bold flex items-center gap-1.5 transition cursor-pointer ' +
                      (isSelected
                        ? 'bg-white text-slate-900 border-white shadow-md scale-[1.03]'
                        : 'bg-white/10 text-white border-white/20 hover:bg-white/20')
                    }
                  >
                    <span
                      className="w-3 h-3 rounded-full border border-white/40 shrink-0"
                      style={{ background: sw.bg }}
                    />
                    <span>{sw.label}</span>
                  </button>
                );
              })}
              {product.frameType === 'clip_on' && product.clipOnImagePath && (
                <button
                  type="button"
                  onClick={() => setClipOnActive((v) => !v)}
                  className={
                    'shrink-0 h-7 px-2.5 rounded-full border text-[0.68rem] font-bold transition cursor-pointer ' +
                    (clipOnActive
                      ? 'bg-amber-500 text-slate-950 border-amber-300'
                      : 'bg-white/10 text-white border-white/20 hover:bg-white/20')
                  }
                >
                  غيار الشمس
                </button>
              )}
            </div>
          )}

          {/* Circular Screenshot Shutter Button + Share with Friends + Direct Order CTA */}
          {(camStatus === 'streaming' || (mode === 'photo' && photoSrc)) && (
            <div className="flex flex-wrap items-center justify-center gap-2 sm:gap-3">
              <button
                type="button"
                disabled={shotBusy}
                onClick={handleQuickShareFromCamera}
                className="h-11 px-3.5 rounded-full bg-emerald-600 hover:bg-emerald-700 disabled:opacity-60 text-white font-extrabold text-xs sm:text-sm shadow-xl flex items-center gap-1.5 cursor-pointer whitespace-nowrap transition-transform duration-150 active:scale-[0.97]"
              >
                <span>📸 شارك شكلي بالنظارة</span>
              </button>

              <button
                type="button"
                disabled={shotBusy}
                onClick={captureTryOnScreenshot}
                aria-label="التقاط صورة"
                className="w-14 h-14 sm:w-16 sm:h-16 rounded-full border-[3.5px] border-white bg-white/20 backdrop-blur-md flex items-center justify-center shadow-2xl active:scale-95 transition-transform cursor-pointer shrink-0"
              >
                <span className="w-10 h-10 sm:w-12 sm:h-12 rounded-full bg-white flex items-center justify-center text-slate-900">
                  <I n="camera" s={20} />
                </span>
              </button>

              {onOrderProduct && (
                <button
                  type="button"
                  onClick={() => {
                    onOrderProduct(product.id);
                    closeFullscreen();
                  }}
                  className="h-11 px-3.5 sm:px-4 rounded-full bg-[#D97706] hover:bg-[#B45309] text-white font-extrabold text-xs sm:text-sm shadow-xl flex items-center gap-1.5 cursor-pointer whitespace-nowrap transition-transform duration-150 active:scale-[0.97]"
                >
                  <I n="bag" s={15} /> اطلب هذه النظارة
                </button>
              )}
            </div>
          )}

          {TRYON_FLAGS.privacyNotice && (
            <p className="text-[0.68rem] text-white/85 text-center leading-4 px-2">
              🔒 تتم معالجة الكاميرا لحظياً على جهازك فقط، ولا يتم تصوير أو تخزين أي بيانات لوجهك على السيرفر
            </p>
          )}

          {/* Simple Horizontal Strip to Switch Between Available Glasses */}
          <div className="w-full max-w-2xl flex items-center gap-2.5 overflow-x-auto noscroll px-1 pb-0.5">
            {carouselItems.map((item) => {
              const selected = item.id === product.id;
              const thumbUrl = resolveStoreFrontUrl(item) || frontImgOf(item)?.imageUrl;
              return (
                <button
                  key={item.id}
                  type="button"
                  onClick={() => onSelectProduct?.(item.id)}
                  className={
                    'shrink-0 w-24 rounded-2xl p-2 flex flex-col items-center gap-1 transition-all duration-150 active:scale-[0.97] cursor-pointer backdrop-blur-md border ' +
                    (selected
                      ? 'bg-white/25 border-white shadow-lg scale-[1.03]'
                      : 'bg-black/45 border-white/15 opacity-80 hover:opacity-100')
                  }
                >
                  <div className="h-9 w-full flex items-center justify-center">
                    <MiniGlasses
                      type={item.type}
                      frame={item.frame}
                      lens={item.lens}
                      w={68}
                      imageUrl={thumbUrl}
                    />
                  </div>
                  <span className="text-[0.68rem] font-bold text-white truncate w-full text-center">
                    {item.name}
                  </span>
                </button>
              );
            })}
          </div>
        </div>
      )}

      {/* Instant Screenshot Preview Sheet (Save, Share, Retake, or Order Directly) */}
      {capturedShot && (
        <div className="fixed inset-0 z-50 h-[100dvh] bg-black/90 backdrop-blur-md flex flex-col items-center justify-center p-4 overflow-y-auto">
          <div className="w-full max-w-[95vw] sm:max-w-md space-y-3 my-auto">
            <div className="relative rounded-3xl overflow-hidden border border-white/15 bg-slate-950 max-h-[58dvh] flex items-center justify-center">
              <img src={capturedShot.url} alt="لقطة التجربة" className="w-full h-full object-contain max-h-[58dvh]" />
            </div>

            {shotToast && (
              <div className="text-center text-xs font-bold text-teal-300">{shotToast}</div>
            )}

            {onOrderProduct && (
              <button
                type="button"
                onClick={() => {
                  onOrderProduct(product.id);
                  closeFullscreen();
                }}
                className="btn bg-[#D97706] hover:bg-[#B45309] text-white w-full !py-3 text-sm font-extrabold"
              >
                <I n="bag" s={16} /> متابعة الطلب من المتجر
              </button>
            )}

            <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
              <button type="button" onClick={() => handleSaveScreenshot()} className="btn btn-g !py-2.5 text-xs">
                <I n="dl" s={15} /> حفظ الصورة
              </button>
              <button type="button" onClick={handleCopyProductLink} className="btn btn-g !py-2.5 text-xs">
                <I n="copy" s={15} /> نسخ الرابط
              </button>
              <button type="button" onClick={handleShareScreenshot} className="btn btn-g !py-2.5 text-xs">
                <I n="share" s={15} /> مشاركة فورية
              </button>
              <a
                href={`https://wa.me/?text=${encodeURIComponent(buildShareTextAndUrl().text)}`}
                target="_blank"
                rel="noreferrer"
                onClick={() => {
                  recordStoreFriendShare(product.shopId);
                  handleSaveScreenshot();
                }}
                className="btn bg-emerald-600 hover:bg-emerald-700 text-white !py-2.5 text-xs font-extrabold"
              >
                <I n="msg" s={15} /> واتساب
              </a>
            </div>

            <div className="grid grid-cols-2 gap-2.5 items-center">
              {mode === 'photo' ? (
                <label className="btn btn-g !py-2.5 text-xs cursor-pointer">
                  <I n="upload" s={14} /> اختيار صورة أخرى
                  <input
                    type="file"
                    accept="image/*"
                    className="hidden"
                    onChange={(e) => {
                      const f = e.target.files?.[0];
                      e.target.value = '';
                      if (f) {
                        setCapturedShot((prev) => {
                          if (prev) URL.revokeObjectURL(prev.url);
                          return null;
                        });
                        setShotToast(null);
                        handleGalleryUpload(f);
                      }
                    }}
                  />
                </label>
              ) : (
                <button
                  type="button"
                  onClick={() => {
                    setCapturedShot((prev) => {
                      if (prev) URL.revokeObjectURL(prev.url);
                      return null;
                    });
                    setShotToast(null);
                    startLiveCamera();
                  }}
                  className="btn btn-g !py-2.5 text-xs"
                >
                  <I n="refresh" s={14} /> إعادة التصوير
                </button>
              )}

              <button
                type="button"
                onClick={() => {
                  setCapturedShot((prev) => {
                    if (prev) URL.revokeObjectURL(prev.url);
                    return null;
                  });
                  setShotToast(null);
                }}
                className="py-2.5 text-xs sm:text-sm font-semibold text-white/80 hover:text-white cursor-pointer text-center"
              >
                إغلاق والعودة
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
