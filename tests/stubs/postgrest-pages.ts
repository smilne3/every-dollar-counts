// A stand-in for one PostgREST table read that behaves like the real server where paging is
// concerned, so a test fails if a page stops reading through lib/read-all.ts (#69):
// - rows come back sorted by the .order() columns asked for, and only those: rows tied on them
//   come back in an arbitrary order (here, ids descending), as Postgres may return them;
// - each response is capped at `serverCap` rows, whatever was asked for (PostgREST's max-rows);
// - `.limit()` and the keyset `.or()` that readAllRows sends are honoured;
// - a read with no limit still gets only the first `serverCap` rows, as an unbounded read does.
//
// Only the filters the paged reads use are modelled; anything else is accepted and ignored, which
// is why the fixtures in page tests carry only rows the page's own filters would keep.

type Row = { id: string; date: string } & Record<string, unknown>
type Result = { data: Row[] | null; error: { message: string; code?: string } | null }

export type PagedTable = {
  // Every request's [after-cursor, limit], so a test can see how the read was paged.
  requests: { after: string | null; limit: number | null }[]
  // A chainable query over the rows. Call it once per `supabase.from(table)`.
  query: () => Record<string, unknown>
}

const KEYSET = /^date\.gt\.([^,]+),and\(date\.eq\.([^,]+),id\.gt\.([^)]+)\)$/

export function pagedTable(
  rows: Row[],
  opts: { serverCap?: number; failOnRequest?: number; failCode?: string; emptyBodyOnRequest?: number } = {}
): PagedTable {
  const cap = opts.serverCap ?? 1000
  const requests: PagedTable['requests'] = []

  const query = () => {
    let after: { date: string; id: string } | null = null
    let limit: number | null = null
    const orders: string[] = []
    const chain: Record<string, unknown> = {}
    for (const m of ['select', 'eq', 'gte', 'lt', 'lte', 'not']) chain[m] = () => chain
    chain.order = (col: string) => {
      orders.push(col)
      return chain
    }
    chain.limit = (n: number) => {
      limit = n
      return chain
    }
    chain.or = (filter: string) => {
      const m = filter.match(KEYSET)
      if (!m || m[1] !== m[2]) throw new Error(`unexpected .or() filter: ${filter}`)
      after = { date: m[1], id: m[3] }
      return chain
    }
    chain.then = (resolve: (r: Result) => unknown) => {
      requests.push({ after: after ? `${after.date}/${after.id}` : null, limit })
      const n = requests.length
      if (opts.failOnRequest === n) {
        const error = opts.failCode ? { message: 'boom', code: opts.failCode } : { message: 'boom' }
        return Promise.resolve({ data: null, error }).then(resolve)
      }
      if (opts.emptyBodyOnRequest === n) {
        return Promise.resolve({ data: null, error: null }).then(resolve)
      }
      const sorted = [...rows].sort((x, y) => {
        for (const col of orders) {
          const [p, q] = [String(x[col]), String(y[col])]
          if (p !== q) return p < q ? -1 : 1
        }
        return x.id < y.id ? 1 : -1
      })
      const a = after
      const rest = a
        ? sorted.filter((r) => r.date > a.date || (r.date === a.date && r.id > a.id))
        : sorted
      return Promise.resolve({ data: rest.slice(0, Math.min(limit ?? cap, cap)), error: null }).then(
        resolve
      )
    }
    return chain
  }

  return { requests, query }
}

// `n` transactions dated from `start`, a few per day, so dates tie and the id tiebreak matters.
export function txnRows(n: number, start = '2026-05-01', extra: Record<string, unknown> = {}): Row[] {
  const base = Date.parse(`${start}T00:00:00Z`)
  return Array.from({ length: n }, (_, i) => ({
    id: `t${String(i).padStart(5, '0')}`,
    date: new Date(base + Math.floor(i / 6) * 86_400_000).toISOString().slice(0, 10),
    ...extra,
  }))
}

// The same stand-in for a table with no `date`, read by lib/read-all.ts's readAllById, which pages
// on `id` alone: `.order('id')`, then `.gt('id', last)` from the second page on. Rows come back in
// id order only when ordered by id; otherwise in an arbitrary (reversed) order, as Postgres may.
export type IdPagedTable = {
  requests: { after: string | null; limit: number | null; ordered: boolean }[]
  // Every `.select()` argument, one per request, so a test can pin the columns read.
  selects: string[]
  query: () => Record<string, unknown>
}

export function idPagedTable<R extends { id: string }>(
  rows: R[],
  opts: { serverCap?: number; failOnRequest?: number; emptyBodyOnRequest?: number } = {}
): IdPagedTable {
  const cap = opts.serverCap ?? 1000
  const requests: IdPagedTable['requests'] = []
  const selects: string[] = []

  const query = () => {
    let after: string | null = null
    let limit: number | null = null
    let ordered = false
    const chain: Record<string, unknown> = {}
    chain.select = (cols: string) => {
      selects.push(cols)
      return chain
    }
    chain.eq = () => chain
    chain.order = (col: string) => {
      if (col !== 'id') throw new Error(`unexpected .order(): ${col}`)
      ordered = true
      return chain
    }
    chain.gt = (col: string, value: string) => {
      if (col !== 'id') throw new Error(`unexpected .gt(): ${col}`)
      after = value
      return chain
    }
    chain.limit = (n: number) => {
      limit = n
      return chain
    }
    chain.then = (resolve: (r: unknown) => unknown) => {
      requests.push({ after, limit, ordered })
      const n = requests.length
      if (opts.failOnRequest === n) {
        return Promise.resolve({ data: null, error: { message: 'boom', code: 'XX000' } }).then(resolve)
      }
      if (opts.emptyBodyOnRequest === n) {
        return Promise.resolve({ data: null, error: null }).then(resolve)
      }
      const sorted = ordered ? [...rows].sort((x, y) => (x.id < y.id ? -1 : 1)) : [...rows].reverse()
      const a = after
      const rest = a === null ? sorted : sorted.filter((r) => r.id > a)
      return Promise.resolve({ data: rest.slice(0, Math.min(limit ?? cap, cap)), error: null }).then(resolve)
    }
    return chain
  }

  return { requests, selects, query }
}

// A stand-in for one PostgREST table read that applies everything the read sends, as the server
// does, for a page whose own filters a test pins (#281). pagedTable models paging and ignores
// filters; this one also fails a test when a read drops a filter or a bound, or gains one:
// - .eq(), .gte() and .lt() keep the rows whose column compares so (dates compare as text);
// - .or() is readAllRows's keyset cursor, or a search (`a.ilike.%term%,b.ilike.%term%`, which keeps
//   a row if any of the columns holds the term in any case). Every .or() applies, as PostgREST ANDs
//   repeated `or` params, so a search and a cursor narrow together;
// - .order() sorts by each column asked for, descending only with `{ ascending: false }`; rows tied
//   on all of them come back ids descending, an order Postgres may pick;
// - .range(a, b) and .limit(n) bound the response, and each response is capped at `serverCap`;
// - `{ count: 'exact' }` in .select() answers `count`, every row the filters match, before bounds.
// Any other method is missing, so a read that sends one fails instead of having it ignored.
export function filteringTable(rows: Row[], opts: { serverCap?: number } = {}) {
  const cap = opts.serverCap ?? 1000

  const orFilter = (filter: string): ((r: Row) => boolean) => {
    const keyset = filter.match(KEYSET)
    if (keyset && keyset[1] === keyset[2]) {
      const [, date, , id] = keyset
      return (r) => r.date > date || (r.date === date && r.id > id)
    }
    const terms = filter.split(',').map((part) => part.match(/^([a-z_]+)\.ilike\.%([^%]*)%$/))
    if (!terms.every(Boolean)) throw new Error(`unexpected .or() filter: ${filter}`)
    return (r) =>
      terms.some((m) => String(r[m![1]] ?? '').toLowerCase().includes(m![2].toLowerCase()))
  }

  const query = () => {
    const filters: ((r: Row) => boolean)[] = []
    const orders: { col: string; ascending: boolean }[] = []
    let counted = false
    let range: [number, number] | null = null
    let limit: number | null = null
    const chain: Record<string, unknown> = {}
    chain.select = (_cols: string, options?: { count?: string }) => {
      counted = options?.count === 'exact'
      return chain
    }
    chain.eq = (col: string, value: unknown) => {
      filters.push((r) => r[col] === value)
      return chain
    }
    chain.gte = (col: string, value: string) => {
      filters.push((r) => String(r[col]) >= value)
      return chain
    }
    chain.lt = (col: string, value: string) => {
      filters.push((r) => String(r[col]) < value)
      return chain
    }
    chain.or = (filter: string) => {
      filters.push(orFilter(filter))
      return chain
    }
    chain.order = (col: string, options?: { ascending?: boolean }) => {
      orders.push({ col, ascending: options?.ascending ?? true })
      return chain
    }
    chain.range = (from: number, to: number) => {
      range = [from, to]
      return chain
    }
    chain.limit = (n: number) => {
      limit = n
      return chain
    }
    chain.then = (resolve: (r: unknown) => unknown) => {
      const matched = rows.filter((r) => filters.every((f) => f(r)))
      const sorted = [...matched].sort((x, y) => {
        for (const { col, ascending } of orders) {
          const [p, q] = [String(x[col]), String(y[col])]
          if (p !== q) return (p < q ? -1 : 1) * (ascending ? 1 : -1)
        }
        return x.id < y.id ? 1 : -1
      })
      const start = range ? range[0] : 0
      let end = range ? range[1] + 1 : sorted.length
      if (limit !== null) end = Math.min(end, start + limit)
      end = Math.min(end, start + cap)
      const count = counted ? matched.length : null
      return Promise.resolve({ data: sorted.slice(start, end), count, error: null }).then(resolve)
    }
    return chain
  }

  return { query }
}

// `n` category_rules rows with sortable ids, all in one household.
export function ruleRows(n: number) {
  return Array.from({ length: n }, (_, i) => ({
    id: `r${String(i).padStart(5, '0')}`,
    household_id: 'hh-1',
    merchant_key: `merchant ${i}`,
    merchant_label: `Merchant ${i}`,
    category_id: 'c-grocery',
    origin: 'seeded' as const,
  }))
}
