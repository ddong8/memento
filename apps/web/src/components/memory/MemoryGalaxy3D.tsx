"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import {
  ACESFilmicToneMapping,
  AdditiveBlending,
  AmbientLight,
  BufferAttribute,
  BufferGeometry,
  CanvasTexture,
  Clock,
  Color,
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
  OctahedronGeometry,
  PerspectiveCamera,
  PointLight,
  Points,
  PointsMaterial,
  Raycaster,
  RingGeometry,
  Scene,
  SphereGeometry,
  Sprite,
  SpriteMaterial,
  TorusGeometry,
  Vector2,
  Vector3,
  WebGLRenderer,
} from "three";
import type {
  Object3D,
  Texture,
} from "three";
import { Icon } from "@/components/aurora/Icon";
import { ErrorBoundary } from "@/components/aurora/ErrorBoundary";
import { disposeThreeScene } from "@/lib/three-dispose";

export interface GalaxyNode {
  id: string;
  name: string;
  type: string;
  summary: string | null;
}

export interface GalaxyEdge {
  source: string;
  target: string;
  type: string;
  strength: number;
}

interface MemoryGalaxy3DProps {
  nodes: GalaxyNode[];
  edges: GalaxyEdge[];
  selectedNodeId?: string | null;
  onSelectNode?: (node: GalaxyNode | null) => void;
  filterType?: string;
  onFilterChange?: (filterType: string) => void;
  dreamingActive?: boolean;
  isPanelCollapsed?: boolean;
  onToggleCollapse?: () => void;
  onToggleFullscreen?: () => void;
  isPaused?: boolean;
  className?: string;
}

const TYPE_COLORS: Record<string, number> = {
  project: 0x10b981,    // 翡翠绿 · 核心项目
  technology: 0x38bdf8, // 天青蓝 · 技术栈
  concept: 0x0284c7,    // 天青蓝 · 核心概念
  tool: 0xf59e0b,       // 琥珀金 · 工具链
  rule: 0xef4444,       // 猩红 · 绝对铁律
  default: 0x94a3b8,    // 银灰 · 通用实体
};

const TYPE_COLOR_HEX: Record<string, string> = {
  project: "#10B981",
  technology: "#38BDF8",
  concept: "#0284C7",
  tool: "#F59E0B",
  rule: "#EF4444",
  default: "#94A3B8",
};

// Module-level CanvasTexture cache to avoid redrawing 2D canvases & re-uploading textures on filter/tab switch
const galaxyTextTextureCache = new Map<string, CanvasTexture>();
let activeMemoryGalaxyInstances = 0;

/** Entity types as shown in the legend */
const TYPE_LABEL: Record<string, string> = {
  project: "项目", technology: "技术", concept: "概念", tool: "工具", rule: "规则", person: "人物", default: "其它",
};

/** Labels shown all the time (the best connected nodes); others appear on hover/selection. */
const LABEL_HUBS = 16;

function resolveSansFontFamily(): string {
  if (typeof window !== "undefined" && typeof document !== "undefined") {
    const cssFont = window.getComputedStyle(document.documentElement).getPropertyValue("--font-sans").trim();
    if (cssFont) return cssFont;
  }
  return '-apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei UI", sans-serif';
}

/** Create text canvas sprite for crisp 3D labels with neon type dot & glass pill */
function createTextSprite(text: string, colorHex: string): Sprite {
  const truncated = text.length > 11 ? text.slice(0, 10) + "…" : text;
  const cacheKey = `${truncated}_${colorHex}`;
  let texture = galaxyTextTextureCache.get(cacheKey);

  if (!texture) {
    const canvas = document.createElement("canvas");
    canvas.width = 256;
    canvas.height = 64;
    const ctx = canvas.getContext("2d");
    if (ctx) {
      ctx.clearRect(0, 0, 256, 64);

      // Clean solid dark pill background
      ctx.fillStyle = "rgba(10, 14, 28, 0.90)";
      ctx.beginPath();
      ctx.roundRect(12, 12, 232, 40, 20);
      ctx.fill();

      // Glowing border stroke
      ctx.strokeStyle = colorHex;
      ctx.lineWidth = 1.8;
      ctx.stroke();

      // Left neon indicator dot
      ctx.fillStyle = colorHex;
      ctx.beginPath();
      ctx.arc(28, 32, 4.5, 0, Math.PI * 2);
      ctx.fill();

      // High contrast crisp text using root system --font-sans stack
      ctx.fillStyle = "#F8FAFC";
      ctx.font = `bold 18px ${resolveSansFontFamily()}`;
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      ctx.fillText(truncated, 134, 32);
    }

    texture = new CanvasTexture(canvas);
    texture.minFilter = LinearFilter;
    texture.magFilter = LinearFilter;
    texture.generateMipmaps = false;

    if (galaxyTextTextureCache.size > 600) {
      const oldestKey = galaxyTextTextureCache.keys().next().value;
      if (oldestKey) {
        galaxyTextTextureCache.get(oldestKey)?.dispose();
        galaxyTextTextureCache.delete(oldestKey);
      }
    }
    galaxyTextTextureCache.set(cacheKey, texture);
  }

  const spriteMat = new SpriteMaterial({
    map: texture,
    transparent: true,
    depthWrite: false,
  });
  const sprite = new Sprite(spriteMat);
  sprite.scale.set(1.48, 0.37, 1);
  return sprite;
}

interface EdgePulsePair {
  p1: Vector3;
  p2: Vector3;
  c: Color;
  speed: number;
  phase: number;
}

function MemoryGalaxy3DInner({
  nodes,
  edges,
  selectedNodeId,
  onSelectNode,
  filterType = "",
  onFilterChange,
  dreamingActive = false,
  isPanelCollapsed,
  onToggleCollapse,
  onToggleFullscreen,
  isPaused = false,
  className = "",
}: MemoryGalaxy3DProps) {
  const containerRef = useRef<HTMLDivElement>(null);
  const [hoveredNode, setHoveredNode] = useState<GalaxyNode | null>(null);
  const [isRotating, setIsRotating] = useState(true);
  const resetCameraRef = useRef<() => void>(() => {});
  const ensureLoopRunningRef = useRef<(() => void) | null>(null);

  const isPausedRef = useRef(isPaused);
  const isPanelCollapsedRef = useRef(isPanelCollapsed);
  const isRotatingRef = useRef(isRotating);

  const hoveredNodeIdRef = useRef<string | null>(null);

  // Scene refs shared between the one-time WebGL setup effect and the lightweight data-sync effect
  const galaxyRootRef = useRef<Group | null>(null);
  const nodeMeshMapRef = useRef<Map<string, Mesh>>(new Map());
  const nodeMeshListRef = useRef<Mesh[]>([]);
  const adjacencyMapRef = useRef<Map<string, Set<string>>>(new Map());
  // Nodes whose label always shows: the best connected few. Every label at once was an unreadable
  // pile; the rest show for the node in focus and its neighbors.
  const hubLabelIdsRef = useRef<Set<string>>(new Set());
  const pulseGeoRef = useRef<BufferGeometry | null>(null);
  const validEdgePairsRef = useRef<EdgePulsePair[]>([]);
  const focusRingMeshRef = useRef<Mesh | null>(null);

  // Filtered nodes
  const activeNodes = useMemo(() => {
    if (!filterType) return nodes;
    return nodes.filter((n) => n.type === filterType);
  }, [nodes, filterType]);

  const activeNodeIds = useMemo(() => new Set(activeNodes.map((n) => n.id)), [activeNodes]);

  const activeEdges = useMemo(() => {
    return edges.filter(
      (e) => activeNodeIds.has(e.source) && activeNodeIds.has(e.target)
    );
  }, [edges, activeNodeIds]);

  // Keep ref to latest callbacks & props for render loop
  const onSelectNodeRef = useRef(onSelectNode);
  const selectedNodeIdRef = useRef(selectedNodeId);
  const dreamingActiveRef = useRef(dreamingActive);

  useEffect(() => {
    isPausedRef.current = isPaused;
    isPanelCollapsedRef.current = isPanelCollapsed;
    isRotatingRef.current = isRotating;
    onSelectNodeRef.current = onSelectNode;
    selectedNodeIdRef.current = selectedNodeId;
    dreamingActiveRef.current = dreamingActive;
  }, [isPaused, isPanelCollapsed, isRotating, onSelectNode, selectedNodeId, dreamingActive]);

  // Wake up render loop immediately when unpaused or interacted (e.g. tab switch in RouteKeepAlive)
  useEffect(() => {
    if (!isPaused) {
      ensureLoopRunningRef.current?.();
    }
  }, [isPaused, isPanelCollapsed, selectedNodeId, filterType, dreamingActive, nodes.length]);

  // Effect 1: Initialize WebGLRenderer, Scene, Camera, Lights & Controls ONCE on mount
  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;

    activeMemoryGalaxyInstances += 1;

    let lastW = container.clientWidth || 600;
    let lastH = container.clientHeight || 500;

    // Detect mobile device for performance optimization
    const isMobile =
      typeof window !== "undefined" &&
      (window.innerWidth < 768 || /Mobi|Android|iPhone/i.test(navigator.userAgent));

    // 1. Scene, Camera, Renderer
    const scene = new Scene();
    scene.fog = new FogExp2(0x04060f, 0.032);

    const camera = new PerspectiveCamera(50, lastW / lastH, 0.1, 100);
    camera.position.set(0, 4.5, 11);

    const renderer = new WebGLRenderer({
      antialias: !isMobile,
      alpha: true,
      powerPreference: isMobile ? "low-power" : "default",
    });
    renderer.setSize(lastW, lastH);
    renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, isMobile ? 1.5 : 2));
    renderer.toneMapping = ACESFilmicToneMapping;
    renderer.toneMappingExposure = 1.3;
    container.innerHTML = "";
    container.appendChild(renderer.domElement);

    // 2. Lights
    const ambientLight = new AmbientLight(0xffffff, 0.78);
    scene.add(ambientLight);

    const centerPointLight = new PointLight(0x38bdf8, 4.2, 28);
    centerPointLight.position.set(0, 0, 0);
    scene.add(centerPointLight);

    const topLight = new DirectionalLight(0x38bdf8, 1.35);
    topLight.position.set(5, 12, 8);
    scene.add(topLight);

    const rimLight = new DirectionalLight(0xec4899, 0.85);
    rimLight.position.set(-6, -8, -5);
    scene.add(rimLight);

    // 3. Cosmic Dust & Starfield Particles
    const starCount = isMobile ? 220 : 360;
    const starGeometry = new BufferGeometry();
    const starPositions = new Float32Array(starCount * 3);
    const starColors = new Float32Array(starCount * 3);

    for (let i = 0; i < starCount; i++) {
      const radius = 5.8 + Math.random() * 13;
      const theta = Math.random() * Math.PI * 2;
      const phi = Math.acos(Math.random() * 2 - 1);
      starPositions[i * 3] = radius * Math.sin(phi) * Math.cos(theta);
      starPositions[i * 3 + 1] = radius * Math.sin(phi) * Math.sin(theta);
      starPositions[i * 3 + 2] = radius * Math.cos(phi);

      const c = new Color().setHSL(0.52 + Math.random() * 0.11, 0.78, 0.82);
      starColors[i * 3] = c.r;
      starColors[i * 3 + 1] = c.g;
      starColors[i * 3 + 2] = c.b;
    }
    starGeometry.setAttribute("position", new BufferAttribute(starPositions, 3));
    starGeometry.setAttribute("color", new BufferAttribute(starColors, 3));
    const starMaterial = new PointsMaterial({
      size: 0.11,
      vertexColors: true,
      transparent: true,
      opacity: 0.82,
      blending: AdditiveBlending,
    });
    const starField = new Points(starGeometry, starMaterial);
    scene.add(starField);

    // 4. Central Cognitive Core (多层全息外脑记忆母星)
    const coreGroup = new Group();
    const coreGeo = new IcosahedronGeometry(0.86, 2);
    const coreMat = new MeshStandardMaterial({
      color: 0x38bdf8,
      emissive: 0x0284c7,
      emissiveIntensity: 0.95,
      roughness: 0.18,
      metalness: 0.85,
      wireframe: true,
    });
    const coreMesh = new Mesh(coreGeo, coreMat);
    coreGroup.add(coreMesh);

    const innerGeo = new SphereGeometry(0.54, 24, 24);
    const innerMat = new MeshBasicMaterial({
      color: 0x7dd3fc,
      transparent: true,
      opacity: 0.92,
    });
    const innerNucleus = new Mesh(innerGeo, innerMat);
    coreGroup.add(innerNucleus);

    const haloGeo = new RingGeometry(1.06, 1.14, 64);
    const haloMat = new MeshBasicMaterial({
      color: 0x2563eb,
      side: DoubleSide,
      transparent: true,
      opacity: 0.55,
      blending: AdditiveBlending,
    });
    const haloRing = new Mesh(haloGeo, haloMat);
    haloRing.rotation.x = Math.PI / 2;
    coreGroup.add(haloRing);

    const tiltedOrbitGeo = new TorusGeometry(1.32, 0.014, 16, 80);
    const tiltedOrbitMat = new MeshBasicMaterial({
      color: 0x38bdf8,
      transparent: true,
      opacity: 0.45,
      blending: AdditiveBlending,
    });
    const tiltedOrbitRing = new Mesh(tiltedOrbitGeo, tiltedOrbitMat);
    tiltedOrbitRing.rotation.set(Math.PI / 3, Math.PI / 6, 0);
    coreGroup.add(tiltedOrbitRing);

    scene.add(coreGroup);

    // 5. Galaxy Root Group (populated dynamically by Effect 2 without recreating WebGLRenderer)
    const galaxyRoot = new Group();
    scene.add(galaxyRoot);
    galaxyRootRef.current = galaxyRoot;

    // Single shared focus halo ring for hovered/selected node (saves 200 draw calls/frame)
    const focusRingGeo = new TorusGeometry(0.45, 0.015, 16, 48);
    const focusRingMat = new MeshBasicMaterial({
      color: 0x38bdf8,
      transparent: true,
      opacity: 0.85,
      blending: AdditiveBlending,
    });
    const focusRingMesh = new Mesh(focusRingGeo, focusRingMat);
    focusRingMesh.rotation.x = Math.PI / 2.2;
    focusRingMesh.visible = false;
    galaxyRoot.add(focusRingMesh);
    focusRingMeshRef.current = focusRingMesh;

    // 6. Interactive Controls & Responsive Spherical Camera with Smooth Damping
    const getOptimalRadius = (w: number, h: number) => {
      const aspect = w / h;
      const baseRadius = 11;
      if (aspect >= 1.25) {
        return baseRadius;
      }
      const fovRad = (50 * Math.PI) / 360;
      const requiredRadius = (5.2 * 1.15) / (Math.tan(fovRad) * Math.max(aspect, 0.32));
      return Math.max(baseRadius, Math.min(28, requiredRadius));
    };

    const raycaster = new Raycaster();
    const mouse = new Vector2();
    let isDragging = false;
    let isMouseActive = false;
    let prevMousePos = { x: 0, y: 0 };
    let userHasManuallyZoomed = false;
    const initialRadius = getOptimalRadius(lastW, lastH);
    const targetSpherical = { radius: initialRadius, theta: 0, phi: Math.PI / 2.8 };
    const currentSpherical = { radius: initialRadius, theta: 0, phi: Math.PI / 2.8 };
    const targetCameraTarget = new Vector3(0, 0, 0);
    const currentCameraTarget = new Vector3(0, 0, 0);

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
      targetCameraTarget.set(0, 0, 0);
      targetSpherical.radius = getOptimalRadius(lastW, lastH);
      targetSpherical.phi = Math.PI / 2.8;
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
        targetSpherical.phi = Math.max(0.12, Math.min(Math.PI - 0.12, targetSpherical.phi - dy * 0.007));
      }
    };

    const handleWheel = (e: WheelEvent) => {
      e.preventDefault();
      userHasManuallyZoomed = true;
      targetSpherical.radius = Math.max(4.5, Math.min(32, targetSpherical.radius + e.deltaY * 0.015));
    };

    const handleClick = (e: MouseEvent) => {
      const dist = Math.hypot(e.clientX - pointerDownPos.x, e.clientY - pointerDownPos.y);
      if (dist > 6) return;

      raycaster.setFromCamera(mouse, camera);
      const intersects = raycaster.intersectObjects(nodeMeshListRef.current, false);

      if (intersects.length > 0) {
        const hit = intersects[0].object as Mesh;
        const node = hit.userData.node as GalaxyNode;
        if (node && onSelectNodeRef.current) {
          onSelectNodeRef.current(node);
          const worldPos = new Vector3();
          hit.getWorldPosition(worldPos);
          targetCameraTarget.copy(worldPos);
          targetSpherical.radius = 7.2;
        }
      }
    };

    const handleTouchStart = (e: TouchEvent) => {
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
      if (e.touches.length === 1 && isDragging) {
        const touch = e.touches[0];
        const dx = touch.clientX - prevMousePos.x;
        const dy = touch.clientY - prevMousePos.y;
        prevMousePos = { x: touch.clientX, y: touch.clientY };

        targetSpherical.theta -= dx * 0.008;
        targetSpherical.phi = Math.max(0.12, Math.min(Math.PI - 0.12, targetSpherical.phi - dy * 0.008));
      } else if (e.touches.length === 2 && initialPinchDist > 0) {
        const currentDist = Math.hypot(
          e.touches[0].clientX - e.touches[1].clientX,
          e.touches[0].clientY - e.touches[1].clientY
        );
        const factor = initialPinchDist / (currentDist || 1);
        userHasManuallyZoomed = true;
        targetSpherical.radius = Math.max(4.5, Math.min(32, initialPinchRadius * factor));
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
            const intersects = raycaster.intersectObjects(nodeMeshListRef.current, false);
            if (intersects.length > 0) {
              const hit = intersects[0].object as Mesh;
              const node = hit.userData.node as GalaxyNode;
              if (node && onSelectNodeRef.current) {
                onSelectNodeRef.current(node);
                const worldPos = new Vector3();
                hit.getWorldPosition(worldPos);
                targetCameraTarget.copy(worldPos);
                targetSpherical.radius = 7.2;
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

    container.addEventListener("mousedown", handlePointerDown);
    window.addEventListener("mouseup", handlePointerUp);
    container.addEventListener("mousemove", handlePointerMove);
    container.addEventListener("wheel", handleWheel, { passive: false });
    container.addEventListener("click", handleClick);
    container.addEventListener("touchstart", handleTouchStart, { passive: false });
    container.addEventListener("touchmove", handleTouchMove, { passive: false });
    container.addEventListener("touchend", handleTouchEnd, { passive: false });

    // 7. True Zero-Overhead Render Loop (completely stops rAF when paused, occluded, or idle on mobile)
    let animId = 0;
    let isLoopRunning = false;
    const clock = new Clock();
    let isPageVisible = !document.hidden;
    let isElementIntersecting = true;
    let lastActiveMs = performance.now();
    let lastRenderMs = 0;

    const markActive = () => {
      lastActiveMs = performance.now();
      ensureLoopRunning();
    };
    container.addEventListener("pointerdown", markActive, { passive: true });
    container.addEventListener("touchstart", markActive, { passive: true });

    const shouldRun = () => {
      if (!isPageVisible || !isElementIntersecting || isPausedRef.current) return false;
      if (!isPanelCollapsedRef.current && typeof window !== "undefined" && window.innerWidth < 1024) {
        return false;
      }
      if (isMobile && !isDragging && !dreamingActiveRef.current && performance.now() - lastActiveMs > 20_000) {
        return false;
      }
      return true;
    };

    const animate = () => {
      if (!shouldRun()) {
        isLoopRunning = false;
        animId = 0;
        return;
      }

      animId = requestAnimationFrame(animate);

      const nowMs = performance.now();
      if (isMobile && !isDragging && nowMs - lastRenderMs < 30) {
        return;
      }
      lastRenderMs = nowMs;

      const elapsed = clock.getElapsedTime();

      // Smooth Camera Damping & Fly-to Lerp
      currentCameraTarget.lerp(targetCameraTarget, 0.08);
      currentSpherical.theta = MathUtils.lerp(currentSpherical.theta, targetSpherical.theta, 0.14);
      currentSpherical.phi = MathUtils.lerp(currentSpherical.phi, targetSpherical.phi, 0.14);
      currentSpherical.radius = MathUtils.lerp(currentSpherical.radius, targetSpherical.radius, 0.12);
      updateCameraFromSpherical();

      // Slow Galaxy Rotation
      if (isRotatingRef.current && !isDragging) {
        galaxyRoot.rotation.y += 0.0018;
        coreGroup.rotation.y -= 0.0035;
        starField.rotation.y += 0.0006;
      }

      // Mother Core Breathing Glow & Dual Orbit Rings
      const pulseSpeed = dreamingActiveRef.current ? 4.5 : 1.8;
      const coreScale = 1 + Math.sin(elapsed * pulseSpeed) * (dreamingActiveRef.current ? 0.22 : 0.08);
      coreGroup.scale.setScalar(coreScale);
      haloRing.rotation.z += 0.012;
      tiltedOrbitRing.rotation.z -= 0.018;
      tiltedOrbitRing.rotation.y += 0.008;

      // Animate Synaptic Signal Pulses along Neural Edges
      const pulseGeo = pulseGeoRef.current;
      const validEdgePairs = validEdgePairsRef.current;
      if (pulseGeo && validEdgePairs.length > 0) {
        const posAttr = pulseGeo.getAttribute("position") as BufferAttribute | undefined;
        if (posAttr) {
          const speedBoost = dreamingActiveRef.current ? 2.4 : 1.0;
          for (let i = 0; i < validEdgePairs.length; i++) {
            const pair = validEdgePairs[i];
            const t = (elapsed * pair.speed * speedBoost + pair.phase) % 1;
            posAttr.setXYZ(
              i,
              pair.p1.x + (pair.p2.x - pair.p1.x) * t,
              pair.p1.y + (pair.p2.y - pair.p1.y) * t,
              pair.p1.z + (pair.p2.z - pair.p1.z) * t
            );
          }
          posAttr.needsUpdate = true;
        }
      }

      if (dreamingActiveRef.current) {
        starField.rotation.y += 0.008;
      }

      // Raycast Hover Inspection
      if (!isMobile && isMouseActive) {
        raycaster.setFromCamera(mouse, camera);
        const intersects = raycaster.intersectObjects(nodeMeshListRef.current, false);

        if (intersects.length > 0) {
          const hit = intersects[0].object as Mesh;
          const node = hit.userData.node as GalaxyNode;
          hoveredNodeIdRef.current = node.id;
          setHoveredNode(node);
          document.body.style.cursor = "pointer";
        } else {
          hoveredNodeIdRef.current = null;
          setHoveredNode(null);
          document.body.style.cursor = "default";
        }
        isMouseActive = false;
      }

      // Highlight Selected / Hovered Node & 1-Hop Connected Neighbors
      const focusId = hoveredNodeIdRef.current || selectedNodeIdRef.current || null;
      const connectedSet = focusId ? adjacencyMapRef.current.get(focusId) : null;
      const focusMesh = focusId ? nodeMeshMapRef.current.get(focusId) : null;

      if (focusMesh) {
        focusRingMesh.visible = true;
        focusRingMesh.position.copy(focusMesh.position);
        focusRingMesh.rotation.z = elapsed * 2.2;
        const focusNode = focusMesh.userData.node as GalaxyNode | undefined;
        focusRingMat.color.setHex((focusNode && TYPE_COLORS[focusNode.type]) || 0x38bdf8);
      } else {
        focusRingMesh.visible = false;
      }

      nodeMeshMapRef.current.forEach((mesh, id) => {
        const isPrimary = selectedNodeIdRef.current === id || hoveredNodeIdRef.current === id;
        const isNeighbor = connectedSet ? connectedSet.has(id) : false;
        const mat = mesh.material as MeshStandardMaterial;
        const shouldShowLabel = isPrimary || isNeighbor || (!focusId && hubLabelIdsRef.current.has(id));
        let label = mesh.userData.label as Sprite | undefined;
        if (shouldShowLabel && !label && mesh.userData.node) {
          const n = mesh.userData.node as GalaxyNode;
          const colorHex = TYPE_COLOR_HEX[n.type] || TYPE_COLOR_HEX.default;
          label = createTextSprite(n.name, colorHex);
          label.position.set(0, 0.48, 0);
          mesh.add(label);
          mesh.userData.label = label;
        }
        if (label) label.visible = shouldShowLabel;

        if (isPrimary) {
          mesh.scale.setScalar(1.38 + Math.sin(elapsed * 4.5) * 0.14);
          mat.emissiveIntensity = 1.35;
        } else if (isNeighbor) {
          mesh.scale.setScalar(1.14 + Math.sin(elapsed * 3.2) * 0.06);
          mat.emissiveIntensity = 0.85;
        } else if (focusId) {
          mesh.scale.setScalar(0.92);
          mat.emissiveIntensity = 0.28;
        } else {
          mesh.scale.setScalar(1.0);
          mat.emissiveIntensity = 0.52;
        }
      });

      renderer.render(scene, camera);
    };

    const ensureLoopRunning = () => {
      lastActiveMs = performance.now();
      if (!isLoopRunning && shouldRun()) {
        isLoopRunning = true;
        clock.getDelta();
        animId = requestAnimationFrame(animate);
      }
    };
    ensureLoopRunningRef.current = ensureLoopRunning;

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
        { threshold: 0.05 }
      );
      intersectionObserver.observe(container);
    }

    ensureLoopRunning();

    const handleResize = () => {
      if (!container) return;
      const newW = container.clientWidth;
      const newH = container.clientHeight;
      // Ignore 0x0 resize when RouteKeepAlive hides inactive route with display: none
      if (newW <= 0 || newH <= 0) return;
      if (newW === lastW && newH === lastH) return;
      lastW = newW;
      lastH = newH;

      camera.aspect = newW / newH;
      camera.updateProjectionMatrix();
      if (!userHasManuallyZoomed && !selectedNodeIdRef.current) {
        targetSpherical.radius = getOptimalRadius(newW, newH);
      }
      renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, isMobile ? 1.5 : 2));
      renderer.setSize(newW, newH);
      renderer.render(scene, camera);
    };

    const resizeObserver = new ResizeObserver(handleResize);
    resizeObserver.observe(container);

    return () => {
      if (animId) cancelAnimationFrame(animId);
      ensureLoopRunningRef.current = null;
      resizeObserver.disconnect();
      intersectionObserver?.disconnect();
      document.removeEventListener("visibilitychange", handleVisibilityChange);
      container.removeEventListener("pointerdown", markActive);
      container.removeEventListener("mousedown", handlePointerDown);
      window.removeEventListener("mouseup", handlePointerUp);
      container.removeEventListener("mousemove", handlePointerMove);
      container.removeEventListener("wheel", handleWheel);
      container.removeEventListener("click", handleClick);
      container.removeEventListener("touchstart", handleTouchStart);
      container.removeEventListener("touchstart", markActive);
      container.removeEventListener("touchmove", handleTouchMove);
      container.removeEventListener("touchend", handleTouchEnd);
      document.body.style.cursor = "default";
      if (renderer.domElement && container.contains(renderer.domElement)) {
        container.removeChild(renderer.domElement);
      }
      activeMemoryGalaxyInstances = Math.max(0, activeMemoryGalaxyInstances - 1);
      const sharedTextures =
        activeMemoryGalaxyInstances > 0 ? new Set<Texture>(galaxyTextTextureCache.values()) : undefined;
      disposeThreeScene(scene, renderer, { skipTextures: sharedTextures });
      if (activeMemoryGalaxyInstances === 0) {
        for (const tex of galaxyTextTextureCache.values()) {
          tex.dispose();
        }
        galaxyTextTextureCache.clear();
      }
    };
  }, []);

  // Effect 2: Lightweight Data Sync (rebuilds nodes & edges inside galaxyRoot without recreating WebGLRenderer)
  useEffect(() => {
    const galaxyRoot = galaxyRootRef.current;
    const focusRingMesh = focusRingMeshRef.current;
    if (!galaxyRoot) return;

    // Clear previous dynamic children (except shared focusRingMesh)
    const toRemove: Object3D[] = [];
    galaxyRoot.children.forEach((child) => {
      if (child !== focusRingMesh) {
        toRemove.push(child);
      }
    });
    toRemove.forEach((obj) => {
      galaxyRoot.remove(obj);
      obj.traverse((sub) => {
        const mat = (sub as Mesh | Sprite).material;
        if (mat) {
          if (Array.isArray(mat)) mat.forEach((m) => m.dispose());
          else mat.dispose();
        }
      });
    });

    const nodeMeshMap = new Map<string, Mesh>();
    const nodeMeshList: Mesh[] = [];
    const nodePositionMap = new Map<string, Vector3>();
    const adjacencyMap = new Map<string, Set<string>>();

    // Shared geometries across all nodes of the same type (massive memory & init speedup)
    const sharedGeos: Record<string, BufferGeometry> = {
      project: new DodecahedronGeometry(0.32),
      rule: new OctahedronGeometry(0.29),
      technology: new IcosahedronGeometry(0.27),
      default: new SphereGeometry(0.24, 18, 18),
    };

    const N = Math.max(activeNodes.length, 1);
    const phiAngle = Math.PI * (3 - Math.sqrt(5));

    activeNodes.forEach((node, idx) => {
      adjacencyMap.set(node.id, new Set());
      const y = 1 - (idx / (N - 1 || 1)) * 2;
      const radiusAtY = Math.sqrt(1 - y * y);
      const theta = phiAngle * idx;

      let dist = 3.2;
      if (node.type === "project") dist = 2.4;
      else if (node.type === "technology") dist = 3.4;
      else if (node.type === "concept") dist = 4.2;
      else if (node.type === "rule") dist = 2.8;
      else if (node.type === "tool") dist = 3.8;

      const pos = new Vector3(
        Math.cos(theta) * radiusAtY * dist,
        y * (dist * 0.85),
        Math.sin(theta) * radiusAtY * dist
      );
      nodePositionMap.set(node.id, pos);

      const colorVal = TYPE_COLORS[node.type] || TYPE_COLORS.default;
      const geo = sharedGeos[node.type] || sharedGeos.default;

      const mat = new MeshStandardMaterial({
        color: colorVal,
        emissive: colorVal,
        emissiveIntensity: 0.52,
        roughness: 0.22,
        metalness: 0.78,
      });

      const mesh = new Mesh(geo, mat);
      mesh.position.copy(pos);
      mesh.userData = { node, baseY: pos.y, phase: idx * 0.7 };

      galaxyRoot.add(mesh);
      nodeMeshMap.set(node.id, mesh);
      nodeMeshList.push(mesh);
    });

    const linePositions: number[] = [];
    const lineColors: number[] = [];
    const validEdgePairs: EdgePulsePair[] = [];

    activeEdges.forEach((edge, idx) => {
      const p1 = nodePositionMap.get(edge.source);
      const p2 = nodePositionMap.get(edge.target);
      if (p1 && p2) {
        adjacencyMap.get(edge.source)?.add(edge.target);
        adjacencyMap.get(edge.target)?.add(edge.source);

        linePositions.push(p1.x, p1.y, p1.z, p2.x, p2.y, p2.z);

        const c1 = new Color(0x38bdf8);
        const c2 = new Color(0x0284c7);
        lineColors.push(c1.r, c1.g, c1.b, c2.r, c2.g, c2.b);

        validEdgePairs.push({
          p1,
          p2,
          c: idx % 2 === 0 ? c1 : c2,
          speed: 0.35 + (idx % 5) * 0.08,
          phase: (idx * 0.23) % 1,
        });
      }
    });

    const coreOrigin = new Vector3(0, 0, 0);
    activeNodes.forEach((node, idx) => {
      if (node.type === "project" || node.type === "rule") {
        const p = nodePositionMap.get(node.id);
        if (p) {
          linePositions.push(0, 0, 0, p.x, p.y, p.z);
          const cCore = new Color(0x38bdf8);
          const cNode = new Color(TYPE_COLORS[node.type] || 0x38bdf8);
          lineColors.push(cCore.r, cCore.g, cCore.b, cNode.r, cNode.g, cNode.b);
          validEdgePairs.push({
            p1: coreOrigin,
            p2: p,
            c: cNode,
            speed: 0.42 + (idx % 4) * 0.07,
            phase: (idx * 0.31) % 1,
          });
        }
      }
    });

    const linesGeo = new BufferGeometry();
    linesGeo.setAttribute("position", new Float32BufferAttribute(linePositions, 3));
    linesGeo.setAttribute("color", new Float32BufferAttribute(lineColors, 3));
    const linesMat = new LineBasicMaterial({
      vertexColors: true,
      transparent: true,
      opacity: 0.38,
      blending: AdditiveBlending,
    });
    const linesMesh = new LineSegments(linesGeo, linesMat);
    galaxyRoot.add(linesMesh);

    const pulseCount = validEdgePairs.length;
    const pulseGeo = new BufferGeometry();
    const pulsePositions = new Float32Array(pulseCount * 3);
    const pulseColors = new Float32Array(pulseCount * 3);
    validEdgePairs.forEach((pair, idx) => {
      pulseColors[idx * 3] = pair.c.r;
      pulseColors[idx * 3 + 1] = pair.c.g;
      pulseColors[idx * 3 + 2] = pair.c.b;
    });
    pulseGeo.setAttribute("position", new BufferAttribute(pulsePositions, 3));
    pulseGeo.setAttribute("color", new BufferAttribute(pulseColors, 3));
    const pulseMat = new PointsMaterial({
      size: 0.16,
      vertexColors: true,
      transparent: true,
      opacity: 0.9,
      blending: AdditiveBlending,
      depthWrite: false,
    });
    const pulsePoints = new Points(pulseGeo, pulseMat);
    galaxyRoot.add(pulsePoints);

    nodeMeshMapRef.current = nodeMeshMap;
    nodeMeshListRef.current = nodeMeshList;
    adjacencyMapRef.current = adjacencyMap;
    hubLabelIdsRef.current = new Set(
      [...adjacencyMap.entries()].sort((a, b) => b[1].size - a[1].size).slice(0, LABEL_HUBS).map(([id]) => id),
    );
    pulseGeoRef.current = pulseGeo;
    validEdgePairsRef.current = validEdgePairs;

    return () => {
      linesGeo.dispose();
      pulseGeo.dispose();
      Object.values(sharedGeos).forEach((g) => g.dispose());
    };
  }, [activeNodes, activeEdges]);

  return (
    <div
      className={`relative w-full h-full min-h-0 rounded-3xl overflow-hidden select-none border border-[var(--aurora-border)] bg-[#0B0D18] shadow-2xl flex flex-col justify-between ${className}`}
    >
      {/* 3D WebGL Canvas */}
      <div ref={containerRef} className="absolute inset-0 cursor-grab active:cursor-grabbing z-0 touch-none" />

      {/* Top Floating HUD: Unified Single-Row Controls & Metrics */}
      <div className="relative z-10 p-2 sm:p-3.5 flex items-center justify-between pointer-events-none gap-1 sm:gap-2 flex-nowrap overflow-hidden">
        {/* Left: Galaxy Badge & Filter Type Pills */}
        <div className="flex items-center gap-1 sm:gap-1.5 min-w-0">
          <div className="flex items-center gap-1.5 bg-black/75 px-2 sm:px-3 py-1 sm:py-1.5 rounded-full border border-white/10 shadow-lg pointer-events-auto shrink-0">
            <div className={`w-1.5 h-1.5 sm:w-2 sm:h-2 rounded-full bg-[#38BDF8] ${dreamingActive ? "animate-pulse" : ""}`} />
            <span className="text-[11px] sm:text-xs font-bold text-white tracking-wide">
              
              <span className="hidden sm:inline">知识图谱 · </span>
              {activeNodes.length}
            </span>
          </div>

          {onFilterChange && (
            <div className="flex items-center gap-0.5 sm:gap-1 bg-black/60 backdrop-blur-md p-0.5 sm:p-1 rounded-full border border-white/10 overflow-x-auto scrollbar-none pointer-events-auto max-w-[130px] sm:max-w-[280px]">
              {[
                { id: "", label: "全部", color: "#38BDF8" },
                { id: "project", label: "核心工程", color: "#10B981" },
                { id: "technology", label: "技术栈", color: "#38BDF8" },
                { id: "concept", label: "概念", color: "#0284C7" },
                { id: "rule", label: "铁律", color: "#EF4444" },
              ].map((f) => (
                <button
                  key={f.id}
                  onClick={() => onFilterChange(f.id)}
                  style={{
                    backgroundColor: filterType === f.id ? `${f.color}40` : "transparent",
                    borderColor: filterType === f.id ? f.color : "transparent",
                    color: filterType === f.id ? "#FFFFFF" : "rgba(255,255,255,0.7)",
                  }}
                  className="px-1.5 sm:px-2 py-0.5 rounded-full text-[9px] sm:text-[10px] font-medium border transition-all hover:text-white shrink-0 whitespace-nowrap"
                >
                  {f.label}
                </button>
              ))}
            </div>
          )}
        </div>

        {/* Right: Unified Action Controls (Never overlapping) */}
        <div className="flex items-center gap-1 sm:gap-1.5 pointer-events-auto shrink-0">
          <button
            type="button"
            onClick={() => setIsRotating((v) => !v)}
            className={`h-8 sm:h-auto px-2 sm:px-2.5 py-1 rounded-xl text-[11px] font-medium transition-all backdrop-blur-md border flex items-center gap-1 cursor-pointer ${
              isRotating
                ? "bg-[#0284C7]/30 text-[#7DD3FC] border-[#0284C7]/50 shadow-xs"
                : "bg-black/50 text-white/70 border-white/10 hover:text-white"
            }`}
            aria-label={isRotating ? "暂停星云自转" : "开启星云自转"}
          >
            <Icon name="refresh" size={12} />
            <span className="hidden sm:inline">{isRotating ? "自转中" : "已暂停"}</span>
          </button>

          <button
            type="button"
            onClick={() => {
              if (onSelectNodeRef.current) {
                onSelectNodeRef.current(null);
              }
              resetCameraRef.current?.();
            }}
            className="h-8 sm:h-auto px-2 sm:px-2.5 py-1 rounded-xl text-[11px] font-medium backdrop-blur-md border bg-black/50 text-white/70 border-white/10 hover:text-white flex items-center gap-1 cursor-pointer"
            aria-label="重置视角对焦"
          >
            <Icon name="target" size={12} />
            <span className="hidden sm:inline">重置视角</span>
          </button>

          {onToggleCollapse && (
            <button
              type="button"
              onClick={onToggleCollapse}
              className="h-8 sm:h-auto px-2.5 py-1 rounded-xl text-[11px] font-semibold bg-black/70 hover:bg-black/90 backdrop-blur-md border border-white/20 text-white flex items-center gap-1 shadow-md transition-all active:scale-95 cursor-pointer"
              aria-label={isPanelCollapsed ? "打开知识准则管理面板" : "让知识图谱铺满"}
            >
              <Icon name={isPanelCollapsed ? "sidebar" : "maximize"} size={12} />
              <span className="sm:hidden">{isPanelCollapsed ? "准则库" : "全屏"}</span>
              <span className="hidden sm:inline">{isPanelCollapsed ? "侧边面板" : "铺满整屏"}</span>
            </button>
          )}

          {onToggleFullscreen && (
            <button
              type="button"
              onClick={onToggleFullscreen}
              className="hidden sm:inline-flex p-1.5 rounded-xl text-white/80 bg-black/65 hover:bg-black/90 backdrop-blur-md border border-white/20 hover:text-white shadow-md transition-all cursor-pointer"
              aria-label="显示器物理全屏"
            >
              <Icon name="command" size={12} />
            </button>
          )}
        </div>
      </div>

      {/* Hover Inspection Capsule Banner */}
      {hoveredNode && (
        <div className="relative z-20 self-center pointer-events-none px-4 mb-2 animate-in fade-in zoom-in-95 duration-150">
          <div className="backdrop-blur-xl px-4 py-2 rounded-2xl border border-[var(--aurora-accent)] bg-black/85 text-white shadow-[0_0_25px_rgba(56,189,248,0.35)] flex items-center gap-2.5 max-w-[420px]">
            <span
              className="w-2.5 h-2.5 rounded-full shrink-0"
              style={{ backgroundColor: TYPE_COLOR_HEX[hoveredNode.type] || "#fff" }}
            />
            <div className="min-w-0">
              <div className="flex items-center gap-2">
                <span className="text-xs font-bold truncate">{hoveredNode.name}</span>
                <span
                  className="text-[11px] font-mono uppercase px-1.5 py-0.5 rounded-md font-bold leading-none"
                  style={{
                    backgroundColor: `${TYPE_COLOR_HEX[hoveredNode.type]}25`,
                    color: TYPE_COLOR_HEX[hoveredNode.type],
                  }}
                >
                  {hoveredNode.type}
                </span>
              </div>
              {hoveredNode.summary && (
                <p className="text-[10px] text-white/70 truncate mt-0.5 max-w-[280px]">
                  {hoveredNode.summary}
                </p>
              )}
            </div>
            <span className="text-[9px] font-mono text-[var(--aurora-accent)] ml-auto shrink-0 hidden sm:inline">
              点击对焦 →
            </span>
          </div>
        </div>
      )}

      {/* Bottom Floating Legend Dock */}
      <div className="relative z-10 pb-3 px-3 flex justify-center pointer-events-auto">
        {/* Labels never wrap: on a phone the chips were squeezed into one character per line */}
        <div className="max-w-full bg-black/65 backdrop-blur-xl border border-white/10 rounded-2xl p-1 shadow-2xl flex items-center gap-1 sm:gap-1.5 overflow-x-auto scrollbar-none text-[10px] font-medium whitespace-nowrap">
          <span className="text-white/40 px-2 shrink-0 hidden sm:inline">图例：</span>
          {Object.entries(TYPE_COLOR_HEX).map(([k, hex]) => (
            <div
              key={k}
              className="shrink-0 px-1.5 sm:px-2 py-0.5 rounded-lg flex items-center gap-1 sm:gap-1.5 bg-white/5 border border-white/10 text-white/80"
            >
              <span className="w-2 h-2 rounded-full shrink-0" style={{ backgroundColor: hex }} />
              <span>{TYPE_LABEL[k] || k}</span>
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}

export default function MemoryGalaxy3D(props: MemoryGalaxy3DProps) {
  return (
    <ErrorBoundary variant="card" label="3D Memory Galaxy" className={props.className}>
      <MemoryGalaxy3DInner {...props} />
    </ErrorBoundary>
  );
}
