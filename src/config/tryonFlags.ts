import { detectDeviceCapabilities } from '../utils/deviceCapabilities';

// Master feature switch for AI image generation (split-sheet & AI logo design)
export const AI_IMAGE_GENERATION_ENABLED = false;
export const CHROMA_SHEET_UPLOAD_ENABLED = true;

// Easily tunable anatomical try-on geometry constants
export const BRIDGE_OFFSET_DOWN_MM = 3.5;
export const PANTOSCOPIC_TILT_DEG = 10;
export const TEMPLE_TIP_BEND_DEG = 40;

export const TRYON_FLAGS = {
  // Core WebGL live try-on engine (falls back automatically to legacy on error)
  useNewTryOnEngine: true,

  // Lightweight features (default true)
  qualityPreCheck: true,
  tiltSuggestion: true,
  liveShootingStencil: true,
  instantLensColors: true,
  acetateClearcoatAlpha: true,
  metallicHinges: true,
  roomLightingCapture: true,
  privacyNotice: true,

  // Anatomical occlusion, behind-ear curve & optical tilt/roll alignment (default true; auto-disabled on weak devices or FPS < 20)
  noseOcclusion: true,
  templeEarCurve: true,
  earFeatherOcclusion: true,
  nasalBridgePantoscopicLock: true,
  rollOneEuroAlignment: true,

  // Heavy features (default true; auto-disabled on weak devices or FPS < 20)
  // Degradation order on low FPS: 1) liveEnvReflection -> 2) glassRefraction -> 3) softShadows -> 4) earFeatherOcclusion -> 5) noseOcclusion -> 6) templeEarCurve -> 7) nasalBridgePantoscopicLock / occluder
  liveEnvReflection: true,
  glassRefraction: true,
  softShadows: true,
} as const;

export type TryOnFlagsConfig = typeof TRYON_FLAGS;

export interface TryOnHardwareProfile {
  isWeakDevice: boolean;
  isStrongDevice: boolean;
  initialReflectionEnabled: boolean;
  initialRefractionEnabled: boolean;
  initialSoftShadowsEnabled: boolean;
  initialNoseOcclusionEnabled: boolean;
  initialTempleEarCurveEnabled: boolean;
  initialEarFeatherOcclusionEnabled: boolean;
  initialNasalPantoscopicEnabled: boolean;
  initialRollOneEuroEnabled: boolean;
}

export function resolveTryOnHardwareProfile(isSoftwareGl: boolean): TryOnHardwareProfile {
  const caps = detectDeviceCapabilities();
  const isWeakDevice =
    caps.memoryTier === 'low' || !caps.isHardwareWebGL || isSoftwareGl || !caps.is3DCapable;
  const isStrongDevice =
    caps.memoryTier === 'high' && caps.is3DCapable && caps.isHardwareWebGL && !isSoftwareGl;

  return {
    isWeakDevice,
    isStrongDevice,
    initialReflectionEnabled: TRYON_FLAGS.liveEnvReflection && !isWeakDevice,
    initialRefractionEnabled: TRYON_FLAGS.glassRefraction && isStrongDevice,
    initialSoftShadowsEnabled: TRYON_FLAGS.softShadows && !isWeakDevice,
    initialNoseOcclusionEnabled: TRYON_FLAGS.noseOcclusion && !isWeakDevice,
    initialTempleEarCurveEnabled: TRYON_FLAGS.templeEarCurve && !isWeakDevice,
    initialEarFeatherOcclusionEnabled: TRYON_FLAGS.earFeatherOcclusion && !isWeakDevice,
    initialNasalPantoscopicEnabled: TRYON_FLAGS.nasalBridgePantoscopicLock && !isWeakDevice,
    initialRollOneEuroEnabled: TRYON_FLAGS.rollOneEuroAlignment && !isWeakDevice,
  };
}
