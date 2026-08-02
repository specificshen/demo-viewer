# 南京数智城 · 7-27 Blender 还原

一个只展示南京数智城 A 地块案例效果的 Vite + React + TypeScript + Three.js viewer，不包含原编辑器的场景树和属性面板。

## 启动

```bash
npm install
npm run dev
```

打开终端输出的本地地址。当前项目通常使用 `http://127.0.0.1:5182/`。

## 技术约束

- 入口和 Vite 配置使用 TypeScript：`src/main.tsx`、`src/App.tsx`、`vite.config.ts`。
- 渲染器直接使用 Three.js `WebGPURenderer`，启动时必须完成 `await renderer.init()`；不保留 WebGL fallback。
- 需要浏览器和设备提供 WebGPU。若 `navigator.gpu` 或 adapter 初始化失败，页面会显示 WebGPU 初始化错误。
- 相机使用 Blender profile 机位，并按模型半径设置有限的最近/最远距离；关闭无限平移，避免探索范围脱离建筑场景。

## 内容

- 使用 `public/assets/scene.glb` 渲染建筑和场地模型。
- 使用 `public/assets/profile.json` 中的 Blender 相机和主光源配置。
- 使用 `public/assets/sky.exr`、`public/assets/sky.jpg` 提供环境光和天空背景。
- 使用 `public/draco/` 解码 Draco 压缩的 GLB。
- 支持真实机位切换、OrbitControls 交互和自动旋转。
- 黑色玻璃立面的排查和修复记录见 [`docs/black-facade-investigation.md`](docs/black-facade-investigation.md)。
