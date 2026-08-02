import { useEffect, useRef, useState } from 'react'
import * as THREE from 'three'
import { WebGPURenderer } from 'three/webgpu'
import { OrbitControls } from 'three/addons/controls/OrbitControls.js'
import { DRACOLoader } from 'three/addons/loaders/DRACOLoader.js'
import { EXRLoader } from 'three/addons/loaders/EXRLoader.js'
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js'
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
    let backgroundTexture: THREE.Texture | null = null
    let environmentTexture: THREE.Texture | null = null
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

        const backgroundLoader = new THREE.TextureLoader()
        backgroundLoader.load(
          '/assets/sky.jpg',
          (texture) => {
            if (disposed) {
              texture.dispose()
              return
            }
            texture.colorSpace = THREE.SRGBColorSpace
            texture.mapping = THREE.EquirectangularReflectionMapping
            backgroundTexture = texture
            scene.background = texture
          },
          undefined,
          () => setStatus('天空已载入，正在准备建筑'),
        )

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
            viewerRef.current = { controls: activeControls, radius, applyView }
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
      backgroundTexture?.dispose()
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
