import { NextResponse } from 'next/server'
import { isAuthRetryableFetchError } from '@supabase/supabase-js'
import { CountryCode, Products } from 'plaid'
import { plaidClient, plaidEnv } from '@/lib/plaid'
import { plaidLogSafe, isOutOfItemSlots } from '@/lib/plaid-errors'
import { createClient } from '@/lib/supabase/server'
import { readMembership } from '@/lib/membership'
import { supabaseAdmin } from '@/lib/supabase/admin'
import { decrypt } from '@/lib/crypto'
import { assertEnvMatchesDatabase, envGuardResponse } from '@/lib/app-env'

// Map the client's requested product strings to Plaid's enum.
// Plaid Link only lists institutions that support EVERY requested product, so these are
// deliberately separate link paths rather than one combined request — asking for all three at
// once would show almost no institutions at all.
function toProducts(input: unknown): Products[] {
  const list = Array.isArray(input) ? input : ['transactions']
  const out: Products[] = []
  if (list.includes('transactions')) out.push(Products.Transactions)
  if (list.includes('investments')) out.push(Products.Investments)
  // Requested only as a key to the door: it is what makes loan-only institutions (mortgage and
  // student-loan servicers) selectable in Link. We ingest balances, not liabilities data. There
  // is deliberately no UI for this today — the household's mortgage is at a bank that
  // supports `transactions`, so it arrives through the ordinary bank flow at no extra Item cost.
  if (list.includes('liabilities')) out.push(Products.Liabilities)
  return out.length ? out : [Products.Transactions]
}

// How much transaction history to request. THIS CANNOT BE CHANGED LATER.
// Plaid: "The maximum amount of transaction history to request on an Item cannot be updated if
// Transactions has already been added to the Item. To request older transaction history ... you
// must delete the Item via /item/remove and send the user through Link to create a new Item."
// On the Trial plan that means spending another unrefundable slot. The default is 90 days; the
// dashboard charts six months. 730 costs nothing and is the one number we cannot revisit.
const DAYS_REQUESTED = 730

// LinkButton and ReconnectButton show these as they stand. Link has not opened yet, so nothing is
// connected and no slot is spent: every failure here is free to retry.
const NOT_STARTED = "Couldn't start the bank connection. Nothing was connected — safe to try again."
const fail = (status: number, error: string) => NextResponse.json({ error }, { status })

export async function POST(req: Request) {
  // Sign-in and household, as app/api/budgets/route.ts: 503 if Supabase Auth is unreachable, 401;
  // 500 if the membership read fails, 403.
  const supabase = await createClient()
  const {
    data: { user },
    error: authError,
  } = await supabase.auth.getUser()
  if (isAuthRetryableFetchError(authError)) {
    console.error('[plaid] link token auth check failed', { code: authError.code, message: authError.message })
    return fail(503, NOT_STARTED)
  }
  if (!user) return fail(401, 'Your session ended. Sign in again.')

  const membership = await readMembership(supabase)
  // A failed read is not "no household" (#46), nor is one that never answered (#273).
  if (membership.state === 'failed') {
    console.error('[plaid] link token membership read failed', { code: membership.error.code, message: membership.error.message })
    return fail(500, NOT_STARTED)
  }
  if (membership.state === 'none') return fail(403, "Your account isn't part of a household.")

  const body = ((await req.json().catch(() => null)) ?? {}) as Record<string, unknown>
  // A Reconnect must name its bank. Falling back to a new bank's link token instead would open the
  // flow that spends one of the ten connections (#51).
  if (body.mode === 'update' && (typeof body.itemId !== 'string' || body.itemId === '')) {
    return fail(400, "Couldn't start the reconnection. Refresh and try again.")
  }
  const updateMode = body.mode === 'update'

  // THE ONLY PLACE A CROSS-ENVIRONMENT LINK CAN BE REFUSED FOR FREE (#23). Completing Link creates
  // the Item at Plaid and spends one of ten unrefundable slots — before exchange-public-token has
  // run. So the backstop guard in exchange-public-token cannot prevent the cost, only clean up
  // after it: the best it can do is revoke the Item it was just handed a token for. Refusing here,
  // before the token that opens Link is even issued, means the user never reaches their bank and
  // no Item is created at all.
  //
  // Update mode is deliberately exempt: it creates no Item, and the item's own plaid_env check
  // below already covers it. Failing it closed on an app_env blip would block reconnects for
  // nothing.
  if (!updateMode) {
    try {
      await assertEnvMatchesDatabase()
    } catch (e) {
      return envGuardResponse(e, {
        tag: '[plaid]',
        mismatch:
          'This app is pointed at a database from a different Plaid environment, so connecting a ' +
          'bank was refused. Nothing was connected.',
        unreadable: 'Could not verify which database this is, so nothing was connected.',
      })
    }
  }

  // Real banks hand the login off to their own website and return the user here. Without a
  // registered redirect_uri the OAuth institutions (Wells Fargo, Chase, BofA…) will not open.
  const redirect_uri = process.env.PLAID_REDIRECT_URI || undefined
  // Plaid only sends webhooks to Items created WITH a webhook URL, and it cannot be added to an
  // Item afterwards — so this has to be set before the first real bank is linked.
  const webhook = process.env.PLAID_WEBHOOK_URL || undefined

  const base = {
    user: { client_user_id: user.id },
    client_name: 'Every Dollar Counts',
    language: 'en',
    country_codes: [CountryCode.Us],
    ...(redirect_uri ? { redirect_uri } : {}),
    ...(webhook ? { webhook } : {}),
  }

  try {
    // Update mode: reopen an existing item's login (reconnect). No products; uses access_token.
    // This does NOT create a new Item, so it costs no Item slot.
    if (updateMode) {
      const { data: item, error: itemError } = await supabaseAdmin
        .from('plaid_items')
        .select('access_token_encrypted, household_id, plaid_env')
        .eq('id', body.itemId)
        .maybeSingle()
      // Nor is it a bank that has gone.
      if (itemError) {
        console.error('[plaid] link token item read failed', {
          itemId: body.itemId,
          code: itemError.code,
          message: itemError.message,
        })
        return fail(500, NOT_STARTED)
      }
      if (!item || item.household_id !== membership.householdId) {
        return fail(404, "That bank isn't connected any more.")
      }
      // Refuse to reconnect an item from a different Plaid environment: its token is meaningless
      // here and the resulting failure would be opaque.
      if (item.plaid_env !== plaidEnv) {
        return NextResponse.json(
          {
            error:
              'That bank was linked in a different environment and cannot be reconnected here.',
          },
          { status: 409 }
        )
      }
      const r = await plaidClient.linkTokenCreate({
        ...base,
        access_token: decrypt(item.access_token_encrypted),
      })
      return NextResponse.json({ link_token: r.data.link_token })
    }

    // Add mode: a new bank. Completing Link from this token is what spends an Item slot.
    const products = toProducts(body.products)
    const r = await plaidClient.linkTokenCreate({
      ...base,
      products,
      // Only meaningful when transactions is among the products, and it MUST be set here rather
      // than on transactions/sync when the Item is initialized with transactions at link time.
      ...(products.includes(Products.Transactions)
        ? { transactions: { days_requested: DAYS_REQUESTED } }
        : {}),
    })
    return NextResponse.json({ link_token: r.data.link_token })
  } catch (e) {
    // Never fail silently. A button that does nothing is the state that tempts a second click,
    // and on the Trial plan a second click can mean a second unrefundable Item.
    if (isOutOfItemSlots(e)) {
      return NextResponse.json(
        {
          error:
            'You have used all 10 of your Plaid bank connections. Disconnecting one does not free a slot.',
        },
        { status: 409 }
      )
    }
    console.error('[plaid] linkTokenCreate failed', plaidLogSafe(e))
    return fail(502, NOT_STARTED)
  }
}
