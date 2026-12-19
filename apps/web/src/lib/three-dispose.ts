import type * as THREE from "three";
import { logWebDiagIfUnexpected } from "@/lib/diag-log";

const MATERIAL_TEXTURE_KEYS = [
  "map",
  "emissiveMap",
  "normalMap",
  "roughnessMap",
  "metalnessMap",
  "alphaMap",
] as const;

type MaterialWithTextures = THREE.Material & Partial<Record<(typeof MATERIAL_TEXTURE_KEYS)[number], THREE.Texture | null | undefined>>;

export interface DisposeThreeOptions {
  /** Shared textures managed by a module-level cache that should stay alive while sibling instances remain mounted. */
  skipTextures?: ReadonlySet<THREE.Texture>;
}

function disposeMaterial(material: THREE.Material, disposedTextures: Set<THREE.Texture>, skipTextures?: ReadonlySet<THREE.Texture>): void {
  const textured = material as MaterialWithTextures;
  for (const key of MATERIAL_TEXTURE_KEYS) {
    const tex = textured[key];
    if (tex && typeof tex.dispose === "function" && !disposedTextures.has(tex) && !skipTextures?.has(tex)) {
      disposedTextures.add(tex);
      try {
        tex.dispose();
      } catch (err) {
        logWebDiagIfUnexpected("three-dispose:disposeMaterial", err);
      }
    }
  }
  try {
    material.dispose();
  } catch (err) {
    logWebDiagIfUnexpected("three-dispose:disposeMaterial:L34", err);
  }
}

/**
 * Recursively dispose every geometry, material, and texture map in a Three.js scene/object tree,
 * then release the WebGLRenderer and force WebGL context loss to reclaim GPU memory promptly.
 */
export function disposeThreeScene(
  root: THREE.Object3D | null | undefined,
  renderer?: THREE.WebGLRenderer | null,
  options?: DisposeThreeOptions,
): void {
  const disposedGeometries = new Set<THREE.BufferGeometry>();
  const disposedMaterials = new Set<THREE.Material>();
  const disposedTextures = new Set<THREE.Texture>();
  const skipTextures = options?.skipTextures;

  if (root) {
    root.traverse((obj) => {
      const withGeo = obj as THREE.Object3D & { geometry?: THREE.BufferGeometry };
      if (withGeo.geometry && typeof withGeo.geometry.dispose === "function" && !disposedGeometries.has(withGeo.geometry)) {
        disposedGeometries.add(withGeo.geometry);
        try {
          withGeo.geometry.dispose();
        } catch (err) {
          logWebDiagIfUnexpected("three-dispose:disposeThreeScene", err);
        }
      }

      const withMat = obj as THREE.Object3D & { material?: THREE.Material | THREE.Material[] };
      if (withMat.material) {
        const mats = Array.isArray(withMat.material) ? withMat.material : [withMat.material];
        for (const mat of mats) {
          if (mat && !disposedMaterials.has(mat)) {
            disposedMaterials.add(mat);
            disposeMaterial(mat, disposedTextures, skipTextures);
          }
        }
      }
    });
  }

  if (renderer) {
    try {
      renderer.dispose();
    } catch (err) {
      logWebDiagIfUnexpected("three-dispose:disposeThreeScene:L81", err);
    }
    try {
      renderer.forceContextLoss();
    } catch (err) {
      logWebDiagIfUnexpected("three-dispose:disposeThreeScene:L86", err);
    }
  }
}
