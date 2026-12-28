<template>
  <div id="viewport">
    <div id="threejs-container"></div>
  </div>
</template>

<script setup>
import { onMounted, watch, nextTick } from 'vue'
import * as THREE from 'three'
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls'
import { DragControls } from 'three/examples/jsm/controls/DragControls'
import { Rhino3dmLoader } from 'three/addons/loaders/3DMLoader.js'
import { STLExporter } from 'three/addons/exporters/STLExporter.js'
import { initRhino, computeVessel, download3dm } from '../scripts/vesselCompute.js'

const loader = new Rhino3dmLoader()
loader.setLibraryPath('https://cdn.jsdelivr.net/npm/rhino3dm@8.0.0-beta2/')

const props = defineProps(['data', 'numPoints', 'vesselColor'])
const emits = defineEmits(['updateMetadata', 'ribToolReady', 'pointsUpdated'])

// Auto-compute with debounce when any parameter changes
let computeDebounceTimer = null
watch(() => props.data, () => {
  clearTimeout(computeDebounceTimer)
  computeDebounceTimer = setTimeout(() => {
    compute()
  }, 100)
}, { deep: true })

// Three.js core objects
let renderer, camera, scene, controls, container

// Scene groups: separate vessel geometry from interactive points
let vesselGroup        // holds computed vessel mesh — auto-rotates
let pointsGroup        // holds draggable spheres — static in world space
let profileCurveGroup  // holds the profile silhouette curve

// DragControls
let dragControls
let isDragging = false

// Point sphere tracking
let pointSpheres = []

// Store the docs for download
let lastVesselDoc = null
let lastRibToolDoc = null
let solveCounter = 0
let computeId = 0          // so a slow, older result never lands on top of a newer one

// ─── Point config ────────────────────────────────────────────────────────────
// Visual offset: spheres are displayed this far outside the actual profile radius
// so they sit visually outside the vessel surface. The offset is subtracted
// when emitting positions to Grasshopper.
const POINT_VISUAL_OFFSET = 3

// Phones and tablets: bigger points, and a camera that only tilts up and down
const isTouch = window.matchMedia('(pointer: coarse)').matches
const TOUCH_REACH = 44        // px: a finger this close to a point grabs it
const TOUCH_VIEW_WIDTH = 28   // inches that fit across the screen
const TOUCH_VIEW_CENTER = 2   // inches to the right of the pot's middle, towards the points

const pointGeometry = new THREE.SphereGeometry(isTouch ? 0.65 : 0.5, 16, 16)

const defaultPointMaterial = new THREE.MeshStandardMaterial({
  color: 0xFFFBF0,
  roughness: 0.3,
  metalness: 0.1,
})

const hoverPointMaterial = new THREE.MeshStandardMaterial({
  color: 0x385A49,
  roughness: 0.3,
  metalness: 0.1,
  emissive: 0x1a2d24,
  emissiveIntensity: 0.3,
})

// ─── Init ───────────────────────────────────────────────────────────────────
function init() {
  renderer = new THREE.WebGLRenderer({ antialias: true })

  container = document.getElementById('threejs-container')
  renderer.setSize(container.offsetWidth, container.offsetHeight)
  container.appendChild(renderer.domElement)

  camera = new THREE.PerspectiveCamera(
    75,
    container.offsetWidth / container.offsetHeight,
    0.1,
    1000
  )
  camera.position.set(0, -80, 0)
  camera.up.set(0, 0, 1)

  scene = new THREE.Scene()
  scene.background = new THREE.Color('#724537')

  // Create groups
  vesselGroup = new THREE.Group()
  scene.add(vesselGroup)

  pointsGroup = new THREE.Group()
  scene.add(pointsGroup)

  profileCurveGroup = new THREE.Group()
  scene.add(profileCurveGroup)

  // Warm PBR lighting for terracotta
  const ambientLight = new THREE.AmbientLight(0xfff4e6, 1.2)
  scene.add(ambientLight)

  const keyLight = new THREE.DirectionalLight(0xffd0a0, 2.0)
  keyLight.position.set(40, -60, 80)
  scene.add(keyLight)

  const fillLight = new THREE.DirectionalLight(0xffe8cc, 0.8)
  fillLight.position.set(-40, 40, 40)
  scene.add(fillLight)

  // Orbit controls with restricted angles
  controls = new OrbitControls(camera, renderer.domElement)
  controls.target.set(0, 0, 10)

  controls.minPolarAngle = 0.1
  controls.maxPolarAngle = Math.PI / 2

  controls.enableDamping = true
  controls.dampingFactor = 0.08

  // Inside a frame on another page, let the wheel scroll that page instead of zooming
  controls.enableZoom = window.self === window.top && !isTouch

  if (isTouch) {
    // The pot looks the same all the way around, so tilting is enough.
    // The points then always face the finger that drags them.
    controls.enablePan = false
    controls.minAzimuthAngle = 0
    controls.maxAzimuthAngle = 0
    controls.minPolarAngle = 0.5
  }
  container.addEventListener('pointerdown', onTouchDown, { capture: true })

  animate()
}

// ─── UV generation helper ────────────────────────────────────────────────────

/**
 * Ensure a BufferGeometry has UV coordinates.
 * If missing, generate simple planar UVs from XZ position so textures render.
 */
function ensureUVs(geometry) {
  if (geometry.attributes.uv) return
  geometry.computeBoundingBox()
  const bbox = geometry.boundingBox
  const positions = geometry.attributes.position
  const uvs = new Float32Array(positions.count * 2)
  const rangeX = bbox.max.x - bbox.min.x || 1
  const rangeZ = bbox.max.z - bbox.min.z || 1
  for (let i = 0; i < positions.count; i++) {
    uvs[i * 2]     = (positions.getX(i) - bbox.min.x) / rangeX
    uvs[i * 2 + 1] = (positions.getZ(i) - bbox.min.z) / rangeZ
  }
  geometry.setAttribute('uv', new THREE.BufferAttribute(uvs, 2))
}

// ─── Speckle texture ────────────────────────────────────────────────────────

/**
 * Parse a hex color string to {r, g, b} (0-255).
 */
function hexToRgb(hex) {
  const c = parseInt(hex.replace('#', ''), 16)
  return { r: (c >> 16) & 255, g: (c >> 8) & 255, b: c & 255 }
}

function createSpeckleTexture(baseColor = '#C1603C') {
  const size = 512
  const canvas = document.createElement('canvas')
  canvas.width = size
  canvas.height = size
  const ctx = canvas.getContext('2d')

  ctx.fillStyle = baseColor
  ctx.fillRect(0, 0, size, size)

  // Derive speckle colors from the base color
  const base = hexToRgb(baseColor)
  const darkR = Math.max(0, base.r - 100)
  const darkG = Math.max(0, base.g - 80)
  const darkB = Math.max(0, base.b - 30)
  const lightR = Math.min(255, base.r + 60)
  const lightG = Math.min(255, base.g + 60)
  const lightB = Math.min(255, base.b + 60)

  const rng = () => Math.random()
  for (let i = 0; i < 6000; i++) {
    const x = rng() * size
    const y = rng() * size
    const r = rng() * 2.5 + 0.5
    ctx.beginPath()
    ctx.arc(x, y, r, 0, Math.PI * 2)
    ctx.fillStyle = rng() > 0.5
      ? `rgba(${darkR}, ${darkG}, ${darkB}, ${0.25 + rng() * 0.35})`
      : `rgba(${lightR}, ${lightG}, ${lightB}, ${0.2 + rng() * 0.3})`
    ctx.fill()
  }

  const texture = new THREE.CanvasTexture(canvas)
  texture.wrapS = THREE.RepeatWrapping
  texture.wrapT = THREE.RepeatWrapping
  texture.repeat.set(4, 4)
  return texture
}

// Watch for vessel color changes — update material without recomputing
watch(() => props.vesselColor, (newColor) => {
  if (!newColor || !vesselGroup) return
  const speckleTexture = createSpeckleTexture(newColor)
  const material = new THREE.MeshStandardMaterial({
    map: speckleTexture,
    roughness: 0.85,
    metalness: 0.0,
  })
  vesselGroup.traverse((child) => {
    if (child.isMesh) {
      ensureUVs(child.geometry)
      child.material = material
    }
  })
})

/** Phones: a fixed distance that keeps the pot and its points as large as they can be. */
function fitTouchCamera(centerZ) {
  const half = TOUCH_VIEW_WIDTH / 2 / Math.tan((camera.fov * Math.PI) / 360)
  const distance = half / Math.min(camera.aspect, 1)
  controls.target.set(TOUCH_VIEW_CENTER, 0, centerZ)
  camera.near = distance / 100
  camera.far = distance * 100
  camera.updateProjectionMatrix()
  camera.position.set(TOUCH_VIEW_CENTER, -distance, centerZ)
  controls.update()
}

// ─── Zoom to fit (vessel only) ──────────────────────────────────────────────
function zoomToFit(selection, fitOffset = 1.2) {
  const box = new THREE.Box3()

  for (const object of selection) {
    if (object.isLight) continue
    box.expandByObject(object)
  }

  if (box.isEmpty()) return

  const size = box.getSize(new THREE.Vector3())
  const center = box.getCenter(new THREE.Vector3())

  if (isTouch) {
    fitTouchCamera(center.z)
    return
  }

  const maxSize = Math.max(size.x, size.y, size.z)
  const fitHeightDistance = maxSize / (2 * Math.atan((Math.PI * camera.fov) / 360))
  const fitWidthDistance = fitHeightDistance / camera.aspect
  const distance = fitOffset * Math.max(fitHeightDistance, fitWidthDistance)

  // Center the orbit target on the vessel's center (X=0 to keep symmetric)
  controls.target.set(0, 0, center.z)
  controls.maxDistance = distance * 10

  camera.near = distance / 100
  camera.far = distance * 100
  camera.updateProjectionMatrix()

  // Place camera in front of the vessel (looking along -Y → +Y)
  camera.position.set(0, -distance, center.z)

  controls.update()
}

// ─── Point sphere management ────────────────────────────────────────────────

/**
 * Create, remove, or update point spheres based on the numPoints value.
 * Existing spheres keep their positions; new spheres get default positions.
 */
function syncPointSpheres(numPoints) {
  if (!pointsGroup) return

  const height = props.data?.Height || 10

  // Remove excess spheres
  while (pointSpheres.length > numPoints) {
    const sphere = pointSpheres.pop()
    pointsGroup.remove(sphere)
  }

  // Add missing spheres with default profile positions
  // Creates a natural pottery vessel silhouette: narrow base → wide belly → narrow neck
  while (pointSpheres.length < numPoints) {
    const idx = pointSpheres.length
    const sphere = new THREE.Mesh(
      pointGeometry.clone(),
      defaultPointMaterial.clone()
    )

    const t = (idx + 1) / (numPoints + 1) // 0..1 parameter along height
    const defaultZ = t * height
    // Profile: sin curve gives narrow base, wide belly, narrowing top
    const profileX = 3 + 5 * Math.sin(t * Math.PI)
    // Display sphere offset outward so it sits visually outside the vessel
    sphere.position.set(profileX + POINT_VISUAL_OFFSET, 0, defaultZ)
    sphere.userData.pointIndex = idx

    pointsGroup.add(sphere)
    pointSpheres.push(sphere)
  }

  // Rebuild DragControls with the current set of spheres
  rebuildDragControls()
}

/**
 * Emit current point positions to the parent component.
 */
function emitPointPositions() {
  // Subtract visual offset so GH receives the actual profile radius
  const positions = pointSpheres.map(sphere => ({
    X: sphere.position.x - POINT_VISUAL_OFFSET,
    Y: sphere.position.y,
    Z: sphere.position.z,
  }))
  emits('pointsUpdated', positions)
}

// ─── Dragging a point ───────────────────────────────────────────────────────

function startPointDrag(sphere) {
  isDragging = true
  controls.enabled = false  // disable OrbitControls during drag
  sphere.material = hoverPointMaterial.clone()
}

function keepOnProfile(sphere) {
  // Constrain to XZ plane (pottery profile)
  sphere.position.y = 0
  // Clamp Z >= 0 (no points below ground)
  sphere.position.z = Math.max(0, sphere.position.z)
  // Clamp X >= offset (so actual profile radius stays >= 0)
  sphere.position.x = Math.max(POINT_VISUAL_OFFSET, sphere.position.x)
}

function endPointDrag(sphere) {
  isDragging = false
  controls.enabled = true  // re-enable OrbitControls
  sphere.material = defaultPointMaterial.clone()

  // Emit updated positions and auto-recompute
  emitPointPositions()
  compute()
}

/**
 * Touch: grab the point nearest to the finger, even when the finger misses it.
 * This runs before OrbitControls and DragControls and keeps the touch from
 * them, so the camera cannot move while a point is being dragged.
 */
function onTouchDown(event) {
  if (event.pointerType !== 'touch') return
  if (isDragging) {
    event.stopPropagation()  // a second finger does nothing
    return
  }

  const rect = renderer.domElement.getBoundingClientRect()
  const toScreen = (v) => {
    const p = v.clone().project(camera)
    return [rect.left + ((p.x + 1) / 2) * rect.width, rect.top + ((1 - p.y) / 2) * rect.height]
  }
  let sphere = null
  let nearest = TOUCH_REACH
  for (const candidate of pointSpheres) {
    const [x, y] = toScreen(candidate.position)
    const gap = Math.hypot(event.clientX - x, event.clientY - y)
    if (gap < nearest) {
      nearest = gap
      sphere = candidate
    }
  }
  if (!sphere) return  // far from every point: tilt the view
  event.stopPropagation()

  // Follow the finger on the plane the points live in, keeping the first gap,
  // so the point stays with the finger when the view is tilted too
  const plane = new THREE.Plane(new THREE.Vector3(0, 1, 0), 0)
  const raycaster = new THREE.Raycaster()
  const under = (e) => {
    raycaster.setFromCamera(new THREE.Vector2(
      ((e.clientX - rect.left) / rect.width) * 2 - 1,
      1 - ((e.clientY - rect.top) / rect.height) * 2
    ), camera)
    return raycaster.ray.intersectPlane(plane, new THREE.Vector3())
  }
  const first = under(event)
  if (!first) return
  const grab = sphere.position.clone().sub(first)

  const move = (e) => {
    if (e.pointerId !== event.pointerId) return
    const at = under(e)
    if (!at) return
    sphere.position.copy(at.add(grab))
    keepOnProfile(sphere)
  }
  const end = (e) => {
    if (e.pointerId !== event.pointerId) return
    window.removeEventListener('pointermove', move)
    window.removeEventListener('pointerup', end)
    window.removeEventListener('pointercancel', end)
    endPointDrag(sphere)
  }
  window.addEventListener('pointermove', move)
  window.addEventListener('pointerup', end)
  window.addEventListener('pointercancel', end)
  startPointDrag(sphere)
}

// ─── DragControls setup ─────────────────────────────────────────────────────

function rebuildDragControls() {
  if (dragControls) {
    dragControls.dispose()
    dragControls = null
  }

  if (pointSpheres.length === 0 || !camera || !renderer) return

  dragControls = new DragControls(pointSpheres, camera, renderer.domElement)

  dragControls.addEventListener('dragstart', (event) => startPointDrag(event.object))
  dragControls.addEventListener('drag', (event) => keepOnProfile(event.object))
  dragControls.addEventListener('dragend', (event) => endPointDrag(event.object))

  dragControls.addEventListener('hoveron', (event) => {
    if (!isDragging) {
      event.object.material = hoverPointMaterial.clone()
      renderer.domElement.style.cursor = 'grab'
    }
  })

  dragControls.addEventListener('hoveroff', (event) => {
    if (!isDragging) {
      event.object.material = defaultPointMaterial.clone()
      renderer.domElement.style.cursor = ''
    }
  })
}

// Watch for numPoints changes from the slider
watch(() => props.numPoints, (newNum) => {
  if (pointsGroup && newNum != null) {
    syncPointSpheres(Number(newNum))
    emitPointPositions()
  }
})

// Height slider: stretch the points up or down, keeping the shape they make
watch(() => props.data?.Height, (height, oldHeight) => {
  if (!height || !oldHeight || height === oldHeight) return
  for (const sphere of pointSpheres) sphere.position.z *= height / oldHeight
  emitPointPositions()
})

// ─── Compute ────────────────────────────────────────────────────────────────

function compute() {
  const id = ++computeId
  console.log('Computing vessel...', props.data)

  const { vesselDoc, ribToolDoc, profileCurveDoc, metadata } = computeVessel(props.data)
  lastVesselDoc = vesselDoc
  lastRibToolDoc = ribToolDoc

  // Emit rib tool doc to parent (for the preview panel)
  emits('ribToolReady', ribToolDoc)

  // Emit metadata (volume outputs) to parent
  if (metadata && metadata.length > 0) {
    emits('updateMetadata', metadata)
  }

  // Parse and display vessel geometry
  const buffer = new Uint8Array(vesselDoc.toByteArray()).buffer
  loader.parse(buffer, function (object) {
    if (id !== computeId) return
    const speckleTexture = createSpeckleTexture(props.vesselColor || '#C1603C')
    const material = new THREE.MeshStandardMaterial({
      map: speckleTexture,
      roughness: 0.85,
      metalness: 0.0,
    })

    object.traverse((child) => {
      if (child.isMesh) {
        // Generate UV coordinates if missing (some GH outputs don't include them)
        ensureUVs(child.geometry)
        child.material = material
      }
    })

    // Swap old for new in one go, so the pot never blinks
    vesselGroup.clear()
    vesselGroup.add(object)

    // Zoom to fit after first compute
    if (solveCounter === 0) {
      const targets = object.children.length > 0 ? object.children : [object]
      zoomToFit(targets, 1.8)  // wider fit so point spheres are visible
    }
    solveCounter++
    console.log('Compute done')
  })

  // Parse and display profile curve from Grasshopper (comes as mesh geometry)
  // Offset by the same POINT_VISUAL_OFFSET so the curve passes through the spheres
  const curveBuffer = new Uint8Array(profileCurveDoc.toByteArray()).buffer
  loader.parse(curveBuffer, function (curveObject) {
    if (id !== computeId) return
    const curveMaterial = new THREE.MeshBasicMaterial({
      color: 0xFFFBF0,
      wireframe: false,
      side: THREE.DoubleSide,
    })

    curveObject.traverse((child) => {
      if (child.isMesh) {
        child.material = curveMaterial
      }
    })

    // Shift curve outward to align with the visually-offset point spheres
    curveObject.position.x += POINT_VISUAL_OFFSET

    profileCurveGroup.clear()
    profileCurveGroup.add(curveObject)
  })
}

// ─── Animate ────────────────────────────────────────────────────────────────

function animate() {
  requestAnimationFrame(animate)

  // No auto-rotation: draggable points need a stable scene

  controls.update()
  renderer.render(scene, camera)
}

// ─── Resize ─────────────────────────────────────────────────────────────────

window.addEventListener('resize', onWindowResize)
function onWindowResize() {
  if (!container) return
  const width = container.offsetWidth
  const height = container.offsetHeight
  const turned = Math.abs(camera.aspect - width / height) > 0.25
  camera.aspect = width / height
  camera.updateProjectionMatrix()
  if (isTouch && turned) fitTouchCamera(controls.target.z)  // phone turned sideways
  renderer.setSize(width, height)
}

// ─── Download helpers ───────────────────────────────────────────────────────

function downloadVessel3dm() {
  if (lastVesselDoc) download3dm(lastVesselDoc, 'ThrowForm_Vessel')
}

function downloadRibTool3dm() {
  if (!lastRibToolDoc) return
  const buffer = new Uint8Array(lastRibToolDoc.toByteArray()).buffer
  loader.parse(buffer, (object) => {
    const exporter = new STLExporter()
    const binaryStl = exporter.parse(object, { binary: true })
    const blob = new Blob([binaryStl], { type: 'application/octet-stream' })
    const link = document.createElement('a')
    link.href = URL.createObjectURL(blob)
    link.download = 'ThrowForm_RibTool.stl'
    link.click()
  })
}

function downloadSTL() {
  // Export vessel group only (no point spheres)
  const exporter = new STLExporter()
  const binaryStl = exporter.parse(vesselGroup, { binary: true })
  const blob = new Blob([binaryStl], { type: 'application/octet-stream' })
  const link = document.createElement('a')
  link.href = URL.createObjectURL(blob)
  link.download = 'ThrowForm_Vessel.stl'
  link.click()
}

defineExpose({ downloadVessel3dm, downloadRibTool3dm, downloadSTL })

// ─── Mount ──────────────────────────────────────────────────────────────────

onMounted(async () => {
  init()
  await initRhino()

  // Initialize point spheres and emit positions to parent
  syncPointSpheres(Number(props.numPoints) || 5)
  emitPointPositions()

  // Wait for parent's computeData to update with point positions before computing
  await nextTick()
  compute()
})
</script>

<style scoped>
#viewport {
  height: 100%;
  width: 100%;
  min-width: 200px;
  position: inherit;
}

#threejs-container {
  height: 100%;
  width: 100%;
  min-width: 200px;
  position: inherit;
}
</style>
