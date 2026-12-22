import {
  AdditiveBlending,
  AmbientLight,
  AnimationMixer,
  Bone,
  Box3,
  BufferAttribute,
  BufferGeometry,
  Color,
  CylinderGeometry,
  DirectionalLight,
  DoubleSide,
  FrontSide,
  Group,
  Mesh,
  MeshBasicMaterial,
  MeshStandardMaterial,
  NormalBlending,
  OctahedronGeometry,
  PointLight,
  Points,
  PointsMaterial,
  RingGeometry,
  Scene,
  SphereGeometry,
  SpotLight,
  TorusGeometry,
  Vector3,
} from "three";
import type {
  AnimationClip,
  Object3D,
} from "three";
import { GLTFLoader } from "three/examples/jsm/loaders/GLTFLoader.js";
import * as SkeletonUtils from "three/examples/jsm/utils/SkeletonUtils.js";
import type { AvatarSettings } from "@/lib/api-client";
import type { CachedAvatarModel } from "./types";

export const gltfAvatarCache = new Map<string, CachedAvatarModel>();
const gltfPreloadInflight = new Set<string>();

export function preloadAvatarModel(gender: string = "male") {
  if (typeof window === "undefined") return;
  if (gender !== "agent") return;
  const modelUrl = "/models/avatar_agent.glb";
  if (gltfAvatarCache.has(modelUrl) || gltfPreloadInflight.has(modelUrl)) return;
  gltfPreloadInflight.add(modelUrl);
  const loader = new GLTFLoader();
  loader.load(
    modelUrl,
    (gltf) => {
      gltfPreloadInflight.delete(modelUrl);
      gltfAvatarCache.set(modelUrl, {
        scene: gltf.scene,
        animations: gltf.animations || [],
      });
    },
    undefined,
    () => {
      gltfPreloadInflight.delete(modelUrl);
    },
  );
}

export interface AvatarStageSceneObjects {
  scene: Scene;
  avatarGroup: Group;
  spotlight: SpotLight;
  pedestalMat: MeshStandardMaterial;
  pedestalRing: Mesh;
  pedestalRingMat: MeshBasicMaterial;
  innerRuneRing: Mesh;
  innerRuneRingMat: MeshBasicMaterial;
  stageVeilMat: MeshBasicMaterial;
  mindParticleCount: number;
  mindParticleGeo: BufferGeometry;
  mindParticleMat: PointsMaterial;
  mindParticleData: Array<{ radius: number; angle: number; speed: number; yOffset: number }>;
  solidMannequin: Group;
  solidHumanMat: MeshStandardMaterial;
  solidHead: Mesh;
  solidChest: Mesh;
  armL: Mesh;
  armR: Mesh;
  foreArmL: Mesh;
  foreArmR: Mesh;
  haloMesh: Mesh;
  haloMat: MeshBasicMaterial;
  chestCore: Mesh;
  chestMat: MeshBasicMaterial;
  soundWave: Mesh;
  soundWaveMat: MeshBasicMaterial;
  scanRing: Mesh;
  scanRingMat: MeshBasicMaterial;
  satellites: Mesh[];
}

export function createAvatarStageScene(
  isMobile: boolean,
  avatarSettings?: AvatarSettings | null,
  isDark = true,
): AvatarStageSceneObjects {
  const scene = new Scene();

  const ambientLight = new AmbientLight(0xffffff, 1.6);
  scene.add(ambientLight);

  const frontKey = new DirectionalLight(0xfff7ee, 2.5);
  frontKey.position.set(0.4, 2.2, 2.8);
  scene.add(frontKey);

  const fillLight = new DirectionalLight(0xe5f0ff, 1.4);
  fillLight.position.set(-1.6, 1.6, 1.8);
  scene.add(fillLight);

  const rimLight = new PointLight(0x0071e3, 3.2, 8);
  rimLight.position.set(-2.0, 2.0, -1.0);
  scene.add(rimLight);

  const spotlight = new SpotLight(0x0071a4, 3.0, 10, Math.PI / 4, 0.4);
  spotlight.position.set(0, 3.2, 1.5);
  spotlight.target.position.set(0, 1.2, 0);
  scene.add(spotlight);
  scene.add(spotlight.target);

  const avatarGroup = new Group();
  avatarGroup.position.set(0, 0, 0);
  scene.add(avatarGroup);

  const pedestalMat = new MeshStandardMaterial(
    isDark
      ? { color: 0x1c1c1e, metalness: 0.72, roughness: 0.28 }
      : { color: 0xe5e5ea, metalness: 0.25, roughness: 0.36 },
  );
  const pedestal = new Mesh(
    new CylinderGeometry(0.76, 0.88, 0.045, 64),
    pedestalMat,
  );
  pedestal.position.set(0, 0.02, 0);
  avatarGroup.add(pedestal);

  const stageBlending = isDark ? AdditiveBlending : NormalBlending;

  const pedestalRingMat = new MeshBasicMaterial({
    color: 0x0071e3,
    side: DoubleSide,
    transparent: true,
    opacity: isDark ? 0.75 : 0.65,
    blending: stageBlending,
  });
  const pedestalRing = new Mesh(new RingGeometry(0.7, 0.745, 64), pedestalRingMat);
  pedestalRing.rotation.x = -Math.PI / 2;
  pedestalRing.position.set(0, 0.044, 0);
  avatarGroup.add(pedestalRing);

  const innerRuneRingMat = new MeshBasicMaterial({
    color: isDark ? 0x64d2ff : 0x0071a4,
    side: DoubleSide,
    transparent: true,
    opacity: isDark ? 0.45 : 0.38,
    blending: stageBlending,
  });
  const innerRuneRing = new Mesh(new RingGeometry(0.46, 0.49, 32), innerRuneRingMat);
  innerRuneRing.rotation.x = -Math.PI / 2;
  innerRuneRing.position.set(0, 0.045, 0);
  avatarGroup.add(innerRuneRing);

  const stageVeilMat = new MeshBasicMaterial({
    color: isDark ? 0x70bcff : 0x0071e3,
    transparent: true,
    opacity: isDark ? 0.09 : 0.055,
    side: DoubleSide,
    blending: stageBlending,
    depthWrite: false,
  });
  const stageVeil = new Mesh(new CylinderGeometry(0.76, 0.74, 0.42, 48, 1, true), stageVeilMat);
  stageVeil.position.set(0, 0.24, 0);
  avatarGroup.add(stageVeil);

  const mindParticleCount = isMobile ? 28 : 48;
  const mindParticleGeo = new BufferGeometry();
  const mindParticlePos = new Float32Array(mindParticleCount * 3);
  const mindParticleData: Array<{ radius: number; angle: number; speed: number; yOffset: number }> = [];
  for (let i = 0; i < mindParticleCount; i++) {
    const r = 0.48 + Math.random() * 0.65;
    const a = Math.random() * Math.PI * 2;
    const y = Math.random() * 1.9;
    mindParticlePos[i * 3] = Math.cos(a) * r;
    mindParticlePos[i * 3 + 1] = y;
    mindParticlePos[i * 3 + 2] = Math.sin(a) * r;
    mindParticleData.push({ radius: r, angle: a, speed: 0.22 + Math.random() * 0.25, yOffset: y });
  }
  mindParticleGeo.setAttribute("position", new BufferAttribute(mindParticlePos, 3));
  const mindParticleMat = new PointsMaterial({
    color: isDark ? 0x0d9488 : 0x0071a4,
    size: 0.036,
    transparent: true,
    opacity: isDark ? 0.75 : 0.48,
    blending: stageBlending,
    depthWrite: false,
  });
  const mindParticles = new Points(mindParticleGeo, mindParticleMat);
  avatarGroup.add(mindParticles);

  const solidMannequin = new Group();
  avatarGroup.add(solidMannequin);

  const solidHumanMat = new MeshStandardMaterial({
    color: avatarSettings?.outfit_color ? new Color(avatarSettings.outfit_color) : 0x0071e3,
    metalness: avatarSettings?.gender === "agent" ? 0.92 : 0.7,
    roughness: avatarSettings?.gender === "agent" ? 0.15 : 0.25,
    emissive: 0x0071a4,
    emissiveIntensity: 0.2,
  });
  const jointMat = new MeshStandardMaterial({ color: 0x0071a4, metalness: 0.85, roughness: 0.2 });

  const solidHead = new Mesh(new SphereGeometry(0.18, 32, 24), solidHumanMat);
  solidHead.scale.set(0.9, 1.15, 0.95);
  solidHead.position.set(0, 1.62, 0);
  solidMannequin.add(solidHead);

  const solidNeck = new Mesh(new CylinderGeometry(0.08, 0.1, 0.16, 16), solidHumanMat);
  solidNeck.position.set(0, 1.42, 0);
  solidMannequin.add(solidNeck);

  const solidChest = new Mesh(new CylinderGeometry(0.28, 0.22, 0.42, 20), solidHumanMat);
  solidChest.position.set(0, 1.2, 0);
  solidMannequin.add(solidChest);

  const solidSpine = new Mesh(new CylinderGeometry(0.18, 0.22, 0.32, 16), solidHumanMat);
  solidSpine.position.set(0, 0.95, 0);
  solidMannequin.add(solidSpine);

  const shoulderL = new Mesh(new SphereGeometry(0.09, 16, 16), jointMat);
  shoulderL.position.set(-0.35, 1.35, 0);
  const shoulderR = new Mesh(new SphereGeometry(0.09, 16, 16), jointMat);
  shoulderR.position.set(0.35, 1.35, 0);
  solidMannequin.add(shoulderL, shoulderR);

  const armL = new Mesh(new CylinderGeometry(0.06, 0.05, 0.55, 12), solidHumanMat);
  armL.position.set(-0.41, 1.05, 0.02);
  armL.rotation.z = 0.18;
  const armR = new Mesh(new CylinderGeometry(0.06, 0.05, 0.55, 12), solidHumanMat);
  armR.position.set(0.41, 1.05, 0.02);
  armR.rotation.z = -0.18;
  solidMannequin.add(armL, armR);

  const foreArmL = new Mesh(new CylinderGeometry(0.05, 0.04, 0.48, 12), solidHumanMat);
  foreArmL.position.set(-0.46, 0.62, 0.05);
  const foreArmR = new Mesh(new CylinderGeometry(0.05, 0.04, 0.48, 12), solidHumanMat);
  foreArmR.position.set(0.46, 0.62, 0.05);
  solidMannequin.add(foreArmL, foreArmR);

  const solidPelvis = new Mesh(new CylinderGeometry(0.22, 0.18, 0.22, 16), solidHumanMat);
  solidPelvis.position.set(0, 0.75, 0);
  solidMannequin.add(solidPelvis);

  const legL = new Mesh(new CylinderGeometry(0.08, 0.05, 0.72, 12), solidHumanMat);
  legL.position.set(-0.12, 0.38, 0);
  const legR = new Mesh(new CylinderGeometry(0.08, 0.05, 0.72, 12), solidHumanMat);
  legR.position.set(0.12, 0.38, 0);
  solidMannequin.add(legL, legR);

  const haloMat = new MeshBasicMaterial({
    color: avatarSettings?.theme_color ? new Color(avatarSettings.theme_color) : 0xd70015,
    transparent: true,
    opacity: 0.9,
  });
  const haloMesh = new Mesh(new TorusGeometry(0.14, 0.005, 16, 48), haloMat);
  haloMesh.rotation.x = Math.PI / 2.2;
  haloMesh.position.set(0, 1.84, 0);
  avatarGroup.add(haloMesh);

  const chestMat = new MeshBasicMaterial({ color: 0xc85103, transparent: true, opacity: 0.95 });
  const chestCore = new Mesh(new OctahedronGeometry(0.038, 1), chestMat);
  chestCore.position.set(0, 1.25, 0.14);
  avatarGroup.add(chestCore);

  const soundWaveMat = new MeshBasicMaterial({ color: 0x0071a4, transparent: true, opacity: 0.0 });
  const soundWave = new Mesh(new RingGeometry(0.06, 0.08, 32), soundWaveMat);
  soundWave.position.set(0, 1.48, 0.15);
  avatarGroup.add(soundWave);

  const scanRingMat = new MeshBasicMaterial({
    color: 0x007d4f,
    transparent: true,
    opacity: 0.0,
    side: DoubleSide,
  });
  const scanRing = new Mesh(new RingGeometry(0.45, 0.52, 48), scanRingMat);
  scanRing.rotation.x = -Math.PI / 2;
  scanRing.position.set(0, 0.05, 0);
  avatarGroup.add(scanRing);

  const auraGroup = new Group();
  auraGroup.position.set(0, 1.15, 0);
  avatarGroup.add(auraGroup);

  const ring1 = new Mesh(
    new TorusGeometry(1.05, 0.005, 16, 80),
    new MeshBasicMaterial({ color: 0x0071e3, transparent: true, opacity: 0.4 }),
  );
  ring1.rotation.x = Math.PI / 2.4;
  auraGroup.add(ring1);

  const ring2 = new Mesh(
    new TorusGeometry(1.35, 0.004, 16, 100),
    new MeshBasicMaterial({ color: 0x0071a4, transparent: true, opacity: 0.35 }),
  );
  ring2.rotation.x = Math.PI / 2.1;
  auraGroup.add(ring2);

  const toolColors = [0x0d9488, 0x0071e3, 0x007d4f, 0xc85103, 0xd70015];
  const satellites: Mesh[] = [];
  for (let i = 0; i < 5; i++) {
    const sat = new Mesh(
      new SphereGeometry(0.035, 16, 16),
      new MeshBasicMaterial({ color: toolColors[i] }),
    );
    auraGroup.add(sat);
    satellites.push(sat);
  }

  return {
    scene,
    avatarGroup,
    spotlight,
    pedestalMat,
    pedestalRing,
    pedestalRingMat,
    innerRuneRing,
    innerRuneRingMat,
    stageVeilMat,
    mindParticleCount,
    mindParticleGeo,
    mindParticleMat,
    mindParticleData,
    solidMannequin,
    solidHumanMat,
    solidHead,
    solidChest,
    armL,
    armR,
    foreArmL,
    foreArmR,
    haloMesh,
    haloMat,
    chestCore,
    chestMat,
    soundWave,
    soundWaveMat,
    scanRing,
    scanRingMat,
    satellites,
  };
}

export function attachClonedGltfModel({
  sourceScene,
  animations,
  stage,
}: {
  sourceScene: Group;
  animations: AnimationClip[];
  stage: AvatarStageSceneObjects;
}): {
  model: Group;
  mixer: AnimationMixer | null;
  bones: Record<string, Object3D>;
} {
  const model = SkeletonUtils.clone(sourceScene) as Group;
  stage.avatarGroup.add(model);

  model.position.set(0, 0, 0);
  model.updateMatrixWorld(true);
  const box = new Box3().setFromObject(model);
  const size = box.getSize(new Vector3());
  if (size.y > 0.1) {
    model.scale.setScalar(1.55 / size.y);
  }

  model.updateMatrixWorld(true);
  const scaledBox = new Box3().setFromObject(model);
  model.position.y -= scaledBox.min.y - 0.04;
  model.position.x = 0;
  model.position.z = 0;

  stage.solidMannequin.visible = false;

  let mixer: AnimationMixer | null = null;
  if (animations && animations.length > 0) {
    mixer = new AnimationMixer(model);
    const idleClip =
      animations.find((a) => a.name.toLowerCase() === "idle") ||
      animations.find((a) => a.name.toLowerCase().includes("idle")) ||
      animations[0];
    if (idleClip) {
      mixer.clipAction(idleClip).play();
    }
  }

  const bones: Record<string, Object3D> = {};
  model.traverse((child) => {
    if (child instanceof Bone) {
      const cleanName = child.name.replace(/^mixamorig[:_]?/i, "");
      bones[cleanName] = child;
      bones[child.name] = child;
    }
    if (child instanceof Mesh && child.material) {
      child.material.side = FrontSide;
      if ("roughness" in child.material) {
        child.material.roughness = Math.max(0.3, child.material.roughness * 0.9);
      }
    }
  });

  if (!bones.RightArm && bones["UpperArm.R"]) bones.RightArm = bones["UpperArm.R"];
  if (!bones.RightForeArm && bones["LowerArm.R"]) bones.RightForeArm = bones["LowerArm.R"];
  if (!bones.LeftArm && bones["UpperArm.L"]) bones.LeftArm = bones["UpperArm.L"];
  if (!bones.LeftForeArm && bones["LowerArm.L"]) bones.LeftForeArm = bones["LowerArm.L"];
  if (!bones.Spine && bones["Torso"]) bones.Spine = bones["Torso"];
  if (!bones.Spine2 && bones["Abdomen"]) bones.Spine2 = bones["Abdomen"];

  const headBone = bones.Head || bones.head;
  if (headBone) {
    headBone.add(stage.haloMesh);
    stage.haloMesh.position.set(0, 0.16, 0);
    headBone.add(stage.soundWave);
    stage.soundWave.position.set(0, -0.05, 0.16);
  } else {
    stage.avatarGroup.add(stage.haloMesh);
    stage.haloMesh.position.set(0, 1.84, 0);
    stage.avatarGroup.add(stage.soundWave);
    stage.soundWave.position.set(0, 1.48, 0.15);
  }

  const chestBone = bones.Spine2 || bones.Spine || bones.spine2 || bones.spine;
  if (chestBone) {
    chestBone.add(stage.chestCore);
    stage.chestCore.position.set(0, 0.08, 0.12);
  } else {
    stage.avatarGroup.add(stage.chestCore);
    stage.chestCore.position.set(0, 1.25, 0.14);
  }

  return { model, mixer, bones };
}
