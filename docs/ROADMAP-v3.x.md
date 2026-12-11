# WorxArt v3.x 开发路线图 —— 生图工作流增强

> 2026-12-11 制定 · 基于第三代（纯生图工作台）现状
> 四大方向：角色一致性库 / 批量矩阵出图 / 提示词工坊 / 局部重绘·扩图

---

## 一、现状盘点（方案的事实基础）

### 已有能力

| 能力 | 现状 | 位置 |
|------|------|------|
| 参考图（refs） | 已支持，存 `data/refs/`，edits 接口多图引用（`refUris`） | `server/index.cjs` |
| 生图接口 | gpt / nano 两种 format，多 provider（lingwu、12api） | `MODEL_MAP` |
| 任务队列 | 已有队列化提交、进度轮询、崩溃自动重启 | server + tasks 视图 |
| 模板库 | 前端 localStorage（`hoya.templates.v3`），无服务端持久化 | dist bundle |
| 批量变体 | 已有 variants / batch 概念 | dist bundle |

### 关键约束

- **前端无源码**：仓库只有构建产物 `dist/`（~600KB 压缩 bundle），`/e/剧镜/resources/app.asar` 与之相同。任何 UI 增强走两条路：
  1. **注入式面板**（已验证：原 canvas-inject / duanju-inject 模式）—— v3.x 采用
  2. **前端源码重建**（Vite + React 重写）—— v4.0 里程碑
- 后端 `index.cjs` 已 2000+ 行，新功能必须**模块化拆分**（参照 canvas-api 的 mount 模式），避免继续膨胀成单文件
- 服务端为 CommonJS `.cjs`，数据层为 JSON 文件（records.json），新数据结构沿用该模式

---

## 二、四期规划

### 📦 v3.1 角色一致性库（最高优先级）✅ 已完成（2026-12-11，Release v3.1.0）

**痛点**：短剧分镜中同一角色（苏小糖、陆衍等）跨几十个镜头复用，每次手动挂参考图+手打锚点词，面容服装漂移。

**设计**：

```
data/
├── characters.json          # 角色卡索引
└── characters/
    └── {charId}/
        ├── ref-01.png …     # 定妆参考图（正面/侧面/服装）
        └── meta.json        # 单角色元数据
```

- 角色卡结构：`{ id, name, refs[], promptAnchor, defaultModel, defaultSize, notes }`
- 后端新增 `server/characters-api.cjs`（CRUD + 参考图上传，复用 refs 存储逻辑）
- 生图时选角色 → 服务端自动把定妆图注入 refs + 锚点词拼入 prompt，**前端无需理解细节**
- `/api/generate` 增加可选参数 `characterId`，与手动 refs 互斥时角色优先

**UI（注入式）**：生图视图参考图区上方注入「角色」下拉条 + 管理面板（新建/编辑角色卡）。

**验收**：同一角色挂卡后连续生成 10 张不同镜头图，面容/服装一致性明显优于手动挂图。

### 🏭 v3.2 提示词工坊 ✅ 已完成（2026-12-11，Release v3.2.0）

- 模板升级为**插槽模板**：`{角色}在{场景}，{镜头语言}，{风格}`
- 后端 `server/prompts-api.cjs`：模板 CRUD（`data/templates.json`，localStorage v3 自动迁移导入）
- **镜头语言片段库**：环绕/特写/蒙太奇/光影等片段内置 + 用户自定义，与 filmic-master 体系对齐
- 组装接口 `/api/compose-prompt`：插槽填值 → 完整提示词，支持预览与一键发送生图
- UI：生图视图提示词框上方注入工坊入口（模板选择 + 插槽填值 + 组装预览）

**依赖**：无（可与 v3.1 并行开发，插槽 `{角色}` 直接引用角色库数据）

### 🧮 v3.3 批量矩阵出图

- 矩阵定义：`模板 × 角色 × 镜头片段 × 张数` → 展开为 N 个队列任务
- 后端 `server/matrix-api.cjs`：
  - `POST /api/matrix` 提交矩阵 → 展开成任务批量入队（复用现有队列，加批次号 `batchId`）
  - `GET /api/matrix/:id/progress` 批次进度总览（成功/失败/排队）
  - 失败任务一键重试
- UI：注入「矩阵面板」（组合选择器 + 展开预览清单 + 批次进度页）

**依赖**：v3.1（角色）、v3.2（插槽模板）——矩阵是前两者的组合器，也是「分镜表批量出图」的落地形态

### 🖌 v3.4 局部重绘 / 扩图

- 后端：gpt edits 接口已支持 `image + mask`，新增 `POST /api/inpaint`（原图 + 蒙版 + 提示词）、`POST /api/outpaint`（服务端按目标画幅垫边生成扩图底图）
- UI（注入式里最重的一项）：作品详情视图注入**蒙版画笔**（canvas 绘制擦除区域，导出 PNG mask）
- 画幅互换：16:9 ↔ 9:16 一键扩图（服务端垫边 + nano/gpt 扩图提示词模板）

**依赖**：无后端依赖，但 UI 工作量最大，故排在注入式 UI 经验积累（v3.1–3.3）之后

### 🏗 v4.0 前端源码重建（独立里程碑）

- 以现有 dist 为行为基准，重写 Vite + React 工程（generate / tasks / assets / settings / 模板库）
- 四个增强功能的注入面板**全部转正**为原生视图，弃用注入层
- 动机：注入式面板最多承载到 v3.4，再往后维护成本 > 重建成本

---

## 三、排期总览

| 里程碑 | 主题 | 后端 | UI 注入 | 依赖 |
|--------|------|------|---------|------|
| v3.1 ✅ | 角色一致性库 | characters-api | 角色条 + 管理面板 | — |
| v3.2 ✅ | 提示词工坊 | prompts-api | 工坊入口 + 组装预览 | （可并行） |
| v3.3 | 批量矩阵出图 | matrix-api | 矩阵面板 + 批次进度 | v3.1 + v3.2 |
| v3.4 | 局部重绘/扩图 | inpaint/outpaint | 蒙版画笔 | — |
| v4.0 | 前端重建 | — | 全部转正 | v3.x 稳定 |

## 四、统一技术约定

- 新后端能力一律独立 `.cjs` 模块 + mount 模式接入 `index.cjs`，不再往主文件堆代码
- 数据一律落 `data/*.json`（沿用 records.json 模式），初始化只建缺不覆盖
- 版本号：每期发版 bump `package.json` version，打 tag + GitHub Release
- 兼容底线：不改现有 `/api/generate` 已有参数的语义，只做可选扩展

---

*本文档随开发推进更新，完成一项勾销一项。*
