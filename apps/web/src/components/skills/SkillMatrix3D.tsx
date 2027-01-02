"use client";

import { useEffect, useRef, useState } from "react";
import {
  ACESFilmicToneMapping,
  AdditiveBlending,
  AmbientLight,
  BufferAttribute,
  BufferGeometry,
  CanvasTexture,
  CircleGeometry,
  Clock,
  Color,
  CylinderGeometry,
  DirectionalLight,
  DodecahedronGeometry,
  DoubleSide,
  Float32BufferAttribute,
  FogExp2,
  Group,
  IcosahedronGeometry,
  LineBasicMaterial,
  LineSegments,
  LinearFilter,
  MathUtils,
  Mesh,
  MeshBasicMaterial,
  MeshStandardMaterial,
  NormalBlending,
  OctahedronGeometry,
  PerspectiveCamera,
  PointLight,
  Points,
  PointsMaterial,
  Raycaster,
  RingGeometry,
  Scene,
  Sprite,
  SpriteMaterial,
  TorusGeometry,
  Vector2,
  Vector3,
  WebGLRenderer,
} from "three";
import type {
  Texture,
} from "three";
import { Icon } from "@/components/aurora/Icon";
import { ErrorBoundary } from "@/components/aurora/ErrorBoundary";
import { LruMap } from "@/lib/lru-map";
import { useTheme } from "@/lib/theme-context";
import { disposeThreeScene } from "@/lib/three-dispose";

export interface SkillItem {
  id?: string;
  slug?: string;
  title?: string;
  description?: string;
  status?: string;
  version?: number;
  body?: string;
  results?: Record<string, unknown>;
}

interface SkillMatrix3DProps {
  skills: SkillItem[];
  selectedSlug?: string | null;
  onSelectSkill?: (skill: SkillItem | null) => void;
  isPanelCollapsed?: boolean;
  onToggleCollapse?: () => void;
  onToggleFullscreen?: () => void;
  isPaused?: boolean;
  className?: string;
}

const TERMINAL_TARGETS = [
  { id: "claude_code", label: "Claude Code", color: 0xc85103, colorHex: "#C85103" },
  { id: "antigravity", label: "Antigravity", color: 0x0071e3, colorHex: "#0071E3" },
  { id: "codex", label: "Codex", color: 0x007d4f, colorHex: "#007D4F" },
  { id: "workbuddy", label: "WorkBuddy", color: 0x0d9488, colorHex: "#0D9488" },
  { id: "openclaw", label: "OpenClaw", color: 0x0071a4, colorHex: "#0071A4" },
  { id: "hermes", label: "Hermes", color: 0xd70015, colorHex: "#D70015" },
  { id: "alma", label: "Alma", color: 0x9a6700, colorHex: "#9A6700" },
];

// 模块级 2D Canvas 纹理 LRU 缓存池（有界上限 + 淘汰自动 dispose GPU 纹理）
const MAX_SKILL_TEXTURE_CACHE = 300;
const skillTextTextureCache = new LruMap<string, CanvasTexture>(MAX_SKILL_TEXTURE_CACHE, (tex) => tex.dispose());
const terminalLabelTextureCache = new LruMap<string, CanvasTexture>(MAX_SKILL_TEXTURE_CACHE, (tex) => tex.dispose());
let activeSkillMatrixInstances = 0;

/** Create crisp 3D text billboard sprite for skill cores */
/** Skill names shown all the time; the others appear on hover / selection. */
const SKILL_LABELS = 10;

function resolveSansFontFamily(): string {
  if (typeof window !== "undefined" && typeof document !== "undefined") {
    const cssFont = window.getComputedStyle(document.documentElement).getPropertyValue("--font-sans").trim();
    if (cssFont) return cssFont;
  }
  return '-apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei UI", sans-serif';
}

function createSkillTextSprite(title: string, version: number, isPublished: boolean, isDark: boolean): Sprite {
  const displayTitle = title.length > 10 ? title.slice(0, 9) + "…" : title;
  const cacheKey = `${displayTitle}|${version}|${isPublished ? 1 : 0}|${isDark ? "d" : "l"}`;
  let texture = skillTextTextureCache.get(cacheKey);

  if (!texture) {
    const canvas = document.createElement("canvas");
    canvas.width = 256;
    canvas.height = 64;
    const ctx = canvas.getContext("2d");
    if (ctx) {
      ctx.clearRect(0, 0, 256, 64);

      // Theme-aware Apple glass pill background
      ctx.fillStyle = isDark ? "rgba(28, 28, 30, 0.90)" : "rgba(255, 255, 255, 0.94)";
      ctx.beginPath();
      ctx.roundRect(8, 10, 240, 44, 22);
      ctx.fill();

      const accentHex = isPublished
        ? (isDark ? "#34D860" : "#007D4F")
        : (isDark ? "#FFB340" : "#AD5200");
      ctx.strokeStyle = accentHex;
      ctx.lineWidth = 1.8;
      ctx.stroke();

      // Status dot
      ctx.fillStyle = accentHex;
      ctx.beginPath();
      ctx.arc(25, 32, 4.5, 0, Math.PI * 2);
      ctx.fill();

      // Text content using root system --font-sans stack
      ctx.fillStyle = isDark ? "#F5F5F7" : "#1D1D1F";
      ctx.font = `bold 16px ${resolveSansFontFamily()}`;
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";

      ctx.fillText(`${displayTitle} · v${version}`, 134, 32);
    }

    texture = new CanvasTexture(canvas);
    texture.minFilter = LinearFilter;
    texture.magFilter = LinearFilter;
    texture.generateMipmaps = false;
    skillTextTextureCache.set(cacheKey, texture);
  }

  const spriteMat = new SpriteMaterial({
    map: texture,
    transparent: true,
    depthWrite: false,
  });
  const sprite = new Sprite(spriteMat);
  sprite.scale.set(1.55, 0.39, 1);
  return sprite;
}

/** Create 3D floating nameplate sprite for the terminal altars */
function createTerminalLabelSprite(label: string, colorHex: string, isDark: boolean): Sprite {
  const cacheKey = `${label}|${colorHex}|${isDark ? "d" : "l"}`;
  let texture = terminalLabelTextureCache.get(cacheKey);

  if (!texture) {
    const canvas = document.createElement("canvas");
    canvas.width = 192;
    canvas.height = 48;
    const ctx = canvas.getContext("2d");
    if (ctx) {
      ctx.clearRect(0, 0, 192, 48);

      ctx.fillStyle = isDark ? "rgba(28, 28, 30, 0.90)" : "rgba(255, 255, 255, 0.94)";
      ctx.beginPath();
      ctx.roundRect(10, 8, 172, 32, 16);
      ctx.fill();

      ctx.strokeStyle = colorHex;
      ctx.lineWidth = 1.6;
      ctx.stroke();

      ctx.fillStyle = colorHex;
      ctx.beginPath();
      ctx.arc(24, 24, 3.8, 0, Math.PI * 2);
      ctx.fill();

      ctx.fillStyle = isDark ? "#F5F5F7" : "#1D1D1F";
      ctx.font = `bold 14px ${resolveSansFontFamily()}`;
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      ctx.fillText(label, 102, 24);
    }

    texture = new CanvasTexture(canvas);
    texture.minFilter = LinearFilter;
    texture.magFilter = LinearFilter;
    texture.generateMipmaps = false;
    terminalLabelTextureCache.set(cacheKey, texture);
  }

  const spriteMat = new SpriteMaterial({
    map: texture,
    transparent: true,
    depthWrite: false,
  });
  const sprite = new Sprite(spriteMat);
  sprite.scale.set(1.22, 0.31, 1);
  return sprite;
}

interface SkillSceneContext {
  skillRoot: Group;
  skillMeshMap: Map<string, Mesh>;
  skillShellMap: Map<string, Mesh>;
  skillMeshList: Mesh[];
  sharedGeos: {
    oct: OctahedronGeometry;
    dodec: DodecahedronGeometry;
    icosa: IcosahedronGeometry;
    cage: IcosahedronGeometry;
  };
}

function SkillMatrix3DInner({
  skills,
  selectedSlug,
  onSelectSkill,
  isPanelCollapsed,
  onToggleCollapse,
  onToggleFullscreen,
  isPaused = false,
  className = "",
}: SkillMatrix3DProps) {
  const { theme } = useTheme();
  const isDark = theme === "dark";

  const containerRef = useRef<HTMLDivElement>(null);
  const [hoveredSkill, setHoveredSkill] = useState<SkillItem | null>(null);
  const [isRotating, setIsRotating] = useState(true);

  // 移动端展开管理抽屉遮挡 3D 舞台时，自动暂停背后不可见的 WebGL 渲染
  const effectivePaused =
    isPaused || (!isPanelCollapsed && typeof window !== "undefined" && window.innerWidth < 1024);

  const isPausedRef = useRef(effectivePaused);
  const isRotatingRef = useRef(isRotating);

  const hoveredSlugRef = useRef<string | null>(null);
  // Skills whose name always shows (the most refined few); the rest show on hover / selection. Every
  // label at once piled up into an unreadable block.
  const labelSlugsRef = useRef<Set<string>>(new Set());

  const onSelectSkillRef = useRef(onSelectSkill);
  const selectedSlugRef = useRef(selectedSlug);

  useEffect(() => {
    isPausedRef.current = effectivePaused;
    isRotatingRef.current = isRotating;
    onSelectSkillRef.current = onSelectSkill;
    selectedSlugRef.current = selectedSlug;
  }, [effectivePaused, isRotating, onSelectSkill, selectedSlug]);

  const resetCameraRef = useRef<() => void>(() => {});
  const ensureLoopRunningRef = useRef<() => void>(() => {});
  const lastInteractionTimeRef = useRef<number>(0);
  const sceneCtxRef = useRef<SkillSceneContext | null>(null);

  // 当从后台切换回当前路由或收起移动端抽屉（effectivePaused 变为 false）时，立即唤醒渲染循环
  useEffect(() => {
    if (!effectivePaused) {
      lastInteractionTimeRef.current = Date.now();
      ensureLoopRunningRef.current();
    }
  }, [effectivePaused, skills, selectedSlug, isRotating, isDark]);

  // 1. 创建 WebGLRenderer 与基础星盘底座（仅在挂载或明暗主题切换时重建，绝不随 skills 数据变化销毁重建）
  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;
    activeSkillMatrixInstances += 1;
    const stageBlending = isDark ? AdditiveBlending : NormalBlending;

    const width = container.clientWidth || 600;
    const height = container.clientHeight || 460;

    // Detect mobile device for performance optimization
    const isMobile =
      typeof window !== "undefined" &&
      (window.innerWidth < 768 || /Mobi|Android|iPhone/i.test(navigator.userAgent));

    // 1. Scene, Camera, Renderer
    const scene = new Scene();
    scene.fog = new FogExp2(isDark ? 0x141416 : 0xf5f5f7, isDark ? 0.032 : 0.024);

    const camera = new PerspectiveCamera(44, width / height, 0.1, 100);
    camera.position.set(0, 5.0, 11.0);

    const renderer = new WebGLRenderer({
      antialias: !isMobile,
      alpha: true,
      powerPreference: isMobile ? "low-power" : "default",
    });
    renderer.setSize(width, height);
    renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, isMobile ? 1.5 : 2));
    renderer.toneMapping = ACESFilmicToneMapping;
    renderer.toneMappingExposure = isDark ? 1.25 : 1.12;
    container.innerHTML = "";
    container.appendChild(renderer.domElement);

    // 2. Studio Lights (Apple Porcelain Light vs Neutral Graphite Dark)
    const ambientLight = new AmbientLight(0xffffff, isDark ? 0.78 : 1.38);
    scene.add(ambientLight);

    const centerPointLight = new PointLight(isDark ? 0x70bcff : 0x0071e3, isDark ? 3.6 : 2.0, 24);
    centerPointLight.position.set(0, 2.2, 0);
    scene.add(centerPointLight);

    const blueDirLight = new DirectionalLight(isDark ? 0x70bcff : 0xffffff, isDark ? 1.35 : 1.65);
    blueDirLight.position.set(4, 10, 6);
    scene.add(blueDirLight);

    const warmRimLight = new DirectionalLight(isDark ? 0xffb340 : 0xe5e5ea, isDark ? 0.75 : 0.88);
    warmRimLight.position.set(-5, 6, -5);
    scene.add(warmRimLight);

    // 3. Radial Holographic Astrolabe Floor
    const astrolabeGroup = new Group();
    astrolabeGroup.position.y = -0.04;
    scene.add(astrolabeGroup);

    const baseDiscGeo = new CircleGeometry(4.8, 64);
    const baseDiscMat = new MeshBasicMaterial({
      color: isDark ? 0x1c1c1e : 0xe5e5ea,
      transparent: true,
      opacity: isDark ? 0.68 : 0.62,
      side: DoubleSide,
    });
    const baseDisc = new Mesh(baseDiscGeo, baseDiscMat);
    baseDisc.rotation.x = -Math.PI / 2;
    astrolabeGroup.add(baseDisc);

    const outerRingGeo = new RingGeometry(4.16, 4.24, 96);
    const outerRingMat = new MeshBasicMaterial({
      color: 0x0071e3,
      side: DoubleSide,
      transparent: true,
      opacity: isDark ? 0.45 : 0.34,
      blending: stageBlending,
    });
    const platformRing = new Mesh(outerRingGeo, outerRingMat);
    platformRing.rotation.x = Math.PI / 2;
    astrolabeGroup.add(platformRing);

    const midRingGeo = new RingGeometry(2.18, 2.23, 72);
    const midRingMat = new MeshBasicMaterial({
      color: isDark ? 0x64d2ff : 0x8e8e93,
      side: DoubleSide,
      transparent: true,
      opacity: isDark ? 0.30 : 0.32,
      blending: stageBlending,
    });
    const midRing = new Mesh(midRingGeo, midRingMat);
    midRing.rotation.x = Math.PI / 2;
    astrolabeGroup.add(midRing);

    const innerHubGeo = new RingGeometry(0.65, 0.78, 48);
    const innerHubMat = new MeshBasicMaterial({
      color: isDark ? 0x34d860 : 0x007d4f,
      side: DoubleSide,
      transparent: true,
      opacity: isDark ? 0.45 : 0.36,
      blending: stageBlending,
    });
    const innerHubRing = new Mesh(innerHubGeo, innerHubMat);
    innerHubRing.rotation.x = Math.PI / 2;
    astrolabeGroup.add(innerHubRing);

    // Ambient floating dust around the skill matrix
    const dustCount = isMobile ? 120 : 200;
    const dustGeo = new BufferGeometry();
    const dustPos = new Float32Array(dustCount * 3);
    for (let i = 0; i < dustCount; i++) {
      const r = 1.0 + Math.random() * 5.2;
      const a = Math.random() * Math.PI * 2;
      dustPos[i * 3] = Math.cos(a) * r;
      dustPos[i * 3 + 1] = Math.random() * 3.6;
      dustPos[i * 3 + 2] = Math.sin(a) * r;
    }
    dustGeo.setAttribute("position", new BufferAttribute(dustPos, 3));
    const dustMat = new PointsMaterial({
      color: isDark ? 0x70bcff : 0x8e8e93,
      size: isDark ? 0.08 : 0.075,
      transparent: true,
      opacity: isDark ? 0.50 : 0.36,
      blending: stageBlending,
    });
    const dustPoints = new Points(dustGeo, dustMat);
    scene.add(dustPoints);

    // 4. Terminal Energy Altars
    const terminalAltarGroup = new Group();
    scene.add(terminalAltarGroup);

    const altarPositions: Vector3[] = [];
    const altarBeacons: Mesh[] = [];
    const altarPillars: MeshBasicMaterial[] = [];
    const railPoints: number[] = [];
    const railColors: number[] = [];

    const sharedAltarGeo = new CylinderGeometry(0.56, 0.68, 0.24, 32);
    const sharedRimGeo = new TorusGeometry(0.57, 0.028, 16, 48);
    const sharedPillarGeo = new CylinderGeometry(0.38, 0.5, 1.35, 24, 1, true);
    const sharedBeaconGeo = new OctahedronGeometry(0.18, 0);
    const railCenterColor = new Color(isDark ? 0x64d2ff : 0x8e8e93);

    TERMINAL_TARGETS.forEach((target, idx) => {
      const angle = (idx / TERMINAL_TARGETS.length) * Math.PI * 2;
      const radius = 4.2;
      const pos = new Vector3(Math.cos(angle) * radius, 0, Math.sin(angle) * radius);
      altarPositions.push(pos);

      railPoints.push(0, 0.01, 0, pos.x, 0.01, pos.z);
      const tc = new Color(target.color);
      railColors.push(railCenterColor.r, railCenterColor.g, railCenterColor.b, tc.r, tc.g, tc.b);

      const altarMat = new MeshStandardMaterial({
        color: isDark ? 0x2c2c2e : 0xffffff,
        roughness: 0.32,
        metalness: isDark ? 0.82 : 0.28,
      });
      const altarMesh = new Mesh(sharedAltarGeo, altarMat);
      altarMesh.position.copy(pos);

      const rimMat = new MeshBasicMaterial({ color: target.color });
      const rimMesh = new Mesh(sharedRimGeo, rimMat);
      rimMesh.rotation.x = Math.PI / 2;
      rimMesh.position.y = 0.13;
      altarMesh.add(rimMesh);

      const pillarMat = new MeshBasicMaterial({
        color: target.color,
        transparent: true,
        opacity: isDark ? 0.12 : 0.14,
        side: DoubleSide,
        blending: stageBlending,
        depthWrite: false,
      });
      const pillarMesh = new Mesh(sharedPillarGeo, pillarMat);
      pillarMesh.position.y = 0.78;
      altarMesh.add(pillarMesh);
      altarPillars.push(pillarMat);

      const beaconMat = new MeshStandardMaterial({
        color: target.color,
        emissive: target.color,
        emissiveIntensity: isDark ? 0.85 : 0.25,
        roughness: isDark ? 0.2 : 0.24,
        metalness: isDark ? 0.8 : 0.42,
      });
      const beaconMesh = new Mesh(sharedBeaconGeo, beaconMat);
      beaconMesh.position.y = 0.48;
      altarMesh.add(beaconMesh);
      altarBeacons.push(beaconMesh);

      const labelSprite = createTerminalLabelSprite(target.label, target.colorHex, isDark);
      labelSprite.position.set(0, 0.92, 0);
      altarMesh.add(labelSprite);

      terminalAltarGroup.add(altarMesh);
    });

    const railGeo = new BufferGeometry();
    railGeo.setAttribute("position", new Float32BufferAttribute(railPoints, 3));
    railGeo.setAttribute("color", new Float32BufferAttribute(railColors, 3));
    const railMat = new LineBasicMaterial({
      vertexColors: true,
      transparent: true,
      opacity: isDark ? 0.42 : 0.38,
      blending: stageBlending,
    });
    const railLines = new LineSegments(railGeo, railMat);
    astrolabeGroup.add(railLines);

    // 5. Skill Polyhedral Cores Root Group & Shared Geometries
    const skillRoot = new Group();
    scene.add(skillRoot);

    const sharedGeos = {
      oct: new OctahedronGeometry(0.4),
      dodec: new DodecahedronGeometry(0.37),
      icosa: new IcosahedronGeometry(0.35),
      cage: new IcosahedronGeometry(0.5, 1),
    };

    const skillMeshMap = new Map<string, Mesh>();
    const skillShellMap = new Map<string, Mesh>();
    const skillMeshList: Mesh[] = [];

    sceneCtxRef.current = {
      skillRoot,
      skillMeshMap,
      skillShellMap,
      skillMeshList,
      sharedGeos,
    };

    // 6. Injection Energy Beams & Flowing Photon Stream to Terminals
    const beamGeo = new BufferGeometry();
    const beamPositions = new Float32Array(TERMINAL_TARGETS.length * 6);
    beamGeo.setAttribute("position", new BufferAttribute(beamPositions, 3));
    const beamMat = new LineBasicMaterial({
      color: isDark ? 0x70bcff : 0x0071e3,
      transparent: true,
      opacity: isDark ? 0.22 : 0.26,
      blending: stageBlending,
    });
    const beamLines = new LineSegments(beamGeo, beamMat);
    scene.add(beamLines);

    const pulsesPerTerminal = 3;
    const streamParticleCount = TERMINAL_TARGETS.length * pulsesPerTerminal;
    const streamGeo = new BufferGeometry();
    const streamPositions = new Float32Array(streamParticleCount * 3);
    const streamColors = new Float32Array(streamParticleCount * 3);
    TERMINAL_TARGETS.forEach((t, tIdx) => {
      const c = new Color(t.color);
      for (let k = 0; k < pulsesPerTerminal; k++) {
        const idx = (tIdx * pulsesPerTerminal + k) * 3;
        streamColors[idx] = c.r;
        streamColors[idx + 1] = c.g;
        streamColors[idx + 2] = c.b;
      }
    });
    streamGeo.setAttribute("position", new BufferAttribute(streamPositions, 3));
    streamGeo.setAttribute("color", new BufferAttribute(streamColors, 3));
    const streamMat = new PointsMaterial({
      size: isDark ? 0.2 : 0.18,
      vertexColors: true,
      transparent: true,
      opacity: isDark ? 0.9 : 0.85,
      blending: stageBlending,
      depthWrite: false,
    });
    const streamPoints = new Points(streamGeo, streamMat);
    scene.add(streamPoints);

    // 7. Interactive Controls & Responsive Spherical Camera with Smooth Damping
    const DEFAULT_PHI = (68 * Math.PI) / 180;
    const DEFAULT_TARGET_Y = 0.95;

    const getOptimalRadius = (w: number, h: number) => {
      const aspect = w / h;
      const baseRadius = 11.8;
      if (aspect >= 1.25) {
        return baseRadius;
      }
      const fovRad = (44 * Math.PI) / 360;
      const requiredRadius = (5.1 * 1.28) / (Math.tan(fovRad) * Math.max(aspect, 0.32));
      return Math.max(baseRadius, Math.min(34, requiredRadius));
    };

    const raycaster = new Raycaster();
    const mouse = new Vector2();
    let isDragging = false;
    let isMouseActive = false;
    let prevMousePos = { x: 0, y: 0 };
    let userHasManuallyZoomed = false;
    const initRadius = getOptimalRadius(width, height);
    const targetSpherical = { radius: initRadius, theta: 0, phi: DEFAULT_PHI };
    const currentSpherical = { radius: initRadius, theta: 0, phi: DEFAULT_PHI };
    const targetCameraTarget = new Vector3(0, DEFAULT_TARGET_Y, 0);
    const currentCameraTarget = new Vector3(0, DEFAULT_TARGET_Y, 0);

    const updateCameraFromSpherical = () => {
      camera.position.x =
        currentCameraTarget.x +
        currentSpherical.radius * Math.sin(currentSpherical.phi) * Math.sin(currentSpherical.theta);
      camera.position.y =
        currentCameraTarget.y + currentSpherical.radius * Math.cos(currentSpherical.phi);
      camera.position.z =
        currentCameraTarget.z +
        currentSpherical.radius * Math.sin(currentSpherical.phi) * Math.cos(currentSpherical.theta);
      camera.lookAt(currentCameraTarget);
    };

    updateCameraFromSpherical();

    resetCameraRef.current = () => {
      userHasManuallyZoomed = false;
      targetCameraTarget.set(0, DEFAULT_TARGET_Y, 0);
      targetSpherical.radius = getOptimalRadius(container.clientWidth || width, container.clientHeight || height);
      targetSpherical.theta = 0;
      targetSpherical.phi = DEFAULT_PHI;
    };

    container.style.touchAction = "none";

    let pointerDownPos = { x: 0, y: 0 };
    let initialPinchDist = 0;
    let initialPinchRadius = 0;

    const handlePointerDown = (e: MouseEvent) => {
      isDragging = true;
      prevMousePos = { x: e.clientX, y: e.clientY };
      pointerDownPos = { x: e.clientX, y: e.clientY };
    };

    const handlePointerUp = () => {
      isDragging = false;
    };

    const handlePointerMove = (e: MouseEvent) => {
      const rect = container.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) return;
      mouse.x = ((e.clientX - rect.left) / rect.width) * 2 - 1;
      mouse.y = -((e.clientY - rect.top) / rect.height) * 2 + 1;
      isMouseActive = true;

      if (isDragging) {
        const dx = e.clientX - prevMousePos.x;
        const dy = e.clientY - prevMousePos.y;
        prevMousePos = { x: e.clientX, y: e.clientY };

        targetSpherical.theta -= dx * 0.007;
        targetSpherical.phi = Math.max(0.12, Math.min(Math.PI / 2 - 0.05, targetSpherical.phi - dy * 0.007));
      }
    };

    const handleWheel = (e: WheelEvent) => {
      e.preventDefault();
      userHasManuallyZoomed = true;
      targetSpherical.radius = Math.max(6, Math.min(42, targetSpherical.radius + e.deltaY * 0.015));
    };

    const handleClick = (e: MouseEvent) => {
      const dist = Math.hypot(e.clientX - pointerDownPos.x, e.clientY - pointerDownPos.y);
      if (dist > 6) return;

      raycaster.setFromCamera(mouse, camera);
      const intersects = raycaster.intersectObjects(skillMeshList, false);

      if (intersects.length > 0) {
        const hit = intersects[0].object as Mesh;
        const skill = hit.userData.skill as SkillItem;
        if (skill && onSelectSkillRef.current) {
          onSelectSkillRef.current(skill);
          const worldPos = new Vector3();
          hit.getWorldPosition(worldPos);
          targetCameraTarget.copy(worldPos);
          targetSpherical.radius = 8.4;
        }
      }
    };

    const handleTouchStart = (e: TouchEvent) => {
      lastInteractionTimeRef.current = Date.now();
      ensureLoopRunningRef.current();
      if (e.touches.length === 1) {
        isDragging = true;
        const touch = e.touches[0];
        prevMousePos = { x: touch.clientX, y: touch.clientY };
        pointerDownPos = { x: touch.clientX, y: touch.clientY };

        const rect = container.getBoundingClientRect();
        if (rect.width > 0 && rect.height > 0) {
          mouse.x = ((touch.clientX - rect.left) / rect.width) * 2 - 1;
          mouse.y = -((touch.clientY - rect.top) / rect.height) * 2 + 1;
        }
      } else if (e.touches.length === 2) {
        isDragging = false;
        initialPinchDist = Math.hypot(
          e.touches[0].clientX - e.touches[1].clientX,
          e.touches[0].clientY - e.touches[1].clientY
        );
        initialPinchRadius = targetSpherical.radius;
      }
    };

    const handleTouchMove = (e: TouchEvent) => {
      lastInteractionTimeRef.current = Date.now();
      if (e.touches.length === 1 && isDragging) {
        const touch = e.touches[0];
        const dx = touch.clientX - prevMousePos.x;
        const dy = touch.clientY - prevMousePos.y;
        prevMousePos = { x: touch.clientX, y: touch.clientY };

        targetSpherical.theta -= dx * 0.008;
        targetSpherical.phi = Math.max(0.12, Math.min(Math.PI / 2 - 0.05, targetSpherical.phi - dy * 0.008));

        const rect = container.getBoundingClientRect();
        if (rect.width > 0 && rect.height > 0) {
          mouse.x = ((touch.clientX - rect.left) / rect.width) * 2 - 1;
          mouse.y = -((touch.clientY - rect.top) / rect.height) * 2 + 1;
        }
      } else if (e.touches.length === 2 && initialPinchDist > 0) {
        const currentDist = Math.hypot(
          e.touches[0].clientX - e.touches[1].clientX,
          e.touches[0].clientY - e.touches[1].clientY
        );
        const factor = initialPinchDist / (currentDist || 1);
        userHasManuallyZoomed = true;
        targetSpherical.radius = Math.max(6, Math.min(42, initialPinchRadius * factor));
      }
    };

    const handleTouchEnd = (e: TouchEvent) => {
      if (e.touches.length === 0) {
        isDragging = false;
        initialPinchDist = 0;
        if (e.changedTouches.length === 1) {
          const touch = e.changedTouches[0];
          const dist = Math.hypot(touch.clientX - pointerDownPos.x, touch.clientY - pointerDownPos.y);
          if (dist < 8) {
            const rect = container.getBoundingClientRect();
            if (rect.width <= 0 || rect.height <= 0) return;
            mouse.x = ((touch.clientX - rect.left) / rect.width) * 2 - 1;
            mouse.y = -((touch.clientY - rect.top) / rect.height) * 2 + 1;

            raycaster.setFromCamera(mouse, camera);
            const intersects = raycaster.intersectObjects(skillMeshList, false);
            if (intersects.length > 0) {
              const hit = intersects[0].object as Mesh;
              const skill = hit.userData.skill as SkillItem;
              if (skill && onSelectSkillRef.current) {
                onSelectSkillRef.current(skill);
                const worldPos = new Vector3();
                hit.getWorldPosition(worldPos);
                targetCameraTarget.copy(worldPos);
                targetSpherical.radius = 8.4;
              }
            }
          }
        }
      } else if (e.touches.length === 1) {
        isDragging = true;
        const touch = e.touches[0];
        prevMousePos = { x: touch.clientX, y: touch.clientY };
      }
    };

    const handleDblClick = () => {
      if (onSelectSkillRef.current) {
        onSelectSkillRef.current(null);
      }
      resetCameraRef.current?.();
    };

    container.addEventListener("mousedown", handlePointerDown);
    window.addEventListener("mouseup", handlePointerUp);
    container.addEventListener("mousemove", handlePointerMove);
    container.addEventListener("wheel", handleWheel, { passive: false });
    container.addEventListener("click", handleClick);
    container.addEventListener("dblclick", handleDblClick);
    container.addEventListener("touchstart", handleTouchStart, { passive: false });
    container.addEventListener("touchmove", handleTouchMove, { passive: false });
    container.addEventListener("touchend", handleTouchEnd, { passive: false });

    // 8. 零空转渲染循环：当页面隐藏或切走时彻底停止 requestAnimationFrame，切回时瞬时唤醒
    let animId = 0;
    let isLoopRunning = false;
    const clock = new Clock();
    let isPageVisible = !document.hidden;
    let isElementIntersecting = true;
    let lastFrameTime = 0;

    const tempWorldOrigin = new Vector3(0, 1.4, 0);

    const animate = (now?: number) => {
      if (!isPageVisible || !isElementIntersecting || isPausedRef.current) {
        isLoopRunning = false;
        animId = 0;
        return;
      }

      // 移动端无交互超过 20 秒时自动进入静默休眠，防止长时亮屏导致手机 GPU 持续发热；任意触摸即刻 0ms 唤醒
      if (isMobile && !isDragging && Date.now() - lastInteractionTimeRef.current > 20000) {
        isLoopRunning = false;
        animId = 0;
        return;
      }

      isLoopRunning = true;
      animId = requestAnimationFrame(animate);

      // 移动端非拖拽状态下限制为 ~30fps，显著降低 GPU 功耗
      const ts = now ?? performance.now();
      if (isMobile && !isDragging && ts - lastFrameTime < 32) {
        return;
      }
      lastFrameTime = ts;

      const elapsed = clock.getElapsedTime();

      currentCameraTarget.lerp(targetCameraTarget, 0.08);
      currentSpherical.theta = MathUtils.lerp(currentSpherical.theta, targetSpherical.theta, 0.14);
      currentSpherical.phi = MathUtils.lerp(currentSpherical.phi, targetSpherical.phi, 0.14);
      currentSpherical.radius = MathUtils.lerp(currentSpherical.radius, targetSpherical.radius, 0.12);
      updateCameraFromSpherical();

      if (isRotatingRef.current && !isDragging) {
        skillRoot.rotation.y += 0.0022;
        platformRing.rotation.z += 0.004;
        midRing.rotation.z -= 0.006;
        dustPoints.rotation.y += 0.0008;
      }

      const hasSelected = Boolean(selectedSlugRef.current);
      altarBeacons.forEach((beacon, idx) => {
        beacon.rotation.y = elapsed * 1.8 + idx;
        beacon.position.y = 0.48 + Math.sin(elapsed * 2.6 + idx) * 0.05;
      });
      altarPillars.forEach((pMat, idx) => {
        const basicMat = pMat as MeshBasicMaterial;
        basicMat.opacity = hasSelected
          ? (isDark ? 0.22 + Math.sin(elapsed * 5 + idx) * 0.08 : 0.20 + Math.sin(elapsed * 5 + idx) * 0.06)
          : (isDark ? 0.10 + Math.sin(elapsed * 2.2 + idx) * 0.03 : 0.11 + Math.sin(elapsed * 2.2 + idx) * 0.03);
      });

      tempWorldOrigin.set(0, 1.4 + Math.sin(elapsed * 2) * 0.08, 0);

      skillMeshMap.forEach((mesh, slug) => {
        mesh.rotation.x += 0.012;
        mesh.rotation.y += 0.018;
        mesh.position.y = mesh.userData.initialY + Math.sin(elapsed * 2 + mesh.position.x) * 0.08;

        const cage = skillShellMap.get(slug);
        if (cage) {
          cage.rotation.x -= 0.022;
          cage.rotation.z += 0.018;
        }

        const isSelected = selectedSlugRef.current === slug;
        const isHovered = hoveredSlugRef.current === slug;
        const mat = mesh.material as MeshStandardMaterial;
        const label = mesh.userData.label as Sprite | undefined;
        if (label) label.visible = isSelected || isHovered || (!hasSelected && !hoveredSlugRef.current && labelSlugsRef.current.has(slug));

        if (isSelected || isHovered) {
          mesh.scale.setScalar(1.32 + Math.sin(elapsed * 5) * 0.1);
          mat.emissiveIntensity = isDark ? 1.35 : 0.55;
          mesh.getWorldPosition(tempWorldOrigin);
        } else {
          mesh.scale.setScalar(1.0);
          mat.emissiveIntensity = isDark ? 0.58 : 0.22;
        }
      });

      const beamPosAttr = beamGeo.getAttribute("position") as BufferAttribute;
      const streamPosAttr = streamGeo.getAttribute("position") as BufferAttribute;
      const streamSpeed = hasSelected ? 0.85 : 0.38;

      altarPositions.forEach((altarPos, aIdx) => {
        beamPosAttr.setXYZ(aIdx * 2, tempWorldOrigin.x, tempWorldOrigin.y, tempWorldOrigin.z);
        beamPosAttr.setXYZ(aIdx * 2 + 1, altarPos.x, altarPos.y + 0.45, altarPos.z);

        for (let k = 0; k < pulsesPerTerminal; k++) {
          const pIdx = aIdx * pulsesPerTerminal + k;
          const t = (elapsed * streamSpeed + k / pulsesPerTerminal + aIdx * 0.15) % 1;
          const arcLift = Math.sin(t * Math.PI) * 0.35;
          streamPosAttr.setXYZ(
            pIdx,
            tempWorldOrigin.x + (altarPos.x - tempWorldOrigin.x) * t,
            tempWorldOrigin.y + (altarPos.y + 0.45 - tempWorldOrigin.y) * t + arcLift,
            tempWorldOrigin.z + (altarPos.z - tempWorldOrigin.z) * t
          );
        }
      });
      beamPosAttr.needsUpdate = true;
      streamPosAttr.needsUpdate = true;

      beamMat.opacity =
        selectedSlugRef.current || hoveredSlugRef.current
          ? (isDark ? 0.65 + Math.sin(elapsed * 8) * 0.22 : 0.58 + Math.sin(elapsed * 8) * 0.16)
          : (isDark ? 0.16 : 0.24);

      if (!isMobile && isMouseActive) {
        raycaster.setFromCamera(mouse, camera);
        const intersects = raycaster.intersectObjects(skillMeshList, false);

        if (intersects.length > 0) {
          const hit = intersects[0].object as Mesh;
          const skill = hit.userData.skill as SkillItem;
          hoveredSlugRef.current = skill.slug || null;
          setHoveredSkill(skill);
          document.body.style.cursor = "pointer";
        } else {
          hoveredSlugRef.current = null;
          setHoveredSkill(null);
          document.body.style.cursor = "default";
        }
        isMouseActive = false;
      }

      renderer.render(scene, camera);
    };

    const ensureLoopRunning = () => {
      if (!isLoopRunning && isPageVisible && isElementIntersecting && !isPausedRef.current) {
        isLoopRunning = true;
        clock.getDelta();
        animId = requestAnimationFrame(animate);
      }
    };
    ensureLoopRunningRef.current = ensureLoopRunning;

    const handleVisibilityChange = () => {
      isPageVisible = !document.hidden;
      if (isPageVisible) {
        lastInteractionTimeRef.current = Date.now();
      }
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
        { threshold: 0.05 }
      );
      intersectionObserver.observe(container);
    }

    ensureLoopRunning();

    // 关键防护：当被 RouteKeepAlive 设为 display:none 时宽高为 0，绝不能调用 renderer.setSize(0, 0) 销毁帧缓冲！
    let lastW = width;
    let lastH = height;
    const handleResize = () => {
      if (!container) return;
      const newW = container.clientWidth;
      const newH = container.clientHeight;
      if (newW <= 0 || newH <= 0 || (newW === lastW && newH === lastH)) return;
      lastW = newW;
      lastH = newH;
      camera.aspect = newW / newH;
      camera.updateProjectionMatrix();
      if (!userHasManuallyZoomed && !selectedSlugRef.current) {
        targetSpherical.radius = getOptimalRadius(newW, newH);
      }
      renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, isMobile ? 1.5 : 2));
      renderer.setSize(newW, newH);
    };

    const resizeObserver = new ResizeObserver(handleResize);
    resizeObserver.observe(container);

    return () => {
      if (animId) cancelAnimationFrame(animId);
      isLoopRunning = false;
      sceneCtxRef.current = null;
      resizeObserver.disconnect();
      intersectionObserver?.disconnect();
      document.removeEventListener("visibilitychange", handleVisibilityChange);
      container.removeEventListener("mousedown", handlePointerDown);
      window.removeEventListener("mouseup", handlePointerUp);
      container.removeEventListener("mousemove", handlePointerMove);
      container.removeEventListener("wheel", handleWheel);
      container.removeEventListener("click", handleClick);
      container.removeEventListener("dblclick", handleDblClick);
      container.removeEventListener("touchstart", handleTouchStart);
      container.removeEventListener("touchmove", handleTouchMove);
      container.removeEventListener("touchend", handleTouchEnd);
      document.body.style.cursor = "default";
      if (renderer.domElement && container.contains(renderer.domElement)) {
        container.removeChild(renderer.domElement);
      }
      activeSkillMatrixInstances = Math.max(0, activeSkillMatrixInstances - 1);
      const sharedTextures =
        activeSkillMatrixInstances > 0
          ? new Set<Texture>([...skillTextTextureCache.values(), ...terminalLabelTextureCache.values()])
          : undefined;
      disposeThreeScene(scene, renderer, { skipTextures: sharedTextures });
      sharedGeos.oct.dispose();
      sharedGeos.dodec.dispose();
      sharedGeos.icosa.dispose();
      sharedGeos.cage.dispose();
      if (activeSkillMatrixInstances === 0) {
        skillTextTextureCache.clearAndEvict();
        terminalLabelTextureCache.clearAndEvict();
      }
    };
  }, [isDark]);

  // 2. 轻量级技能核数据同步：仅更新 skillRoot 内的多面体节点，不触碰 WebGLRenderer
  useEffect(() => {
    const ctx = sceneCtxRef.current;
    if (!ctx) return;

    const { skillRoot, skillMeshMap, skillShellMap, skillMeshList, sharedGeos } = ctx;
    const stageBlending = isDark ? AdditiveBlending : NormalBlending;

    // 清理旧技能核材质（几何体与缓存贴图均共享复用）
    while (skillRoot.children.length > 0) {
      const child = skillRoot.children[0];
      skillRoot.remove(child);
      child.traverse((obj) => {
        const mat = (obj as Mesh | Sprite).material;
        if (mat) {
          if (Array.isArray(mat)) mat.forEach((m) => m.dispose());
          else mat.dispose();
        }
      });
    }
    skillMeshMap.clear();
    skillShellMap.clear();
    skillMeshList.length = 0;

    const skillList =
      skills.length > 0
        ? skills
        : [
            { slug: "auto-update", title: "三位一体发版校验", version: 2, status: "published" },
            { slug: "code-review", title: "代码规范自检", version: 1, status: "published" },
            { slug: "health-monitor", title: "容器集群健康侦测", version: 1, status: "published" },
            { slug: "rag-sync", title: "跨会话上下文同步", version: 1, status: "draft" },
          ];

    const M = skillList.length;
    skillList.forEach((skill, idx) => {
      const angle = (idx / M) * Math.PI * 2;
      const radius = 2.2;
      const yOffset = 1.45 + Math.sin(idx * 1.5) * 0.38;
      const pos = new Vector3(Math.cos(angle) * radius, yOffset, Math.sin(angle) * radius);

      const isPub = skill.status === "published";
      const coreColor = isPub
        ? (isDark ? 0x34d860 : 0x007d4f)
        : (isDark ? 0xffb340 : 0xad5200);

      const geo =
        idx % 3 === 0 ? sharedGeos.oct : idx % 3 === 1 ? sharedGeos.dodec : sharedGeos.icosa;

      const mat = new MeshStandardMaterial({
        color: coreColor,
        emissive: coreColor,
        emissiveIntensity: isDark ? 0.58 : 0.22,
        roughness: isDark ? 0.22 : 0.26,
        metalness: isDark ? 0.78 : 0.38,
      });

      const mesh = new Mesh(geo, mat);
      mesh.position.copy(pos);
      mesh.userData = { skill, initialY: yOffset };

      const cageMat = new MeshBasicMaterial({
        color: coreColor,
        wireframe: true,
        transparent: true,
        opacity: isDark ? 0.28 : 0.24,
        blending: stageBlending,
      });
      const cageMesh = new Mesh(sharedGeos.cage, cageMat);
      mesh.add(cageMesh);
      if (skill.slug) {
        skillShellMap.set(skill.slug, cageMesh);
      }

      const sprite = createSkillTextSprite(
        skill.title || skill.slug || "未命名技能",
        skill.version || 1,
        isPub,
        isDark
      );
      sprite.position.set(0, 0.62, 0);
      mesh.add(sprite);
      mesh.userData.label = sprite;

      skillRoot.add(mesh);
      skillMeshList.push(mesh);
      if (skill.slug) {
        skillMeshMap.set(skill.slug, mesh);
      }
    });
    labelSlugsRef.current = new Set(
      [...skills]
        .filter((k) => k.slug)
        .sort((a, b) => (b.version || 1) - (a.version || 1))
        .slice(0, SKILL_LABELS)
        .map((k) => k.slug as string),
    );
  }, [skills, isDark]);

  return (
    <div
      className={`relative w-full h-full min-h-0 rounded-3xl overflow-hidden select-none border border-[var(--aurora-border)] transition-colors duration-300 flex flex-col justify-between ${
        isDark ? "bg-[#141416] shadow-2xl" : "bg-[#F5F5F7] shadow-sm"
      } ${className}`}
    >
      {/* 3D WebGL Canvas */}
      <div ref={containerRef} className="absolute inset-0 cursor-grab active:cursor-grabbing z-0 touch-none" />

      {/* Top Floating Holographic HUD: Unified Single-Row Controls & Metrics */}
      <div className="relative z-10 p-2 sm:p-3.5 flex items-center justify-between pointer-events-none gap-1 sm:gap-2 flex-nowrap overflow-hidden">
        {/* Left: Skill Matrix Badge & 5-End Link Indicator */}
        <div className="flex items-center gap-1 sm:gap-1.5 min-w-0">
          <div
            className={`flex items-center gap-1.5 backdrop-blur-md px-2 sm:px-3 py-1 sm:py-1.5 rounded-full border pointer-events-auto shrink-0 ${
              isDark
                ? "bg-[#1C1C1E]/88 border-white/12 text-[#F5F5F7] shadow-lg"
                : "bg-white/88 border-black/10 text-[#1D1D1F] shadow-sm"
            }`}
          >
            <div
              className={`w-1.5 h-1.5 sm:w-2 sm:h-2 rounded-full animate-pulse ${
                isDark ? "bg-[#FFB340]" : "bg-[#AD5200]"
              }`}
            />
            <span className="text-[11px] sm:text-xs font-bold tracking-wide">
              <span className="hidden sm:inline">技能图谱 · </span>
              {skills.length}
            </span>
          </div>

          <div
            className={`flex items-center gap-1 backdrop-blur-md px-2 py-0.5 sm:py-1 rounded-full border text-[10px] font-medium pointer-events-auto shrink-0 ${
              isDark
                ? "bg-[#1C1C1E]/88 border-white/12 text-[#F5F5F7]/80"
                : "bg-white/88 border-black/10 text-[#1D1D1F]/80 shadow-sm"
            }`}
          >
            <span
              className={`w-1.5 h-1.5 rounded-full breathing-glow-emerald ${
                isDark ? "bg-[#34D860]" : "bg-[#007D4F]"
              }`}
            />
            <span className="hidden sm:inline">已同步到 5 个工具</span>
            <span className="sm:hidden">5端热注</span>
          </div>
        </div>

        {/* Right: Unified Action Controls (Never overlapping) */}
        <div className="flex items-center gap-1 sm:gap-1.5 pointer-events-auto shrink-0">
          <button
            type="button"
            onClick={() => setIsRotating((v) => !v)}
            className={`h-8 sm:h-auto px-2 sm:px-2.5 py-1 rounded-xl text-[11px] font-medium transition-[background-color,border-color,color] duration-150 backdrop-blur-md border flex items-center gap-1 cursor-pointer ${
              isRotating
                ? isDark
                  ? "bg-[#70BCFF]/18 text-[#70BCFF] border-[#70BCFF]/35 shadow-xs"
                  : "bg-[#0071E3]/12 text-[#0066CC] border-[#0071E3]/30 shadow-xs"
                : isDark
                  ? "bg-[#1C1C1E]/88 text-[#F5F5F7]/75 border-white/12 hover:text-[#F5F5F7]"
                  : "bg-white/88 text-[#1D1D1F]/75 border-black/10 hover:text-[#1D1D1F] shadow-sm"
            }`}
            aria-label={isRotating ? "暂停科技树自转" : "开启科技树自转"}
          >
            <Icon name="refresh" size={12} />
            <span className="hidden sm:inline">{isRotating ? "自转中" : "已暂停"}</span>
          </button>

          <button
            type="button"
            onClick={() => {
              if (onSelectSkillRef.current) {
                onSelectSkillRef.current(null);
              }
              resetCameraRef.current?.();
            }}
            className={`h-8 sm:h-auto px-2 sm:px-2.5 py-1 rounded-xl text-[11px] font-medium backdrop-blur-md border flex items-center gap-1 transition-[background-color,border-color,color] duration-150 cursor-pointer ${
              isDark
                ? "bg-[#1C1C1E]/88 text-[#F5F5F7]/75 border-white/12 hover:text-[#F5F5F7]"
                : "bg-white/88 text-[#1D1D1F]/75 border-black/10 hover:text-[#1D1D1F] shadow-sm"
            }`}
            aria-label="重置技能对焦"
          >
            <Icon name="target" size={12} />
            <span className="hidden sm:inline">重置对焦</span>
          </button>

          {onToggleCollapse && (
            <button
              type="button"
              onClick={onToggleCollapse}
              className={`h-8 sm:h-auto px-2.5 py-1 rounded-xl text-[11px] font-semibold backdrop-blur-md border flex items-center gap-1 transition-[background-color,border-color,color,transform] duration-150 active:scale-95 cursor-pointer ${
                isDark
                  ? "bg-[#1C1C1E]/90 hover:bg-[#2C2C2E] border-white/15 text-[#F5F5F7] shadow-md"
                  : "bg-white/92 hover:bg-white border-black/12 text-[#1D1D1F] shadow-sm"
              }`}
              aria-label={isPanelCollapsed ? "打开技能管理面板" : "让技能图谱铺满"}
            >
              <Icon name={isPanelCollapsed ? "sidebar" : "maximize"} size={12} />
              <span className="sm:hidden">{isPanelCollapsed ? "技能库" : "全屏"}</span>
              <span className="hidden sm:inline">{isPanelCollapsed ? "侧边面板" : "铺满整屏"}</span>
            </button>
          )}

          {onToggleFullscreen && (
            <button
              type="button"
              onClick={onToggleFullscreen}
              className={`hidden sm:inline-flex p-1.5 rounded-xl backdrop-blur-md border transition-[background-color,border-color,color] duration-150 cursor-pointer ${
                isDark
                  ? "text-[#F5F5F7]/80 bg-[#1C1C1E]/88 hover:bg-[#2C2C2E] border-white/15 hover:text-[#F5F5F7] shadow-md"
                  : "text-[#1D1D1F]/75 bg-white/88 hover:bg-white border-black/10 hover:text-[#1D1D1F] shadow-sm"
              }`}
              aria-label="显示器物理全屏"
            >
              <Icon name="command" size={12} />
            </button>
          )}
        </div>
      </div>

      {/* Hover Inspection Capsule */}
      {hoveredSkill && (
        <div className="relative z-20 self-center pointer-events-none px-4 mb-2 memento-pop-in">
          <div
            className={`backdrop-blur-xl px-4 py-2 rounded-2xl border flex items-center gap-2.5 max-w-[420px] ${
              isDark
                ? "border-[#70BCFF]/40 bg-[#1C1C1E]/92 text-[#F5F5F7] shadow-2xl"
                : "border-[#0071E3]/30 bg-white/94 text-[#1D1D1F] shadow-lg"
            }`}
          >
            <span
              className={`w-2.5 h-2.5 rounded-full shrink-0 ${
                hoveredSkill.status === "published"
                  ? isDark
                    ? "bg-[#34D860]"
                    : "bg-[#007D4F]"
                  : isDark
                    ? "bg-[#FFB340]"
                    : "bg-[#AD5200]"
              }`}
            />
            <div className="min-w-0">
              <div className="flex items-center gap-2">
                <span className="text-xs font-bold truncate">
                  {hoveredSkill.title || hoveredSkill.slug}
                </span>
                <span
                  className={`text-[11px] font-mono px-1.5 py-0.5 rounded-md font-bold leading-none ${
                    hoveredSkill.status === "published"
                      ? isDark
                        ? "bg-[#34D860]/20 text-[#34D860]"
                        : "bg-[#007D4F]/12 text-[#007D4F]"
                      : isDark
                        ? "bg-[#FFB340]/20 text-[#FFB340]"
                        : "bg-[#AD5200]/12 text-[#AD5200]"
                  }`}
                >
                  v{hoveredSkill.version || 1} · {hoveredSkill.status === "published" ? "生产可用" : "草稿孵化"}
                </span>
              </div>
              {hoveredSkill.description && (
                <p
                  className={`text-[10px] truncate mt-0.5 max-w-[280px] ${
                    isDark ? "text-[#F5F5F7]/70" : "text-[#6E6E73]"
                  }`}
                >
                  {hoveredSkill.description}
                </p>
              )}
            </div>
            <span
              className={`text-[10px] font-mono ml-auto shrink-0 hidden sm:inline ${
                isDark ? "text-[#70BCFF]" : "text-[#0066CC]"
              }`}
            >
              点击注入 5 端 →
            </span>
          </div>
        </div>
      )}

      {/* Bottom Floating Terminals & Legend Dock */}
      <div className="relative z-10 pb-2.5 sm:pb-3 px-2.5 sm:px-3 flex justify-center pointer-events-auto">
        {/* Single-row horizontal scroll on phones keeps height constant so the floating hint never collides */}
        <div
          className={`memento-scroll-fade-x max-w-full backdrop-blur-md border rounded-2xl p-1 px-2.5 sm:p-1.5 flex flex-nowrap items-center gap-1 sm:gap-2 overflow-x-auto scrollbar-none text-[10px] font-medium whitespace-nowrap ${
            isDark
              ? "bg-[#1C1C1E]/88 border-white/12 shadow-2xl"
              : "bg-white/88 border-black/10 shadow-sm"
          }`}
        >
          <span className={`px-1 shrink-0 hidden sm:inline ${isDark ? "text-[#F5F5F7]/50" : "text-[#6E6E73]"}`}>
            已接入：
          </span>
          {TERMINAL_TARGETS.map((t) => (
            <div
              key={t.id}
              className={`shrink-0 px-1.5 sm:px-2 py-0.5 rounded-lg flex items-center gap-1 sm:gap-1.5 border ${
                isDark
                  ? "bg-white/6 border-white/10 text-[#F5F5F7]/85"
                  : "bg-black/[0.04] border-black/8 text-[#1D1D1F]/85"
              }`}
            >
              <span className="w-2 h-2 rounded-full shrink-0" style={{ backgroundColor: t.colorHex }} />
              <span>{t.label}</span>
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}

export default function SkillMatrix3D(props: SkillMatrix3DProps) {
  return (
    <ErrorBoundary variant="card" label="3D Skill Matrix" className={props.className}>
      <SkillMatrix3DInner {...props} />
    </ErrorBoundary>
  );
}
