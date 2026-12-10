import { describe, it, expect, vi, beforeEach } from 'vitest'

// #279. When the bank posts a pending transaction, Plaid removes the pending one and sends the posted
// one with a new transaction_id, naming the pending one in `pending_transaction_id`. The person may
// have marked the pending row while it waited. These tests run syncAndStore against an in-memory
// transactions table that applies every filter the code sends, the way PostgREST would: a stand-in
// that answered the same whatever the filters were would let a dropped guard pass (#99).
const { supabaseAdmin } = vi.hoisted(() => ({ supabaseAdmin: { from: vi.fn() } }))
vi.mock('@/lib/supabase/admin', () => ({ supabaseAdmin }))

const { syncItem } = vi.hoisted(() => ({ syncItem: vi.fn() }))
vi.mock('@/lib/sync', () => ({ syncItem }))

const { assertEnvMatchesDatabase } = vi.hoisted(() => ({ assertEnvMatchesDatabase: vi.fn() }))
vi.mock('@/lib/app-env', () => ({ assertEnvMatchesDatabase }))

vi.mock('@/lib/plaid', () => ({ plaidEnv: 'sandbox', plaidClient: {} }))

import { syncAndStore } from '@/lib/ingest'

type Row = {
  household_id: string
  account_id: string
  plaid_transaction_id: string
  amount: number
  date: string
  name: string
  merchant_name: string | null
  pfc_primary: string | null
  pfc_detailed: string | null
  pfc_confidence: string | null
  removed: boolean
  user_category: string | null
  reimbursable_amount: number | null
  reimbursable_note: string | null
}
type Col = keyof Row
type Result = { data?: unknown; error: { message: string } | null }

type Db = {
  rows: Row[]
  // The id list of each read that asks for rows by plaid_transaction_id.
  reads: string[][]
  cursorWrites: unknown[]
  failRead: string | null
  emptyRead: boolean
  failCarry: string | null
}

// The filters a query can carry. Each one narrows the rows the query reads or writes; nothing runs
// until the query is awaited, as with postgrest-js.
interface Where extends PromiseLike<Result> {
  eq(col: Col, value: unknown): Where
  in(col: Col, values: unknown[]): Where
  is(col: Col, value: null): Where
  not(col: Col, op: 'is', value: null): Where
}

function where(onIn: (col: Col, values: unknown[]) => void, run: (match: (r: Row) => boolean) => Result): Where {
  const tests: ((r: Row) => boolean)[] = []
  const q: Where = {
    // SQL's `=`: a null never equals anything, so .eq(col, null) matches no row. That is .is's job.
    eq: (col, value) => (tests.push((r) => r[col] !== null && r[col] === value), q),
    in: (col, values) => (onIn(col, values), tests.push((r) => values.includes(r[col])), q),
    is: (col, value) => (tests.push((r) => r[col] === value), q),
    not: (col, _op, value) => (tests.push((r) => r[col] !== value), q),
    then: (ok, err) => Promise.resolve().then(() => run((r) => tests.every((t) => t(r)))).then(ok, err),
  }
  return q
}

// db/migrations/015_reimbursable_amount.sql: reimbursable_amount_within_transaction.
const breaksCheck = (r: Row) =>
  r.reimbursable_amount !== null && !(r.reimbursable_amount > 0 && r.reimbursable_amount <= Math.abs(r.amount))
const CHECK_ERROR = { message: 'new row violates check constraint "reimbursable_amount_within_transaction"' }

const EMPTY_MARKS = { user_category: null, reimbursable_amount: null, reimbursable_note: null }

function installAdmin(db: Db) {
  supabaseAdmin.from.mockImplementation((table: string) => {
    if (table === 'accounts') {
      return {
        select: () => ({
          eq: () => Promise.resolve({ data: [{ account_id: 'card-1', type: 'credit' }], error: null }),
        }),
      }
    }
    if (table === 'plaid_items') {
      return {
        update: (patch: unknown) => {
          db.cursorWrites.push(patch)
          return { eq: () => Promise.resolve({ error: null }) }
        },
      }
    }
    if (table !== 'transactions') throw new Error(`unexpected table: ${table}`)
    return {
      select: (columns: string) => {
        const names = columns.split(',').map((c) => c.trim()) as Col[]
        return where(
          (col, values) => {
            if (col === 'plaid_transaction_id') db.reads.push(values as string[])
          },
          (match) => {
            if (db.failRead) return { data: null, error: { message: db.failRead } }
            if (db.emptyRead) return { data: null, error: null }
            const data = db.rows.filter(match).map((r) => Object.fromEntries(names.map((n) => [n, r[n]])))
            return { data, error: null }
          }
        )
      },
      // ON CONFLICT (plaid_transaction_id) DO UPDATE writes exactly the keys it is given, so a column
      // the payload leaves out keeps what the row held.
      upsert: (incoming: Partial<Row>[]) => {
        const next = db.rows.map((r) => ({ ...r }))
        for (const patch of incoming) {
          const at = next.findIndex((r) => r.plaid_transaction_id === patch.plaid_transaction_id)
          if (at === -1) next.push({ ...EMPTY_MARKS, ...patch } as Row)
          else next[at] = { ...next[at], ...patch }
        }
        if (next.some(breaksCheck)) return Promise.resolve({ error: CHECK_ERROR })
        db.rows = next
        return Promise.resolve({ error: null })
      },
      update: (patch: Partial<Row>) =>
        where(
          () => {},
          (match) => {
            if (db.failCarry && !('removed' in patch)) return { error: { message: db.failCarry } }
            const next = db.rows.map((r) => (match(r) ? { ...r, ...patch } : r))
            if (next.some(breaksCheck)) return { error: CHECK_ERROR }
            db.rows = next
            return { error: null }
          }
        ),
    }
  })
}

function freshDb(rows: Row[]): Db {
  return { rows, reads: [], cursorWrites: [], failRead: null, emptyRead: false, failCarry: null }
}

// A row as storage holds it. Illustrative values throughout.
function stored(plaidId: string, over: Partial<Row> = {}): Row {
  return {
    household_id: 'hh-1',
    account_id: 'card-1',
    plaid_transaction_id: plaidId,
    amount: 48.6,
    date: '2026-09-12',
    name: 'CORNER BISTRO',
    merchant_name: 'Corner Bistro',
    pfc_primary: 'FOOD_AND_DRINK',
    pfc_detailed: 'FOOD_AND_DRINK_RESTAURANT',
    pfc_confidence: 'HIGH',
    removed: false,
    ...EMPTY_MARKS,
    ...over,
  }
}

// A transaction as Plaid sends it in `added`.
function plaidTxn(
  transactionId: string,
  pendingId: string | null,
  amount = 52.3,
  detailed = 'FOOD_AND_DRINK_RESTAURANT',
  primary = 'FOOD_AND_DRINK'
) {
  return {
    account_id: 'card-1',
    transaction_id: transactionId,
    pending_transaction_id: pendingId,
    amount,
    date: '2026-09-14',
    name: 'CORNER BISTRO',
    merchant_name: 'Corner Bistro',
    personal_finance_category: { primary, detailed, confidence_level: 'HIGH' },
  }
}

function batch(added: unknown[], removedIds: string[] = []) {
  syncItem.mockResolvedValue({
    added,
    modified: [],
    removed: removedIds.map((transaction_id) => ({ transaction_id })),
    next_cursor: 'c1',
  })
}

const ITEM = { id: 'item-1', household_id: 'hh-1', access_token: 'tok', cursor: 'c0' }
const rowOf = (db: Db, plaidId: string) => db.rows.find((r) => r.plaid_transaction_id === plaidId)
const marksOf = (db: Db, plaidId: string) => {
  const r = rowOf(db, plaidId)
  return r && { user_category: r.user_category, reimbursable_amount: r.reimbursable_amount, reimbursable_note: r.reimbursable_note }
}

beforeEach(() => {
  supabaseAdmin.from.mockReset()
  syncItem.mockReset()
  assertEnvMatchesDatabase.mockReset()
  assertEnvMatchesDatabase.mockResolvedValue(undefined)
})

describe('syncAndStore carries marks from a pending transaction to the posted one', () => {
  it('gives the posted transaction the category picked on its pending row', async () => {
    const db = freshDb([stored('pend-1', { user_category: 'Dining Out' })])
    installAdmin(db)
    batch([plaidTxn('post-1', 'pend-1')], ['pend-1'])

    await syncAndStore(ITEM)

    expect(rowOf(db, 'post-1')?.user_category).toBe('Dining Out')
    expect(rowOf(db, 'pend-1')?.removed).toBe(true)
    expect(db.cursorWrites).toEqual([{ cursor: 'c1' }])
  })

  it('carries the reimbursable amount and note', async () => {
    const db = freshDb([stored('pend-1', { reimbursable_amount: 20, reimbursable_note: 'Split with Sam' })])
    installAdmin(db)
    batch([plaidTxn('post-1', 'pend-1')], ['pend-1'])

    await syncAndStore(ITEM)

    expect(marksOf(db, 'post-1')).toEqual({ user_category: null, reimbursable_amount: 20, reimbursable_note: 'Split with Sam' })
  })

  // An authorisation can settle lower. The whole $48.60 was marked; the charge posted at $45.10. The
  // database refuses a mark above the charge (015_reimbursable_amount.sql), so an unclamped copy would
  // throw and wedge the sync.
  it('lowers the amount to the posted charge when it settled lower', async () => {
    const db = freshDb([stored('pend-1', { amount: 48.6, reimbursable_amount: 48.6, reimbursable_note: 'Team lunch' })])
    installAdmin(db)
    batch([plaidTxn('post-1', 'pend-1', 45.1)], ['pend-1'])

    await syncAndStore(ITEM)

    expect(marksOf(db, 'post-1')).toEqual({ user_category: null, reimbursable_amount: 45.1, reimbursable_note: 'Team lunch' })
  })
})

// Plaid re-sends a batch whose cursor never advanced, so a posted row can already be stored, and
// marked by the person since, when its `added` arrives again.
describe('a mark already on the posted row wins', () => {
  const pendingMarks = { user_category: 'Dining Out', reimbursable_amount: 20, reimbursable_note: 'Split with Sam' }

  it('keeps a category picked on the posted row, and still carries the reimbursable mark', async () => {
    const db = freshDb([
      stored('pend-1', { removed: true, ...pendingMarks }),
      stored('post-1', { amount: 52.3, user_category: 'Groceries' }),
    ])
    installAdmin(db)
    batch([plaidTxn('post-1', 'pend-1')], ['pend-1'])

    await syncAndStore(ITEM)

    expect(marksOf(db, 'post-1')).toEqual({ user_category: 'Groceries', reimbursable_amount: 20, reimbursable_note: 'Split with Sam' })
  })

  // No note on the posted mark, so the amount alone has to hold it.
  it('keeps a reimbursable amount set on the posted row, and still carries the category', async () => {
    const db = freshDb([
      stored('pend-1', { removed: true, ...pendingMarks }),
      stored('post-1', { amount: 52.3, reimbursable_amount: 10 }),
    ])
    installAdmin(db)
    batch([plaidTxn('post-1', 'pend-1')], ['pend-1'])

    await syncAndStore(ITEM)

    expect(marksOf(db, 'post-1')).toEqual({ user_category: 'Dining Out', reimbursable_amount: 10, reimbursable_note: null })
  })

  // The amount and its note are one mark: a note on the posted row means someone has started marking
  // it, so neither half of the pending mark is written over or beside it.
  it('keeps a note on the posted row, and does not add the pending amount beside it', async () => {
    const db = freshDb([
      stored('pend-1', { removed: true, ...pendingMarks }),
      stored('post-1', { amount: 52.3, reimbursable_note: 'Ask Sam' }),
    ])
    installAdmin(db)
    batch([plaidTxn('post-1', 'pend-1')], ['pend-1'])

    await syncAndStore(ITEM)

    expect(marksOf(db, 'post-1')).toEqual({ user_category: 'Dining Out', reimbursable_amount: null, reimbursable_note: 'Ask Sam' })
  })
})

describe('which pending rows it reads', () => {
  // Syncs run as the service role, past RLS, so the read scopes itself.
  it("never copies another household's marks", async () => {
    const db = freshDb([stored('pend-1', { household_id: 'hh-2', user_category: 'Dining Out', reimbursable_amount: 20 })])
    installAdmin(db)
    batch([plaidTxn('post-1', 'pend-1')])

    await syncAndStore(ITEM)

    expect(marksOf(db, 'post-1')).toEqual(EMPTY_MARKS)
  })

  // A first sync brings months of posted transactions, most naming a pending one. Their ids go in the
  // request URL, about 40 characters each, so one read of thousands would be too long for the API to
  // accept. That error would stop every sync, and the bank would never finish linking.
  it('reads 100 ids at a time, and carries from every batch', async () => {
    const added = Array.from({ length: 250 }, (_, i) => plaidTxn(`post-${i}`, `pend-${i}`))
    const db = freshDb([
      stored('pend-0', { user_category: 'Dining Out' }),
      stored('pend-249', { user_category: 'Coffee' }),
    ])
    installAdmin(db)
    batch(added)

    await syncAndStore(ITEM)

    expect(db.reads.map((ids) => ids.length)).toEqual([100, 100, 50])
    expect(rowOf(db, 'post-0')?.user_category).toBe('Dining Out')
    expect(rowOf(db, 'post-249')?.user_category).toBe('Coffee')
  })
})

// The categorize route refuses a pick on any card payment, and the reimbursable route refuses a mark
// on an unpicked one (#59, #31): on a card payment either one re-enters it into the totals. The
// pending row may not have looked like one, so the posted row is what decides.
describe('a posted card payment takes no marks', () => {
  it('leaves it unpicked and unmarked, and logs what it did not carry', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const db = freshDb([
      stored('pend-1', { user_category: 'Shopping', reimbursable_amount: 20, reimbursable_note: 'Split with Sam' }),
    ])
    installAdmin(db)
    batch([plaidTxn('post-1', 'pend-1', 250, 'LOAN_PAYMENTS_CREDIT_CARD_PAYMENT', 'LOAN_PAYMENTS')], ['pend-1'])

    await syncAndStore(ITEM)

    expect(marksOf(db, 'post-1')).toEqual(EMPTY_MARKS)
    expect(warn).toHaveBeenCalledWith('[plaid] marks not carried to a card payment', { pending: 'pend-1', posted: 'post-1' })
    expect(db.cursorWrites).toEqual([{ cursor: 'c1' }])
    warn.mockRestore()
  })

  it('logs nothing when the pending row had no marks to carry', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const db = freshDb([stored('pend-1')])
    installAdmin(db)
    batch([plaidTxn('post-1', 'pend-1', 250, 'LOAN_PAYMENTS_CREDIT_CARD_PAYMENT', 'LOAN_PAYMENTS')], ['pend-1'])

    await syncAndStore(ITEM)

    expect(warn).not.toHaveBeenCalled()
    warn.mockRestore()
  })
})

// Plaid sends the pending row's removal "within the same overall update" as the posted row, not
// necessarily on the same page, and syncItem drains every page first. So the pending row is found
// whichever of these it is in by the time the posted row arrives.
describe('whenever the pending row was removed', () => {
  it('finds a pending row removed in an earlier sync', async () => {
    const db = freshDb([stored('pend-1', { removed: true, user_category: 'Dining Out' })])
    installAdmin(db)
    batch([plaidTxn('post-1', 'pend-1')])

    await syncAndStore(ITEM)

    expect(rowOf(db, 'post-1')?.user_category).toBe('Dining Out')
  })

  it('finds a pending row whose removal has not arrived yet', async () => {
    const db = freshDb([stored('pend-1', { user_category: 'Dining Out' })])
    installAdmin(db)
    batch([plaidTxn('post-1', 'pend-1')])

    await syncAndStore(ITEM)

    expect(rowOf(db, 'post-1')?.user_category).toBe('Dining Out')
    expect(rowOf(db, 'pend-1')?.removed).toBe(false)
  })
})

describe('a posted transaction with nothing to carry is stored as before', () => {
  const asPlaidSendsIt = {
    household_id: 'hh-1',
    account_id: 'card-1',
    plaid_transaction_id: 'post-1',
    amount: 52.3,
    date: '2026-09-14',
    name: 'CORNER BISTRO',
    merchant_name: 'Corner Bistro',
    pfc_primary: 'FOOD_AND_DRINK',
    pfc_detailed: 'FOOD_AND_DRINK_RESTAURANT',
    pfc_confidence: 'HIGH',
    removed: false,
    user_category: null,
    reimbursable_amount: null,
    reimbursable_note: null,
  }

  it('with no pending_transaction_id, it reads nothing extra', async () => {
    const db = freshDb([stored('pend-1', { user_category: 'Dining Out', reimbursable_amount: 20 })])
    installAdmin(db)
    batch([plaidTxn('post-1', null)])

    await syncAndStore(ITEM)

    expect(rowOf(db, 'post-1')).toEqual(asPlaidSendsIt)
    expect(db.reads).toEqual([])
    expect(db.cursorWrites).toEqual([{ cursor: 'c1' }])
  })

  it('with a pending id that matches no stored row', async () => {
    const db = freshDb([stored('pend-other', { user_category: 'Dining Out', reimbursable_amount: 20 })])
    installAdmin(db)
    batch([plaidTxn('post-1', 'pend-1')], ['pend-1'])

    await syncAndStore(ITEM)

    expect(rowOf(db, 'post-1')).toEqual(asPlaidSendsIt)
    expect(db.cursorWrites).toEqual([{ cursor: 'c1' }])
  })

  it('with a pending row that has no marks', async () => {
    const db = freshDb([stored('pend-1')])
    installAdmin(db)
    batch([plaidTxn('post-1', 'pend-1')], ['pend-1'])

    await syncAndStore(ITEM)

    expect(rowOf(db, 'post-1')).toEqual(asPlaidSendsIt)
  })

  // A note is only ever read beside its amount (lib/receivable.ts reads marked rows), so a note with
  // no amount is not a mark, and does not move on its own.
  it('with a pending note but no amount', async () => {
    const db = freshDb([stored('pend-1', { reimbursable_note: 'Ask Sam' })])
    installAdmin(db)
    batch([plaidTxn('post-1', 'pend-1')], ['pend-1'])

    await syncAndStore(ITEM)

    expect(rowOf(db, 'post-1')).toEqual(asPlaidSendsIt)
  })
})

// Plaid never re-sends a change once the cursor moves past it, and the pending row is removed in the
// same batch. A carry that failed with the cursor advanced would strand the marks for good; one that
// throws first gets the whole batch again on the next sync.
describe('a failed carry stops the sync before the cursor moves', () => {
  it('when the pending rows cannot be read', async () => {
    const db = freshDb([stored('pend-1', { user_category: 'Dining Out' })])
    db.failRead = 'connection reset'
    installAdmin(db)
    batch([plaidTxn('post-1', 'pend-1')], ['pend-1'])

    await expect(syncAndStore(ITEM)).rejects.toThrow('pending-marks read failed: connection reset')
    expect(db.cursorWrites).toEqual([])
    expect(rowOf(db, 'pend-1')?.removed).toBe(false)
  })

  // postgrest-js reads an empty response body as no data and no error. Taken as "no pending rows",
  // it would store the posted row bare and remove the pending one: the bug this fixes (#222, #279).
  it('when the read answers with no data and no error', async () => {
    const db = freshDb([stored('pend-1', { user_category: 'Dining Out' })])
    db.emptyRead = true
    installAdmin(db)
    batch([plaidTxn('post-1', 'pend-1')], ['pend-1'])

    await expect(syncAndStore(ITEM)).rejects.toThrow('pending-marks read returned no data and no error')
    expect(db.cursorWrites).toEqual([])
    expect(rowOf(db, 'pend-1')?.removed).toBe(false)
  })

  it('when the category cannot be written', async () => {
    const db = freshDb([stored('pend-1', { user_category: 'Dining Out' })])
    db.failCarry = 'statement timeout'
    installAdmin(db)
    batch([plaidTxn('post-1', 'pend-1')], ['pend-1'])

    await expect(syncAndStore(ITEM)).rejects.toThrow('pending-marks carry failed: statement timeout')
    expect(db.cursorWrites).toEqual([])
    expect(rowOf(db, 'pend-1')?.removed).toBe(false)
  })

  it('when the reimbursable mark cannot be written', async () => {
    const db = freshDb([stored('pend-1', { reimbursable_amount: 20, reimbursable_note: 'Split with Sam' })])
    db.failCarry = 'statement timeout'
    installAdmin(db)
    batch([plaidTxn('post-1', 'pend-1')], ['pend-1'])

    await expect(syncAndStore(ITEM)).rejects.toThrow('pending-marks carry failed: statement timeout')
    expect(db.cursorWrites).toEqual([])
    expect(rowOf(db, 'pend-1')?.removed).toBe(false)
  })
})
