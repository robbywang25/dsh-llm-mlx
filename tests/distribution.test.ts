import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'

const read = (name: string) => readFileSync(new URL('../' + name, import.meta.url), 'utf8')
const manifest = JSON.parse(read('package.json'))

describe('default distribution', () => {
  it('adds the model route without changing host subprocess ownership', () => {
    const patch = read('cordis.patch.yml')
    expect(patch).toContain('id: llm-pi-ai')
    expect(patch).toContain('local-mlx:')
    expect(patch).toContain('baseURL: http://127.0.0.1:18080/v1')
    expect(patch).toContain('id: llm-mlx-runtime')
    expect(patch).not.toMatch(/subprocess|node-pty|koffi/)
  })

  it('keeps historical native code out of production dependencies and exports', () => {
    expect(Object.keys(manifest.dependencies ?? {})).toEqual([])
    expect(Object.keys(manifest.optionalDependencies ?? {})).toEqual([])
    expect(manifest.exports).not.toHaveProperty('./macos-subprocess-fix')
    expect(manifest.files).toContain('lib/index.js')
    expect(manifest.files).not.toContain('lib')
    expect(['preinstall', 'install', 'postinstall', 'prepare'].filter(key => key in manifest.scripts)).toEqual([])
  })

  it('both installation guides point to this build and flag the old Desktop compatibility release', () => {
    for (const file of ['README.md', 'README.zh.md']) {
      const guide = read(file)
      const asset = '/download/v' + manifest.version + '/dsh-llm-mlx-' + manifest.version + '.tgz'
      expect(guide.split(asset)).toHaveLength(3)
      expect(guide).toContain('2.0.3')
      expect(guide).toContain('https://github.com/robbywang25/dsh-llm-mlx/releases/tag/v0.4.0')
    }
  })
})
