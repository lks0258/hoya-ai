/**
 * prompts-api.cjs — v3.2 提示词工坊（独立模块，mount 接入 index.cjs）
 *
 * 数据布局（沿用 JSON 文件模式）：
 *   data/templates.json = {
 *     version: 4,
 *     templates: [{ id, name, body, builtin?, createdAt, updatedAt }],   // body 含插槽 {角色}{场景}…
 *     snippets:  [{ id, name, text, category, builtin?, createdAt }]     // 镜头语言等片段库
 *   }
 *
 * 插槽语法：{槽名}，槽名 1–12 字；{角色} 为特殊槽——组装时可引用角色卡（填入角色名，
 * 一致性由 /api/generate 的 characterId 挂载机制负责）。
 *
 * 首次运行自动种入内置模板 1 条 + 镜头语言片段 16 条（运镜/景别/光影/氛围 四类）。
 */
const fs = require('fs');
const path = require('path');

const SLOT_RE = /\{([^{}\n]{1,12})\}/g;

const BUILTIN_TEMPLATES = [
  {
    id: 'tpl-builtin-4slot',
    name: '万能四件套（内置）',
    body: '{角色}，{场景}，{镜头语言}，{风格}',
    builtin: true,
  },
];

const BUILTIN_SNIPPETS = [
  // 运镜
  { name: '环绕镜头', category: '运镜', text: '环绕镜头，镜头围绕主体缓慢旋转一周，电影感构图' },
  { name: '缓推特写', category: '运镜', text: '缓推镜头至面部特写，浅景深，呼吸感运镜' },
  { name: '拉远揭示', category: '运镜', text: '镜头缓缓拉远，由局部到全景逐步揭示环境' },
  { name: '跟拍', category: '运镜', text: '侧面跟拍镜头，与主体同步移动，动感稳定' },
  { name: '希区柯克变焦', category: '运镜', text: '希区柯克变焦（滑动变焦），背景拉伸畸变的眩晕感' },
  { name: '手持晃动', category: '运镜', text: '手持镜头轻微晃动，纪实临场感' },
  // 景别
  { name: '面部特写', category: '景别', text: '面部大特写，五官细节清晰，眼神光' },
  { name: '中景', category: '景别', text: '中景构图，腰部以上，主体与环境平衡' },
  { name: '全景', category: '景别', text: '全景镜头，主体完整，环境交代充分' },
  { name: '大远景', category: '景别', text: '大远景航拍视角，人物渺小，天地辽阔' },
  // 光影
  { name: '黄金时刻', category: '光影', text: '黄金时刻暖色逆光，长阴影，光晕柔和' },
  { name: '伦勃朗光', category: '光影', text: '伦勃朗式布光，颧骨三角高光，暗部层次丰富' },
  { name: '逆光剪影', category: '光影', text: '强逆光剪影构图，边缘轮廓光勾勒' },
  { name: '霓虹夜景', category: '光影', text: '霓虹灯夜景照明，青橙撞色，湿润反光地面' },
  // 氛围
  { name: '胶片颗粒', category: '氛围', text: '受控胶片颗粒质感，低对比电影调色，暗部细节保留' },
  { name: '水墨仙侠', category: '氛围', text: '国风仙侠水墨意境，云雾缭绕，留白构图' },
];

function nowId(prefix) {
  return prefix + '-' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
}

function createPromptsStore(dataDir) {
  const file = path.join(dataDir, 'templates.json');

  function read() {
    try {
      const j = JSON.parse(fs.readFileSync(file, 'utf8'));
      return {
        templates: Array.isArray(j.templates) ? j.templates : [],
        snippets: Array.isArray(j.snippets) ? j.snippets : [],
      };
    } catch {
      return { templates: [], snippets: [] };
    }
  }
  function write(data) {
    fs.writeFileSync(file, JSON.stringify(Object.assign({ version: 4 }, data), null, 2));
  }

  // 初始化：种子内置数据（仅当文件缺失/对应集合为空时）
  if (!fs.existsSync(file)) {
    write({ templates: BUILTIN_TEMPLATES.map((t) => Object.assign({ createdAt: Date.now() }, t)), snippets: BUILTIN_SNIPPETS.map((s) => Object.assign({ id: nowId('snip'), builtin: true, createdAt: Date.now() }, s)) });
  } else {
    const d = read();
    let dirty = false;
    if (!d.templates.length) { d.templates = BUILTIN_TEMPLATES.map((t) => Object.assign({ createdAt: Date.now() }, t)); dirty = true; }
    if (!d.snippets.length) { d.snippets = BUILTIN_SNIPPETS.map((s) => Object.assign({ id: nowId('snip'), builtin: true, createdAt: Date.now() }, s)); dirty = true; }
    if (dirty) write(d);
  }

  const findTemplate = (id) => read().templates.find((t) => t.id === id) || null;
  const findSnippet = (id) => read().snippets.find((s) => s.id === id) || null;
  const slotsOf = (body) => {
    const out = [];
    const seen = new Set();
    for (const m of String(body || '').matchAll(SLOT_RE)) {
      if (!seen.has(m[1])) { seen.add(m[1]); out.push(m[1]); }
    }
    return out;
  };

  return { file, read, write, findTemplate, findSnippet, slotsOf };
}

function mountPromptsApi(app, { dataDir, charactersStore }) {
  const store = createPromptsStore(dataDir);

  /** 模板 + 片段库全量读取 */
  app.get('/api/prompts/all', (_req, res) => {
    const d = store.read();
    res.json({
      templates: d.templates.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0)),
      snippets: d.snippets.sort((a, b) => (a.category || '').localeCompare(b.category || '') || (b.createdAt || 0) - (a.createdAt || 0)),
    });
  });

  /** 新建模板 */
  app.post('/api/prompts/templates', (req, res) => {
    const name = String(req.body?.name || '').trim();
    const body = String(req.body?.body || '').trim();
    if (!name) return res.status(400).json({ error: '模板名不能为空' });
    if (!body) return res.status(400).json({ error: '模板内容不能为空' });
    const d = store.read();
    const tpl = { id: nowId('tpl'), name, body, createdAt: Date.now(), updatedAt: Date.now() };
    d.templates.push(tpl);
    store.write(d);
    res.json(tpl);
  });

  /** 编辑模板 */
  app.patch('/api/prompts/templates/:id', (req, res) => {
    const d = store.read();
    const tpl = d.templates.find((t) => t.id === req.params.id);
    if (!tpl) return res.status(404).json({ error: '模板不存在' });
    if (req.body?.name !== undefined) {
      const name = String(req.body.name).trim();
      if (!name) return res.status(400).json({ error: '模板名不能为空' });
      tpl.name = name;
    }
    if (req.body?.body !== undefined) {
      const body = String(req.body.body).trim();
      if (!body) return res.status(400).json({ error: '模板内容不能为空' });
      tpl.body = body;
    }
    tpl.updatedAt = Date.now();
    store.write(d);
    res.json(tpl);
  });

  /** 删除模板（内置模板不允许删除） */
  app.delete('/api/prompts/templates/:id', (req, res) => {
    const d = store.read();
    const tpl = d.templates.find((t) => t.id === req.params.id);
    if (!tpl) return res.status(404).json({ error: '模板不存在' });
    if (tpl.builtin) return res.status(400).json({ error: '内置模板不可删除' });
    d.templates = d.templates.filter((t) => t.id !== req.params.id);
    store.write(d);
    res.json({ ok: true });
  });

  /** 新建自定义片段 */
  app.post('/api/prompts/snippets', (req, res) => {
    const name = String(req.body?.name || '').trim();
    const text = String(req.body?.text || '').trim();
    const category = String(req.body?.category || '自定义').trim() || '自定义';
    if (!name) return res.status(400).json({ error: '片段名不能为空' });
    if (!text) return res.status(400).json({ error: '片段内容不能为空' });
    const d = store.read();
    const snip = { id: nowId('snip'), name, text, category, createdAt: Date.now() };
    d.snippets.push(snip);
    store.write(d);
    res.json(snip);
  });

  /** 删除片段（内置片段不可删除） */
  app.delete('/api/prompts/snippets/:id', (req, res) => {
    const d = store.read();
    const snip = d.snippets.find((s) => s.id === req.params.id);
    if (!snip) return res.status(404).json({ error: '片段不存在' });
    if (snip.builtin) return res.status(400).json({ error: '内置片段不可删除' });
    d.snippets = d.snippets.filter((s) => s.id !== req.params.id);
    store.write(d);
    res.json({ ok: true });
  });

  /**
   * 组装：POST /api/prompts/compose
   * body: { templateId?, body?, values: { [slot]: string | { characterId } } }
   * - {角色} 槽传 { characterId } 时填入角色卡名称
   * - 未填写的槽保留 {槽名} 原样，并在 missing 中列出
   */
  app.post('/api/prompts/compose', (req, res) => {
    const body = req.body || {};
    let tplBody = String(body.body || '').trim();
    if (!tplBody && body.templateId) {
      const tpl = store.findTemplate(String(body.templateId));
      if (!tpl) return res.status(404).json({ error: '模板不存在' });
      tplBody = tpl.body;
    }
    if (!tplBody) return res.status(400).json({ error: '缺少模板内容' });

    const values = body.values && typeof body.values === 'object' ? body.values : {};
    const missing = [];
    const prompt = tplBody.replace(SLOT_RE, (_m, key) => {
      const v = values[key];
      if (v && typeof v === 'object' && v.characterId) {
        const ch = charactersStore && charactersStore.find(String(v.characterId));
        return ch ? ch.name : `{${key}}`;
      }
      if (typeof v === 'string' && v.trim()) return v.trim();
      missing.push(key);
      return `{${key}}`;
    });
    res.json({ prompt, missing, slots: store.slotsOf(tplBody) });
  });

  /**
   * 导入旧版 localStorage 模板（hoya.templates.v3/v2/v1：{id,name,tip,prompt}）
   * 按 name+prompt 去重；返回 imported 数量与 skipped 数量
   */
  app.post('/api/prompts/import', (req, res) => {
    const list = Array.isArray(req.body?.templates) ? req.body.templates : [];
    const d = store.read();
    const seen = new Set(d.templates.map((t) => t.name + '|' + t.body));
    let imported = 0;
    let skipped = 0;
    const stamp = Date.now();
    list.forEach((t, i) => {
      const name = String(t?.name || '').trim();
      const tip = String(t?.tip || '').trim();
      const prompt = String(t?.prompt ?? '').trim();
      const body = tip ? `${prompt}\n${tip}` : prompt;
      if (!name || !body) { skipped++; return; }
      const key = name + '|' + body;
      if (seen.has(key)) { skipped++; return; }
      seen.add(key);
      d.templates.push({ id: nowId('tpl'), name: name + (t?.builtin ? '（内置）' : ''), body, builtin: !!t?.builtin, createdAt: stamp + i, updatedAt: stamp + i });
      imported++;
    });
    store.write(d);
    res.json({ imported, skipped });
  });

  return { store };
}

module.exports = { mountPromptsApi, createPromptsStore, BUILTIN_SNIPPETS, BUILTIN_TEMPLATES };
