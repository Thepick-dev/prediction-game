import { createServerSupabaseClient } from '../../../../lib/supabase-server'
import { createAdminSupabaseClient } from '../../../../lib/supabase-admin'
import { requireAdmin } from '../../../../lib/require-admin'
import { NextResponse } from 'next/server'

// Lets an admin hide a player from the Picks page roster by hand, separate
// from the FPL sync's own "missing from the feed" inference (see
// syncPlayers.ts) — FPL sometimes keeps a departed player listed under
// their old club for a while after a permanent transfer away (e.g. to a
// league outside the ones FPL covers), with only chance_of_playing and
// injury_news hinting at it, so the automatic sync has no clean signal to
// act on. This is the manual override for exactly that gap. Uses the
// service-role client for the write, same reasoning as every other admin
// write to this table (see syncPlayers.ts's own comment on this) — the
// caller's own session only verifies WHO they are.
export async function POST(request: Request) {
  const supabase = await createServerSupabaseClient()
  if (!(await requireAdmin(supabase))) {
    return NextResponse.json({ error: 'Not authorised' }, { status: 403 })
  }

  const { player_id, active } = await request.json()
  if (typeof player_id !== 'number' || typeof active !== 'boolean') {
    return NextResponse.json({ error: 'Missing or invalid player_id/active' }, { status: 400 })
  }

  const adminClient = createAdminSupabaseClient()
  const { error } = await adminClient.from('players').update({ active }).eq('id', player_id)

  if (error) {
    return NextResponse.json({ error: error.message }, { status: 500 })
  }

  return NextResponse.json({ success: true })
}
