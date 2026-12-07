import { readFileSync } from 'node:fs'
import { describe, it, expect } from 'vitest'

const notes = name => readFileSync(new URL(`../../${name}`, import.meta.url), 'utf8')
const active = name => {
  try {
    return notes(`.changeset/${name}.md`)
  } catch (error) {
    // The release consumes its changeset and moves the changelog entry out of Unreleased.
    if (error.code === 'ENOENT') return undefined
    throw error
  }
}

describe('simulator release notes', () => {
  it('names the reserved simulator interaction fields in both release notes', () => {
    const changeset = active('reserved-simulator-interaction')
    if (changeset === undefined) return
    const unreleased = notes('CHANGELOG.md').split(/^## \[/m)[1]
    for (const field of ['DeviceLease.payload.clientKind', 'interaction:holder']) {
      expect(changeset).toContain(`\`${field}\``)
      expect(unreleased).toContain(`\`${field}\``)
    }
  })
})
