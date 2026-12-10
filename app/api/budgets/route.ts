import { NextResponse } from 'next/server'
import { isAuthRetryableFetchError } from '@supabase/supabase-js'
import { createClient } from '@/lib/supabase/server'
import { readMembership } from '@/lib/membership'
import { assertEnvMatchesDatabase, envGuardResponse } from '@/lib/app-env'
import { unknownIfLost } from '@/lib/lost-reply'

// Budgets → Save budgets (BudgetEditor): one bulk save. A category with a limit above zero is
// upserted for the caller's household; one set to 0 or left blank has its limit deleted. Every
// message here may be shown verbatim (BudgetEditor does), so none carries the database's words;
// those go to the log. The pages read budgets straight from the table, so there is no GET.
const TRY_AGAIN = 'That could not be saved. Please try again.'
const fail = (status: number, error: string) => NextResponse.json({ error }, { status })

// A category's name and its limit as a finite number. NaN and Infinity have no JSON form and arrive
// as null, which Number() would read as 0, a clear, so the type is checked, not converted.
type Item = { category: string; monthly_limit: number }
const isItem = (it: unknown): it is Item => {
  const i = it as Partial<Item> | null
  return (
    typeof i?.category === 'string' &&
    i.category !== '' &&
    typeof i.monthly_limit === 'number' &&
    Number.isFinite(i.monthly_limit)
  )
}

export async function POST(req: Request) {
  // 1. Validate before touching the database. BudgetEditor always sends every category; a request
  //    that does not has nothing to save.
  const body = (await req.json().catch(() => null)) as { items?: unknown } | null
  const items = body?.items
  if (!Array.isArray(items) || !items.every(isItem)) {
    return fail(400, 'That could not be saved. Refresh and try again.')
  }
  // Below, anything not above zero is a cleared limit, so a negative one would be deleted and
  // reported as saved. BudgetEditor refuses it too.
  if (items.some((it) => it.monthly_limit < 0)) return fail(400, "Limits can't be negative.")

  // 2. Sign-in and household, as app/api/category-rules/route.ts: 503 if Supabase Auth is
  //    unreachable, 401; 500 if the membership read fails, 403.
  const supabase = await createClient()
  const {
    data: { user },
    error: authError,
  } = await supabase.auth.getUser()
  // Only an unreachable Supabase Auth leaves the session's state unknown; see the categorize route.
  if (isAuthRetryableFetchError(authError)) {
    console.error('[budgets] auth check failed', { code: authError.code, message: authError.message })
    return fail(503, TRY_AGAIN)
  }
  if (!user) return fail(401, 'Your session ended. Sign in again.')
  const m = await readMembership(supabase)
  // A failed read is not "no household" (#162), nor is one that never answered (#273).
  if (m.state === 'failed') {
    console.error('[budgets] membership read failed', { code: m.error.code, message: m.error.message })
    return fail(500, TRY_AGAIN)
  }
  if (m.state === 'none') return fail(403, "Your account isn't part of a household.")
  const household_id = m.householdId

  // Local dev and Previews share production's database, so a save from either would rewrite the
  // household's real limits (#148). Its 409 and 500 are the messages worth showing, as in
  // app/api/manual-assets/route.ts: "please try again" can't fix a misconfiguration.
  try {
    await assertEnvMatchesDatabase()
  } catch (e) {
    return envGuardResponse(e, {
      tag: '[budgets]',
      mismatch: 'This app is pointed at a database from a different environment. Nothing saved.',
      unreadable: 'Could not verify which database this is, so nothing was saved.',
    })
  }

  const toUpsert: { household_id: string; category: string; monthly_limit: number }[] = []
  const toDelete: string[] = []
  for (const it of items) {
    if (it.monthly_limit > 0) toUpsert.push({ household_id, category: it.category, monthly_limit: it.monthly_limit })
    else toDelete.push(it.category)
  }

  // 3. Write. The upsert goes first, so if it is refused nothing has been written. Either write the
  //    database never answered may have landed, so its outcome is unknown (lib/lost-reply.ts): the
  //    upsert's, with the delete not run, or the delete's, with the limits above zero saved.
  if (toUpsert.length) {
    const { error, status } = await supabase.from('budgets').upsert(toUpsert, { onConflict: 'household_id,category' })
    if (error) {
      console.error('[budgets] upsert failed', { household_id, code: error.code, message: error.message })
      return unknownIfLost(status, error) ?? fail(500, TRY_AGAIN)
    }
  }
  // Scoped to the household the upsert wrote to, not left to RLS alone. If this is refused, the
  // limits above zero have already saved, so the message names the part that did not (#162).
  if (toDelete.length) {
    const { error, status } = await supabase.from('budgets').delete().eq('household_id', household_id).in('category', toDelete)
    if (error) {
      console.error('[budgets] delete failed', { household_id, code: error.code, message: error.message })
      return unknownIfLost(status, error) ?? fail(500, 'The limits you cleared could not be removed. Please try again.')
    }
  }
  // When both writes were done, by the server's clock: BudgetEditor refills what it sent only from a
  // page that read the limits after this, so the time is taken after the writes, not before (#176).
  return NextResponse.json({ ok: true, savedAt: Date.now() })
}
