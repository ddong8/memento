import {
  ACESFilmicToneMapping,
  AdditiveBlending,
  Clock,
  Color,
  MathUtils,
  NormalBlending,
  PerspectiveCamera,
  Vector2,
  Vector3,
  WebGLRenderer,
} from "three";
import type {
  AnimationClip,
  AnimationMixer,
  BufferAttribute,
  Group,
  Mesh,
  Object3D,
} from "three";
import { GLTFLoader } from "three/examples/jsm/loaders/GLTFLoader.js";
import type { AvatarSettings } from "@/lib/api-client";
import { logWebDiagIfUnexpected } from "@/lib/diag-log";
import { disposeThreeScene } from "@/lib/three-dispose";
import type { CartoonAvatar } from "../CartoonAvatar3D";
import { avatarLookKey, DIM_COLORS, getCameraConfig, TRAIT_POSES } from "./constants";
import { attachClonedGltfModel, createAvatarStageScene, gltfAvatarCache } from "./scene-builder";
import type { StageMutableState } from "./types";

export interface AvatarStageController {
  ensureLoopRunning: () => void;
  applyAvatarAppearance: (settings: AvatarSettings | null | undefined) => void;
  setDarkMode: (isDark: boolean) => void;
  dispose: () => void;
}

export function mountAvatarStageRuntime({
  container,
  stateRef,
  createCartoonFigure,
  onViewModeChange,
  isDark = true,
}: {
  container: HTMLDivElement;
  stateRef: { current: StageMutableState };
  createCartoonFigure: (settings: AvatarSettings | null | undefined) => CartoonAvatar;
  onViewModeChange: (mode: "full" | "close") => void;
  isDark?: boolean;
}): AvatarStageController {
  const width = container.clientWidth || 600;
  const height = container.clientHeight || 500;
  const isMobile =
    typeof window !== "undefined" &&
    (window.innerWidth < 768 || /Mobi|Android|iPhone/i.test(navigator.userAgent));

  let currentCamMode: "full" | "close" = "full";
  const initialConfig = getCameraConfig(width, height, "full");
  const stage = createAvatarStageScene(isMobile, stateRef.current.avatarSettings, isDark);

  const camera = new PerspectiveCamera(initialConfig.fov, width / height, 0.1, 100);
  camera.position.set(...initialConfig.pos);
  const cameraTarget = new Vector3(0, initialConfig.targetY, 0);
  camera.lookAt(cameraTarget);

  const renderer = new WebGLRenderer({
    antialias: !isMobile,
    alpha: true,
    powerPreference: isMobile ? "low-power" : "default",
  });
  renderer.setSize(width, height);
  renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, isMobile ? 1.5 : 2));
  renderer.toneMapping = ACESFilmicToneMapping;
  renderer.toneMappingExposure = 1.38;
  container.appendChild(renderer.domElement);

  let isDisposed = false;
  let currentModel: Group | null = null;
  let currentLoadedKey: string | null = null;
  let activeMixer: AnimationMixer | null = null;
  let cartoonAvatar: CartoonAvatar | null = null;
  let bones: Record<string, Object3D> = {};

  const loadAvatarModel = (lookKeyNow: string) => {
    if (isDisposed) return;
    if (currentLoadedKey === lookKeyNow && currentModel) return;
    currentLoadedKey = lookKeyNow;
    const settings = stateRef.current.avatarSettings;
    const targetGender = settings?.gender || "male";

    if (stage.haloMesh.parent !== stage.avatarGroup) {
      stage.avatarGroup.add(stage.haloMesh);
      stage.haloMesh.position.set(0, 1.84, 0);
    }
    if (stage.chestCore.parent !== stage.avatarGroup) {
      stage.avatarGroup.add(stage.chestCore);
      stage.chestCore.position.set(0, 1.25, 0.14);
    }
    if (stage.soundWave.parent !== stage.avatarGroup) {
      stage.avatarGroup.add(stage.soundWave);
      stage.soundWave.position.set(0, 1.48, 0.15);
    }

    if (activeMixer) {
      activeMixer.stopAllAction();
      activeMixer = null;
    }
    if (currentModel) {
      stage.avatarGroup.remove(currentModel);
      currentModel = null;
    }
    if (cartoonAvatar) {
      cartoonAvatar.dispose();
      cartoonAvatar = null;
    }
    bones = {};

    if (targetGender !== "agent") {
      const cartoon = createCartoonFigure(settings);
      cartoonAvatar = cartoon;
      currentModel = cartoon.group;
      stage.avatarGroup.add(cartoon.group);
      stage.solidMannequin.visible = false;
      cartoon.head.add(stage.haloMesh);
      stage.haloMesh.position.set(0, 0.4, 0);
      cartoon.head.add(stage.soundWave);
      stage.soundWave.position.set(0, -0.1, 0.27);
      cartoon.chest.add(stage.chestCore);
      stage.chestCore.position.set(0, -0.02, 0.012);
      return;
    }

    const modelUrl = "/models/avatar_agent.glb";
    const applyLoaded = (sourceScene: Group, animations: AnimationClip[]) => {
      if (isDisposed || currentLoadedKey !== lookKeyNow) return;
      const attached = attachClonedGltfModel({ sourceScene, animations, stage });
      currentModel = attached.model;
      activeMixer = attached.mixer;
      bones = attached.bones;
    };

    const cached = gltfAvatarCache.get(modelUrl);
    if (cached) {
      applyLoaded(cached.scene, cached.animations);
      return;
    }

    stage.solidMannequin.visible = true;
    const loader = new GLTFLoader();
    loader.load(
      modelUrl,
      (gltf) => {
        if (isDisposed) {
          gltf.scene.traverse((obj) => {
            if ((obj as Mesh).geometry) (obj as Mesh).geometry.dispose();
            const mat = (obj as Mesh).material;
            if (mat) {
              if (Array.isArray(mat)) mat.forEach((m) => m.dispose());
              else mat.dispose();
            }
          });
          return;
        }
        gltfAvatarCache.set(modelUrl, { scene: gltf.scene, animations: gltf.animations || [] });
        applyLoaded(gltf.scene, gltf.animations || []);
      },
      undefined,
      (err) => {
        if (isDisposed) return;
        logWebDiagIfUnexpected("avatar3d:load-gltf", err, { modelUrl });
        stage.solidMannequin.visible = true;
      },
    );
  };

  const handleGenderSwitch = (e: Event) => {
    const g = (e as CustomEvent).detail;
    if (g) loadAvatarModel(g);
  };
  window.addEventListener("memento:switch-avatar-gender", handleGenderSwitch);
  loadAvatarModel(avatarLookKey(stateRef.current.avatarSettings));

  const mouse = new Vector2();
  let isDragging = false;
  let prevMouseX = 0;
  let targetRotationY = 0;
  let initialPinchDist = 0;
  let initialCamZ = camera.position.z;

  const camTransition = {
    active: false,
    targetZ: initialConfig.pos[2],
    targetCamY: initialConfig.pos[1],
    targetY: initialConfig.targetY,
  };

  const handlePointerDown = (e: MouseEvent) => {
    isDragging = true;
    prevMouseX = e.clientX;
  };
  const handlePointerUp = () => {
    isDragging = false;
  };
  const handlePointerMove = (e: MouseEvent) => {
    const rect = container.getBoundingClientRect();
    mouse.x = ((e.clientX - rect.left) / rect.width) * 2 - 1;
    mouse.y = -((e.clientY - rect.top) / rect.height) * 2 + 1;
    if (isDragging) {
      targetRotationY += (e.clientX - prevMouseX) * 0.0085;
      prevMouseX = e.clientX;
    }
  };
  const handleCamViewSwitch = (e: Event) => {
    const mode = (e as CustomEvent).detail as "full" | "close";
    currentCamMode = mode;
    const cfg = getCameraConfig(container.clientWidth, container.clientHeight, mode);
    camTransition.targetZ = cfg.pos[2];
    camTransition.targetCamY = cfg.pos[1];
    camTransition.targetY = cfg.targetY;
    camTransition.active = true;
  };
  window.addEventListener("memento:set-cam-view", handleCamViewSwitch);

  const handleWheel = (e: WheelEvent) => {
    e.preventDefault();
    camTransition.active = false;
    const newZ = Math.max(1.2, Math.min(6.5, camera.position.z + e.deltaY * 0.004));
    camera.position.z = newZ;
    const t = MathUtils.clamp((newZ - 1.8) / (4.2 - 1.8), 0, 1);
    cameraTarget.y = MathUtils.lerp(1.38, 0.98, t);
    camera.position.y = MathUtils.lerp(1.45, 1.08, t);
  };

  container.style.touchAction = "none";

  const handleDblClick = () => {
    const next = currentCamMode === "full" ? "close" : "full";
    currentCamMode = next;
    const cfg = getCameraConfig(container.clientWidth, container.clientHeight, next);
    camTransition.targetZ = cfg.pos[2];
    camTransition.targetCamY = cfg.pos[1];
    camTransition.targetY = cfg.targetY;
    camTransition.active = true;
    onViewModeChange(next);
  };

  const handleTouchStart = (e: TouchEvent) => {
    if (e.touches.length === 1) {
      isDragging = true;
      prevMouseX = e.touches[0].clientX;
      const rect = container.getBoundingClientRect();
      mouse.x = ((e.touches[0].clientX - rect.left) / rect.width) * 2 - 1;
      mouse.y = -((e.touches[0].clientY - rect.top) / rect.height) * 2 + 1;
    } else if (e.touches.length === 2) {
      isDragging = false;
      initialPinchDist = Math.hypot(
        e.touches[0].clientX - e.touches[1].clientX,
        e.touches[0].clientY - e.touches[1].clientY,
      );
      initialCamZ = camera.position.z;
    }
  };

  const handleTouchMove = (e: TouchEvent) => {
    if (isDragging && e.touches.length === 1) {
      targetRotationY += (e.touches[0].clientX - prevMouseX) * 0.0085;
      prevMouseX = e.touches[0].clientX;
      const rect = container.getBoundingClientRect();
      mouse.x = ((e.touches[0].clientX - rect.left) / rect.width) * 2 - 1;
      mouse.y = -((e.touches[0].clientY - rect.top) / rect.height) * 2 + 1;
    } else if (e.touches.length === 2 && initialPinchDist > 0) {
      camTransition.active = false;
      const currentDist = Math.hypot(
        e.touches[0].clientX - e.touches[1].clientX,
        e.touches[0].clientY - e.touches[1].clientY,
      );
      const newZ = Math.max(1.2, Math.min(6.5, initialCamZ * (initialPinchDist / (currentDist || 1))));
      camera.position.z = newZ;
      const t = MathUtils.clamp((newZ - 1.8) / (4.2 - 1.8), 0, 1);
      cameraTarget.y = MathUtils.lerp(1.38, 0.98, t);
      camera.position.y = MathUtils.lerp(1.45, 1.08, t);
    }
  };

  const handleTouchEnd = (e: TouchEvent) => {
    if (e.touches.length === 0) {
      isDragging = false;
      initialPinchDist = 0;
    }
  };

  container.addEventListener("mousedown", handlePointerDown);
  window.addEventListener("mouseup", handlePointerUp);
  container.addEventListener("mousemove", handlePointerMove);
  container.addEventListener("dblclick", handleDblClick);
  container.addEventListener("wheel", handleWheel, { passive: false });
  container.addEventListener("touchstart", handleTouchStart, { passive: false });
  container.addEventListener("touchmove", handleTouchMove, { passive: false });
  container.addEventListener("touchend", handleTouchEnd, { passive: false });

  let animId = 0;
  let isLoopRunning = false;
  const clock = new Clock();
  let isPageVisible = !document.hidden;
  let isElementIntersecting = true;
  const currentColor = new Color(0x0284c7);
  const targetColor = new Color(0x0284c7);
  const currentPose = {
    head: { x: 0, y: 0, z: 0 },
    spine: { x: 0, y: 0, z: 0 },
    spine2: { x: 0, y: 0, z: 0 },
    leftArm: { x: 0.1, y: 0, z: -1.18 },
    leftForeArm: { x: 0, y: 0.22, z: 0 },
    rightArm: { x: 0.1, y: 0, z: 1.18 },
    rightForeArm: { x: 0, y: -0.22, z: 0 },
  };
  let lastActiveMs = performance.now();
  let lastRenderMs = 0;

  const shouldRun = () => {
    const s = stateRef.current;
    if (!isPageVisible || !isElementIntersecting || s.isPaused) return false;
    if (!s.isPanelCollapsed && typeof window !== "undefined" && window.innerWidth < 1024) return false;
    if (isMobile && !isDragging && performance.now() - lastActiveMs > 20_000) return false;
    return true;
  };

  const animate = () => {
    if (!shouldRun()) {
      isLoopRunning = false;
      animId = 0;
      return;
    }
    isLoopRunning = true;
    animId = requestAnimationFrame(animate);

    const nowMs = performance.now();
    if (isMobile && !isDragging && nowMs - lastRenderMs < 30) return;
    lastRenderMs = nowMs;

    const s = stateRef.current;
    const delta = Math.min(clock.getDelta(), 0.1);
    const elapsed = clock.elapsedTime;
    const saccade = Math.sin(elapsed * 4.5) * 0.008 * Math.cos(elapsed * 2.1);
    const breath = Math.sin(elapsed * 2.2);

    if (s.pulseIntensity > 1.0) {
      s.pulseIntensity = MathUtils.lerp(s.pulseIntensity, 1.0, 0.05);
    }

    let nodAngle = 0;
    if (s.nodProgress > 0) {
      nodAngle = Math.sin(s.nodProgress * Math.PI) * 0.14;
      s.nodProgress = Math.max(0, s.nodProgress - 0.04);
    }

    const activeDim = s.activeDimension;
    targetColor.setHex(DIM_COLORS[activeDim] ?? 0x2563eb);
    currentColor.lerp(targetColor, 0.08);

    stage.haloMat.color.copy(currentColor);
    stage.chestMat.color.copy(currentColor);
    stage.spotlight.color.copy(currentColor);
    stage.pedestalRingMat.color.copy(currentColor);
    stage.stageVeilMat.color.copy(currentColor);
    stage.mindParticleMat.color.copy(currentColor);

    stage.pedestalRing.rotation.z = elapsed * 0.35;
    stage.innerRuneRing.rotation.z = -elapsed * 0.55;
    stage.stageVeilMat.opacity = 0.07 + Math.sin(elapsed * 2.2) * 0.03;

    const mindPosAttr = stage.mindParticleGeo.getAttribute("position") as BufferAttribute;
    const boost = s.pulseIntensity;
    for (let i = 0; i < stage.mindParticleCount; i++) {
      const d = stage.mindParticleData[i]!;
      const y = (d.yOffset + elapsed * d.speed * boost) % 1.95;
      const spiralAngle = d.angle + elapsed * 0.45;
      mindPosAttr.setXYZ(i, Math.cos(spiralAngle) * d.radius, y, Math.sin(spiralAngle) * d.radius);
    }
    mindPosAttr.needsUpdate = true;

    const targetPose = s.isIntercept ? TRAIT_POSES.intercept : TRAIT_POSES[activeDim] || TRAIT_POSES.all;
    const lerpSpeed = 0.07;
    currentPose.head.x = MathUtils.lerp(currentPose.head.x, targetPose.head.x, lerpSpeed);
    currentPose.head.y = MathUtils.lerp(currentPose.head.y, targetPose.head.y, lerpSpeed);
    currentPose.head.z = MathUtils.lerp(currentPose.head.z, targetPose.head.z, lerpSpeed);
    currentPose.spine.x = MathUtils.lerp(currentPose.spine.x, targetPose.spine.x, lerpSpeed);
    currentPose.spine2.x = MathUtils.lerp(currentPose.spine2.x, targetPose.spine2.x, lerpSpeed);
    currentPose.rightArm.x = MathUtils.lerp(currentPose.rightArm.x, targetPose.rightArm.x, lerpSpeed);
    currentPose.rightArm.y = MathUtils.lerp(currentPose.rightArm.y, targetPose.rightArm.y, lerpSpeed);
    currentPose.rightArm.z = MathUtils.lerp(currentPose.rightArm.z, targetPose.rightArm.z, lerpSpeed);
    currentPose.rightForeArm.x = MathUtils.lerp(currentPose.rightForeArm.x, targetPose.rightForeArm.x, lerpSpeed);
    currentPose.rightForeArm.y = MathUtils.lerp(currentPose.rightForeArm.y, targetPose.rightForeArm.y, lerpSpeed);
    currentPose.rightForeArm.z = MathUtils.lerp(currentPose.rightForeArm.z, targetPose.rightForeArm.z, lerpSpeed);
    currentPose.leftArm.x = MathUtils.lerp(currentPose.leftArm.x, targetPose.leftArm.x, lerpSpeed);
    currentPose.leftArm.y = MathUtils.lerp(currentPose.leftArm.y, targetPose.leftArm.y, lerpSpeed);
    currentPose.leftArm.z = MathUtils.lerp(currentPose.leftArm.z, targetPose.leftArm.z, lerpSpeed);
    currentPose.leftForeArm.x = MathUtils.lerp(currentPose.leftForeArm.x, targetPose.leftForeArm.x, lerpSpeed);
    currentPose.leftForeArm.y = MathUtils.lerp(currentPose.leftForeArm.y, targetPose.leftForeArm.y, lerpSpeed);
    currentPose.leftForeArm.z = MathUtils.lerp(currentPose.leftForeArm.z, targetPose.leftForeArm.z, lerpSpeed);

    if (activeMixer) activeMixer.update(delta);

    if (cartoonAvatar) {
      cartoonAvatar.update({
        elapsed,
        dimension: s.isIntercept ? "intercept" : activeDim,
        lookX: mouse.x,
        lookY: mouse.y,
        nod: nodAngle,
        follow: !isDragging,
      });
    }

    if (bones.Head && !isDragging) {
      const lookMult = currentLoadedKey === "male" ? -1 : 1;
      bones.Head.rotation.x = currentPose.head.x - mouse.y * 0.18 + nodAngle + saccade;
      bones.Head.rotation.y = currentPose.head.y + lookMult * mouse.x * 0.28 + saccade;
      bones.Head.rotation.z = currentPose.head.z;
    }
    if (!activeMixer) {
      if (bones.Spine) bones.Spine.rotation.x = currentPose.spine.x + breath * 0.02;
      if (bones.Spine2) bones.Spine2.rotation.x = currentPose.spine2.x + breath * 0.02;
      if (bones.RightArm) {
        bones.RightArm.rotation.x = currentPose.rightArm.x + breath * 0.015;
        bones.RightArm.rotation.y = currentPose.rightArm.y;
        bones.RightArm.rotation.z = currentPose.rightArm.z;
      }
      if (bones.RightForeArm) {
        bones.RightForeArm.rotation.x = currentPose.rightForeArm.x;
        bones.RightForeArm.rotation.y = currentPose.rightForeArm.y;
        bones.RightForeArm.rotation.z = currentPose.rightForeArm.z;
      }
      if (bones.LeftArm) {
        bones.LeftArm.rotation.x = currentPose.leftArm.x + breath * 0.015;
        bones.LeftArm.rotation.y = currentPose.leftArm.y;
        bones.LeftArm.rotation.z = currentPose.leftArm.z;
      }
      if (bones.LeftForeArm) {
        bones.LeftForeArm.rotation.x = currentPose.leftForeArm.x;
        bones.LeftForeArm.rotation.y = currentPose.leftForeArm.y;
        bones.LeftForeArm.rotation.z = currentPose.leftForeArm.z;
      }
    }

    if (stage.solidMannequin.visible) {
      stage.solidChest.scale.set(1 + breath * 0.025, 1 + breath * 0.015, 1 + breath * 0.03);
      stage.solidHead.rotation.y = currentPose.head.y + mouse.x * 0.25;
      stage.solidHead.rotation.x = currentPose.head.x - mouse.y * 0.16 + nodAngle;
      stage.armR.rotation.z = currentPose.rightArm.z;
      stage.armR.rotation.x = currentPose.rightArm.x;
      stage.foreArmR.rotation.z = currentPose.rightForeArm.z;
      stage.foreArmR.rotation.x = currentPose.rightForeArm.x;
      stage.armL.rotation.z = currentPose.leftArm.z;
      stage.armL.rotation.x = currentPose.leftArm.x;
      stage.foreArmL.rotation.z = currentPose.leftForeArm.z;
      stage.foreArmL.rotation.x = currentPose.leftForeArm.x;
    }

    if (activeDim === "communication") {
      const wavePhase = (elapsed * 2.5) % 1;
      stage.soundWave.scale.setScalar(1 + wavePhase * 1.8);
      stage.soundWaveMat.opacity = Math.max(0, (1 - wavePhase) * 0.85);
    } else {
      stage.soundWaveMat.opacity = 0;
    }

    if (activeDim === "execution") {
      const scanPhase = (elapsed * 0.8) % 1;
      stage.scanRing.position.y = 0.05 + scanPhase * 1.7;
      stage.scanRingMat.opacity = Math.sin(scanPhase * Math.PI) * 0.6;
    } else {
      stage.scanRingMat.opacity = 0;
    }

    const speedMultiplier = activeDim === "tech" ? 2.5 : activeDim === "evolution" ? 3.0 : 1.0;
    const orbitSpeed = (0.65 * speedMultiplier + (s.pulseIntensity - 1.0) * 0.8) * elapsed;
    stage.satellites.forEach((sat, idx) => {
      const angle = orbitSpeed + (idx * Math.PI * 2) / 5;
      sat.position.set(Math.cos(angle) * 1.35, Math.sin(angle * 2) * 0.08, Math.sin(angle) * 1.35);
    });

    stage.haloMesh.rotation.z = elapsed * (activeDim === "brain" ? 1.5 : 0.4);
    const haloBaseScale = 1 + Math.sin(elapsed * 2.5) * 0.05;
    stage.haloMesh.scale.setScalar(haloBaseScale * s.pulseIntensity * (activeDim === "brain" ? 1.15 : 1.0));

    stage.chestCore.rotation.x = elapsed * (activeDim === "tech" ? 3.2 : 1.2);
    stage.chestCore.rotation.y = elapsed * (activeDim === "tech" ? 4.0 : 1.6);
    stage.chestCore.scale.setScalar(s.pulseIntensity * (activeDim === "tech" ? 1.3 : 1.0));

    if (s.isRotating && !isDragging) {
      targetRotationY += 0.005;
    }
    stage.avatarGroup.rotation.y = MathUtils.lerp(stage.avatarGroup.rotation.y, targetRotationY, 0.14);

    if (camTransition.active) {
      camera.position.z = MathUtils.lerp(camera.position.z, camTransition.targetZ, 0.12);
      camera.position.y = MathUtils.lerp(camera.position.y, camTransition.targetCamY, 0.12);
      cameraTarget.y = MathUtils.lerp(cameraTarget.y, camTransition.targetY, 0.12);
      if (
        Math.abs(camera.position.z - camTransition.targetZ) < 0.01 &&
        Math.abs(camera.position.y - camTransition.targetCamY) < 0.01 &&
        Math.abs(cameraTarget.y - camTransition.targetY) < 0.01
      ) {
        camera.position.z = camTransition.targetZ;
        camera.position.y = camTransition.targetCamY;
        cameraTarget.y = camTransition.targetY;
        camTransition.active = false;
      }
    }

    camera.lookAt(cameraTarget);
    renderer.render(stage.scene, camera);
  };

  const ensureLoopRunning = () => {
    lastActiveMs = performance.now();
    if (!isLoopRunning && shouldRun()) {
      isLoopRunning = true;
      clock.getDelta();
      animId = requestAnimationFrame(animate);
    }
  };

  const markActive = () => {
    lastActiveMs = performance.now();
    ensureLoopRunning();
  };
  container.addEventListener("pointerdown", markActive, { passive: true });
  container.addEventListener("touchstart", markActive, { passive: true });

  const handleVisibilityChange = () => {
    isPageVisible = !document.hidden;
    ensureLoopRunning();
  };
  document.addEventListener("visibilitychange", handleVisibilityChange);

  let intersectionObserver: IntersectionObserver | null = null;
  if (typeof window !== "undefined" && "IntersectionObserver" in window) {
    intersectionObserver = new IntersectionObserver(
      ([entry]) => {
        isElementIntersecting = entry.isIntersecting;
        ensureLoopRunning();
      },
      { threshold: 0.05 },
    );
    intersectionObserver.observe(container);
  }

  ensureLoopRunning();

  let lastW = width;
  let lastH = height;
  const handleResize = () => {
    const newW = container.clientWidth;
    const newH = container.clientHeight;
    if (newW <= 0 || newH <= 0 || (newW === lastW && newH === lastH)) return;
    lastW = newW;
    lastH = newH;
    const cfg = getCameraConfig(newW, newH, currentCamMode);
    camera.aspect = newW / newH;
    camera.fov = cfg.fov;
    camera.position.set(camera.position.x, cfg.pos[1], cfg.pos[2]);
    cameraTarget.set(0, cfg.targetY, 0);
    camera.updateProjectionMatrix();
    camera.lookAt(cameraTarget);
    renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, isMobile ? 1.5 : 2));
    renderer.setSize(newW, newH);
  };

  const resizeObserver = new ResizeObserver(handleResize);
  resizeObserver.observe(container);

  const applyAvatarAppearance = (settings: AvatarSettings | null | undefined) => {
    if (!settings) return;
    if (settings.outfit_color) {
      try {
        stage.solidHumanMat.color.set(settings.outfit_color);
      } catch (err) {
        logWebDiagIfUnexpected("avatar3d:set-outfit-color", err);
      }
    }
    if (settings.gender === "agent") {
      stage.solidHumanMat.metalness = 0.92;
      stage.solidHumanMat.roughness = 0.15;
    } else {
      stage.solidHumanMat.metalness = 0.65;
      stage.solidHumanMat.roughness = 0.3;
    }
    if (settings.theme_color) {
      try {
        stage.haloMat.color.set(settings.theme_color);
      } catch (err) {
        logWebDiagIfUnexpected("avatar3d:set-theme-color", err);
      }
    }
  };

  const dispose = () => {
    isDisposed = true;
    if (animId) cancelAnimationFrame(animId);
    isLoopRunning = false;
    if (activeMixer) {
      activeMixer.stopAllAction();
      activeMixer = null;
    }
    if (currentModel) {
      stage.avatarGroup.remove(currentModel);
      currentModel = null;
    }
    cartoonAvatar?.dispose();
    cartoonAvatar = null;
    currentLoadedKey = null;
    window.removeEventListener("memento:switch-avatar-gender", handleGenderSwitch);
    window.removeEventListener("memento:set-cam-view", handleCamViewSwitch);
    resizeObserver.disconnect();
    intersectionObserver?.disconnect();
    document.removeEventListener("visibilitychange", handleVisibilityChange);
    container.removeEventListener("pointerdown", markActive);
    container.removeEventListener("mousedown", handlePointerDown);
    window.removeEventListener("mouseup", handlePointerUp);
    container.removeEventListener("mousemove", handlePointerMove);
    container.removeEventListener("dblclick", handleDblClick);
    container.removeEventListener("wheel", handleWheel);
    container.removeEventListener("touchstart", handleTouchStart);
    container.removeEventListener("touchstart", markActive);
    container.removeEventListener("touchmove", handleTouchMove);
    container.removeEventListener("touchend", handleTouchEnd);
    if (renderer.domElement && container.contains(renderer.domElement)) {
      container.removeChild(renderer.domElement);
    }
    disposeThreeScene(stage.scene, renderer);
  };

  const setDarkMode = (dark: boolean) => {
    const blending = dark ? AdditiveBlending : NormalBlending;
    stage.pedestalMat.color.setHex(dark ? 0x1c1c1e : 0xe5e5ea);
    stage.pedestalMat.metalness = dark ? 0.72 : 0.25;
    stage.pedestalMat.roughness = dark ? 0.28 : 0.36;
    stage.pedestalMat.needsUpdate = true;

    stage.pedestalRingMat.opacity = dark ? 0.75 : 0.65;
    stage.pedestalRingMat.blending = blending;
    stage.pedestalRingMat.needsUpdate = true;

    stage.innerRuneRingMat.color.setHex(dark ? 0x64d2ff : 0x0071a4);
    stage.innerRuneRingMat.opacity = dark ? 0.45 : 0.38;
    stage.innerRuneRingMat.blending = blending;
    stage.innerRuneRingMat.needsUpdate = true;

    stage.stageVeilMat.color.setHex(dark ? 0x0284c7 : 0x0071e3);
    stage.stageVeilMat.opacity = dark ? 0.09 : 0.055;
    stage.stageVeilMat.blending = blending;
    stage.stageVeilMat.needsUpdate = true;

    stage.mindParticleMat.color.setHex(dark ? 0x0d9488 : 0x0071a4);
    stage.mindParticleMat.opacity = dark ? 0.75 : 0.48;
    stage.mindParticleMat.blending = blending;
    stage.mindParticleMat.needsUpdate = true;

    ensureLoopRunning();
  };

  return { ensureLoopRunning, applyAvatarAppearance, setDarkMode, dispose };
}
