/* Copyright Contributors to the Open Cluster Management project */
import {
  MAX_STANDALONE_MAP_BYTES,
  SourceMapSanitizerPlugin,
  sanitizeInlineSourceMaps,
  sanitizeSourceMapText,
  sanitizeSourcePath,
} from './SourceMapSanitizerPlugin'

const ROOT = '/build/checkouts/console/frontend'
const OTHER_ROOT = '/tmp/another-work-dir/console/frontend'

class FakeRawSource {
  private readonly content: string

  constructor(content: string) {
    this.content = content
  }

  source(): Buffer {
    return Buffer.from(this.content, 'utf8')
  }

  size(): number {
    return Buffer.byteLength(this.content, 'utf8')
  }
}

function createCompilation(initialAssets: Record<string, string>) {
  const assets = new Map<string, FakeRawSource>(
    Object.entries(initialAssets).map(([name, content]) => [name, new FakeRawSource(content)])
  )
  const taps: Array<{ name: string; stage: number; callback: (assets: Record<string, FakeRawSource>) => void }> = []
  const compilation = {
    hooks: {
      processAssets: {
        tap: (options: { name: string; stage: number }, callback: (assets: Record<string, FakeRawSource>) => void) => {
          taps.push({ ...options, callback })
        },
      },
    },
    getAsset: (name: string) => {
      const source = assets.get(name)
      return source ? { name, source } : undefined
    },
    getAssets: () => Array.from(assets, ([name, source]) => ({ name, source })),
    updateAsset: (name: string, source: FakeRawSource) => {
      assets.set(name, source)
    },
    deleteAsset: (name: string) => {
      assets.delete(name)
    },
  }
  return {
    compilation,
    run: () => {
      for (const tap of taps.sort((a, b) => a.stage - b.stage)) {
        tap.callback(Object.fromEntries(assets))
      }
    },
    readAsset: (name: string) => assets.get(name)?.source().toString('utf8'),
    hasAsset: (name: string) => assets.has(name),
  }
}

function createCompiler(compilation: ReturnType<typeof createCompilation>['compilation']) {
  return {
    webpack: {
      Compilation: { PROCESS_ASSETS_STAGE_PRE_PROCESS: -1000 },
      sources: { RawSource: FakeRawSource },
    },
    hooks: {
      thisCompilation: {
        tap: (_name: string, callback: (compilation: unknown) => void) => callback(compilation),
      },
    },
  }
}

describe('sanitizeSourcePath', () => {
  test('rewrites an absolute checkout path to a root-relative identifier', () => {
    expect(sanitizeSourcePath(`${ROOT}/src/App.tsx`, ROOT)).toBe('webpack:///src/App.tsx')
  })

  test('produces the same identifier from different checkout locations', () => {
    const relativeFile = 'src/ui-components/AcmTable/AcmTable.tsx'
    expect(sanitizeSourcePath(`${ROOT}/${relativeFile}`, ROOT)).toBe(
      sanitizeSourcePath(`${OTHER_ROOT}/${relativeFile}`, OTHER_ROOT)
    )
    expect(sanitizeSourcePath(`${ROOT}/${relativeFile}`, ROOT)).toBe(`webpack:///${relativeFile}`)
  })

  test('keeps same-named files in different directories distinguishable', () => {
    const first = sanitizeSourcePath(`${ROOT}/src/foo/index.ts`, ROOT)
    const second = sanitizeSourcePath(`${ROOT}/src/bar/index.ts`, ROOT)
    expect(first).not.toBe(second)
    expect(first).toBe('webpack:///src/foo/index.ts')
    expect(second).toBe('webpack:///src/bar/index.ts')
  })

  test('hides absolute paths outside the checkout without leaking parent directories', () => {
    const result = sanitizeSourcePath('/usr/local/lib/node_modules/pkg/index.js', ROOT)
    expect(result).toBe('webpack:///_external/usr/local/lib/node_modules/pkg/index.js')
    // The checkout and every one of its parent directories must be absent.
    for (const leaked of [ROOT, '/build', '/build/checkouts', '/build/checkouts/console']) {
      expect(result.includes(leaked)).toBe(false)
    }
    // No identifier may be an absolute (leading-slash) path anymore.
    expect(result.includes('//usr/local')).toBe(false)
    expect(result.startsWith('webpack:///')).toBe(true)
  })

  test('leaves relative paths and non-path URIs untouched', () => {
    expect(sanitizeSourcePath('src/App.tsx', ROOT)).toBe('src/App.tsx')
    expect(sanitizeSourcePath('webpack:///src/App.tsx', ROOT)).toBe('webpack:///src/App.tsx')
    expect(sanitizeSourcePath('data:application/json;base64,AAAA', ROOT)).toBe('data:application/json;base64,AAAA')
    expect(sanitizeSourcePath('', ROOT)).toBe('')
  })

  test('normalizes file:// URIs and Windows-style absolute paths', () => {
    expect(sanitizeSourcePath(`file://${ROOT}/src/App.tsx`, ROOT)).toBe('webpack:///src/App.tsx')
    const windowsRoot = 'C:/build/checkouts/console/frontend'
    expect(sanitizeSourcePath('C:\\build\\checkouts\\console\\frontend\\src\\App.tsx', windowsRoot)).toBe(
      'webpack:///src/App.tsx'
    )
  })

  test('collapses dot segments before deciding inside/outside root', () => {
    expect(sanitizeSourcePath(`${ROOT}/src/../src/App.tsx`, ROOT)).toBe('webpack:///src/App.tsx')
    expect(sanitizeSourcePath(`${ROOT}/../outside.ts`, ROOT)).toBe(
      'webpack:///_external/build/checkouts/console/outside.ts'
    )
  })

  test('builds identical identifiers from the same source in different work directories', () => {
    const checkoutPaths = [
      '/build/checkouts/console/frontend',
      '/tmp/another-work-dir/console/frontend',
      'C:/ci/jobs/console/frontend',
    ]
    const relativeSources = [
      'src/App.tsx',
      'src/ui-components/AcmTable/localColumnStorage.ts',
      'plugins/acm/console-extensions.ts',
      'node_modules/react/index.js',
    ]
    for (const relativeSource of relativeSources) {
      const identifiers = new Set(
        checkoutPaths.map((checkout) => sanitizeSourcePath(`${checkout}/${relativeSource}`, checkout))
      )
      expect(identifiers.size).toBe(1)
      const [identifier] = Array.from(identifiers)
      expect(identifier).toBe(`webpack:///${relativeSource}`)
      for (const checkout of checkoutPaths) {
        expect(identifier.includes(checkout)).toBe(false)
      }
    }
  })
})

describe('sanitizeSourceMapText', () => {
  const sampleMap = JSON.stringify({
    version: 3,
    file: 'main.12345678.js',
    sourceRoot: ROOT,
    sources: [`${ROOT}/src/App.tsx`, '/usr/local/share/other.ts', 'webpack:///src/already.ts'],
    sourcesContent: ['const a = 1 // ] bracket in source\n', 'export const b = "["\n', null],
    names: ['a', 'b'],
    mappings: 'AAAA,SAASA,IAAI,QAAQ;AACd',
  })

  test('rewrites only sources and sourceRoot, preserving every other byte', () => {
    const result = sanitizeSourceMapText(sampleMap, ROOT)
    const parsed = JSON.parse(result) as Record<string, unknown>
    expect(parsed.sources).toEqual([
      'webpack:///src/App.tsx',
      'webpack:///_external/usr/local/share/other.ts',
      'webpack:///src/already.ts',
    ])
    expect(parsed.sourceRoot).toBe('webpack:///')
    expect(parsed.mappings).toBe('AAAA,SAASA,IAAI,QAAQ;AACd')
    expect(parsed.sourcesContent).toEqual(['const a = 1 // ] bracket in source\n', 'export const b = "["\n', null])
    expect(parsed.names).toEqual(['a', 'b'])
    expect(parsed.file).toBe('main.12345678.js')
  })

  test('is byte-stable for mappings and sourcesContent content', () => {
    const result = sanitizeSourceMapText(sampleMap, ROOT)
    expect(result).toContain('"mappings":"AAAA,SAASA,IAAI,QAAQ;AACd"')
    expect(result).toContain('const a = 1 // ] bracket in source\\n')
  })

  test('handles brackets and escaped quotes inside source strings', () => {
    const tricky = JSON.stringify({
      version: 3,
      sources: [`${ROOT}/src/[weird]-"quoted".tsx`],
      mappings: '',
    })
    const result = sanitizeSourceMapText(tricky, ROOT)
    const parsed = JSON.parse(result) as { sources: string[] }
    expect(parsed.sources).toEqual(['webpack:///src/[weird]-"quoted".tsx'])
  })

  test('does not mistake a "sources" mention inside sourcesContent for the array', () => {
    const mapText = JSON.stringify({
      version: 3,
      sourcesContent: ['const x = "\\"sources\\": []"'],
      sources: [`${ROOT}/src/App.tsx`],
      mappings: '',
    })
    const parsed = JSON.parse(sanitizeSourceMapText(mapText, ROOT)) as {
      sources: string[]
      sourcesContent: string[]
    }
    expect(parsed.sources).toEqual(['webpack:///src/App.tsx'])
    expect(parsed.sourcesContent).toEqual(['const x = "\\"sources\\": []"'])
  })

  test('leaves relative sourceRoot untouched and is idempotent', () => {
    const once = sanitizeSourceMapText(sampleMap, ROOT)
    const twice = sanitizeSourceMapText(once, ROOT)
    expect(twice).toBe(once)
    const relativeRoot = JSON.stringify({ version: 3, sourceRoot: './src', sources: ['App.tsx'], mappings: '' })
    expect(sanitizeSourceMapText(relativeRoot, ROOT)).toBe(relativeRoot)
  })
})

describe('sanitizeInlineSourceMaps', () => {
  function inlineJsMap(root: string) {
    const map = Buffer.from(
      JSON.stringify({ version: 3, sources: [`${root}/src/App.tsx`], mappings: 'AAAA' }),
      'utf8'
    ).toString('base64')
    return `var app = 1;\n//# sourceMappingURL=data:application/json;base64,${map}\n`
  }

  test('rewrites base64 inlined maps in JS while keeping the surrounding code', () => {
    const result = sanitizeInlineSourceMaps(inlineJsMap(ROOT), ROOT)
    expect(result.startsWith('var app = 1;')).toBe(true)
    const payload = result.split(',')[1].trim()
    const decoded = JSON.parse(Buffer.from(payload, 'base64').toString('utf8')) as { sources: string[] }
    expect(decoded.sources).toEqual(['webpack:///src/App.tsx'])
    expect(result).not.toContain(ROOT)
  })

  test('rewrites CSS-style inlined map comments', () => {
    const map = Buffer.from(
      JSON.stringify({ version: 3, sources: [`${ROOT}/src/styles.css`], mappings: '' }),
      'utf8'
    ).toString('base64')
    const css = `.a{color:red}\n/*# sourceMappingURL=data:application/json;base64,${map} */`
    const result = sanitizeInlineSourceMaps(css, ROOT)
    expect(result.startsWith('.a{color:red}')).toBe(true)
    expect(result).not.toContain(ROOT)
    const payload = result.split(',')[1].replace(' */', '').trim()
    const decoded = JSON.parse(Buffer.from(payload, 'base64').toString('utf8')) as { sources: string[] }
    expect(decoded.sources).toEqual(['webpack:///src/styles.css'])
  })

  test('supports URL-encoded payloads and leaves assets without maps unchanged', () => {
    const map = encodeURIComponent(JSON.stringify({ version: 3, sources: [`${ROOT}/src/App.tsx`], mappings: '' }))
    const js = `//# sourceMappingURL=data:application/json,${map}`
    const result = sanitizeInlineSourceMaps(js, ROOT)
    expect(result).not.toContain(ROOT)
    const plain = 'var noMap = true;'
    expect(sanitizeInlineSourceMaps(plain, ROOT)).toBe(plain)
  })

  test('leaves malformed payloads untouched instead of corrupting the asset', () => {
    const js = '//# sourceMappingURL=data:application/json;base64,bm90anNvbg=='
    expect(sanitizeInlineSourceMaps(js, ROOT)).toBe(js)
  })
})

describe('SourceMapSanitizerPlugin', () => {
  function runWith(assets: Record<string, string>) {
    const harness = createCompilation(assets)
    const plugin = new SourceMapSanitizerPlugin(ROOT)
    // The fake compiler mirrors the rspack/webpack tap surface used by the plugin.
    plugin.apply(createCompiler(harness.compilation) as never)
    harness.run()
    return harness
  }

  test('sanitizes standalone maps before the compression stage would see them', () => {
    const mapText = JSON.stringify({ version: 3, sources: [`${ROOT}/src/App.tsx`], mappings: 'AAAA' })
    const harness = runWith({ 'main.js.map': mapText })
    const rewritten = JSON.parse(harness.readAsset('main.js.map') ?? '{}') as { sources: string[] }
    expect(rewritten.sources).toEqual(['webpack:///src/App.tsx'])
    expect(harness.readAsset('main.js.map')).not.toContain(ROOT)
  })

  test('drops standalone maps that are not valid JSON together with compressed copies', () => {
    const harness = runWith({
      'public/broken.js.map': 'this is not json {{{',
      'public/broken.js.map.gz': 'gzip-bytes',
    })
    expect(harness.hasAsset('public/broken.js.map')).toBe(false)
    expect(harness.hasAsset('public/broken.js.map.gz')).toBe(false)
  })

  test('drops standalone maps at or above the 32 MiB limit', () => {
    const oversized = JSON.stringify({
      version: 3,
      sources: ['x'],
      // Pad sourcesContent so the asset reaches the size limit.
      sourcesContent: ['x'.repeat(MAX_STANDALONE_MAP_BYTES)],
      mappings: '',
    })
    expect(Buffer.byteLength(oversized, 'utf8')).toBeGreaterThanOrEqual(MAX_STANDALONE_MAP_BYTES)
    const harness = runWith({ 'huge.js.map': oversized })
    expect(harness.hasAsset('huge.js.map')).toBe(false)
    expect(harness.hasAsset('huge.js.map.br')).toBe(false)
  })

  test('rewrites inlined maps inside JS and CSS assets', () => {
    const map = Buffer.from(
      JSON.stringify({ version: 3, sources: [`${ROOT}/src/App.tsx`], mappings: '' }),
      'utf8'
    ).toString('base64')
    const harness = runWith({
      'main.js': `var a=1;\n//# sourceMappingURL=data:application/json;base64,${map}`,
      'main.css': `.a{}\n/*# sourceMappingURL=data:application/json;base64,${map} */`,
      'locales/en/translation.json': JSON.stringify({ keep: ROOT }),
    })
    expect(harness.readAsset('main.js')).not.toContain(ROOT)
    expect(harness.readAsset('main.css')).not.toContain(ROOT)
    // Non JS/CSS assets are not parsed as source maps and pass through untouched.
    expect(harness.readAsset('locales/en/translation.json')).toContain(ROOT)
  })

  test('keeps valid maps below the size limit even when they need no rewrite', () => {
    const clean = JSON.stringify({
      version: 3,
      sources: ['webpack:///src/App.tsx'],
      sourceRoot: '',
      mappings: 'AAAA',
    })
    const harness = runWith({ 'clean.js.map': clean })
    expect(harness.readAsset('clean.js.map')).toBe(clean)
  })
})
