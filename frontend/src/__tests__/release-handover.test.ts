// @ts-nocheck
/**
 * 批量发布交班通知 —— 用值班档案目录实际跑 release-set.mjs。
 *
 * 覆盖：
 *   1. 分批办理：首张通知只给工作台，简报要等第二张
 *   2. 合批办理：按新通知登记简报故障并按获准档案定位
 *   3. 候选迟到的私档由调试负责人本班补齐并核准
 *   4. 值班主管可以先签工作台、留置整组通知后合签新依据
 *   5. 迟到材料从原批续办，不打掉已生效的工作台通知
 *   6. 仅许查看工作台的账号重新打开整组通知与已办故障
 *   7. 公开入口切换期始终可用（两处入口各自核对）
 */

import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { main } from '../../scripts/release-set.mjs'

let root
let watch
let R1
let R2

async function cli(...args) {
  const result = await main(args)
  // 和命令行一样走一遍 JSON，确保记录里只有可落盘的数据
  return JSON.parse(JSON.stringify(result))
}

async function cliFails(...args) {
  try {
    await main(args)
  } catch (error) {
    return String(error instanceof Error ? error.message : error)
  }
  throw new Error(`命令本应被拒绝：${args.join(' ')}`)
}

async function writeBuild(directory, deskBody) {
  await mkdir(join(directory, 'assets'), { recursive: true })
  await writeFile(join(directory, 'index.html'),
    '<!doctype html><html><body><script type="module" src="./assets/app.js"></script><a href="./desk.html">简报</a></body></html>')
  await writeFile(join(directory, 'desk.html'),
    '<!doctype html><html><body><script type="module" src="./assets/desk.js"></script></body></html>')
  await writeFile(join(directory, 'assets/app.js'), 'console.log("工作台")\n')
  await writeFile(join(directory, 'assets/desk.js'), deskBody)
  await writeFile(join(directory, 'assets/app.js.map'),
    JSON.stringify({ version: 3, sources: ['src/app.ts'], names: [], mappings: 'AAAA' }))
  await writeFile(join(directory, 'assets/desk.js.map'),
    JSON.stringify({ version: 3, sources: ['src/desk.ts'], names: [], mappings: 'AAAA;AACA' }))
}

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), 'release-handover-'))
  watch = join(root, 'watch')
  await writeBuild(join(root, 'build1'), 'console.log("简报一期")\n')
  await writeBuild(join(root, 'build2'), 'console.log("简报一期")\nconsole.log("简报候选二期")\n')
  R1 = join(root, 'R1')
  R2 = join(root, 'R2')
  await cli('pack', 'R1', join(root, 'build1'), R1)
  await cli('pack', 'R2', join(root, 'build2'), R2)
  await cli('deploy', watch, 'D1', 'prod', R1)
  await cli('deploy', watch, 'D2', 'prod', R2)
  await cli('account', watch, 'viewer', 'viewer', 'index.html')
  await cli('account', watch, 'boss', 'supervisor')
  await cli('account', watch, 'lead', 'debug-lead')
  await cli('account', watch, 'clerk', 'clerk', 'index.html,desk.html')
})

afterAll(async () => {
  await rm(root, { recursive: true, force: true })
})

describe('批量发布交班通知', () => {
  it('分批办理时首张通知只用于工作台，简报要等第二张', async () => {
    await cli('batch-open', watch, 'B-split', R1)
    let batch = await cli('batch-show', watch, 'B-split')
    expect(batch.notices.map(item => item.entry)).toEqual(['index.html'])
    expect(batch.mode).toBe('split')

    // 值班主管先签工作台入口的生效通知，交班岗第一次领取到的也只有它
    await cli('notice-sign', watch, 'B-split', 'index.html', 'D1', 'boss')
    const claimed = await cli('notice-claim', watch, 'B-split', 'clerk')
    expect(claimed.notices.filter(item => item.claimedBy === 'clerk').map(item => item.entry)).toEqual(['index.html'])

    // 只有第一张通知时，交班岗还不能给简报登记故障
    expect(await cliFails('notice-report', watch, 'X-desk-0', 'B-split', 'desk.html', 'assets/desk.js', '1', '1', 'clerk'))
      .toContain('还没有生效通知')

    // 没有简报查看范围的账号在第二张通知出来前也领不到
    await cli('account', watch, 'desk-only', 'clerk', 'desk.html')
    expect(await cliFails('notice-claim', watch, 'B-split', 'desk-only')).toContain('能领取的生效通知')

    const continued = await cli('batch-continue', watch, 'B-split')
    expect(continued.continued).toBe('desk.html')
    await cli('notice-sign', watch, 'B-split', 'desk.html', 'D1', 'boss')
    batch = await cli('batch-show', watch, 'B-split')
    expect(batch.notices.map(item => `${item.entry}:${item.state}`))
      .toEqual(['index.html:effective', 'desk.html:effective'])

    // 简报的新故障这时才登记得上，并且按简报自己的入口凭据
    const incident = await cli('notice-report', watch, 'X-desk-1', 'B-split', 'desk.html', 'assets/desk.js', '2', '1', 'clerk')
    expect(incident.digest).toBeTruthy()
  })

  it('合批办理可按新通知登记候选简报故障并据本人获准的档案定位', async () => {
    await cli('batch-open', watch, 'B-combined', R1, 'index.html,desk.html', '--combined')
    let batch = await cli('batch-show', watch, 'B-combined')
    expect(batch.mode).toBe('combined')
    expect(batch.notices.map(item => item.entry)).toEqual(['index.html', 'desk.html'])

    // 合批时两条通知都在手上，但简报要等候选发布核准后才能签
    await cli('batch-continue', watch, 'B-combined', 'desk.html', '--late', '--candidate-required')
    await cli('notice-sign', watch, 'B-combined', 'index.html', 'D1', 'boss')
    expect(await cliFails('notice-sign', watch, 'B-combined', 'desk.html', 'D2', 'boss'))
      .toContain('候选发布尚未核准')

    await cli('candidate-approve', watch, 'B-combined', R2, 'lead')
    await cli('notice-sign', watch, 'B-combined', 'desk.html', 'D2', 'boss')
    batch = await cli('batch-show', watch, 'B-combined')
    const desk = batch.notices.find(item => item.entry === 'desk.html')
    expect(desk.deploymentVersion).toBe('R2')

    await cli('notice-report', watch, 'X-combined', 'B-combined', 'desk.html', 'assets/desk.js', '2', '1', 'clerk')
    const resolved = await cli('resolve', watch, 'X-combined', 'clerk')
    expect(resolved.original).toEqual({ fileName: 'src/desk.ts', lineNumber: 2, columnNumber: 1 })
  })

  it('值班主管留置整组通知后可以给两个入口一起签新的生效依据', async () => {
    await cli('batch-open', watch, 'B-hold', R1, 'index.html,desk.html', '--combined')
    await cli('batch-hold', watch, 'B-hold')
    expect((await cli('batch-show', watch, 'B-hold')).state).toBe('held')

    // 留置整组通知，先不签工作台
    expect((await cli('batch-show', watch, 'B-hold')).notices.every(item => item.state === 'draft')).toBe(true)

    await cli('batch-continue', watch, 'B-hold', 'desk.html', '--candidate-required')
    await cli('candidate-approve', watch, 'B-hold', R2, 'lead')
    await cli('notice-sign-group', watch, 'B-hold', 'index.html:D1,desk.html:D2', 'boss')
    const batch = await cli('batch-show', watch, 'B-hold')
    expect(batch.notices.map(item => `${item.entry}:${item.deploymentVersion}`))
      .toEqual(['index.html:R1', 'desk.html:R2'])
  })

  it('先签工作台时不能再用新的生效依据替换它', async () => {
    await cli('batch-open', watch, 'B-early', R1)
    await cli('notice-sign', watch, 'B-early', 'index.html', 'D1', 'boss')
    expect(await cliFails('notice-sign', watch, 'B-early', 'index.html', 'D1', 'boss'))
      .toContain('沿用原通知')
  })

  it('迟到材料从原批续办，不能打掉已生效的工作台通知', async () => {
    await cli('batch-open', watch, 'B-late', R1)
    await cli('notice-sign', watch, 'B-late', 'index.html', 'D1', 'boss')
    // 换一份交接档案重开同一批号会被拒绝
    expect(await cliFails('batch-open', watch, 'B-late', R2)).toContain('迟到材料请用 continue 从原批续办')

    await cli('batch-continue', watch, 'B-late', 'desk.html', '--late', '--candidate-required')
    await cli('candidate-approve', watch, 'B-late', R2, 'lead')
    await cli('notice-sign', watch, 'B-late', 'desk.html', 'D2', 'boss')
    const batch = await cli('batch-show', watch, 'B-late')
    const workbench = batch.notices.find(item => item.entry === 'index.html')
    expect(workbench.deploymentVersion).toBe('R1')
    expect(workbench.state).toBe('effective')
  })

  it('仅许查看工作台的账号能核对凭据，却看不到简报位置', async () => {
    // 工作台的故障照常可以核对
    await cli('notice-report', watch, 'X-viewer', 'B-combined', 'index.html', 'assets/app.js', '1', '1', 'clerk')
    await cli('resolve', watch, 'X-viewer', 'clerk')

    const batch = await cli('batch-show', watch, 'B-combined', 'viewer')
    expect(batch.notices.map(item => item.entry)).toEqual(['index.html'])
    expect(batch.withheldNotices).toBe(1)
    expect(batch.candidate.release).toBeNull()
    // 只回放工作台故障，简报故障整条不出现，私有源码位置无从透出
    expect(batch.incidents.map(item => item.entry)).toEqual(['index.html'])
    expect(batch.withheldIncidents).toBe(1)
    expect(batch.incidents[0].resolved.original.fileName).toBe('src/app.ts')

    // 简报的故障既不能定位，也不会把私有源码位置透出来
    expect(await cliFails('resolve', watch, 'X-combined', 'viewer')).toContain('没有desk.html的查看范围')
  })

  it('切换期两个公开入口始终可用', async () => {
    await cli('switch', watch, 'prod', 'D1')
    let report = await cli('availability', watch)
    expect(report.available).toBe(true)
    expect(report.channels[0].entries.map(item => item.available)).toEqual([true, true])

    // 只把简报切到候选版，工作台仍走原回执
    await cli('switch', watch, 'prod', 'D2', 'desk.html')
    report = await cli('availability', watch)
    expect(report.available).toBe(true)
    expect(report.channels[0].entries.map(item => `${item.entry}:${item.live.version}`))
      .toEqual(['index.html:R1', 'desk.html:R2'])
  })
})
