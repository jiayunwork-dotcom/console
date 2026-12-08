/* Copyright Contributors to the Open Cluster Management project */
import * as path from 'path'
import type { Compiler, Compilation, sources } from '@rspack/core'

/**
 * A standalone source map (an `.map` asset emitted on its own, including files copied
 * verbatim from `public/`) is only published when it parses as JSON and stays below this
 * size. Anything else is dropped before the compression plugins run, so neither the map
 * nor a `.gz` / `.br` copy of it reaches the output directory.
 */
export const MAX_STANDALONE_MAP_BYTES = 32 * 1024 * 1024 // 32 MiB

const MAP_ASSET_PATTERN = /\.map$/i
const COMPRESSIBLE_ASSET_PATTERN = /\.(?:js|css)$/i

const SOURCE_ROOT_PATTERN = /("sourceRoot"\s*:\s*)"(?:[^"\\]|\\.)*"/
// Inlined maps appear as `//# sourceMappingURL=data:...` (JS) or
// `/*# sourceMappingURL=data:... */` (CSS). Rspack emits base64; URL-encoded payloads are
// accepted as well.
const INLINE_MAP_PATTERN = /(?:\/\/|\/\*)[#@]\s*sourceMappingURL=data:application\/json(?:;[^,;]+)?,([^\s"'*\\)]*)/g

interface ProcessAssetsStage {
  name: string
  stage: number
}

interface JsonSpan {
  prefix: string
  body: string
  suffix: string
}

/**
 * Locates the `"sources"` array of a JSON document with a string-aware scan, so brackets
 * or the key itself appearing inside string literals (or escaped quotes) cannot confuse
 * the boundaries. The returned spans let callers replace only the array contents while
 * preserving every other byte of the document.
 */
function findSourcesArray(mapText: string): JsonSpan | undefined {
  const key = '"sources"'
  let index = 0
  let inString = false
  while (index < mapText.length) {
    const char = mapText[index]
    if (inString) {
      if (char === '\\') {
        index += 2
        continue
      }
      if (char === '"') {
        inString = false
      }
      index += 1
      continue
    }
    if (char === '"') {
      if (mapText.startsWith(key, index)) {
        break
      }
      inString = true
    }
    index += 1
  }
  if (!mapText.startsWith(key, index)) {
    return undefined
  }
  let cursor = index + key.length
  while (/\s/.test(mapText[cursor] ?? '')) {
    cursor += 1
  }
  if (mapText[cursor] !== ':') {
    return undefined
  }
  cursor += 1
  while (/\s/.test(mapText[cursor] ?? '')) {
    cursor += 1
  }
  if (mapText[cursor] !== '[') {
    return undefined
  }
  const openIndex = cursor
  cursor += 1
  inString = false
  while (cursor < mapText.length) {
    const char = mapText[cursor]
    if (inString) {
      if (char === '\\') {
        cursor += 2
        continue
      }
      if (char === '"') {
        inString = false
      }
    } else if (char === '"') {
      inString = true
    } else if (char === ']') {
      return {
        prefix: mapText.slice(0, openIndex + 1),
        body: mapText.slice(openIndex + 1, cursor),
        suffix: mapText.slice(cursor),
      }
    }
    cursor += 1
  }
  return undefined
}

/**
 * Rewrites one source map `sources` entry into a stable, location-independent identifier.
 *
 * - Absolute paths inside `root` (the frontend checkout directory) become root-relative
 *   paths prefixed with `webpack:///`, e.g. `/home/user/work/frontend/src/App.tsx` ->
 *   `webpack:///src/App.tsx`. The identifier is identical no matter where the checkout
 *   lives, while two different files that share a basename stay distinguishable because
 *   their full relative paths differ.
 * - Absolute paths outside `root` (build-machine files that are not part of the checkout)
 *   become `webpack:///_external/<path>` so neither the checkout directory nor any of its
 *   parent directories is disclosed.
 * - Already-relative paths and non-path URIs (data: URLs, existing webpack:// or file://
 *   URIs that do not embed an absolute path) are returned unchanged.
 */
export function sanitizeSourcePath(resourcePath: string, root: string): string {
  if (!resourcePath) {
    return resourcePath
  }
  // Leave non-path URIs (data:, webpack://, http(s)://, ...) alone. A file:// URI still
  // carries an absolute path, so it is normalized below instead. A single-letter scheme
  // (C:/...) is a Windows drive, not a URI.
  const schemeMatch = resourcePath.match(/^([a-zA-Z][a-zA-Z0-9+.-]*):/)
  if (schemeMatch && schemeMatch[1].length > 1 && !/^file:\/\//.test(resourcePath)) {
    return resourcePath
  }

  const normalized = normalizeAbsolutePath(resourcePath)
  if (normalized === undefined) {
    return resourcePath
  }

  const relativePath = relativeWithinRoot(normalized, root)
  if (relativePath !== undefined) {
    return `webpack:///${relativePath}`
  }

  // The file lives outside the checkout: strip every leading slash so no absolute
  // directory of the build machine (the checkout's parents included) is exposed.
  const externalPath = normalized.replace(/^\/+/, '')
  return `webpack:///_external/${externalPath}`
}

/**
 * Normalizes a value to an absolute, forward-slash path when it denotes one. Returns
 * `undefined` for relative paths, which are already location-independent.
 */
function normalizeAbsolutePath(resourcePath: string): string | undefined {
  let candidate = resourcePath
  if (candidate.startsWith('file://')) {
    candidate = candidate.slice('file://'.length)
  }
  // Windows-style absolute paths (C:\..., C:/...) are converted to POSIX form.
  candidate = candidate.replaceAll('\\', '/')
  if (/^[a-zA-Z]:\//.test(candidate)) {
    candidate = `/${candidate}`
  }
  if (!candidate.startsWith('/')) {
    return undefined
  }
  // Collapse any `//` left over (e.g. from a file:// URI) and resolve `.`/`..`
  // segments so the same file always maps to one identifier.
  candidate = candidate.replace(/\/{2,}/g, '/')
  return path.posix.normalize(candidate)
}

function relativeWithinRoot(absolutePath: string, root: string): string | undefined {
  const normalizedRoot = normalizeAbsolutePath(root) ?? root.replaceAll('\\', '/')
  const rootPrefix = normalizedRoot.replace(/\/+$/, '') + '/'
  if (absolutePath === rootPrefix.slice(0, -1)) {
    return ''
  }
  if (absolutePath.startsWith(rootPrefix)) {
    return absolutePath.slice(rootPrefix.length)
  }
  return undefined
}

function jsonStringLiteral(value: string): string {
  return JSON.stringify(value)
}

function isAbsolutePathLike(value: string): boolean {
  const normalized = value.replaceAll('\\', '/')
  return normalized.startsWith('/') || /^[a-zA-Z]:\//.test(normalized) || normalized.startsWith('file://')
}

/**
 * Rewrites a source map's JSON text without re-serializing it: only the `sources` array
 * (and an absolute `sourceRoot`) is replaced, so key order, whitespace and the exact bytes
 * of every other field — including `sourcesContent` and `mappings` — are preserved.
 */
export function sanitizeSourceMapText(mapText: string, root: string): string {
  let result = mapText
  const span = findSourcesArray(mapText)
  if (span) {
    const sources = JSON.parse(`[${span.body}]`) as unknown[]
    const rewrittenBody = sources
      .map((entry) => (typeof entry === 'string' ? sanitizeSourcePath(entry, root) : entry))
      .map((entry) => JSON.stringify(entry))
      .join(',')
    result = `${span.prefix}${rewrittenBody}${span.suffix}`
  }

  result = result.replace(SOURCE_ROOT_PATTERN, (match, prefix: string) => {
    const current = JSON.parse(match.slice(prefix.length)) as string
    if (!isAbsolutePathLike(current)) {
      return match
    }
    return `${prefix}${jsonStringLiteral(sanitizeSourcePath(current, root))}`
  })

  return result
}

function decodeDataUrlPayload(mediaParams: string, payload: string): string {
  return /;base64/i.test(mediaParams) ? Buffer.from(payload, 'base64').toString('utf8') : decodeURIComponent(payload)
}

function encodeDataUrlPayload(mediaParams: string, mapText: string): string {
  return /;base64/i.test(mediaParams) ? Buffer.from(mapText, 'utf8').toString('base64') : encodeURIComponent(mapText)
}

/**
 * Rewrites source maps inlined as `sourceMappingURL=data:application/json;...` comments
 * inside generated JS (`//`) or CSS (`/* *\/`) text. Asset bytes outside the comment are
 * untouched.
 */
export function sanitizeInlineSourceMaps(assetText: string, root: string): string {
  const pattern = new RegExp(INLINE_MAP_PATTERN.source, 'g')
  return assetText.replace(pattern, (match, payload: string) => {
    try {
      // The media parameters sit between the fixed MIME prefix and the payload comma.
      const headerEnd = match.indexOf(',')
      const mediaParams = match.slice(0, headerEnd)
      const mapText = decodeDataUrlPayload(mediaParams, payload)
      const parsed = JSON.parse(mapText) as { sources?: unknown }
      if (!parsed || !Array.isArray(parsed.sources)) {
        return match
      }
      const sanitized = sanitizeSourceMapText(mapText, root)
      return match.replace(payload, encodeDataUrlPayload(mediaParams, sanitized))
    } catch {
      // A malformed inlined payload is not a valid source map; leave the asset unchanged
      // rather than risk corrupting generated code.
      return match
    }
  })
}

/**
 * Rspack/webpack plugin that keeps production source maps debuggable while removing every
 * absolute path of the build machine from them:
 *
 * 1. Standalone `.map` assets that are not valid JSON or are >= 32 MiB are deleted together
 *    with any pre-existing `.map.gz` / `.map.br` assets, before compression runs.
 * 2. Every remaining standalone `.map` gets its `sources`/`sourceRoot` rewritten to stable
 *    root-relative identifiers.
 * 3. Inlined base64 source maps inside `.js`/`.css` assets are rewritten the same way.
 *
 * It runs at PROCESS_ASSETS_STAGE_PRE_PROCESS, ahead of compression-webpack-plugin, so the
 * plain `.map`, its `.gz` and its `.br` always contain the exact same rewritten bytes.
 */
export class SourceMapSanitizerPlugin {
  private readonly root: string

  constructor(root: string) {
    this.root = root
  }

  apply(compiler: Compiler): void {
    const { Compilation, sources: sourceConstructors } = compiler.webpack
    const stage: ProcessAssetsStage = {
      name: 'SourceMapSanitizerPlugin',
      stage: Compilation.PROCESS_ASSETS_STAGE_PRE_PROCESS,
    }

    compiler.hooks.thisCompilation.tap('SourceMapSanitizerPlugin', (compilation: Compilation) => {
      compilation.hooks.processAssets.tap(stage, (assets) => {
        for (const assetName of Object.keys(assets)) {
          if (MAP_ASSET_PATTERN.test(assetName)) {
            this.processStandaloneMap(compilation, assetName, sourceConstructors)
          } else if (COMPRESSIBLE_ASSET_PATTERN.test(assetName)) {
            this.processInlineMaps(compilation, assetName, sourceConstructors)
          }
        }
      })
    })
  }

  private processStandaloneMap(compilation: Compilation, assetName: string, sourceConstructors: typeof sources): void {
    const asset = compilation.getAsset(assetName)
    if (!asset) {
      return
    }
    const originalSize = asset.source.size()
    if (originalSize >= MAX_STANDALONE_MAP_BYTES) {
      this.dropMapAndCompressedCopies(compilation, assetName)
      return
    }

    let mapText: string
    try {
      mapText = asset.source.source().toString('utf8')
      const parsed = JSON.parse(mapText) as unknown
      if (typeof parsed !== 'object' || parsed === null) {
        throw new Error('source map is not a JSON object')
      }
    } catch {
      this.dropMapAndCompressedCopies(compilation, assetName)
      return
    }

    const sanitized = sanitizeSourceMapText(mapText, this.root)
    if (sanitized !== mapText) {
      compilation.updateAsset(assetName, new sourceConstructors.RawSource(sanitized))
    }
  }

  private processInlineMaps(compilation: Compilation, assetName: string, sourceConstructors: typeof sources): void {
    const asset = compilation.getAsset(assetName)
    if (!asset) {
      return
    }
    const original = asset.source.source().toString('utf8')
    const sanitized = sanitizeInlineSourceMaps(original, this.root)
    if (sanitized !== original) {
      compilation.updateAsset(assetName, new sourceConstructors.RawSource(sanitized))
    }
  }

  private dropMapAndCompressedCopies(compilation: Compilation, assetName: string): void {
    // The plugin runs before the compression stage, so the map is removed before any
    // `.gz` / `.br` variant can be produced. The siblings are handled defensively as well.
    for (const candidate of [assetName, `${assetName}.gz`, `${assetName}.br`]) {
      if (compilation.getAsset(candidate)) {
        compilation.deleteAsset(candidate)
      }
    }
  }
}

export default SourceMapSanitizerPlugin
