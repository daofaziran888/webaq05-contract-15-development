import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises'
import { dirname, join, relative, resolve, sep } from 'node:path'
import { SourceMap } from 'node:module'
import { pathToFileURL } from 'node:url'

const entryNames = ['index.html', 'desk.html']

async function listFiles(directory, prefix = '') {
  const entries = await readdir(directory, { withFileTypes: true })
  const files = []
  for (const entry of entries) {
    const path = prefix + entry.name
    if (entry.isDirectory()) {
      files.push(...await listFiles(join(directory, entry.name), `${path}/`))
    } else if (entry.isFile()) {
      files.push(path)
    } else {
      throw new Error(`发布目录仅接受常规文件：${path}`)
    }
  }
  return files.sort()
}

function releaseId(version) {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/.test(version)) throw new Error('发布编号无效')
  return version
}

function sha256(bytes) {
  return createHash('sha256').update(bytes).digest('hex')
}

async function writeArtifact(directory, path, bytes) {
  const output = join(directory, path)
  await mkdir(dirname(output), { recursive: true })
  await writeFile(output, bytes, { flag: 'wx' })
}

async function readManifest(directory) {
  return JSON.parse(await readFile(join(directory, 'release.json'), 'utf8'))
}

function isWithin(parent, child) {
  const path = relative(parent, child)
  return path === '' || (!path.startsWith(`..${sep}`) && path !== '..')
}

function checkPublicFile(path, bytes) {
  if (/\.map$/i.test(path)) throw new Error(`公开发布物含有调试映射：${path}`)
  if (!/\.(?:html|m?js|css)$/i.test(path)) return
  if (/(?:\/\/|\/\*)[#@]\s*sourceMappingURL\s*=/.test(bytes.toString('utf8'))) {
    throw new Error(`公开发布物引用了调试映射：${path}`)
  }
}

async function pack(version, build, output) {
  releaseId(version)
  if (isWithin(build, output) || isWithin(output, build)) throw new Error('构建目录与交接目录必须分开')
  const files = await listFiles(build)
  for (const entry of entryNames) {
    if (!files.includes(entry)) throw new Error(`构建缺少入口：${entry}`)
  }
  await mkdir(dirname(output), { recursive: true })
  const stage = await mkdtemp(join(dirname(output), '.release-set-'))
  try {
    const publicRoot = join(stage, 'public')
    const privateRoot = join(stage, 'private')
    await mkdir(publicRoot)
    await mkdir(privateRoot, { mode: 0o700 })
    const artifacts = Object.create(null)
    const maps = Object.create(null)
    for (const file of files) {
      const bytes = await readFile(join(build, file))
      if (/\.map$/i.test(file)) {
        const generated = file.slice(0, -4)
        if (!files.includes(generated)) throw new Error(`调试映射缺少对应发布物：${file}`)
        const parsed = JSON.parse(bytes.toString('utf8'))
        if (parsed.version !== 3 || !Array.isArray(parsed.sources)) throw new Error(`调试映射格式无效：${file}`)
        maps[generated] = { path: file, sha256: sha256(bytes), sourceCount: parsed.sources.length }
        await writeArtifact(privateRoot, file, bytes)
      } else {
        checkPublicFile(file, bytes)
        artifacts[file] = { sha256: sha256(bytes), bytes: bytes.length }
        await writeArtifact(publicRoot, file, bytes)
      }
    }
    const manifest = { format: 1, version, entries: entryNames, artifacts, maps }
    await writeFile(join(stage, 'release.json'), JSON.stringify(manifest, null, 2) + '\n', { flag: 'wx' })
    await verify(stage)
    await rename(stage, output)
    return { version, publicFiles: Object.keys(artifacts).length, privateMaps: Object.keys(maps).length }
  } finally {
    await rm(stage, { recursive: true, force: true })
  }
}

async function verify(directory) {
  const manifest = await readManifest(directory)
  if (manifest.format !== 1) throw new Error('该版本的交接档案无法读取')
  releaseId(manifest.version)
  const publicRoot = join(directory, 'public')
  const privateRoot = join(directory, 'private')
  const publicFiles = await listFiles(publicRoot)
  const privateFiles = await listFiles(privateRoot)
  if (publicFiles.length !== Object.keys(manifest.artifacts).length) throw new Error('公开文件数与交接记录不符')
  if (privateFiles.length !== Object.keys(manifest.maps).length) throw new Error('私有映射数与交接记录不符')
  for (const entry of entryNames) {
    if (!publicFiles.includes(entry)) throw new Error(`公开目录缺少入口：${entry}`)
  }
  for (const path of publicFiles) {
    const bytes = await readFile(join(publicRoot, path))
    checkPublicFile(path, bytes)
    const identity = Object.hasOwn(manifest.artifacts, path) ? manifest.artifacts[path] : null
    if (!identity || identity.bytes !== bytes.length || identity.sha256 !== sha256(bytes)) {
      throw new Error(`公开文件与交接记录不符：${path}`)
    }
  }
  for (const path of privateFiles) {
    const generated = path.slice(0, -4)
    const identity = Object.hasOwn(manifest.maps, generated) ? manifest.maps[generated] : null
    if (!path.endsWith('.map') || !identity || identity.path !== path || !publicFiles.includes(generated)) {
      throw new Error(`私有映射缺少匹配的公开文件：${path}`)
    }
    if (identity.sha256 !== sha256(await readFile(join(privateRoot, path)))) {
      throw new Error(`私有映射与交接记录不符：${path}`)
    }
  }
  return { version: manifest.version, publicFiles: publicFiles.length, privateMaps: privateFiles.length }
}

async function readMap(directory, artifact) {
  const verified = await verify(directory)
  const { maps } = await readManifest(directory)
  if (!Object.hasOwn(maps, artifact)) throw new Error(`该发布没有此公开文件的调试映射：${artifact}`)
  const bytes = await readFile(join(directory, 'private', maps[artifact].path), 'utf8')
  return { version: verified.version, artifact, map: JSON.parse(bytes) }
}

async function sources(directory, artifact) {
  const data = await readMap(directory, artifact)
  return { version: data.version, artifact, sources: data.map.sources }
}

function parsePosition(lineText, columnText) {
  const line = Number(lineText)
  const column = Number(columnText)
  if (!/^[1-9]\d*$/.test(lineText) || !/^[1-9]\d*$/.test(columnText) ||
      !Number.isSafeInteger(line) || !Number.isSafeInteger(column)) throw new Error('行列从 1 开始计数')
  return { line, column }
}

async function trace(directory, artifact, lineText, columnText) {
  const { line, column } = parsePosition(lineText, columnText)
  const data = await readMap(directory, artifact)
  const script = await readFile(join(directory, 'public', artifact), 'utf8')
  const generatedLine = script.split(/\r?\n/)[line - 1]
  if (!generatedLine || column > generatedLine.length) throw new Error('所报行列不在这份发布脚本内')
  const original = new SourceMap(data.map).findOrigin(line, column)
  if (!original.fileName || original.lineNumber < 1 || original.columnNumber < 1) throw new Error('该发布位置没有源码坐标')
  return { version: data.version, artifact, line, column, original }
}

async function compare(previous, candidate) {
  const [before, after] = await Promise.all([verify(previous), verify(candidate)])
  const [a, b] = await Promise.all([readManifest(previous), readManifest(candidate)])
  const fileChanges = []
  for (const path of [...new Set([...Object.keys(a.artifacts), ...Object.keys(b.artifacts)])].sort()) {
    const oldFile = a.artifacts[path]
    const newFile = b.artifacts[path]
    const oldMap = a.maps[path]
    const newMap = b.maps[path]
    const publicChange = !oldFile ? 'added' : !newFile ? 'removed' : oldFile.sha256 === newFile.sha256 ? 'same' : 'changed'
    const privateChange = !oldMap && !newMap ? 'none' : !oldMap ? 'added' : !newMap ? 'removed' : oldMap.sha256 === newMap.sha256 ? 'same' : 'changed'
    fileChanges.push({ path, publicChange, privateChange })
  }
  return { previous: before.version, candidate: after.version, fileChanges }
}

async function locate(catalog, artifact, digest) {
  if (!/^[a-f0-9]{64}$/.test(digest)) throw new Error('发布文件摘要无效')
  const entries = await readdir(catalog, { withFileTypes: true })
  const matches = []
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name.startsWith('.')) continue
    const directory = join(catalog, entry.name)
    let manifest
    try {
      manifest = await readManifest(directory)
    } catch (error) {
      if (error.code === 'ENOENT') continue
      throw error
    }
    if (!Object.hasOwn(manifest.artifacts, artifact) || manifest.artifacts[artifact].sha256 !== digest) continue
    await verify(directory)
    matches.push({ version: manifest.version, directory: entry.name, hasPrivateMap: Object.hasOwn(manifest.maps, artifact) })
  }
  matches.sort((a, b) => a.directory.localeCompare(b.directory))
  return { artifact, digest, matches }
}

async function loadRecord(root, category, id) {
  return JSON.parse(await readFile(join(root, category, `${releaseId(id)}.json`), 'utf8'))
}

async function listRecords(root, category) {
  let names
  try {
    names = await readdir(join(root, category))
  } catch (error) {
    if (error.code === 'ENOENT') return []
    throw error
  }
  const records = []
  for (const name of names.sort()) {
    if (!name.endsWith('.json')) continue
    records.push(await loadRecord(root, category, name.slice(0, -5)))
  }
  return records
}

async function putRecord(root, category, id, value, options = {}) {
  const directory = join(root, category)
  await mkdir(directory, { recursive: true })
  const path = join(directory, `${releaseId(id)}.json`)
  if (options.replace) {
    await writeFile(path, JSON.stringify(value, null, 2) + '\n')
    return value
  }
  await writeArtifact(directory, `${releaseId(id)}.json`, JSON.stringify(value, null, 2) + '\n')
  return value
}

async function updateRecord(root, category, id, change) {
  const current = await loadRecord(root, category, id)
  const next = change(current)
  await writeFile(join(root, category, `${releaseId(id)}.json`), JSON.stringify(next, null, 2) + '\n')
  return next
}

// 入口 HTML 里引用的公开脚本/样式也算这个入口的凭据：故障单报的是脚本路径。
// 只算脚本与样式资源，不算页面之间的导航链接，否则工作台会把简报入口也算成自己的。
async function entryFiles(directory, entry) {
  const manifest = await readManifest(directory)
  if (!Object.hasOwn(manifest.artifacts, entry)) throw new Error(`该发布没有入口：${entry}`)
  const html = await readFile(join(directory, 'public', entry), 'utf8')
  const files = new Set([entry])
  for (const tag of html.matchAll(/<(script|link)\b[^>]*>/gi)) {
    const attribute = /\b(?:src|href)\s*=\s*["']([^"']+)["']/i.exec(tag[0])
    if (!attribute) continue
    const path = attribute[1].split(/[?#]/)[0].replace(/^\.\//, '').replace(/^\//, '')
    if (!path || /^[a-z][a-z0-9+.-]*:/i.test(path) || path.startsWith('//')) continue
    if (Object.hasOwn(manifest.artifacts, path)) files.add(path)
  }
  return [...files]
}

async function entryDigests(directory, entry) {
  const manifest = await readManifest(directory)
  const files = await entryFiles(directory, entry)
  return Object.fromEntries(files.map(path => [path, manifest.artifacts[path].sha256]))
}

function digestMatches(notice, digests) {
  const paths = Object.keys(notice.digests ?? {})
  return paths.length > 0 && paths.every(path => digests?.[path] === notice.digests[path])
}

async function loadChannel(root, channel) {
  try {
    return await loadRecord(root, 'channels', channel)
  } catch (error) {
    if (error.code === 'ENOENT') return { channel, entries: {} }
    throw error
  }
}

async function switchChannel(root, channel, deploymentId, entryNamesArg) {
  releaseId(channel)
  const deployment = await loadRecord(root, 'deployments', deploymentId)
  if (deployment.channel !== channel) throw new Error('该发布回执不属于这个部署渠道')
  const targets = entryNamesArg?.length ? entryNamesArg : deployment.entries
  for (const entry of targets) {
    if (!deployment.entries.includes(entry)) throw new Error(`该发布回执没有此入口：${entry}`)
  }
  const current = await loadChannel(root, channel)
  const switchedAt = new Date().toISOString()
  const entries = { ...current.entries }
  for (const entry of targets) {
    entries[entry] = {
      deploymentId: deployment.id,
      version: deployment.version,
      release: deployment.release,
      digest: deployment.artifactDigests[entry],
      switchedAt,
    }
  }
  return putRecord(root, 'channels', channel, { channel, entries }, { replace: true })
}

async function availability(root, channelArg) {
  const channels = channelArg
    ? [await loadChannel(root, channelArg)]
    : (await listRecords(root, 'channels')).sort((a, b) => a.channel.localeCompare(b.channel))
  const report = []
  for (const channel of channels) {
    const entries = []
    for (const entry of entryNames) {
      const live = channel.entries[entry]
      let available = false
      let reason = '尚未切换到此入口'
      if (live) {
        try {
          const deployment = await loadRecord(root, 'deployments', live.deploymentId)
          let releaseIntact = true
          try {
            await verify(deployment.release)
          } catch {
            releaseIntact = false
          }
          const manifest = await readManifest(deployment.release)
          // 一个入口坏了，别把同包另一个入口也说成坏了：按该入口自己的文件逐项核对。
          const files = await entryFiles(deployment.release, entry)
          const mismatched = []
          for (const path of files) {
            const bytes = await readFile(join(deployment.release, 'public', path))
            if (manifest.artifacts[path]?.sha256 !== sha256(bytes)) mismatched.push(path)
          }
          available = mismatched.length === 0 && sha256(await readFile(join(deployment.release, 'public', entry))) === live.digest
          reason = available ? '公开入口可用' : mismatched.length
            ? `公开文件与交接记录不符：${mismatched.join('、')}`
            : releaseIntact ? '公开文件与切换记录不符' : '同一交接档案里的其他文件与记录不符'
        } catch (error) {
          reason = error instanceof Error ? error.message : '公开入口无法核对'
        }
      }
      entries.push({ entry, available, reason, live: live ?? null })
    }
    report.push({ channel: channel.channel, available: entries.every(item => item.available), entries })
  }
  return { available: report.length > 0 && report.every(item => item.available), channels: report }
}

async function recordDeployment(root, id, channel, release) {
  releaseId(id)
  releaseId(channel)
  const { version } = await verify(release)
  const manifest = await readManifest(release)
  return putRecord(root, 'deployments', id, {
    id, channel, version, release, entries: manifest.entries,
    artifactDigests: Object.fromEntries(Object.entries(manifest.artifacts).map(([path, item]) => [path, item.sha256])),
    recordedAt: new Date().toISOString(),
  })
}

async function recordIncident(root, id, deploymentId, artifact, lineText, columnText) {
  releaseId(id)
  const deployment = await loadRecord(root, 'deployments', deploymentId)
  const position = parsePosition(lineText, columnText)
  if (!Object.hasOwn(deployment.artifactDigests, artifact)) throw new Error('该发布回执没有此公开文件')
  return putRecord(root, 'incidents', id, {
    id, deploymentId, artifact, ...position, digest: deployment.artifactDigests[artifact],
    recordedAt: new Date().toISOString(),
  })
}

async function resolveIncident(root, id, accountId) {
  const incident = await loadRecord(root, 'incidents', id)
  let deployment
  let expected
  if (incident.batchId) {
    const batch = await loadRecord(root, 'batches', incident.batchId)
    const notice = batch.notices.find(item => item.entry === incident.entry && item.state === 'effective')
    if (!notice) throw new Error('该批入口还没有生效通知，不能定位')
    if (accountId) await requireScope(root, accountId, incident.entry)
    expected = notice.digests[incident.artifact]
    if (!expected || expected !== incident.digest) throw new Error('当前通知与故障单保存的入口凭据不符')
    deployment = await loadRecord(root, 'deployments', notice.deploymentId)
  } else {
    deployment = await loadRecord(root, 'deployments', incident.deploymentId)
    expected = incident.digest
  }
  const manifest = await readManifest(deployment.release)
  if (manifest.version !== deployment.version || !Object.hasOwn(manifest.artifacts, incident.artifact) ||
      manifest.artifacts[incident.artifact].sha256 !== expected) {
    throw new Error('当前档案与故障单保存的发布凭据不符')
  }
  const position = await trace(deployment.release, incident.artifact, String(incident.line), String(incident.column))
  const result = { incidentId: id, deploymentId: deployment.id, channel: deployment.channel, ...position }
  if (incident.batchId) Object.assign(result, { batchId: incident.batchId, entry: incident.entry })
  try {
    return await putRecord(root, 'resolved', id, result)
  } catch (error) {
    if (error.code !== 'EEXIST') throw error
    const previous = await loadRecord(root, 'resolved', id)
    if (JSON.stringify(previous) !== JSON.stringify(result)) throw new Error('本次定位与已完成的故障记录不符')
    return previous
  }
}

// ── 批量发布交班通知 ─────────────────────────────────────
// 一个发布批次对应一份交接档案；批内的每个公开入口各有一条通知。
// 通知把回执、入口文件摘要和签认人固定下来，接班的人不必再逐条猜哪个入口已实投。

const accountRoles = ['debug-lead', 'supervisor', 'clerk', 'viewer']

async function requireScope(root, accountId, entry) {
  const account = await loadRecord(root, 'accounts', accountId)
  if (!account.entries.includes(entry)) throw new Error(`该账号没有${entry}的查看范围`)
  return account
}

async function recordAccount(root, id, role, entriesArg) {
  releaseId(id)
  if (!accountRoles.includes(role)) throw new Error(`账号角色只能是：${accountRoles.join('、')}`)
  const entries = entriesArg?.length ? [...new Set(entriesArg)] : [...entryNames]
  for (const entry of entries) {
    if (!entryNames.includes(entry)) throw new Error(`没有这个发布入口：${entry}`)
  }
  return putRecord(root, 'accounts', id, { id, role, entries, createdAt: new Date().toISOString() })
}

function batchEntries(batch) {
  return [...batch.entries].sort((a, b) => entryNames.indexOf(a) - entryNames.indexOf(b))
}

function noticeFor(batch, entry) {
  return batch.notices.find(item => item.entry === entry) ?? null
}

async function saveBatch(root, batch) {
  const next = { ...batch, updatedAt: new Date().toISOString() }
  JSON.stringify(next)
  const path = join(root, 'batches', `${releaseId(batch.id)}.json`)
  await writeFile(path, JSON.stringify(next, null, 2) + '\n')
  return next
}

async function openBatchRecord(root, id, release, entriesArg, options = {}) {
  releaseId(id)
  const { version } = await verify(release)
  const manifest = await readManifest(release)
  const entries = entriesArg?.length ? [...new Set(entriesArg)] : [...manifest.entries]
  for (const entry of entries) {
    if (!manifest.entries.includes(entry)) throw new Error(`该发布没有此入口：${entry}`)
  }
  const mode = options.combined ? 'combined' : 'split'
  let batch
  try {
    batch = await loadRecord(root, 'batches', id)
  } catch (error) {
    if (error.code !== 'ENOENT') throw error
  }
  if (batch) {
    if (batch.version !== version || batch.release !== release) {
      throw new Error('该批号已从另一份交接档案开启；迟到材料请用 continue 从原批续办')
    }
    const missingEntries = entries.filter(entry => !batch.entries.includes(entry))
    if (missingEntries.length) {
      throw new Error('该批已经按原入口组开启；请继续办理原有入口')
    }
    return batch
  }
  const ordered = mode === 'combined' ? entries : entries.slice(0, 1)
  const now = new Date().toISOString()
  batch = {
    id, version, release, entries, mode,
    state: 'open',
    notices: ordered.map((entry, order) => ({
      id: `${id}-${entry.replace(/\W+/g, '-')}`,
      entry, order, state: 'draft', deploymentId: null, digests: {},
      signedBy: null, signedAt: null, claimedBy: null, claimedAt: null,
    })),
    candidate: null,
    lateEntries: [],
    createdAt: now, updatedAt: now,
  }
  return putRecord(root, 'batches', id, batch)
}

async function continueBatch(root, id, options = {}) {
  const batch = await loadRecord(root, 'batches', id)
  const nextEntry = options.entry ?? batchEntries(batch).find(entry => !noticeFor(batch, entry))
  if (!nextEntry) return { ...batch, continued: null }
  if (!batch.entries.includes(nextEntry)) throw new Error(`该入口不在本批：${nextEntry}`)
  const notice = noticeFor(batch, nextEntry)
  if (notice && notice.state === 'effective') return { ...batch, continued: null }
  const order = batch.entries.indexOf(nextEntry)
  const requiresCandidate = Boolean(options.candidateRequired)
  if (notice) {
    if (requiresCandidate) notice.requiresCandidate = true
  } else {
    batch.notices.push({
      id: `${batch.id}-${nextEntry.replace(/\W+/g, '-')}`,
      entry: nextEntry, order, state: 'draft', deploymentId: null, digests: {},
      requiresCandidate, signedBy: null, signedAt: null, claimedBy: null, claimedAt: null,
    })
  }
  if (options.late && !batch.lateEntries.includes(nextEntry)) batch.lateEntries.push(nextEntry)
  const saved = await saveBatch(root, batch)
  return { ...saved, continued: nextEntry }
}

async function approveCandidate(root, id, candidate, accountId) {
  const account = await loadRecord(root, 'accounts', accountId)
  if (account.role !== 'debug-lead') throw new Error('只有调试负责人可以核准候选发布')
  const batch = await loadRecord(root, 'batches', id)
  const pending = batch.notices.filter(item => item.requiresCandidate && item.state !== 'effective')
  if (!pending.length) throw new Error('这一批没有等待候选发布的入口')
  const verified = await verify(candidate)
  const manifest = await readManifest(candidate)
  for (const notice of pending) {
    if (!manifest.entries.includes(notice.entry)) throw new Error(`候选发布缺少入口：${notice.entry}`)
    for (const path of Object.keys(notice.digests)) {
      if (!Object.hasOwn(manifest.artifacts, path)) throw new Error(`候选发布缺少通知内的公开文件：${path}`)
    }
  }
  batch.candidate = {
    version: verified.version, release: candidate, approvedBy: accountId, approvedAt: new Date().toISOString(),
  }
  return saveBatch(root, batch)
}

async function signBatchNotice(root, batch, entry, deploymentId, account) {
  if (account && account.role !== 'supervisor' && account.role !== 'debug-lead') {
    throw new Error('只有值班主管可以签发生效通知')
  }
  const deployment = await loadRecord(root, 'deployments', deploymentId)
  if (!deployment.entries.includes(entry)) throw new Error(`该发布回执没有此入口：${entry}`)
  if (account) await requireScope(root, account.id, entry)
  let notice = noticeFor(batch, entry)
  if (notice?.state === 'effective') throw new Error(`该入口已经签发生效通知，请沿用原通知`)
  if (!notice) throw new Error(`该批还没有${entry}的通知，请先继续办理这一入口`)
  if (notice.requiresCandidate && batch.candidate?.release !== deployment.release) {
    throw new Error('这一入口的候选发布尚未核准，不能签发新的生效依据')
  }
  await verify(deployment.release)
  const digests = await entryDigests(deployment.release, entry)
  if (notice.requiresCandidate && batch.candidate.version !== deployment.version) {
    throw new Error('签发的回执不是已核准的候选发布')
  }
  const signedAt = new Date().toISOString()
  batch.notices = batch.notices.map(item => item.entry !== entry ? item : {
    ...item, state: 'effective', deploymentId: deployment.id,
    deploymentVersion: deployment.version, digests,
    signedBy: account?.id ?? 'operator', signedAt,
  })
  return batch
}

async function signNotice(root, id, entry, deploymentId, accountId) {
  const account = accountId ? await loadRecord(root, 'accounts', accountId) : null
  const batch = await loadRecord(root, 'batches', id)
  if (!batch.entries.includes(entry)) throw new Error(`该入口不在本批：${entry}`)
  const next = await signBatchNotice(root, batch, entry, deploymentId, account)
  return saveBatch(root, next)
}

async function signGroup(root, id, pairs, accountId) {
  if (!pairs.length) throw new Error('请选择要一起签发的入口')
  const account = accountId ? await loadRecord(root, 'accounts', accountId) : null
  let batch = await loadRecord(root, 'batches', id)
  // 合批签发要么全成，要么一条也不落，免得只签了半个入口组。
  const seen = new Set()
  for (const pair of pairs) {
    if (seen.has(pair.entry)) throw new Error(`入口重复：${pair.entry}`)
    seen.add(pair.entry)
    batch = await signBatchNotice(root, batch, pair.entry, pair.deploymentId, account)
  }
  return saveBatch(root, batch)
}

async function holdBatch(root, id) {
  const batch = await loadRecord(root, 'batches', id)
  batch.state = 'held'
  return saveBatch(root, batch)
}

async function claimNotice(root, id, accountId) {
  const account = await loadRecord(root, 'accounts', accountId)
  let batch = await loadRecord(root, 'batches', id)
  const claimable = batch.notices
    .filter(item => item.state === 'effective' && account.entries.includes(item.entry))
    .sort((a, b) => a.order - b.order)
  if (!claimable.length) throw new Error('这一批还没有本账号能领取的生效通知')
  const notice = claimable[0]
  const already = batch.notices.find(item => item.claimedBy === accountId)
  if (already && already.id !== notice.id) throw new Error('本账号已领取过本批通知，请从已领取通知继续办理')
  batch = {
    ...batch,
    notices: batch.notices.map(item => item.id !== notice.id ? item : {
      ...item, claimedBy: item.claimedBy ?? accountId, claimedAt: item.claimedAt ?? new Date().toISOString(),
    }),
  }
  return saveBatch(root, batch)
}

async function reportNotice(root, id, batchId, entry, artifact, lineText, columnText, accountId = null) {
  releaseId(id)
  const batch = await loadRecord(root, 'batches', batchId)
  const account = accountId ? await loadRecord(root, 'accounts', accountId) : null
  if (account) {
    if (!['clerk', 'supervisor', 'debug-lead'].includes(account.role)) throw new Error('该账号不能登记故障')
    await requireScope(root, account.id, entry)
  }
  const notice = batch.notices.find(item => item.entry === entry && item.state === 'effective')
  if (!notice) throw new Error(`这一入口还没有生效通知，不能登记故障`)
  if (!Object.hasOwn(notice.digests, artifact)) throw new Error('该生效通知没有此公开文件')
  const position = parsePosition(lineText, columnText)
  const incident = {
    id, batchId, noticeId: notice.id, entry, artifact, ...position,
    digest: notice.digests[artifact], recordedAt: new Date().toISOString(),
  }
  try {
    return await putRecord(root, 'incidents', id, incident)
  } catch (error) {
    if (error.code !== 'EEXIST') throw error
    const previous = await loadRecord(root, 'incidents', id)
    if (JSON.stringify(previous) !== JSON.stringify(incident)) throw new Error(`故障号 ${id} 已被另一张故障单占用`)
    return previous
  }
}

async function showBatch(root, id, accountId) {
  const batch = await loadRecord(root, 'batches', id)
  const account = accountId ? await loadRecord(root, 'accounts', accountId) : null
  const visible = (entry) => !account || account.entries.includes(entry)
  const incidents = (await listRecords(root, 'incidents')).filter(item => item.batchId === id)
  const resolved = new Map((await listRecords(root, 'resolved')).map(item => [item.incidentId, item]))
  const notices = batch.notices.filter(item => visible(item.entry)).map(item => ({
    id: item.id, entry: item.entry, state: item.state, deploymentId: item.deploymentId,
    deploymentVersion: item.deploymentVersion ?? null, digests: item.digests,
    signedBy: item.signedBy, signedAt: item.signedAt,
    claimedBy: item.claimedBy, claimedAt: item.claimedAt,
    claimable: item.state === 'effective' && (!account || account.entries.includes(item.entry)),
  }))
  // 只看得到工作台的账号重新打开整组通知：能核对工作台凭据与已办故障，
  // 但看不到简报入口的通知标识，也看不到简报故障定位出的私有源码位置。
  const ownNotices = new Set(notices.map(item => item.id))
  const visibleIncidents = incidents.filter(item => visible(item.entry))
  const locationAvailable = (item) => !account || (account.entries.includes(item.entry) && ownNotices.has(item.noticeId))
  // 候选发布的交接目录是私有排障位置，只有调试负责人本人在带账号查看时才给出。
  const candidate = batch.candidate && (account && account.role !== 'debug-lead'
    ? { ...batch.candidate, release: null, releaseWithheld: true }
    : batch.candidate)
  return {
    batchId: batch.id, version: batch.version, mode: batch.mode, state: batch.state,
    entries: account ? batch.entries.filter(visible) : batch.entries,
    lateEntries: account ? batch.lateEntries.filter(visible) : batch.lateEntries,
    candidate,
    notices,
    withheldNotices: batch.notices.length - notices.length,
    withheldIncidents: incidents.length - visibleIncidents.length,
    incidents: visibleIncidents.map(item => {
      const done = resolved.get(item.id) ?? null
      const allowed = locationAvailable(item)
      return {
        id: item.id, entry: item.entry,
        noticeId: allowed ? item.noticeId : null,
        artifact: item.artifact, line: item.line, column: item.column,
        resolved: allowed ? done : null,
        locationWithheld: Boolean(done) && !allowed,
      }
    }),
  }
}


function parsePairs(text) {
  return text.split(',').filter(Boolean).map((pair) => {
    const index = pair.indexOf(':')
    if (index < 1 || index === pair.length - 1) throw new Error('入口与回执请按 entry:deployment 成对填写')
    return { entry: pair.slice(0, index), deploymentId: pair.slice(index + 1) }
  })
}

function parseEntryNames(text) {
  return text ? text.split(',').filter(Boolean) : []
}

const usage = '用法：release-set.mjs pack <编号> <构建目录> <交接目录> | verify <交接目录> | sources <交接目录> <公开脚本> | trace <交接目录> <公开脚本> <行> <列> | compare <上一版交接目录> <候选交接目录> | locate <交接目录的上级目录> <公开文件> <SHA-256> | deploy <值班档案目录> <发布回执编号> <部署渠道> <交接目录> | report <值班档案目录> <故障号> <发布回执编号> <公开脚本> <行> <列> | resolve <值班档案目录> <故障号> | switch <值班档案目录> <渠道> <发布回执编号> [入口,...] | availability <值班档案目录> [渠道] | account <值班档案目录> <账号> <角色> [入口,...] | batch-open <值班档案目录> <批号> <交接目录> [入口,...] [--combined] | batch-continue <值班档案目录> <批号> [入口] [--late] [--candidate-required] | candidate-approve <值班档案目录> <批号> <候选交接目录> <账号> | notice-sign <值班档案目录> <批号> <入口> <发布回执编号> [账号] | notice-sign-group <值班档案目录> <批号> <入口:回执,...> [账号] | batch-hold <值班档案目录> <批号> | notice-claim <值班档案目录> <批号> <账号> | notice-report <值班档案目录> <故障号> <批号> <入口> <公开脚本> <行> <列> [账号] | batch-show <值班档案目录> <批号> [账号]'

export async function main(argv) {
  const [action, ...args] = argv
  const flags = new Set(args.filter(arg => arg.startsWith('--')))
  const operands = args.filter(arg => !arg.startsWith('--'))
  let result
  if (action === 'pack' && operands.length === 3) result = await pack(operands[0], resolve(operands[1]), resolve(operands[2]))
  else if (action === 'verify' && operands.length === 1) result = await verify(resolve(operands[0]))
  else if (action === 'sources' && operands.length === 2) result = await sources(resolve(operands[0]), operands[1])
  else if (action === 'trace' && operands.length === 4) result = await trace(resolve(operands[0]), operands[1], operands[2], operands[3])
  else if (action === 'compare' && operands.length === 2) result = await compare(resolve(operands[0]), resolve(operands[1]))
  else if (action === 'locate' && operands.length === 3) result = await locate(resolve(operands[0]), operands[1], operands[2])
  else if (action === 'deploy' && operands.length === 4) result = await recordDeployment(resolve(operands[0]), operands[1], operands[2], resolve(operands[3]))
  else if (action === 'report' && operands.length === 6) result = await recordIncident(resolve(operands[0]), operands[1], operands[2], operands[3], operands[4], operands[5])
  else if (action === 'resolve' && (operands.length === 2 || operands.length === 3)) result = await resolveIncident(resolve(operands[0]), operands[1], operands[2])
  else if (action === 'switch' && (operands.length === 3 || operands.length === 4)) result = await switchChannel(resolve(operands[0]), operands[1], operands[2], parseEntryNames(operands[3]))
  else if (action === 'availability' && (operands.length === 1 || operands.length === 2)) result = await availability(resolve(operands[0]), operands[1])
  else if (action === 'account' && (operands.length === 3 || operands.length === 4)) result = await recordAccount(resolve(operands[0]), operands[1], operands[2], parseEntryNames(operands[3]))
  else if (action === 'batch-open' && operands.length >= 3) result = await openBatchRecord(resolve(operands[0]), operands[1], resolve(operands[2]), parseEntryNames(operands[3]), { combined: flags.has('--combined') })
  else if (action === 'batch-continue' && operands.length >= 2) result = await continueBatch(resolve(operands[0]), operands[1], { entry: operands[2], late: flags.has('--late'), candidateRequired: flags.has('--candidate-required') })
  else if (action === 'candidate-approve' && operands.length === 4) result = await approveCandidate(resolve(operands[0]), operands[1], resolve(operands[2]), operands[3])
  else if (action === 'notice-sign' && (operands.length === 4 || operands.length === 5)) result = await signNotice(resolve(operands[0]), operands[1], operands[2], operands[3], operands[4])
  else if (action === 'notice-sign-group' && (operands.length === 3 || operands.length === 4)) result = await signGroup(resolve(operands[0]), operands[1], parsePairs(operands[2]), operands[3])
  else if (action === 'batch-hold' && operands.length === 2) result = await holdBatch(resolve(operands[0]), operands[1])
  else if (action === 'notice-claim' && operands.length === 3) result = await claimNotice(resolve(operands[0]), operands[1], operands[2])
  else if (action === 'notice-report' && (operands.length === 7 || operands.length === 8)) result = await reportNotice(resolve(operands[0]), operands[1], operands[2], operands[3], operands[4], operands[5], operands[6], operands[7])
  else if (action === 'batch-show' && (operands.length === 2 || operands.length === 3)) result = await showBatch(resolve(operands[0]), operands[1], operands[2])
  else throw new Error(usage)
  return result
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const result = await main(process.argv.slice(2))
    console.log(JSON.stringify(result, null, 2))
  } catch (error) {
    console.error(error instanceof Error ? error.message : error)
    process.exitCode = 1
  }
}
