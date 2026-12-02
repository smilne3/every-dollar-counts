// One read's answer as PostgREST sends it, handed on the ways postgrest-js hands it on, for a route
// test's stand-in (#273). The reply is the rows, an error, or null data and no error for an empty
// body: a 200 or a 404 with nothing in it (processResponse in @supabase/postgrest-js).
// - Awaited as is, the reply.
// - Through .maybeSingle(), the one row, or null data for no row. An empty body gives null data and
//   no error too, which is why a read through it took a read that never answered for no household
//   (#222, #273). Two rows or more are PostgREST's 406, PGRST116.
// No .single(): it makes no row an error (PGRST116), which put an account with no household on an
// error (#172), so a read sent through it fails here.
//
// maybeSingle is kept, and derived from the rows, so a route that went back to it fails its test on
// what it answers, not on a missing method.
type Row = Record<string, unknown>
export type RowsReply = { data: Row[] | null; error: { code?: string; message: string } | null }

const tooMany = (n: number) => ({
  code: 'PGRST116',
  details: `Results contain ${n} rows, application/vnd.pgrst.object+json requires 1 row`,
  hint: null,
  message: 'JSON object requested, multiple (or no) rows returned',
})

export function rowsRead(reply: RowsReply) {
  return {
    then: (resolve: (v: RowsReply) => unknown, reject?: (e: unknown) => unknown) => Promise.resolve(reply).then(resolve, reject),
    maybeSingle: async () => {
      if (reply.error || reply.data === null) return { data: null, error: reply.error }
      if (reply.data.length > 1) return { data: null, error: tooMany(reply.data.length) }
      return { data: reply.data[0] ?? null, error: null }
    },
  }
}
