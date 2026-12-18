// User docs do not go below H3. (This file also held the EN/KO parity check until the Korean docs were
// removed on 2026-12-18.)
//
// **No H4.** VitePress's outline stops at H3 by default, so an H4 is a heading no reader can navigate
// to from the page's own table of contents, and one is usually a sign the page wants splitting.
// A page may be granted an exact count in `H4_ALLOWED`, and an entry that no longer matches fails too,
// so it cannot outlive its reason. The map is empty: the only page that had H4s (`guide/self-hosting`)
// was split in 2026-09 and its tunnel and VPS walkthroughs became H3s on `operate/external-access`.
//
// Setext headings and HTML `<h2>` are not counted as headings (the docs use neither).
//
// Headings are read from the source rather than the rendered page, skipping frontmatter and fenced
// blocks. A `####` inside a code fence is an example of the syntax, not a heading, and the fixtures
// carry one on purpose (rule 5 of `contributing/test-and-guard-coverage.md`: the fixture must carry
// the property the code looks at).
//
// Mutations run by hand on 2026-09-26: deleting one `###` from `docs/ko/guide/agent.md` failed the
// sequence case naming the page and position; deleting `{#stream-lag}` from the English
// troubleshooting page failed the id case; adding a `####` to `docs/guide/audio.md` failed the H4
// case; deleting `docs/ko/guide/scaling.md` failed the pairing case by name. In `headings()`,
// dropping the frontmatter skip failed the parity fixture, and dropping the fence skip failed both
// fixtures — **and left the real-tree cases green**, since no page has a `#` line inside a fence at the
// same depth on one side only. That is what the fixtures are for. On 2026-09-27, with the allowance
// emptied: `### 1. Set up Caddy…` turned back into an H4 in `docs/operate/external-access.md` failed
// the H4 case, and the sequence case beside it.
import { describe, it, expect } from 'vitest'
import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'

const DOCS = join(import.meta.dirname, '..', '..', 'docs')
const NOT_PAGES = new Set(['AGENTS.md', 'CLAUDE.md'])

/** Pages allowed H4s, with the exact count. Empty — see the header. Prefer splitting the page. */
const H4_ALLOWED = new Map()

function docPages(dir = DOCS, out = []) {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    if (e.isDirectory()) {
      if (e.name !== 'node_modules' && e.name !== 'public' && !e.name.startsWith('.')) docPages(join(dir, e.name), out)
    } else if (e.name.endsWith('.md') && !NOT_PAGES.has(e.name)) {
      out.push(join(dir, e.name).slice(DOCS.length + 1).replaceAll('\\', '/'))
    }
  }
  return out.sort()
}

/** ATX headings outside frontmatter and fenced blocks, as `{ level, id }` (`id`: explicit `{#id}`). */
function headings(source) {
  const lines = source.replaceAll('\r\n', '\n').split('\n')
  let i = 0
  if (lines[0] === '---') {
    const end = lines.indexOf('---', 1)
    if (end !== -1) i = end + 1
  }
  const out = []
  let fence
  for (; i < lines.length; i++) {
    const line = lines[i]
    const f = line.match(/^ {0,3}(`{3,}|~{3,})/)
    if (f) {
      if (!fence) fence = f[1]
      else if (f[1][0] === fence[0] && f[1].length >= fence.length && line.trim() === f[1]) fence = undefined
      continue
    }
    if (fence) continue
    const h = line.match(/^ {0,3}(#{1,6})\s+(.*)$/)
    if (h) out.push({ level: h[1].length, id: h[2].match(/\{#([^}\s]+)\}\s*$/)?.[1] })
  }
  return out
}

function deepHeadingProblems(pages, allowed = H4_ALLOWED) {
  const problems = []
  for (const [p, src] of pages) {
    const n = headings(src).filter((h) => h.level >= 4).length
    const grant = allowed.get(p) ?? 0
    if (n !== grant) {
      problems.push(grant === 0
        ? `${p}: ${n} heading(s) below H3`
        : `${p}: allowed ${grant} heading(s) below H3, has ${n} — update or remove the H4_ALLOWED entry`)
    }
  }
  for (const p of allowed.keys()) if (!pages.has(p)) problems.push(`${p}: in H4_ALLOWED but not a page`)
  return problems
}

const site = () => new Map(docPages().map((p) => [p, readFileSync(join(DOCS, p), 'utf8')]))

describe('user docs stop at H3', () => {
  it('has no H4 outside the allowance, and the allowance is exact', () => {
    expect(deepHeadingProblems(site())).toEqual([])
  })

  it('reports a new H4, an allowance that no longer matches, and ignores one in a fence', () => {
    const pages = new Map([
      ['guide/new.md', '# N\n\n## S\n\n#### Too deep\n'],
      ['guide/fenced.md', '# F\n\n```md\n#### example\n```\n'],
      ['guide/self-hosting.md', '# SH\n\n#### one\n'],
    ])
    expect(deepHeadingProblems(pages, new Map([['guide/self-hosting.md', 3], ['guide/gone.md', 1]]))).toEqual([
      'guide/new.md: 1 heading(s) below H3',
      'guide/self-hosting.md: allowed 3 heading(s) below H3, has 1 — update or remove the H4_ALLOWED entry',
      'guide/gone.md: in H4_ALLOWED but not a page',
    ])
  })
})
