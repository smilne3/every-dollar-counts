import 'server-only'
import { supabaseAdmin } from '@/lib/supabase/admin'
import { plaidClient } from '@/lib/plaid'
import { syncItem } from '@/lib/sync'
import { clampReimbursable } from '@/lib/reimbursements'
import { isCardPaymentRow } from '@/lib/categories'
import { assertEnvMatchesDatabase } from '@/lib/app-env'

// Which accounts carry cash flow lives in lib/account-types.ts, so pages can ask without importing
// the Plaid client.
export { isCashFlowAccount } from '@/lib/account-types'
import { isCashFlowAccount } from '@/lib/account-types'

// Fetch a Plaid item's accounts and upsert them (also refreshes cached balances).
export async function storeAccounts(householdId: string, plaidItemId: string, accessToken: string) {
  // Before the network call, not after: a wrong-environment write must cost nothing (#23).
  await assertEnvMatchesDatabase()
  const acc = await plaidClient.accountsGet({ access_token: accessToken })
  const rows = acc.data.accounts.map((a) => ({
    household_id: householdId,
    plaid_item_id: plaidItemId,
    account_id: a.account_id,
    name: a.name,
    type: String(a.type),
    subtype: a.subtype ? String(a.subtype) : null,
    current_balance: a.balances.current,
    available_balance: a.balances.available,
    iso_currency_code: a.balances.iso_currency_code,
  }))
  if (rows.length) {
    const { error } = await supabaseAdmin.from('accounts').upsert(rows, { onConflict: 'account_id' })
    if (error) throw new Error(`accounts upsert failed: ${error.message}`)
  }
}

// The upsert payload for one Plaid transaction.
//
// EXPORTED so a test can assert what is NOT in it. PostgREST's ON CONFLICT DO UPDATE writes exactly
// the keys present here, which is the only reason user-owned columns (`user_category`,
// `reimbursable_amount`, `reimbursable_note`) survive a re-sync. Adding one of them to this object
// would silently clobber the user's own data on every sync — see tests/unit/ingest-reimbursable.test.ts.
export function transactionUpsertRow(
  t: {
    account_id: string
    transaction_id: string
    amount: number
    date: string
    name: string
    merchant_name?: string | null
    personal_finance_category?: { primary?: string; detailed?: string; confidence_level?: string | null } | null
  },
  householdId: string
) {
  return {
    household_id: householdId,
    account_id: t.account_id,
    plaid_transaction_id: t.transaction_id,
    amount: t.amount,
    date: t.date,
    name: t.name,
    merchant_name: t.merchant_name ?? null,
    pfc_primary: t.personal_finance_category?.primary ?? null,
    pfc_detailed: t.personal_finance_category?.detailed ?? null,
    pfc_confidence: t.personal_finance_category?.confidence_level ?? null,
    removed: false,
  }
}

// Sync transactions for one item and persist the changes + final cursor.
// Takes the PLAINTEXT access token (caller decrypts).
//
// CRITICAL: only advance the stored cursor AFTER the transaction writes succeed.
// Plaid never re-sends a change once its cursor moves past it, so persisting the
// cursor on a failed write would lose those transactions permanently. We throw on
// any write error (leaving the cursor untouched) so the next sync retries cleanly.
export async function syncAndStore(item: {
  id: string
  household_id: string
  access_token: string
  cursor?: string | null
}) {
  // Backstop. The sync, webhook and reconnect callers already filter items by plaid_env, so this
  // should be unreachable from them -- it is here so a FUTURE caller cannot reopen #23.
  await assertEnvMatchesDatabase()
  const { added, modified, removed, next_cursor } = await syncItem(
    item.access_token,
    item.cursor ?? undefined
  )

  // Which of this item's accounts carry cash flow. Read from the accounts table, not Plaid:
  // every caller runs storeAccounts first, and the type never changes once written.
  //
  // An unreadable answer THROWS rather than being treated as "nothing to exclude" -- that
  // fallback would let a mortgage row straight into the income total, which is the bug this
  // filter exists to stop. Throwing leaves the cursor untouched, so Plaid re-sends the batch on
  // the next sync: the same recovery every other write error in this function relies on.
  const { data: acctRows, error: acctErr } = await supabaseAdmin
    .from('accounts')
    .select('account_id, type')
    .eq('plaid_item_id', item.id)
  if (acctErr) throw new Error(`account-type lookup failed: ${acctErr.message}`)
  const nonCashFlow = new Set(
    (acctRows ?? []).filter((a) => !isCashFlowAccount(a.type)).map((a) => a.account_id)
  )
  const onCashFlowAccount = (t: { account_id: string }) => !nonCashFlow.has(t.account_id)

  const upserts = [...added, ...modified]
    .filter(onCashFlowAccount)
    .map((t) => transactionUpsertRow(t, item.household_id))

  // A `modified` transaction can arrive with a SMALLER amount than the one already stored (an
  // authorisation settling lower). If the stored mark now exceeds it, the upsert violates the
  // reimbursable_amount CHECK and the entire sync throws — taking every later transaction with it.
  // Lower the mark to what the transaction is now worth, then let the upsert proceed.
  if (modified.length) {
    const ids = modified.map((t) => t.transaction_id)
    const { data: marked, error: clampSelectErr } = await supabaseAdmin
      .from('transactions')
      .select('plaid_transaction_id, reimbursable_amount')
      .in('plaid_transaction_id', ids)
      .not('reimbursable_amount', 'is', null)
    if (clampSelectErr) throw new Error(`reimbursable-amount clamp select failed: ${clampSelectErr.message}`)

    for (const row of marked ?? []) {
      const incoming = modified.find((t) => t.transaction_id === row.plaid_transaction_id)
      if (!incoming) continue
      const clamped = clampReimbursable(Number(row.reimbursable_amount), incoming.amount)
      if (clamped !== Number(row.reimbursable_amount)) {
        const { error: clampUpdateErr } = await supabaseAdmin
          .from('transactions')
          .update({ reimbursable_amount: clamped })
          .eq('plaid_transaction_id', row.plaid_transaction_id)
        if (clampUpdateErr) throw new Error(`reimbursable-amount clamp update failed: ${clampUpdateErr.message}`)
      }
    }
  }

  const pendingIds = added.map((t) => t.pending_transaction_id).filter((id): id is string => !!id)
  const pendingMarks = new Map<
    string,
    { user_category: string | null; reimbursable_amount: number | null; reimbursable_note: string | null }
  >()
  if (pendingIds.length) {
    const { data, error } = await supabaseAdmin
      .from('transactions')
      .select('plaid_transaction_id, user_category, reimbursable_amount, reimbursable_note')
      .in('plaid_transaction_id', pendingIds)
    if (error) throw new Error(`pending-marks read failed: ${error.message}`)
    if (!data) throw new Error('pending-marks read returned no data and no error')
    for (const row of data) pendingMarks.set(row.plaid_transaction_id, row)
  }

  if (upserts.length) {
    const { error } = await supabaseAdmin
      .from('transactions')
      .upsert(upserts, { onConflict: 'plaid_transaction_id' })
    if (error) throw new Error(`transactions upsert failed: ${error.message}`)
  }

  for (const t of added) {
    const marks = t.pending_transaction_id ? pendingMarks.get(t.pending_transaction_id) : undefined
    if (!marks) continue
    if (isCardPaymentRow(t.personal_finance_category?.detailed ?? null)) {
      console.warn('[plaid] marks not carried to a card payment', { pending: t.pending_transaction_id, posted: t.transaction_id })
      continue
    }
    if (marks.user_category) {
      const { error } = await supabaseAdmin
        .from('transactions')
        .update({ user_category: marks.user_category })
        .eq('plaid_transaction_id', t.transaction_id)
        .is('user_category', null)
      if (error) throw new Error(`pending-marks carry failed: ${error.message}`)
    }
    const amount = clampReimbursable(
      marks.reimbursable_amount === null ? null : Number(marks.reimbursable_amount),
      t.amount
    )
    if (amount !== null) {
      const { error } = await supabaseAdmin
        .from('transactions')
        .update({ reimbursable_amount: amount, reimbursable_note: marks.reimbursable_note })
        .eq('plaid_transaction_id', t.transaction_id)
        .is('reimbursable_amount', null)
        .is('reimbursable_note', null)
      if (error) throw new Error(`pending-marks carry failed: ${error.message}`)
    }
  }
  if (removed.length) {
    const { error } = await supabaseAdmin
      .from('transactions')
      .update({ removed: true })
      .in(
        'plaid_transaction_id',
        removed.map((r) => r.transaction_id)
      )
    if (error) throw new Error(`removed-transactions update failed: ${error.message}`)
  }

  // Writes succeeded — safe to advance the cursor now.
  const { error: cursorErr } = await supabaseAdmin
    .from('plaid_items')
    .update({ cursor: next_cursor })
    .eq('id', item.id)
  if (cursorErr) throw new Error(`cursor update failed: ${cursorErr.message}`)

  // `added` counts what was stored, not everything Plaid sent: Refresh says "· N new" from it, and a
  // loan's or brokerage account's transaction, dropped above, never shows on Transactions (#178).
  return { added: added.filter(onCashFlowAccount).length, modified: modified.length, removed: removed.length }
}
