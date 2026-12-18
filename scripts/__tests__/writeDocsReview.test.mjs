// The /write-docs reviewer briefs (.claude/skills/write-docs/scripts/translate.mjs `review`). Each lens must get the
// same writing rules, and the KO reader lens must not get the English page: given the EN beside the KO, reviewers
// read for fidelity and passed sentences that kept the English structure (the AI Agent QA section, 2026-11-30).
// A marker that moved must fail loudly instead of slicing the wrong rules.
import { describe, it, expect } from 'vitest'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { review } from '../../.claude/skills/write-docs/scripts/translate.mjs'

const PAGE = 'ai-agents'
const DOCS = join(import.meta.dirname, '../../docs')

const RULES = [
  'BEFORE-PRINCIPLES',
  '## 문서 작성 원칙',
  'PLATFORM-RULE',
  '### 용어집',
  '| 개념 | KO 산문 | EN 산문 | 쓰지 않는 표기 |',
  'SENTENCE-RULE',
  '#### 검수 체크리스트 (사람에게 보이기 전에 먼저 거른다)',
  'CHECKLIST-ITEM',
  '## 확인된 동작 및 주의사항',
  'THEME-NOTE',
  '',
].join('\n')

const LENSES = [
  '<!-- usage -->',
  '## common',
  'COMMON-TEXT',
  '## en-reader',
  'EN-READER-TEXT',
  '## ko-reader',
  'KO-READER-TEXT',
  '## ko-meaning',
  'KO-MEANING-TEXT',
  '',
].join('\n')

const CASES = ['<!-- usage -->', '# 사례', 'CASE-TEXT', ''].join('\n')

async function run(lens, rules = RULES, lenses = LENSES, cases = CASES) {
  const dir = mkdtempSync(join(tmpdir(), 'review-'))
  try {
    const out = join(dir, 'brief.md')
    await review(lens, out, [PAGE], rules, lenses, cases)
    return readFileSync(out, 'utf8')
  } finally {
    rmSync(dir, { recursive: true })
  }
}

const en = readFileSync(join(DOCS, `${PAGE}.md`), 'utf8')
const firstH2 = (text) => /^## (.+?)(\s*\{#[^}]+\})?\s*$/m.exec(text)[1]

describe('review', () => {
  it('gives every lens the rules from the writing principles through the checklist, and nothing after', async () => {
    // The KO lenses read docs/ko, removed on 2026-12-18, so only the EN reader lens runs on the real tree.
    for (const lens of ['en-reader']) {
      const out = await run(lens)
      expect(out).toContain('SENTENCE-RULE')
      expect(out).toContain('CHECKLIST-ITEM')
      expect(out).toContain('PLATFORM-RULE')
      expect(out).not.toContain('BEFORE-PRINCIPLES')
      expect(out).not.toContain('THEME-NOTE')
      expect(out).toContain('COMMON-TEXT')
    }
  })

  it('takes only its own lens section', async () => {
    const out = await run('en-reader')
    expect(out).toContain('EN-READER-TEXT')
    expect(out).not.toContain('KO-READER-TEXT')
    expect(out).not.toContain('KO-MEANING-TEXT')
  })

  it('lists the headings of linked pages in the lens language', async () => {
    // Read the one line, not the whole brief: the page body can contain the same words (the KO overview's
    // related list says 플로우를 만드는 방법), which let a mutation that listed English headings pass.
    const line = (out, path) => out.split('\n').find((l) => l.startsWith(`- ${path} — `)) ?? ''
    expect(line(await run('en-reader'), '/automation')).toContain(firstH2(readFileSync(join(DOCS, 'automation.md'), 'utf8')))
  })

  it('gives the linked pages to the reader lenses only, once each across pages', async () => {
    // Both pages link the MCP server page; it is listed once.
    const dir = mkdtempSync(join(tmpdir(), 'review-'))
    try {
      const out = join(dir, 'brief.md')
      await review('en-reader', out, [PAGE, 'ai-agents/exploratory-runs'], RULES, LENSES, CASES)
      const lines = readFileSync(out, 'utf8').split('\n').filter((l) => l.startsWith('- /ai-agents/mcp-server — '))
      expect(lines).toHaveLength(1)
    } finally {
      rmSync(dir, { recursive: true })
    }
  })

  it.each(['## 문서 작성 원칙', '#### 검수 체크리스트', '## 확인된 동작 및 주의사항'])('throws when the marker %s is gone', async (mark) => {
    await expect(run('en-reader', RULES.replace(mark, 'MOVED'))).rejects.toThrow(mark)
  })

  it('throws when the markers are out of order instead of slicing short', async () => {
    const swapped = RULES.replace('#### 검수 체크리스트 (사람에게 보이기 전에 먼저 거른다)\nCHECKLIST-ITEM\n', '').replace('THEME-NOTE', 'THEME-NOTE\n#### 검수 체크리스트\nCHECKLIST-ITEM')
    await expect(run('en-reader', swapped)).rejects.toThrow('must come in this order')
    // A mention of the end marker in prose before the start must not count as the heading.
    const mention = RULES.replace('BEFORE-PRINCIPLES', 'see `## 확인된 동작 및 주의사항` below')
    expect(await run('en-reader', mention)).toContain('SENTENCE-RULE')
  })

  it('finds a lens section by its whole heading line', async () => {
    const decoy = LENSES.replace('## common', '### common\nDECOY\n## common')
    expect(await run('en-reader', RULES, decoy)).not.toContain('DECOY')
  })

  it('gives every lens the cases without their usage comment, and refuses an empty file', async () => {
    // Reviewers judge by the same cases the writer read; each case carries its reason and exceptions.
    for (const lens of ['en-reader']) {
      const out = await run(lens)
      expect(out).toContain('CASE-TEXT')
      expect(out).not.toContain('<!-- usage -->')
      expect(out).not.toMatch(/^# 사례$/m)
    }
    await expect(run('en-reader', RULES, LENSES, '<!-- only a comment -->\n')).rejects.toThrow('cases.md is empty')
  })

  it('throws on an unknown lens or a missing lens section', async () => {
    await expect(run('nope')).rejects.toThrow('unknown lens')
    await expect(run('en-reader', RULES, LENSES.replace('## en-reader', '## other'))).rejects.toThrow('## en-reader')
  })
})
