/**
 * dsh-arxiv-search — arXiv search tool plugin for the DeepSeek Harness.
 *
 * Host-only plugin: registers one model-facing tool `arxiv_search` that
 * queries the public arXiv API (export.arxiv.org/api/query) and returns
 * structured paper metadata. No API key, no Python dependency, no client
 * bundle. Pure ESM, plain JavaScript (no build step).
 */
import { XMLParser } from 'fast-xml-parser'
import { defineTool } from '@deepseek-ai/dsh-tools'

/** Cordis plugin name (Loader entry identity). */
export const name = 'dsh-arxiv-search'

/** Services required before load: the tool registry. */
export const inject = ['tools']

const SORT_KEYS = ['relevance', 'submittedDate', 'updatedDate']
const XML_PARSER = new XMLParser({
  ignoreAttributes: false,
  removeNSPrefix: true,
  trimValues: true,
})

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

/** Normalize a possibly-single XML node to an array. */
function toArray(node) {
  if (node == null) return []
  return Array.isArray(node) ? node : [node]
}

/**
 * Parse an arXiv Atom feed body into a flat paper list.
 * @param {string} xml - raw Atom XML from the arXiv API.
 * @returns {Array<object>} structured paper objects.
 */
export function parseAtom(xml) {
  const doc = XML_PARSER.parse(xml)
  const feed = doc?.feed
  if (!feed) return []

  const papers = []
  for (const entry of toArray(feed.entry)) {
    const id = typeof entry.id === 'string' ? entry.id : ''
    const arxivId = (id.split('/').pop() || '').replace(/v\d+$/, '')
    const links = toArray(entry.link)
    const pdf = links.find((l) => l['@_rel'] === 'related' && l['@_type'] === 'application/pdf')
    const categories = toArray(entry.category)
      .map((c) => c['@_term'])
      .filter(Boolean)
    papers.push({
      arxivId,
      title: typeof entry.title === 'string' ? entry.title : '',
      summary: typeof entry.summary === 'string' ? entry.summary : '',
      published: typeof entry.published === 'string' ? entry.published : '',
      updated: typeof entry.updated === 'string' ? entry.updated : '',
      authors: toArray(entry.author)
        .map((a) => (a && typeof a.name === 'string' ? a.name : ''))
        .filter(Boolean),
      categories,
      primaryCategory: entry.primary_category?.['@_term'] ?? '',
      url: arxivId ? `https://arxiv.org/abs/${arxivId}` : id,
      pdfUrl: pdf?.['@_href'] ?? '',
    })
  }
  return papers
}

/**
 * Search arXiv and return structured results.
 * @param {object} options
 * @param {string} options.query - search query string.
 * @param {number} [options.maxPapers=10] - max results (capped at 200).
 * @param {string} [options.sortBy='relevance'] - relevance | submittedDate | updatedDate.
 * @param {AbortSignal} [options.signal] - cancellation signal.
 * @param {number} [options.timeoutMs=30000] - per-attempt timeout.
 * @returns {Promise<{query: string, sortBy: string, totalResults: number, papers: Array<object>}>}
 */
export async function searchArxiv({ query, maxPapers = 10, sortBy = 'relevance', signal, timeoutMs = 30000 }) {
  if (!query || typeof query !== 'string') throw new Error('query is required')
  const capped = Math.min(Math.max(1, Math.floor(maxPapers)), 200)
  const sortKey = SORT_KEYS.includes(sortBy) ? sortBy : 'relevance'

  const params = new URLSearchParams({
    search_query: `all:"${query}"`,
    start: '0',
    max_results: String(capped),
    sortBy: sortKey,
    sortOrder: 'descending',
  })
  const url = `https://export.arxiv.org/api/query?${params}`

  let lastError = null
  for (let attempt = 0; attempt < 3; attempt++) {
    const controller = new AbortController()
    const onAbort = () => controller.abort()
    if (signal) {
      if (signal.aborted) controller.abort()
      else signal.addEventListener('abort', onAbort, { once: true })
    }
    const timer = setTimeout(() => controller.abort(), timeoutMs)
    try {
      const res = await fetch(url, {
        headers: { 'User-Agent': 'dsh-arxiv-search/0.1' },
        signal: controller.signal,
      })
      if (!res.ok) {
        if (res.status >= 500 && attempt < 2) {
          lastError = new Error(`arXiv HTTP ${res.status}`)
          await sleep(1200 * (attempt + 1))
          continue
        }
        throw new Error(`arXiv request failed: HTTP ${res.status}`)
      }
      const xml = await res.text()
      const papers = parseAtom(xml)
      return { query, sortBy: sortKey, totalResults: papers.length, papers }
    } catch (error) {
      if (error?.name === 'AbortError') throw new Error('arXiv request timed out or was cancelled')
      if (attempt < 2) {
        lastError = error
        await sleep(1200 * (attempt + 1))
        continue
      }
      throw error
    } finally {
      clearTimeout(timer)
      if (signal) signal.removeEventListener('abort', onAbort)
    }
  }
  throw lastError ?? new Error('arXiv request failed')
}

/** Render structured results as readable text (mirrors the skill's output format). */
export function formatResults(value) {
  const { query, sortBy, totalResults, papers } = value
  const header = `arXiv search "${query}" (sorted by ${sortBy}): ${totalResults} result(s)`
  if (papers.length === 0) return `${header}\nNo papers found on arXiv.`
  const blocks = papers.map((p, i) => {
    const lines = [
      `[${i + 1}] Title: ${p.title}`,
      `Authors: ${p.authors.join(', ') || 'n/a'}`,
      `Published: ${p.published} | Categories: ${p.categories.join(', ') || p.primaryCategory || 'n/a'}`,
      `Summary: ${p.summary}`,
      `URL: ${p.url}`,
    ]
    if (p.pdfUrl) lines.push(`PDF: ${p.pdfUrl}`)
    return lines.join('\n')
  })
  return `${header}\n\n${blocks.join('\n\n')}`
}

/** Register the `arxiv_search` tool. */
export function apply(ctx) {
  ctx.tools.register(
    defineTool({
      name: 'arxiv_search',
      description:
        'Search the arXiv preprint repository for research papers in physics, mathematics, computer science, quantitative biology, quantitative finance, statistics, and related fields. Returns structured metadata (title, authors, abstract, dates, categories, PDF link) for each paper. Use for literature surveys, checking the latest preprints, or building reading lists.',
      parameters: {
        query: {
          type: 'string',
          required: true,
          description: 'Search query, e.g. "uplift modeling" or "neural networks protein structure"',
        },
        maxPapers: {
          type: 'number',
          description: 'Maximum number of papers to retrieve (default 10, capped at 200)',
        },
        sortBy: {
          type: 'string',
          description: 'Sort order: relevance, submittedDate, or updatedDate (default relevance)',
        },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            query: { type: 'string' },
            sortBy: { type: 'string' },
            totalResults: { type: 'number' },
            papers: {
              type: 'array',
              items: {
                type: 'object',
                additionalProperties: false,
                properties: {
                  arxivId: { type: 'string' },
                  title: { type: 'string' },
                  summary: { type: 'string' },
                  published: { type: 'string' },
                  updated: { type: 'string' },
                  authors: { type: 'array', items: { type: 'string' } },
                  categories: { type: 'array', items: { type: 'string' } },
                  primaryCategory: { type: 'string' },
                  url: { type: 'string' },
                  pdfUrl: { type: 'string' },
                },
              },
            },
          },
        },
        render: (_args, value) => [{ type: 'text', text: formatResults(value) }],
      },
      async execute(args, exec) {
        return searchArxiv({
          query: args.query,
          maxPapers: args.maxPapers ?? 10,
          sortBy: args.sortBy ?? 'relevance',
          signal: exec.signal,
        })
      },
    }),
  )
}
