import { useEffect, useRef, useState } from 'react'
import * as THREE from 'three'
import { NodeMaterial, WebGPURenderer } from 'three/webgpu'
import {
  Break,
  Fn,
  If,
  Loop,
  cameraPosition,
  clamp,
  dot,
  exp,
  float,
  mix,
  modelWorldMatrixInverse,
  positionGeometry,
  pow,
  smoothstep,
  texture3D,
  time,
  uniform,
  varying,
  vec3,
  vec4,
} from 'three/tsl'
import { OrbitControls } from 'three/addons/controls/OrbitControls.js'
import { DRACOLoader } from 'three/addons/loaders/DRACOLoader.js'
import { EXRLoader } from 'three/addons/loaders/EXRLoader.js'
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js'
import { ImprovedNoise } from 'three/addons/math/ImprovedNoise.js'
import { SkyMesh } from 'three/addons/objects/SkyMesh.js'
import { RaymarchingBox } from 'three/addons/tsl/utils/Raymarching.js'
import './App.css'

type NumericArray = number[]
type MatrixWorld = number[][]
type ViewId = (typeof VIEW_PRESETS)[number]['id']

type CameraProfile = {
  name?: string
  location?: NumericArray
  matrixWorld?: MatrixWorld
  lens?: number
  sensorFit?: string
  sensorWidth?: number
  sensorHeight?: number
  clipStart?: number
  clipEnd?: number
  focusDistance?: number
  resolutionX?: number
  resolutionY?: number
  pixelAspectX?: number
  pixelAspectY?: number
}

type LightProfile = {
  name?: string
  type?: string
  enabled?: boolean
  color?: NumericArray
  webIntensity?: number
  matrixWorld?: MatrixWorld
}

type MaterialTuning = {
  name?: string
  color?: string
  diffuseBounce?: number
  doubleSided?: boolean
  transparent?: boolean
  depthWrite?: boolean
  forceSinglePass?: boolean
  [key: string]: unknown
}

type BlenderProfile = {
  renderer?: {
    viewTransform?: string
    webExposure?: number
    shadow?: {
      primaryLightName?: string
    }
    lightEnergyScale?: {
      sun?: number
    }
  }
  lights?: LightProfile[]
  webgpuMaterials?: MaterialTuning[]
  camera?: CameraProfile
  cameraProfiles?: CameraProfile[]
}

type ViewerHandle = {
  controls: OrbitControls
  radius: number
  applyView: (viewId: ViewId) => void
  setCloudSettings: (settings: CloudSettings) => void
}

type CloudSettings = {
  enabled: boolean
  coverage: number
  density: number
  scale: number
  elevation: number
}

type CloudVolume = {
  mesh: THREE.Mesh
  texture: THREE.Data3DTexture
  material: NodeMaterial
  setSettings: (settings: CloudSettings) => void
  setSunDirection: (direction: THREE.Vector3) => void
}

const DEFAULT_CLOUD_SETTINGS: CloudSettings = {
  enabled: true,
  coverage: 0.56,
  density: 0.92,
  scale: 3.2,
  elevation: 0.45,
}

type WebGPUAdapterLimits = {
  maxTextureDimension2D?: number
  maxBufferSize?: number
}

type MaterialLike = THREE.Material & {
  color?: THREE.Color
  emissive?: THREE.Color
  emissiveIntensity?: number
  [key: string]: unknown
}

const VIEW_PRESETS = [
  {
    id: 'overview',
    label: '主体还原',
    note: 'CAMERA / 02',
    profileName: '摄像机_总览_02',
    lens: 32,
  },
  {
    id: 'context',
    label: '城市界面',
    note: 'CAMERA / 01',
    profileName: '摄像机_总览_01',
    lens: undefined,
  },
  {
    id: 'plaza',
    label: '入口视角',
    note: 'CAMERA / 05',
    profileName: '摄像机_总览_05',
    lens: undefined,
  },
  {
    id: 'aerial',
    label: '远景总览',
    note: 'CAMERA / 03',
    profileName: '摄像机_总览_03',
    lens: undefined,
  },
] as const

function blenderVectorToThree(value: NumericArray = [0, 0, 0]) {
  return new THREE.Vector3(
    Number(value[0]) || 0,
    Number(value[2]) || 0,
    -(Number(value[1]) || 0),
  )
}

function blenderMatrixAxis(matrixWorld: MatrixWorld | undefined, column: number, multiplier = 1) {
  if (!Array.isArray(matrixWorld) || matrixWorld.length < 3) return null
  return blenderVectorToThree([
    (Number(matrixWorld[0]?.[column]) || 0) * multiplier,
    (Number(matrixWorld[1]?.[column]) || 0) * multiplier,
    (Number(matrixWorld[2]?.[column]) || 0) * multiplier,
  ]).normalize()
}

function getBlenderCameraVerticalFov(source: CameraProfile, aspect = 1) {
  const lens = Math.max(Number(source.lens) || 50, 0.001)
  const sensorWidth = Math.max(Number(source.sensorWidth) || 36, 0.001)
  const sensorHeight = Math.max(Number(source.sensorHeight) || 24, 0.001)
  const sensorFit = `${source.sensorFit || 'AUTO'}`.toUpperCase()
  const renderAspect = Math.max(
    ((Number(source.resolutionX) || 1) * (Number(source.pixelAspectX) || 1)) /
      ((Number(source.resolutionY) || 1) * (Number(source.pixelAspectY) || 1)),
    0.001,
  )
  const useVerticalSensor = sensorFit === 'VERTICAL' || (sensorFit === 'AUTO' && renderAspect < 1)
  const verticalTan = useVerticalSensor
    ? sensorHeight / (2 * lens)
    : sensorWidth / (2 * lens * Math.max(aspect, 0.001))
  return THREE.MathUtils.radToDeg(2 * Math.atan(verticalTan))
}

function disposeObject(object: THREE.Object3D) {
  object.traverse((child) => {
    const mesh = child as THREE.Mesh
    if (!mesh.isMesh) return
    mesh.geometry?.dispose()
    const materials = Array.isArray(mesh.material) ? mesh.material : [mesh.material]
    materials.forEach((material) => material?.dispose())
  })
}

function createWorleyNoise(cells: number) {
  const points = new Float32Array(cells * cells * cells * 3)
  let seed = 2654435761
  const rand = () => {
    seed = (seed * 1664525 + 1013904223) >>> 0
    return seed / 4294967296
  }
  for (let index = 0; index < points.length; index += 1) points[index] = rand()

  return (x: number, y: number, z: number) => {
    const px = x * cells
    const py = y * cells
    const pz = z * cells
    const cellX = Math.floor(px)
    const cellY = Math.floor(py)
    const cellZ = Math.floor(pz)
    let minDistSq = Infinity
    for (let dz = -1; dz <= 1; dz += 1) {
      for (let dy = -1; dy <= 1; dy += 1) {
        for (let dx = -1; dx <= 1; dx += 1) {
          const gridX = (cellX + dx + cells) % cells
          const gridY = (cellY + dy + cells) % cells
          const gridZ = (cellZ + dz + cells) % cells
          const pointIndex = ((gridZ * cells + gridY) * cells + gridX) * 3
          const featureX = cellX + dx + points[pointIndex]
          const featureY = cellY + dy + points[pointIndex + 1]
          const featureZ = cellZ + dz + points[pointIndex + 2]
          const distX = px - featureX
          const distY = py - featureY
          const distZ = pz - featureZ
          const distSq = distX * distX + distY * distY + distZ * distZ
          if (distSq < minDistSq) minDistSq = distSq
        }
      }
    }
    return Math.min(Math.sqrt(minDistSq) / 0.87, 1)
  }
}

// R 通道：Perlin-Worley 基础形状；G 通道：高频 Worley 细节（用于边缘侵蚀）
function createCloudDensityTexture(size = 96) {
  const data = new Uint8Array(size * size * size * 2)
  const perlin = new ImprovedNoise()
  const worleyShape = createWorleyNoise(4)
  const worleyDetailA = createWorleyNoise(8)
  const worleyDetailB = createWorleyNoise(16)

  let dataIndex = 0
  for (let zIndex = 0; zIndex < size; zIndex += 1) {
    const normalizedZ = zIndex / size
    for (let yIndex = 0; yIndex < size; yIndex += 1) {
      const normalizedY = yIndex / size
      for (let xIndex = 0; xIndex < size; xIndex += 1) {
        const normalizedX = xIndex / size

        const perlinBase = (perlin.noise(normalizedX * 2, normalizedY * 2, normalizedZ * 2) * 0.5 + 0.5) * 0.55
          + (perlin.noise(normalizedX * 4 + 9.2, normalizedY * 4 + 1.3, normalizedZ * 4 + 5.7) * 0.5 + 0.5) * 0.3
          + (perlin.noise(normalizedX * 8 + 4.1, normalizedY * 8 + 7.9, normalizedZ * 8 + 2.6) * 0.5 + 0.5) * 0.15
        const worley = 1 - worleyShape(normalizedX, normalizedY, normalizedZ)
        // Perlin-Worley remap：产生带孔洞和团块边界的云体基础形状
        const shape = THREE.MathUtils.clamp(
          (perlinBase - (1 - worley)) / Math.max(worley, 0.05),
          0,
          1,
        )
        const detail = THREE.MathUtils.clamp(
          (1 - worleyDetailA(normalizedX, normalizedY, normalizedZ)) * 0.6
            + (1 - worleyDetailB(normalizedX, normalizedY, normalizedZ)) * 0.4,
          0,
          1,
        )

        data[dataIndex] = Math.round(shape * 255)
        data[dataIndex + 1] = Math.round(detail * 255)
        dataIndex += 2
      }
    }
  }

  const texture = new THREE.Data3DTexture(data, size, size, size)
  texture.format = THREE.RGFormat
  texture.minFilter = THREE.LinearFilter
  texture.magFilter = THREE.LinearFilter
  texture.wrapS = THREE.MirroredRepeatWrapping
  texture.wrapT = THREE.MirroredRepeatWrapping
  texture.wrapR = THREE.MirroredRepeatWrapping
  texture.unpackAlignment = 1
  texture.needsUpdate = true
  return texture
}

function createVolumetricCloud(
  radius: number,
  modelHeight: number,
  sunDirection: THREE.Vector3,
): CloudVolume {
  const texture = createCloudDensityTexture()
  const cloudCoverage = uniform(DEFAULT_CLOUD_SETTINGS.coverage)
  const cloudDensity = uniform(DEFAULT_CLOUD_SETTINGS.density)
  const cloudSize = uniform(DEFAULT_CLOUD_SETTINGS.scale)
  const cloudSunDirection = uniform(sunDirection.clone().normalize())
  const cloudSteps = uniform(56)
  const cloudTexture = texture3D(texture, null, 0)
  const windDirection = vec3(0.94, 0.0, 0.34)

  const cameraLocal = varying(vec3(modelWorldMatrixInverse.mul(vec4(cameraPosition, 1.0))))
  const viewDirection = varying(positionGeometry.sub(cameraLocal)).normalize()

  const cloudNode = Fn(() => {
    const scattering = vec3(0).toVar()
    const transmittance = float(1).toVar()
    const extinction = float(28.0)
    const stepLength = float(1.4).div(cloudSteps)

    const sunColor = vec3(1.45, 1.28, 1.06)
    const skyAmbient = vec3(0.58, 0.68, 0.85)
    const groundAmbient = vec3(0.3, 0.33, 0.4)

    // 前向散射（HG 近似）：看向太阳方向时云边更亮，形成银边
    const phase = float(0.55).add(
      pow(clamp(dot(viewDirection, cloudSunDirection), 0, 1), 6).mul(1.4),
    )

    RaymarchingBox(cloudSteps, ({ positionRay }) => {
      const pos01 = positionRay.add(0.5)
      const sampleFreq = float(11.2).div(cloudSize)
      const uvw = pos01
        .mul(vec3(sampleFreq, sampleFreq.mul(1.6), sampleFreq))
        .add(time.mul(0.015).mul(windDirection))
      const shape = cloudTexture.sample(uvw).r
      const detail = cloudTexture.sample(
        uvw.mul(3.1).add(vec3(0.37, 0.11, 0.71)),
      ).g

      // 高度整形：云底平、云顶圆
      const heightFraction = pos01.y
      const heightFactor = smoothstep(0.03, 0.28, heightFraction)
        .mul(float(1).sub(smoothstep(0.62, 1.0, heightFraction)))
      // 水平边缘淡出，避免盒体边界露馅
      const rimFade = smoothstep(0.0, 0.1, pos01.x)
        .mul(float(1).sub(smoothstep(0.9, 1.0, pos01.x)))
        .mul(smoothstep(0.0, 0.1, pos01.z))
        .mul(float(1).sub(smoothstep(0.9, 1.0, pos01.z)))

      const coverageThreshold = float(0.5).sub(cloudCoverage.mul(0.36))
      const densityBase = clamp(
        shape.sub(coverageThreshold).div(float(1).sub(coverageThreshold)),
        0,
        1,
      )
      // 高频细节侵蚀：稀疏区域的云边被打碎，形成絮状边缘
      const eroded = clamp(
        densityBase.sub(detail.mul(0.28).mul(float(1).sub(densityBase))),
        0,
        1,
      )
      const density = eroded.mul(heightFactor).mul(rimFade)

      // 向太阳方向二次步进，估算光在云内的透射（Beer-Lambert 自阴影）
      const sunStep = cloudSunDirection.mul(0.045)
      const lightDensity = float(0).toVar()
      Loop(5, ({ i }) => {
        const lightUvw = uvw.add(sunStep.mul(float(i).add(1.0)))
        lightDensity.addAssign(cloudTexture.sample(lightUvw).r)
      })
      const lightTransmittance = exp(lightDensity.mul(extinction).mul(-0.045))
      // 粉末效应：云边缘即使背光也不会死黑
      const powder = float(1).sub(exp(density.mul(-3.0)))

      const ambient = mix(groundAmbient, skyAmbient, heightFraction)
      const stepLight = sunColor
        .mul(lightTransmittance)
        .mul(powder)
        .mul(phase)
        .add(ambient.mul(0.9))
      const sigma = density.mul(cloudDensity).mul(extinction)
      const stepTransmittance = exp(sigma.mul(stepLength).negate())

      scattering.addAssign(
        transmittance.mul(stepLight).mul(float(1).sub(stepTransmittance)),
      )
      transmittance.mulAssign(stepTransmittance)

      If(transmittance.lessThan(0.02), () => Break())
    })

    const alpha = float(1).sub(transmittance)
    const cloudColor = scattering.div(alpha.add(0.0001))
    const visibleAlpha = clamp(alpha.mul(20.0), 0, 0.82)
    return vec4(cloudColor, visibleAlpha)
  })()

  const material = new NodeMaterial()
  material.colorNode = cloudNode
  material.side = THREE.FrontSide
  material.transparent = true
  material.depthTest = true
  material.depthWrite = false
  material.fog = false
  material.lights = false

  const mesh = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), material)
  mesh.name = 'Volumetric cloud layer'
  mesh.renderOrder = 2
  const cloudAltitude = modelHeight * 0.57
  const cloudThickness = modelHeight * 1.0
  const elevationRange = modelHeight * 0.8
  mesh.scale.set(radius * 1.6, cloudThickness, radius * 1.6)
  mesh.position.set(0, cloudAltitude, 0)

  const baseElevation = mesh.position.y
  const setSettings = (settings: CloudSettings) => {
    cloudCoverage.value = settings.coverage
    cloudDensity.value = settings.density
    cloudSize.value = settings.scale
    mesh.visible = settings.enabled
    mesh.position.y = baseElevation + (settings.elevation - 0.45) * elevationRange
  }

  const setSunDirection = (direction: THREE.Vector3) => {
    cloudSunDirection.value.copy(direction).normalize()
  }

  return { mesh, texture, material, setSettings, setSunDirection }
}

function applyProfileMaterialTuning(material: THREE.Material, profile: BlenderProfile | null) {
  if (!material) return
  const tuning = profile?.webgpuMaterials?.find((entry) => entry.name === material.name)
  if (!tuning) return

  const candidate = material as MaterialLike
  if (tuning.color && candidate.color) candidate.color.set(tuning.color)
  for (const property of [
    'metalness',
    'roughness',
    'transmission',
    'ior',
    'thickness',
    'clearcoat',
    'clearcoatRoughness',
    'specularIntensity',
    'envMapIntensity',
    'opacity',
  ]) {
    if (tuning[property] != null && property in candidate) {
      candidate[property] = Number(tuning[property])
    }
  }
  if (Number(tuning.diffuseBounce) > 0 && candidate.emissive && candidate.color) {
    candidate.emissive.copy(candidate.color)
    candidate.emissiveIntensity = Number(tuning.diffuseBounce)
  }
  if (typeof tuning.transparent === 'boolean') material.transparent = tuning.transparent
  if (typeof tuning.depthWrite === 'boolean') material.depthWrite = tuning.depthWrite
  if (typeof tuning.forceSinglePass === 'boolean') candidate.forceSinglePass = tuning.forceSinglePass
  if (tuning.doubleSided === true) material.side = THREE.DoubleSide
  material.needsUpdate = true
}

function App() {
  const mountRef = useRef<HTMLDivElement | null>(null)
  const viewerRef = useRef<ViewerHandle | null>(null)
  const [activeView, setActiveView] = useState<ViewId>('overview')
  const [autoRotate, setAutoRotate] = useState(false)
  const [cloudSettings, setCloudSettings] = useState<CloudSettings>(DEFAULT_CLOUD_SETTINGS)
  const [status, setStatus] = useState('准备渲染')
  const [hasError, setHasError] = useState(false)

  useEffect(() => {
    const mount = mountRef.current
    if (!mount) return undefined

    let disposed = false
    let modelRoot: THREE.Object3D | null = null
    let renderer: WebGPURenderer | null = null
    let controls: OrbitControls | null = null
    let trackpadPanHandler: ((event: WheelEvent) => void) | null = null
    let environmentTexture: THREE.Texture | null = null
    let cloudVolume: CloudVolume | null = null
    let pendingCloudSettings = DEFAULT_CLOUD_SETTINGS
    let modelOffset = new THREE.Vector3()
    let cameraProfiles: CameraProfile[] = []
    let defaultCameraProfile: CameraProfile | null = null
    let profileFillLights: Array<{ light: THREE.DirectionalLight; target: THREE.Object3D }> = []
    let resizeObserver: ResizeObserver | null = null
    const renderExposure = 1.5

    const scene = new THREE.Scene()
    scene.background = new THREE.Color(0x9bb3c6)
    const fog = new THREE.Fog(0x9bb3c6, 70, 240)
    scene.fog = fog

    const sky = new SkyMesh()
    sky.scale.setScalar(10000)
    sky.turbidity.value = 1.8
    sky.rayleigh.value = 1.05
    sky.mieCoefficient.value = 0.0035
    sky.mieDirectionalG.value = 0.78
    sky.sunPosition.value.set(-0.7, 0.35, 0.35).normalize()
    sky.cloudCoverage.value = 0
    sky.cloudDensity.value = 0
    sky.showSunDisc.value = 0
    const applyCloudSettings = (settings: CloudSettings) => {
      pendingCloudSettings = settings
      cloudVolume?.setSettings(settings)
    }
    applyCloudSettings(DEFAULT_CLOUD_SETTINGS)
    scene.add(sky)

    const camera = new THREE.PerspectiveCamera(48, 1, 0.08, 1000)
    camera.position.set(18, 12, 24)

    const clampCameraDistance = () => {
      if (!controls || !Number.isFinite(controls.maxDistance)) return
      const offset = camera.position.clone().sub(controls.target)
      const distance = offset.length()
      if (distance <= 0) return
      const clampedDistance = THREE.MathUtils.clamp(
        distance,
        controls.minDistance,
        controls.maxDistance,
      )
      if (Math.abs(clampedDistance - distance) < 0.001) return
      camera.position.copy(controls.target).addScaledVector(offset, clampedDistance / distance)
    }

    const sun = new THREE.DirectionalLight(0xfff4dd, 2.7)
    sun.position.set(-38, 50, 32)
    sun.castShadow = true
    sun.shadow.mapSize.set(2048, 2048)
    sun.shadow.camera.left = -80
    sun.shadow.camera.right = 80
    sun.shadow.camera.top = 80
    sun.shadow.camera.bottom = -80
    sun.shadow.camera.near = 1
    sun.shadow.camera.far = 180
    sun.shadow.bias = -0.0002
    scene.add(sun)
    scene.add(sun.target)

    const skyLight = new THREE.HemisphereLight(0xd7eaff, 0x657984, 1.65)
    scene.add(skyLight)

    const coolFill = new THREE.DirectionalLight(0xc4ddf4, 1.0)
    coolFill.position.set(36, 18, -22)
    scene.add(coolFill)

    const pivot = new THREE.Group()
    pivot.name = 'Nanjing Smart City A-7-27'
    scene.add(pivot)

    const applyProfileCamera = (source: CameraProfile | null, lensOverride?: number) => {
      if (!source?.location || !source.matrixWorld || !controls) return false
      const cameraProfile = lensOverride ? { ...source, lens: lensOverride } : source
      const position = blenderVectorToThree(source.location).add(modelOffset)
      const forward = blenderMatrixAxis(source.matrixWorld, 2, -1)
      if (!forward) return false

      camera.position.copy(position)
      camera.up.set(0, 1, 0)
      camera.fov = getBlenderCameraVerticalFov(cameraProfile, camera.aspect)
      camera.near = Math.max(Number(source.clipStart) || 0.02, 0.08)
      camera.far = Math.min(Math.max(Number(source.clipEnd) || 1000, camera.near + 1), 1000)
      camera.updateProjectionMatrix()

      const focusDistance = Math.max(Number(source.focusDistance) || 10, 0.1)
      const maxOrbitDistance = Number.isFinite(controls.maxDistance)
        ? Math.max(focusDistance, controls.maxDistance * 0.8)
        : Number.POSITIVE_INFINITY
      const orbitDistance = Math.min(
        Math.max(focusDistance, (viewerRef.current?.radius || 10) * 0.16),
        maxOrbitDistance,
      )
      const target = position.clone().addScaledVector(forward, orbitDistance)
      controls.target.copy(target)
      controls.update()
      clampCameraDistance()
      controls.update()
      return true
    }

    const applyView = (viewId: ViewId) => {
      const preset = VIEW_PRESETS.find((entry) => entry.id === viewId) || VIEW_PRESETS[0]
      const profile = cameraProfiles.find((entry) => entry.name === preset.profileName)
        || (viewId === 'overview' ? defaultCameraProfile : null)
      if (applyProfileCamera(profile, preset.lens)) return

      const radius = viewerRef.current?.radius || 10
      const distance = Math.max(radius * 0.22, 2)
      camera.position.set(distance * 0.7, distance * 0.25, distance)
      camera.near = Math.max(radius * 0.002, 0.08)
      camera.far = Math.min(Math.max(radius * 4, 100), 1000)
      camera.updateProjectionMatrix()
      controls?.target.set(0, 0, 0)
      controls?.update()
    }

    const initialize = async () => {
      try {
        setStatus('正在初始化 WebGPU')
        const navigatorWithGpu = navigator as Navigator & {
          gpu?: { requestAdapter: () => Promise<unknown> }
        }
        if (!navigatorWithGpu.gpu) throw new Error('当前浏览器没有 navigator.gpu')
        const adapter = await navigatorWithGpu.gpu.requestAdapter()
        if (!adapter) throw new Error('WebGPU adapter 初始化失败')
        const adapterLimits = (adapter as { limits?: WebGPUAdapterLimits }).limits
        const maxTextureDimension2D = Number(adapterLimits?.maxTextureDimension2D) || 8192
        if (maxTextureDimension2D < 16384) {
          throw new Error(`WebGPU 纹理上限不足：需要 16384，当前为 ${maxTextureDimension2D}`)
        }
        const maxBufferSize = Number(adapterLimits?.maxBufferSize) || 268435456
        if (maxBufferSize < 1073741824) {
          throw new Error(`WebGPU buffer 上限不足：需要 1 GiB，当前为 ${maxBufferSize}`)
        }

        const webgpuRenderer = new WebGPURenderer({
          antialias: true,
          alpha: false,
          powerPreference: 'high-performance',
          forceWebGL: false,
          requiredLimits: {
            maxTextureDimension2D: 16384,
            maxBufferSize,
          },
        })
        renderer = webgpuRenderer
        const rendererInternals = webgpuRenderer as unknown as {
          _getFallback: ((error: unknown) => unknown) | null
        }
        rendererInternals._getFallback = null
        await webgpuRenderer.init()
        const backend = webgpuRenderer.backend as unknown as { isWebGPUBackend?: boolean }
        if (backend.isWebGPUBackend !== true) throw new Error('Three.js 未使用 WebGPU backend')
        if (disposed) return

        webgpuRenderer.setPixelRatio(Math.min(window.devicePixelRatio, 1.5))
        webgpuRenderer.outputColorSpace = THREE.SRGBColorSpace
        webgpuRenderer.toneMapping = THREE.NeutralToneMapping
        webgpuRenderer.toneMappingExposure = renderExposure
        webgpuRenderer.shadowMap.enabled = true
        scene.backgroundIntensity = 0.68
        scene.environmentIntensity = 1.18
        mount.appendChild(webgpuRenderer.domElement)

        controls = new OrbitControls(camera, webgpuRenderer.domElement)
        controls.enableDamping = true
        controls.dampingFactor = 0.075
        controls.enablePan = true
        controls.autoRotateSpeed = 0.22
        controls.minPolarAngle = THREE.MathUtils.degToRad(8)
        controls.maxPolarAngle = THREE.MathUtils.degToRad(172)
        trackpadPanHandler = (event) => {
          if (!controls?.enabled || !controls.enablePan || event.deltaX === 0) return
          event.preventDefault()
          const deltaX = event.deltaMode === 1 ? event.deltaX * 16 : event.deltaX
          controls.pan(deltaX, 0)
        }
        webgpuRenderer.domElement.addEventListener('wheel', trackpadPanHandler, {
          capture: true,
          passive: false,
        })

        const environmentLoader = new EXRLoader()
        environmentLoader.load(
          '/assets/sky.exr',
          (texture) => {
            if (disposed) {
              texture.dispose()
              return
            }
            texture.colorSpace = THREE.LinearSRGBColorSpace
            texture.mapping = THREE.EquirectangularReflectionMapping
            environmentTexture = texture
            scene.environment = texture
          },
          undefined,
          () => setStatus('使用天空光照继续渲染'),
        )

        const profilePromise = fetch('/assets/profile.json')
          .then(async (response) => {
            if (!response.ok) throw new Error(`profile.json 请求失败：${response.status}`)
            return (await response.json()) as BlenderProfile
          })
          .catch((error: unknown) => {
            console.warn(error)
            return null
          })

        const loader = new GLTFLoader()
        const dracoLoader = new DRACOLoader()
        dracoLoader.setDecoderPath('/draco/')
        loader.setDRACOLoader(dracoLoader)
        setStatus('正在载入南京数智城模型')
        loader.load(
          '/assets/scene.glb',
          async (gltf) => {
            if (disposed) {
              disposeObject(gltf.scene)
              dracoLoader.dispose()
              return
            }

            const profile = await profilePromise
            if (disposed) {
              disposeObject(gltf.scene)
              dracoLoader.dispose()
              return
            }

            modelRoot = gltf.scene
            modelRoot.updateMatrixWorld(true)
            const bounds = new THREE.Box3().setFromObject(modelRoot)
            const center = bounds.getCenter(new THREE.Vector3())
            const size = bounds.getSize(new THREE.Vector3())
            const radius = Math.max(size.length() * 0.5, 1)
            modelOffset = center.clone().multiplyScalar(-1)
            pivot.position.copy(modelOffset)
            pivot.position.y -= Math.max(size.y * 0.05, 0.75)
            pivot.add(modelRoot)

            if (profile?.renderer?.viewTransform?.toLowerCase().includes('neutral')) {
              webgpuRenderer.toneMapping = THREE.NeutralToneMapping
              webgpuRenderer.toneMappingExposure = Math.max(
                Number(profile.renderer.webExposure) || renderExposure,
                renderExposure,
              )
            }

            const mainSun = (profile?.lights || []).find((source) => (
              source.type === 'SUN' &&
              source.enabled !== false &&
              source.name === profile?.renderer?.shadow?.primaryLightName
            )) || (profile?.lights || []).find((source) => source.type === 'SUN' && source.enabled !== false)
            const sunEnergyScale = Math.max(Number(profile?.renderer?.lightEnergyScale?.sun) || 0.3, 0)
            if (mainSun) {
              const color = mainSun.color || [1, 1, 1]
              sun.color.setRGB(Number(color[0]) || 1, Number(color[1]) || 1, Number(color[2]) || 1)
              sun.intensity = (Number(mainSun.webIntensity) || 2.2) * sunEnergyScale
              const direction = blenderMatrixAxis(mainSun.matrixWorld, 2, -1)
              if (direction) sun.position.copy(direction).multiplyScalar(-100)
            }

            cloudVolume = createVolumetricCloud(radius, size.y, sun.position)
            applyCloudSettings(cloudSettingsRef.current)
            scene.add(cloudVolume.mesh)

            profileFillLights = (profile?.lights || [])
              .filter((source) => source !== mainSun && source.type === 'SUN' && source.enabled !== false)
              .map((source) => {
                const color = source.color || [1, 1, 1]
                const light = new THREE.DirectionalLight(
                  new THREE.Color().setRGB(
                    Number(color[0]) || 1,
                    Number(color[1]) || 1,
                    Number(color[2]) || 1,
                  ),
                  (Number(source.webIntensity) || 1) * sunEnergyScale,
                )
                const direction = blenderMatrixAxis(source.matrixWorld, 2, -1)
                if (direction) light.position.copy(direction).multiplyScalar(-100)
                light.castShadow = false
                light.target.position.set(0, 0, 0)
                scene.add(light)
                scene.add(light.target)
                return { light, target: light.target }
              })

            modelRoot.traverse((child) => {
              const mesh = child as THREE.Mesh
              if (!mesh.isMesh) return
              mesh.castShadow = false
              mesh.receiveShadow = true
              const materials = Array.isArray(mesh.material) ? mesh.material : [mesh.material]
              materials.forEach((material) => {
                if (!material) return
                if ('envMapIntensity' in material) {
                  (material as unknown as MaterialLike).envMapIntensity = 1.15
                }
                applyProfileMaterialTuning(material, profile)
                material.needsUpdate = true
              })
            })

            const activeControls = controls
            if (!activeControls) throw new Error('OrbitControls 初始化失败')
            const minDistance = Math.max(radius * 0.025, 8)
            const maxDistance = Math.min(Math.max(radius * 0.18, minDistance + 12), 30)
            activeControls.minDistance = minDistance
            activeControls.maxDistance = maxDistance
            fog.near = radius * 2.1
            fog.far = radius * 7.5
            cameraProfiles = (
              Array.isArray(profile?.cameraProfiles) && profile.cameraProfiles.length
                ? profile.cameraProfiles
                : (profile?.camera ? [profile.camera] : [])
            ).filter((source) => source.location && source.matrixWorld)
            defaultCameraProfile = profile?.camera || cameraProfiles[0] || null
            viewerRef.current = {
              controls: activeControls,
              radius,
              applyView,
              setCloudSettings: applyCloudSettings,
            }
            applyView('overview')
            setHasError(false)
            setStatus('南京数智城 A 地块 · Blender 还原')
            dracoLoader.dispose()
          },
          (event) => {
            if (!event.total) return
            const progress = Math.round((event.loaded / event.total) * 100)
            setStatus(`正在载入建筑 ${progress}%`)
          },
          (error: unknown) => {
            console.error(error)
            setHasError(true)
            setStatus('模型载入失败')
            dracoLoader.dispose()
          },
        )

        const resize = () => {
          const width = mount.clientWidth
          const height = mount.clientHeight
          if (!width || !height) return
          camera.aspect = width / height
          camera.updateProjectionMatrix()
          webgpuRenderer.setSize(width, height, false)
        }
        resizeObserver = new ResizeObserver(resize)
        resizeObserver.observe(mount)
        resize()

        webgpuRenderer.setAnimationLoop(() => {
          controls?.update()
          clampCameraDistance()
          webgpuRenderer.render(scene, camera)
        })
      } catch (error: unknown) {
        console.error(error)
        if (!disposed) {
          setHasError(true)
          setStatus('WebGPU 初始化失败')
        }
      }
    }

    void initialize()

    return () => {
      disposed = true
      resizeObserver?.disconnect()
      renderer?.setAnimationLoop(null)
      if (trackpadPanHandler && renderer?.domElement) {
        renderer.domElement.removeEventListener('wheel', trackpadPanHandler, { capture: true })
      }
      controls?.dispose()
      profileFillLights.forEach(({ light, target }) => scene.remove(light, target))
      if (modelRoot) disposeObject(modelRoot)
      if (cloudVolume) {
        scene.remove(cloudVolume.mesh)
        cloudVolume.mesh.geometry.dispose()
        cloudVolume.material.dispose()
        cloudVolume.texture.dispose()
      }
      sky.geometry.dispose()
      sky.material.dispose()
      environmentTexture?.dispose()
      renderer?.dispose()
      if (renderer?.domElement && mount.contains(renderer.domElement)) {
        mount.removeChild(renderer.domElement)
      }
      viewerRef.current = null
    }
  }, [])

  useEffect(() => {
    if (viewerRef.current?.controls) viewerRef.current.controls.autoRotate = autoRotate
  }, [autoRotate])

  const cloudSettingsRef = useRef(cloudSettings)

  useEffect(() => {
    cloudSettingsRef.current = cloudSettings
    viewerRef.current?.setCloudSettings(cloudSettings)
  }, [cloudSettings])

  const chooseView = (viewId: ViewId) => {
    setActiveView(viewId)
    viewerRef.current?.applyView(viewId)
  }

  const activeViewIndex = Math.max(
    VIEW_PRESETS.findIndex((preset) => preset.id === activeView) + 1,
    1,
  )

  return (
    <div className="viewer-shell">
      <div ref={mountRef} className="render-surface" aria-label="南京数智城三维场景" />
      <div className="cinematic-vignette" aria-hidden="true" />
      <div className="horizon-glow" aria-hidden="true" />

      <header className="viewer-header">
        <div className="brand-lockup">
          <span className="brand-mark" aria-hidden="true">
            <span />
            <span />
            <span />
          </span>
          <div>
            <p className="eyebrow">BLENDER RESTORE / A-7-27</p>
            <h1>南京数智城 <em>·</em> 7-27</h1>
          </div>
        </div>
        <div className="header-meta">
          <span className={`render-status${hasError ? ' is-error' : ''}`}>
            <i aria-hidden="true" />
            {status}
          </span>
          <span className="meta-rule" aria-hidden="true" />
          <span className="meta-location">南京 / 2026</span>
        </div>
      </header>

      <div className="vertical-index" aria-hidden="true">
        <span>01</span>
        <i />
        <span>07.27</span>
      </div>

      <div className="scene-caption">
        <span className="caption-kicker">ARCHITECTURAL STUDY</span>
        <p>城市界面与玻璃体量的日光还原</p>
        <span className="caption-coordinates">32°03′38″ N&nbsp;&nbsp;118°47′49″ E</span>
      </div>

      <section className="sky-controls" aria-label="天空与云层控制">
        <div className="sky-controls-heading">
          <div>
            <span className="sky-controls-kicker">SKY / CLOUDS</span>
            <strong>程序化云层</strong>
          </div>
          <button
            type="button"
            className={`cloud-toggle${cloudSettings.enabled ? ' is-active' : ''}`}
            aria-pressed={cloudSettings.enabled}
            onClick={() => setCloudSettings((current) => ({ ...current, enabled: !current.enabled }))}
          >
            <span className="cloud-toggle-track"><span /></span>
            <span>{cloudSettings.enabled ? 'ON' : 'OFF'}</span>
          </button>
        </div>
        <label className="sky-slider">
          <span><span>云量</span><output>{Math.round(cloudSettings.coverage * 100)}%</output></span>
          <input
            type="range"
            min="0"
            max="1"
            step="0.01"
            value={cloudSettings.coverage}
            disabled={!cloudSettings.enabled}
            onChange={(event) => setCloudSettings((current) => ({
              ...current,
              coverage: Number(event.target.value),
            }))}
          />
        </label>
        <label className="sky-slider">
          <span><span>云密度</span><output>{Math.round(cloudSettings.density * 100)}%</output></span>
          <input
            type="range"
            min="0"
            max="1"
            step="0.01"
            value={cloudSettings.density}
            disabled={!cloudSettings.enabled}
            onChange={(event) => setCloudSettings((current) => ({
              ...current,
              density: Number(event.target.value),
            }))}
          />
        </label>
        <label className="sky-slider">
          <span><span>云大小</span><output>{cloudSettings.scale.toFixed(1)}×</output></span>
          <input
            type="range"
            min="0.5"
            max="8"
            step="0.1"
            value={cloudSettings.scale}
            disabled={!cloudSettings.enabled}
            onChange={(event) => setCloudSettings((current) => ({
              ...current,
              scale: Number(event.target.value),
            }))}
          />
        </label>
        <label className="sky-slider">
          <span><span>云高度</span><output>{Math.round(cloudSettings.elevation * 100)}%</output></span>
          <input
            type="range"
            min="0.1"
            max="0.9"
            step="0.01"
            value={cloudSettings.elevation}
            disabled={!cloudSettings.enabled}
            onChange={(event) => setCloudSettings((current) => ({
              ...current,
              elevation: Number(event.target.value),
            }))}
          />
        </label>
      </section>

      <section className="view-controls" aria-label="相机视角">
        <div className="controls-heading">
          <span>VIEW / CAMERA</span>
          <span>DRAG TO EXPLORE</span>
        </div>
        <div className="view-buttons">
          {VIEW_PRESETS.map((preset) => (
            <button
              key={preset.id}
              type="button"
              className={activeView === preset.id ? 'is-active' : ''}
              onClick={() => chooseView(preset.id)}
            >
              <span>{preset.label}</span>
              <small>{preset.note}</small>
            </button>
          ))}
          <button
            type="button"
            className={`rotate-button${autoRotate ? ' is-active' : ''}`}
            onClick={() => setAutoRotate((value) => !value)}
            aria-pressed={autoRotate}
          >
            <span className="rotate-glyph" aria-hidden="true">↻</span>
            <span>{autoRotate ? '停止旋转' : '自动旋转'}</span>
          </button>
        </div>
      </section>

      <div className="bottom-readout">
        <span><i aria-hidden="true" /> WEBGPU / PBR</span>
        <span>REAL-TIME VIEW</span>
        <span>{String(activeViewIndex).padStart(2, '0')} / {String(VIEW_PRESETS.length).padStart(2, '0')}</span>
      </div>
    </div>
  )
}

export default App
