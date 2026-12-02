import type { SupabaseClient } from '@supabase/supabase-js'

// What one read of the caller's membership found, for the routes that act for a household. RLS
// shows a caller only their own memberships, so a row is theirs.
// - 'member': a row, and its household.
// - 'none': the read answered, with no row. The account has no household (#172), or, asked about one
//   household, isn't part of it. Each route answers this with its own refusal.
// - 'failed': the read failed, with its error, or never answered: an empty body, which postgrest-js
//   gives as null data and no error. Not "no household": the person would be told their account is
//   broken, when "try again" is the truth (#162, #273). Each route logs it and answers its own 500.
export type Membership =
  | { state: 'member'; householdId: string }
  | { state: 'none' }
  | { state: 'failed'; error: { code?: string; message: string } }

// The rows, not maybeSingle: it answers null for no row and null for an empty body, so a read that
// never answered was taken for no household (#273), as currentHouseholdId's was on the pages (#222,
// lib/household.ts). The rows tell them apart: none is no household, and null is no answer.
// currentHouseholdId throws, which suits a page, whose error boundary offers a retry. A route has
// none, so this answers, and the route says what to do.
//
// `householdId` narrows the read to that one household (app/api/household/invite/route.ts).
export async function readMembership(supabase: SupabaseClient, householdId?: string): Promise<Membership> {
  const read = supabase.from('memberships').select('household_id')
  const { data, error } = await (householdId === undefined ? read : read.eq('household_id', householdId)).limit(1)
  if (error) return { state: 'failed', error }
  if (!data) return { state: 'failed', error: { message: 'read returned no data and no error' } }
  const row = data[0]
  return row ? { state: 'member', householdId: row.household_id as string } : { state: 'none' }
}
