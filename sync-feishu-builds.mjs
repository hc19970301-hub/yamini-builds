#!/usr/bin/env node
/**
 * Dual-mode Feishu Bitable -> LeagueYamini curated-builds-v2.json sync script.
 * Zero external dependencies (Node.js >= 20 built-ins only).
 *
 * Mode A (Feishu Open API, read-only; FEISHU_RULES_TABLE_ID is optional):
 *   FEISHU_APP_ID=... FEISHU_APP_SECRET=... \
 *   FEISHU_APP_TOKEN=AETqbMsVNa0DkfshwmCcVGQsns3 \
 *   FEISHU_BUILDS_TABLE_ID=tbl... [FEISHU_RULES_TABLE_ID=tbl...] \
 *   node scripts/sync-feishu-builds.mjs --out curated-builds-v2.json
 *
 * Mode B (Local UTF-8 BOM CSV conversion):
 *   node scripts/sync-feishu-builds.mjs \
 *     --builds-csv 01-海斗套路库模板.csv \
 *     --rules-csv 02-海克斯装备显式规则模板.csv \
 *     --out curated-builds-v2.json
 */

import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { gunzipSync } from 'node:zlib'

const DEFAULT_APP_TOKEN = 'AETqbMsVNa0DkfshwmCcVGQsns3'
const FEISHU_API_BASE = 'https://open.feishu.cn/open-apis'

const RULE_KIND_MAP = {
  置顶装备: 'pin-items',
  切换流派: 'switch-archetype',
  避坑提醒: 'avoid',
  'pin-items': 'pin-items',
  'switch-archetype': 'switch-archetype',
  avoid: 'avoid'
}

const VALID_ARCH_TAGS = new Set(['AD', 'AP', '坦克', '辅助', '特效', '混伤'])
const VALID_RATINGS = new Set(['SSS', 'SS', 'S', 'A', 'B', 'SB'])

const AUGMENT_NAME_ALIASES = {
  纯粹主义术士: ['纯粹主义者 - 术师', '纯粹主义者-术师'],
  '纯粹主义者 - 术师': ['纯粹主义术士'],
  鼓声暴起: ['鼓声暴起 低音轰鸣'],
  '鼓声暴起 低音轰鸣': ['鼓声暴起'],
  潘朵拉的盒子: ['潘多拉的盒子'],
  潘多拉的盒子: ['潘朵拉的盒子']
}

/** Minimal built-in verified IDs for standalone template conversion when no catalog JSON is passed. */
const BUILTIN_HERO_IDS = {
  死亡颂唱者: 30,
  卡尔萨斯: 30,
  赏金猎人: 21,
  厄运小姐: 21,
  荣耀行刑官: 119,
  德莱文: 119,
  疾风剑豪: 157,
  亚索: 157,
  时间刺客: 245,
  艾克: 245,
  无极剑圣: 11,
  易大师: 11,
  易: 11
}

const BUILTIN_ITEM_IDS = {
  巫妖之祸: 3100,
  纳什之牙: 3115,
  千变者贾修: 6665,
  冰脉护手: 6662,
  荆棘之甲: 3075,
  无尽之刃: 3031,
  收集者: 6676,
  多米尼克领主的致意: 3036,
  幽梦之灵: 3142,
  夜之锋刃: 3814,
  赛瑞尔达的怨恨: 6694,
  残疫: 3118,
  兰德里的折磨: 6653,
  灭世者的死亡之帽: 3089,
  虚空之杖: 3135,
  影焰: 4645,
  中娅沙漏: 3157,
  饮血剑: 3072,
  疾射火炮: 3094,
  守护天使: 3026,
  公理圆弧: 6696,
  风暴狂涌: 4646,
  日炎圣盾: 3068,
  心之钢: 3084,
  狂徒铠甲: 3083,
  卢登的伙伴: 6655,
  卢登的回声: 6655,
  炽热香炉: 3504,
  流水法杖: 6616,
  救赎: 3107,
  钢铁烈阳之匣: 3190,
  破败王者之刃: 3153,
  鬼索的狂暴之刃: 3124,
  海妖杀手: 6672,
  卢安娜的飓风: 3085,
  黄昏与黎明: 2510
}

function normalizeName(value) {
  return String(value ?? '')
    .normalize('NFKC')
    .replace(/\s+/g, '')
    .replace(/[·・\-—_:：()（）]/g, '')
    .toLowerCase()
}

function splitList(value) {
  if (Array.isArray(value)) {
    return value
      .flatMap((v) => splitList(typeof v === 'object' && v?.text ? v.text : v))
      .filter(Boolean)
  }
  return String(value ?? '')
    .split(/[、，,]/)
    .map((s) => s.trim())
    .filter(Boolean)
}

function isEnabled(value) {
  if (value === true) return true
  if (value === false || value === null || value === undefined) return false
  const text = String(value).trim().toLowerCase()
  return text === '是' || text === 'true' || text === '1' || text === 'yes' || text === '启用'
}

function slugifyId(prefix, label) {
  const raw = String(label ?? '')
  const hash = createHash('sha256').update(raw).digest('hex').slice(0, 8)
  const ascii = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
  if (ascii.length >= 2) return `${prefix}:${ascii.slice(0, 32)}-${hash}`
  return `${prefix}:${hash}`
}

function makeUniqueId(baseId, usedSet) {
  if (!usedSet.has(baseId)) {
    usedSet.add(baseId)
    return baseId
  }
  for (let seq = 2; seq < 10_000; seq++) {
    const suffix = `-${seq}`
    const candidate = `${baseId.slice(0, 64 - suffix.length)}${suffix}`
    if (!usedSet.has(candidate)) {
      usedSet.add(candidate)
      return candidate
    }
  }
  throw new Error(`Unable to generate unique id for ${baseId}`)
}

/** RFC 4180 CSV parser with UTF-8 BOM stripping. */
export function parseCsv(text) {
  const clean = String(text ?? '').replace(/^\uFEFF/, '')
  const rows = []
  let row = []
  let field = ''
  let inQuotes = false

  for (let i = 0; i < clean.length; i++) {
    const ch = clean[i]
    if (inQuotes) {
      if (ch === '"') {
        if (clean[i + 1] === '"') {
          field += '"'
          i++
        } else {
          inQuotes = false
        }
      } else {
        field += ch
      }
      continue
    }
    if (ch === '"') {
      inQuotes = true
    } else if (ch === ',') {
      row.push(field)
      field = ''
    } else if (ch === '\r') {
      if (clean[i + 1] === '\n') i++
      row.push(field)
      rows.push(row)
      row = []
      field = ''
    } else if (ch === '\n') {
      row.push(field)
      rows.push(row)
      row = []
      field = ''
    } else {
      field += ch
    }
  }
  if (field.length > 0 || row.length > 0) {
    row.push(field)
    rows.push(row)
  }

  if (rows.length === 0) return []
  const headers = rows[0].map((h) => h.trim())
  const objects = []
  for (let r = 1; r < rows.length; r++) {
    const cells = rows[r]
    if (cells.every((c) => c.trim() === '')) continue
    const obj = {}
    for (let c = 0; c < headers.length; c++) {
      if (!headers[c]) continue
      obj[headers[c]] = (cells[c] ?? '').trim()
    }
    objects.push(obj)
  }
  return objects
}

function loadCatalogMaps({ augmentsJson, itemsJson, championsJson } = {}) {
  const augmentMap = new Map()
  const augmentNorm = new Map()
  const itemMap = new Map()
  const heroMap = new Map()

  for (const [k, v] of Object.entries(BUILTIN_HERO_IDS)) {
    heroMap.set(normalizeName(k), v)
  }
  for (const [k, v] of Object.entries(BUILTIN_ITEM_IDS)) {
    itemMap.set(normalizeName(k), v)
  }

  const addAug = (name, id) => {
    const clean = String(name ?? '').trim()
    if (!clean || !Number.isInteger(id) || id <= 0) return
    const prev = augmentMap.get(clean)
    if (prev === undefined || (prev < 1000 && id >= 1000)) {
      augmentMap.set(clean, id)
    }
    const norm = normalizeName(clean)
    const prevNorm = augmentNorm.get(norm)
    if (prevNorm === undefined || (prevNorm < 1000 && id >= 1000)) {
      augmentNorm.set(norm, id)
    }
  }

  const scriptDir = path.dirname(fileURLToPath(import.meta.url))
  const repoRoot = path.resolve(scriptDir, '..')

  const addHero = (name, id) => {
    const clean = String(name ?? '').trim()
    if (!clean || !Number.isInteger(id) || id <= 0) return
    heroMap.set(normalizeName(clean), id)
  }

  const addItem = (name, id) => {
    const clean = String(name ?? '').trim()
    if (!clean || !Number.isInteger(id) || id <= 0) return
    itemMap.set(normalizeName(clean), id)
  }

  const loadJsonFile = (filePath) => {
    if (filePath.endsWith('.gz')) {
      return JSON.parse(gunzipSync(readFileSync(filePath)).toString('utf8'))
    }
    return JSON.parse(readFileSync(filePath, 'utf8'))
  }

  // 1) Bundled standalone catalog fallback (e.g. yamini-builds-upload-kit/catalog.json)
  const bundledCatalogPath = path.resolve(scriptDir, 'catalog.json')
  if (existsSync(bundledCatalogPath)) {
    try {
      const data = loadJsonFile(bundledCatalogPath)
      for (const [key, val] of Object.entries(data.augments || {})) {
        const id = Number(key)
        const name = typeof val === 'string' ? val : val?.name
        if (name && Number.isInteger(id) && id > 0) addAug(name, id)
      }
      for (const [key, val] of Object.entries(data.items || {})) {
        const id = Number(key)
        const name = typeof val === 'string' ? val : val?.name
        if (name && Number.isInteger(id) && id > 0) addItem(name, id)
      }
      for (const [key, val] of Object.entries(data.heroes || {})) {
        const id = Number(key)
        if (!Number.isInteger(id) || id <= 0 || !val) continue
        for (const candidate of [val.name, val.title, val.alias, ...(val.aliases || [])]) {
          if (candidate) addHero(candidate, id)
        }
        if (val.title && val.name) addHero(`${val.title} ${val.name}`, id)
      }
    } catch {
      // ignore invalid bundled catalog
    }
  }

  // 2) Repo-default full catalogs (snapshot.json.gz + archmage-spells-16.24.json + augment-names.json)
  const defaultSnapshotCandidates = [
    path.resolve(process.cwd(), 'vendor/hexprism/data/snapshot.json.gz'),
    path.resolve(repoRoot, 'vendor/hexprism/data/snapshot.json.gz')
  ]
  const defaultSnapshotPath = defaultSnapshotCandidates.find((p) => existsSync(p))
  if (defaultSnapshotPath) {
    try {
      const snap = loadJsonFile(defaultSnapshotPath)
      for (const [key, val] of Object.entries(snap.heroes || {})) {
        const id = Number(key)
        if (!Number.isInteger(id) || id <= 0 || !val) continue
        for (const candidate of [val.name, val.title, val.alias, ...(val.aliases || [])]) {
          if (candidate) addHero(candidate, id)
        }
        if (val.title && val.name) addHero(`${val.title} ${val.name}`, id)
      }
      for (const [key, val] of Object.entries(snap.items || {})) {
        const id = Number(key)
        const name = typeof val === 'string' ? val : val?.name
        if (name && Number.isInteger(id) && id > 0) addItem(name, id)
      }
      for (const [key, val] of Object.entries(snap.augments || {})) {
        const id = Number(key)
        const name = typeof val === 'string' ? val : val?.name
        if (name && Number.isInteger(id) && id > 0) addAug(name, id)
      }
    } catch {
      // ignore invalid snapshot
    }
  }

  const defaultArchmageCandidates = [
    path.resolve(process.cwd(), 'src/shared/data/archmage-spells-16.24.json'),
    path.resolve(repoRoot, 'src/shared/data/archmage-spells-16.24.json')
  ]
  const defaultArchmagePath = defaultArchmageCandidates.find((p) => existsSync(p))
  if (defaultArchmagePath) {
    try {
      const arch = loadJsonFile(defaultArchmagePath)
      for (const [key, val] of Object.entries(arch.champions || {})) {
        const id = Number(key)
        if (!Number.isInteger(id) || id <= 0 || !val) continue
        for (const candidate of [val.name, val.title, val.alias]) {
          if (candidate) addHero(candidate, id)
        }
      }
    } catch {
      // ignore invalid archmage catalog
    }
  }

  const defaultAugCandidates = [
    path.resolve(process.cwd(), '.yamini-assets/aram-release/augment-names.json'),
    path.resolve(repoRoot, '.yamini-assets/aram-release/augment-names.json')
  ]
  const defaultAugPath = defaultAugCandidates.find((p) => existsSync(p))
  const augPath = augmentsJson || defaultAugPath || null
  if (augPath && existsSync(augPath)) {
    try {
      const data = loadJsonFile(augPath)
      const entries = data.zh_cn || data.augments || data
      for (const [key, val] of Object.entries(entries || {})) {
        if (val && typeof val === 'object' && Number.isInteger(val.id) && val.name) {
          addAug(val.name, val.id)
        } else if (typeof val === 'string' && /^\d+$/.test(key)) {
          addAug(val, Number(key))
        } else if (val && typeof val === 'object' && val.name && /^\d+$/.test(key)) {
          addAug(val.name, Number(key))
        }
      }
    } catch {
      // ignore invalid catalog file
    }
  }

  if (itemsJson && existsSync(itemsJson)) {
    try {
      const data = loadJsonFile(itemsJson)
      const items = data.items || data
      for (const [key, val] of Object.entries(items || {})) {
        const id = Number(key)
        const name = typeof val === 'string' ? val : val?.name
        if (Number.isInteger(id) && id > 0 && name) {
          addItem(name, id)
        }
      }
    } catch {
      // ignore
    }
  }

  if (championsJson && existsSync(championsJson)) {
    try {
      const data = loadJsonFile(championsJson)
      const champs = data.champions || data.heroes || data
      for (const [key, val] of Object.entries(champs || {})) {
        const id = Number(key)
        if (!Number.isInteger(id) || id <= 0 || !val) continue
        for (const candidate of [val.name, val.title, val.alias, ...(val.aliases || [])]) {
          if (candidate) addHero(candidate, id)
        }
        if (val.title && val.name) {
          addHero(`${val.title} ${val.name}`, id)
        }
      }
    } catch {
      // ignore
    }
  }

  const resolveHeroId = (raw) => {
    const text = String(raw ?? '').trim()
    if (!text) return null
    if (/^\d+$/.test(text)) return Number(text)
    const direct = heroMap.get(normalizeName(text))
    if (direct !== undefined) return direct
    const tokens = text.split(/\s+/).filter(Boolean)
    for (let i = tokens.length - 1; i >= 0; i--) {
      const hit = heroMap.get(normalizeName(tokens[i]))
      if (hit !== undefined) return hit
    }
    return null
  }

  const resolveAugmentId = (raw) => {
    const text = String(raw ?? '').trim()
    if (!text) return null
    if (/^\d+$/.test(text)) return Number(text)
    const exact = augmentMap.get(text)
    if (exact !== undefined) return exact
    const norm = augmentNorm.get(normalizeName(text))
    if (norm !== undefined) return norm
    for (const alias of AUGMENT_NAME_ALIASES[text] || []) {
      const hit = augmentMap.get(alias) ?? augmentNorm.get(normalizeName(alias))
      if (hit !== undefined) return hit
    }
    return null
  }

  const resolveItemId = (raw) => {
    const text = String(raw ?? '').trim()
    if (!text) return null
    if (/^\d+$/.test(text)) return Number(text)
    return itemMap.get(normalizeName(text)) ?? null
  }

  return { resolveHeroId, resolveAugmentId, resolveItemId }
}

/**
 * Converts parsed build rows (11 columns) and rule rows (8 columns) into
 * standard `curated-builds-v2.json` payload + unresolved diagnostics report.
 */
export function convertRowsToFeed(buildRows, ruleRows, catalogPaths = {}) {
  const resolvers = loadCatalogMaps(catalogPaths)
  const unresolved = []
  const byHero = {}
  const buildIdsByHero = new Map()
  let patch = '16.24'

  for (const row of buildRows || []) {
    if (!isEnabled(row['是否启用'])) continue
    const heroName = String(row['英雄名'] ?? '').trim()
    const buildName = String(row['套路名'] ?? '').trim()
    if (!heroName || !buildName) continue

    const heroId = resolvers.resolveHeroId(heroName)
    if (heroId === null) {
      unresolved.push({ kind: 'hero', name: heroName, context: `build:${buildName}` })
      continue
    }

    const rowPatch = String(row['适用版本'] ?? '').trim()
    if (/^\d+\.\d+$/.test(rowPatch)) patch = rowPatch

    const coreNames = splitList(row['核心海克斯'])
    const altNames = splitList(row['备选海克斯'])
    const itemNames = splitList(row['推荐出装顺序'])

    const coreAugmentIds = []
    for (const name of coreNames) {
      const id = resolvers.resolveAugmentId(name)
      if (id === null) {
        unresolved.push({ kind: 'augment', name, context: `build:${buildName}:core` })
      } else if (!coreAugmentIds.includes(id)) {
        coreAugmentIds.push(id)
      }
    }
    if (coreAugmentIds.length === 0) {
      unresolved.push({ kind: 'build-skipped', name: buildName, context: 'no-valid-core-augment' })
      continue
    }

    const coreSet = new Set(coreAugmentIds)
    const altAugmentIds = []
    for (const name of altNames) {
      const id = resolvers.resolveAugmentId(name)
      if (id === null) {
        unresolved.push({ kind: 'augment', name, context: `build:${buildName}:alt` })
      } else if (!coreSet.has(id) && !altAugmentIds.includes(id)) {
        altAugmentIds.push(id)
      }
    }

    const itemOrderIds = []
    for (const name of itemNames) {
      const id = resolvers.resolveItemId(name)
      if (id === null) {
        unresolved.push({ kind: 'item', name, context: `build:${buildName}:item` })
      } else if (!itemOrderIds.includes(id)) {
        itemOrderIds.push(id)
      }
    }

    const archTag = String(row['流派标签'] ?? '').trim()
    const rating = String(row['评级'] ?? '').trim().toUpperCase()
    const build = {
      id: slugifyId('curated', `${heroId}-${buildName}`),
      name: buildName.slice(0, 40),
      sourceType: 'curated',
      author: (String(row['作者来源'] ?? '').trim() || '社区').slice(0, 40),
      ...(VALID_ARCH_TAGS.has(archTag) ? { archTag } : {}),
      ...(VALID_RATINGS.has(rating) ? { rating } : {}),
      coreAugmentIds: coreAugmentIds.slice(0, 6),
      altAugmentIds: altAugmentIds.slice(0, 12),
      itemOrderIds: itemOrderIds.slice(0, 8),
      tip: String(row['实战要点'] ?? '').trim().slice(0, 240)
    }

    const key = String(heroId)
    if (!byHero[key]) {
      byHero[key] = { heroId, version: rowPatch && /^\d+\.\d+$/.test(rowPatch) ? rowPatch : patch, builds: [] }
      buildIdsByHero.set(key, new Set())
    }
    build.id = makeUniqueId(build.id, buildIdsByHero.get(key))
    byHero[key].builds.push(build)
  }

  const explicitRules = []
  const usedRuleIds = new Set()
  for (const row of ruleRows || []) {
    if (!isEnabled(row['是否启用'])) continue
    const augmentName = String(row['海克斯名称'] ?? '').trim()
    const heroText = String(row['适用英雄'] ?? '').trim()
    const kindRaw = String(row['规则类型'] ?? '').trim()
    const kind = RULE_KIND_MAP[kindRaw]
    const reason = String(row['推荐理由'] ?? '').trim()
    if (!augmentName || !kind || !reason) continue

    let heroId = null
    if (heroText && heroText !== '通用' && heroText.toLowerCase() !== 'all') {
      heroId = resolvers.resolveHeroId(heroText)
      if (heroId === null) {
        unresolved.push({ kind: 'hero', name: heroText, context: `rule:${augmentName}` })
        continue
      }
    }

    const augmentId = resolvers.resolveAugmentId(augmentName)
    if (augmentId === null) {
      unresolved.push({ kind: 'augment', name: augmentName, context: `rule:${augmentName}` })
    }

    const targetItemNames = splitList(row['优先置顶装备'])
    const targetItemIds = []
    for (const name of targetItemNames) {
      const id = resolvers.resolveItemId(name)
      if (id === null) {
        unresolved.push({ kind: 'item', name, context: `rule:${augmentName}` })
      } else if (!targetItemIds.includes(id)) {
        targetItemIds.push(id)
      }
    }

    const targetArchetype = String(row['切换目标流派'] ?? '').trim()
    const author = String(row['作者来源'] ?? '').trim()
    explicitRules.push({
      id: makeUniqueId(slugifyId('rule', `${heroId ?? 'all'}-${augmentName}-${kind}`), usedRuleIds),
      ...(augmentId !== null ? { augmentId } : {}),
      augmentName: augmentName.slice(0, 60),
      heroId,
      kind,
      ...(targetItemIds.length ? { targetItemIds: targetItemIds.slice(0, 8) } : {}),
      ...(targetItemNames.length ? { targetItemNames: targetItemNames.slice(0, 8) } : {}),
      ...(VALID_ARCH_TAGS.has(targetArchetype) ? { targetArchetype } : {}),
      reason: reason.slice(0, 240),
      ...(author ? { author: author.slice(0, 40) } : {})
    })
  }

  return {
    payload: {
      version: 2,
      patch,
      byHero,
      explicitRules
    },
    unresolved
  }
}

function unwrapFeishuField(value) {
  if (value === null || value === undefined) return ''
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') return value
  if (Array.isArray(value)) {
    return value
      .map((item) => (typeof item === 'object' && item?.text ? item.text : String(item ?? '')))
      .filter(Boolean)
      .join('、')
  }
  if (typeof value === 'object' && typeof value.text === 'string') return value.text
  return String(value)
}

async function fetchFeishuTenantToken(appId, appSecret) {
  const res = await fetch(`${FEISHU_API_BASE}/auth/v3/tenant_access_token/internal`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ app_id: appId, app_secret: appSecret }),
    signal: AbortSignal.timeout(10_000)
  })
  const data = await res.json()
  if (!res.ok || data.code !== 0 || !data.tenant_access_token) {
    throw new Error(`Feishu auth failed: ${data.msg || res.status}`)
  }
  return data.tenant_access_token
}

async function fetchFeishuTableRecords(token, appToken, tableId) {
  const rows = []
  let pageToken = ''
  for (;;) {
    const qs = new URLSearchParams({ page_size: '500' })
    if (pageToken) qs.set('page_token', pageToken)
    const url = `${FEISHU_API_BASE}/bitable/v1/apps/${encodeURIComponent(appToken)}/tables/${encodeURIComponent(tableId)}/records?${qs}`
    const res = await fetch(url, {
      headers: { Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(15_000)
    })
    const data = await res.json()
    if (!res.ok || data.code !== 0) {
      throw new Error(`Feishu records fetch failed (${tableId}): ${data.msg || res.status}`)
    }
    for (const item of data.data?.items || []) {
      const obj = {}
      for (const [k, v] of Object.entries(item.fields || {})) {
        obj[k.trim()] = unwrapFeishuField(v)
      }
      rows.push(obj)
    }
    if (!data.data?.has_more || !data.data?.page_token) break
    pageToken = data.data.page_token
  }
  return rows
}

function parseArgs(argv) {
  const args = {}
  for (let i = 0; i < argv.length; i++) {
    const key = argv[i]
    if (!key.startsWith('--')) continue
    const val = argv[i + 1]
    if (val && !val.startsWith('--')) {
      args[key.slice(2)] = val
      i++
    } else {
      args[key.slice(2)] = true
    }
  }
  return args
}

async function main() {
  const args = parseArgs(process.argv.slice(2))
  const outPath = args.out || 'curated-builds-v2.json'
  const catalogPaths = {
    augmentsJson: args['augments-json'],
    itemsJson: args['items-json'],
    championsJson: args['champions-json']
  }

  let buildRows = []
  let ruleRows = []

  if (args['builds-csv'] || args['rules-csv']) {
    // Mode B: local CSV conversion
    if (args['builds-csv']) {
      buildRows = parseCsv(readFileSync(args['builds-csv'], 'utf8'))
    }
    if (args['rules-csv']) {
      ruleRows = parseCsv(readFileSync(args['rules-csv'], 'utf8'))
    }
  } else {
    // Mode A: Feishu Open API read-only pull (FEISHU_RULES_TABLE_ID optional)
    const appId = process.env.FEISHU_APP_ID
    const appSecret = process.env.FEISHU_APP_SECRET
    const appToken = process.env.FEISHU_APP_TOKEN || DEFAULT_APP_TOKEN
    const buildsTableId = process.env.FEISHU_BUILDS_TABLE_ID
    const rulesTableId = process.env.FEISHU_RULES_TABLE_ID
    if (!appId || !appSecret || !buildsTableId) {
      console.error(
        'Missing required env vars for Mode A: FEISHU_APP_ID, FEISHU_APP_SECRET, FEISHU_BUILDS_TABLE_ID (FEISHU_RULES_TABLE_ID is optional)'
      )
      console.error('Or use Mode B: --builds-csv <path> [--rules-csv <path>] --out <path>')
      process.exit(1)
    }
    const token = await fetchFeishuTenantToken(appId, appSecret)
    buildRows = await fetchFeishuTableRecords(token, appToken, buildsTableId)
    if (rulesTableId) {
      ruleRows = await fetchFeishuTableRecords(token, appToken, rulesTableId)
    } else {
      console.log('[sync-feishu-builds] FEISHU_RULES_TABLE_ID not set; outputting explicitRules: []')
    }
  }

  const { payload, unresolved } = convertRowsToFeed(buildRows, ruleRows, catalogPaths)
  mkdirSync(path.dirname(path.resolve(outPath)), { recursive: true })
  writeFileSync(outPath, JSON.stringify(payload, null, 2), 'utf8')

  const heroCount = Object.keys(payload.byHero).length
  const buildCount = Object.values(payload.byHero).reduce((sum, g) => sum + g.builds.length, 0)
  const ruleCount = payload.explicitRules.length
  console.log(
    `[sync-feishu-builds] wrote ${outPath} (heroes=${heroCount}, builds=${buildCount}, rules=${ruleCount}, unresolved=${unresolved.length})`
  )
  if (unresolved.length > 0) {
    console.warn('[sync-feishu-builds] unresolved entries:')
    for (const entry of unresolved) {
      console.warn(`  - [${entry.kind}] ${entry.name} (${entry.context})`)
    }
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main().catch((err) => {
    console.error('[sync-feishu-builds] failed:', err instanceof Error ? err.message : String(err))
    process.exit(1)
  })
}
