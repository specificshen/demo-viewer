# 黑色立面问题记录

## 现象

默认 Blender 机位下，主楼格栅和玻璃幕墙的下半段会出现接近纯黑的大片区域。天空、道路和浅色屋顶仍然正常，因此问题不是整体曝光或模型加载失败。

## 排查过程

1. 检查 Draco 解码和模型加载状态，确认 GLB 已完整加载，黑色区域是模型本体。
2. 尝试调整模型包围盒的垂直位置。小幅下移只改变画面裁切，黑色区域仍紧贴建筑立面；大幅下移还会把相机变成过高的俯视构图，因此包围盒位置不是根因。
3. 对比 `profile.json` 与原 editor 的视觉适配逻辑，发现 GLB 中的多个材质名称为“玻璃透明”，但独立 viewer 只统一设置了 `envMapIntensity`，没有应用 profile 的玻璃颜色、transmission、roughness 和 diffuse bounce。
4. 同时发现 profile 中启用的三盏 SUN 只接入了一盏主光。补光缺失会进一步压暗背光立面；全部按原始 WebGL 强度叠加又会过曝，因此需要使用 profile 的 `lightEnergyScale.sun` 做 WebGL 校准。

## 根因

这是材质适配和实时光照移植不完整共同造成的：

- `材质_047_玻璃透明` 等材质的 profile 目标颜色没有应用，格栅/玻璃导入后偏黑。
- 玻璃的 transmission、环境反射和暗部 diffuse bounce 没有应用。
- `灯光_总览_01`、`灯光_总览_02` 这两盏无阴影方向补光被遗漏。
- WebGL 与原 WebGPU/Cycles 参考的能量响应不同，不能直接照搬所有 `webIntensity`。

## 修复

- 按 `profile.json.webgpuMaterials` 应用玻璃材质颜色、物理参数、环境反射和 diffuse bounce。
- 保留主 SUN 的阴影，接入其他启用 SUN 作为无阴影补光。
- 所有 profile SUN 统一乘以 `renderer.lightEnergyScale.sun`，当前值为 `0.3`。
- 模型只保留轻微的包围盒下移，避免用构图偏移掩盖材质问题。
- 默认机位按钮会重新应用 Blender 相机，避免 OrbitControls 的旧手动状态影响判断。

## 验证

- 生产构建通过。
- GLB 加载状态进入“南京数智城 A 地块 · Blender 还原”。
- 默认机位中玻璃幕墙恢复蓝灰反射和层次，不再出现整块纯黑立面。
- 编辑器诊断对 viewer 源码报告无错误。
