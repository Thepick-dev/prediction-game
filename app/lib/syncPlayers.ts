import type { SupabaseClient } from '@supabase/supabase-js'
import { createAdminSupabaseClient } from './supabase-admin'

// FPL's bootstrap-static team ids (1-20, reassigned each season) have no
// relation to our own teams.id (football-data.org ids, stable across
// seasons). The PRIMARY bridge is teams.short_code — the exact FPL code
// this same sync already writes back onto each team once it's matched it
// once, so it's immune to someone later editing that team's short_name
// for display purposes (which used to be the only bridge here, and broke
// silently for several established clubs once their short_name text was
// changed — see docs/TODO.md). The dictionary below is only a FALLBACK,
// used purely to bootstrap a brand-new team's very first sync, before it
// has a short_code of its own yet.
const FPL_CODE_TO_OUR_SHORT_NAME: Record<string, string> = {
  ARS: 'Arsenal',
  AVL: 'Villa',
  BOU: 'Bournemouth',
  BRE: 'Brentford',
  BHA: 'Brighton',
  BUR: 'Burnley',
  CHE: 'Chelsea',
  CRY: 'Palace',
  EVE: 'Everton',
  FUL: 'Fulham',
  LEE: 'Leeds',
  LIV: 'Liverpool',
  MCI: 'Man City',
  MUN: 'Man Utd',
  NEW: 'Newcastle',
  NFO: 'Forest',
  SUN: 'Sunderland',
  TOT: 'Tottenham',
  WHU: 'West Ham',
  WOL: 'Wolves',
  // 2026/27 promoted clubs — confirmed live against FPL's own feed (it has
  // switched over to the new season's team list, and these 3 codes are
  // exactly right). Matched here against each team's current short_name in
  // our own database (checked directly, not guessed) since these three have
  // never been through a successful sync yet and so have no short_code of
  // their own to fall back on above — this dictionary entry only needs to
  // be right for ONE successful sync; after that, short_code takes over.
  COV: 'Coventry City',
  HUL: 'Hull City',
  IPS: 'Ipswich Town',
}

export type SyncPlayersResult =
  | {
      success: true
      players_imported: number
      skipped_unmapped_team: number
      unmapped_teams: string[]
      team_code_error: string | null
      stale_duplicates_cleaned: number
      players_marked_inactive: number
    }
  | { success: false; error: string }

// Shared by the manual "Import Players" button (app/api/sync/fpl) and the
// once-daily cron (app/api/cron) — same reasoning as syncEvents.ts's
// extraction. Deliberately lives on the SLOW daily cron, not the frequent
// live-sync one: underlying xG/xA/form/injury data doesn't meaningfully
// change within a few minutes, so polling it that often would just be
// wasted FPL API calls and DB writes for no real benefit.
export async function syncPlayers(supabase: SupabaseClient): Promise<SyncPlayersResult> {
  const response = await fetch(
    'https://fantasy.premierleague.com/api/bootstrap-static/',
    { headers: { 'User-Agent': 'prediction-game/1.0' } }
  )

  if (!response.ok) {
    // Logged, not just returned — a failure here used to leave no trace at
    // all once Vercel's own short log retention rolled past it, making a
    // one-off "the sync is broken" report impossible to diagnose after the
    // fact. The success path below already logs; this is its counterpart.
    await supabase.from('api_sync_log').insert({
      sync_type: 'fpl', status: 'failed', error_message: `Failed to fetch FPL data (HTTP ${response.status})`
    }).then(() => {}, () => {})
    return { success: false, error: 'Failed to fetch FPL data' }
  }

  const data = await response.json()

  const { data: ourTeams } = await supabase.from('teams').select('id, short_name, short_code')

  const ourTeamIdByShortCode: Record<string, number> = {}
  const ourTeamIdByShortName: Record<string, number> = {}
  ourTeams?.forEach(t => {
    if (t.short_code) ourTeamIdByShortCode[t.short_code] = t.id
    if (t.short_name) ourTeamIdByShortName[t.short_name.toLowerCase()] = t.id
  })

  const fplTeamIdToOurTeamId: Record<number, number> = {}
  const unmappedFplTeams: string[] = []
  const teamCodeUpdates: { id: number; short_code: string }[] = []
  data.teams.forEach((fplTeam: any) => {
    // Try the stable short_code bridge first; only fall back to the
    // name-based dictionary for a team that's never been matched before.
    let ourTeamId: number | undefined = ourTeamIdByShortCode[fplTeam.short_name]
    if (!ourTeamId) {
      const ourShortName = FPL_CODE_TO_OUR_SHORT_NAME[fplTeam.short_name]
      ourTeamId = ourShortName ? ourTeamIdByShortName[ourShortName.toLowerCase()] : undefined
    }
    if (ourTeamId) {
      fplTeamIdToOurTeamId[fplTeam.id] = ourTeamId
      teamCodeUpdates.push({ id: ourTeamId, short_code: fplTeam.short_name })
    } else {
      unmappedFplTeams.push(fplTeam.name)
    }
  })

  // Plain updates, not upsert — every id here already exists, and upsert's
  // INSERT ... ON CONFLICT still validates NOT NULL columns (like `name`)
  // on the insert attempt even though it always resolves to the update path.
  let teamCodeError: string | null = null
  if (teamCodeUpdates.length > 0) {
    const results = await Promise.all(
      teamCodeUpdates.map(({ id, short_code }) =>
        supabase.from('teams').update({ short_code }).eq('id', id)
      )
    )
    teamCodeError = results.find(r => r.error)?.error?.message ?? null
  }

  const players = data.elements
    .map((player: any) => ({
      id: player.id,
      name: `${player.first_name} ${player.second_name}`,
      web_name: player.web_name ?? null,
      position: player.element_type === 1 ? 'GK' :
                player.element_type === 2 ? 'DEF' :
                player.element_type === 3 ? 'MID' : 'FWD',
      team_id: fplTeamIdToOurTeamId[player.team] ?? null,
      minutes_played: player.minutes ?? 0,
      // FPL prices are in tenths of £1m (e.g. 73 -> £7.3m).
      value: typeof player.now_cost === 'number' ? player.now_cost / 10 : null,
      // Explicitly true for everyone in today's feed — this is also what
      // reactivates someone who'd previously been marked inactive below,
      // if they ever reappear in a later sync.
      active: true,
      // Feeds Futzy's projection model (app/lib/botPick.ts) — expected_goals/
      // expected_assists/form arrive as numeric strings in FPL's own feed,
      // hence the explicit parse. Season-cumulative, not per-gameweek.
      xg: player.expected_goals != null ? parseFloat(player.expected_goals) : null,
      xa: player.expected_assists != null ? parseFloat(player.expected_assists) : null,
      form: player.form != null ? parseFloat(player.form) : null,
      chance_of_playing: player.chance_of_playing_this_round ?? null,
      injury_news: player.news || null,
      // FPL's own next-gameweek expected points (already fixture-difficulty-
      // aware) and season points-per-game — Futzy's projection model uses
      // their RATIO as a fixture-aware adjustment on top of our own xG/xA
      // conversion (see projectPlayer in app/lib/botPick.ts), not the
      // absolute values directly, since ep_next is in FPL's own scoring
      // currency, not this competition's.
      ep_next: player.ep_next != null ? parseFloat(player.ep_next) : null,
      points_per_game: player.points_per_game != null ? parseFloat(player.points_per_game) : null,
    }))
    .filter((p: any) => p.team_id !== null)

  const skippedNoTeam = data.elements.length - players.length

  const { error: playersError } = await supabase
    .from('players')
    .upsert(players, { onConflict: 'id' })

  if (playersError) {
    await supabase.from('api_sync_log').insert({
      sync_type: 'fpl', status: 'failed', error_message: playersError.message
    }).then(() => {}, () => {})
    return { success: false, error: playersError.message }
  }

  // Everything below was already arriving in the SAME bootstrap-static
  // response above — just not stored until now. Zero extra API calls.
  // Feeds the Form Guide page and general context; kept OUT of Futzy's
  // actual point maths (see botPick.ts) since these aren't calibrated the
  // way the existing xG/xA/form model is. Plain per-row updates, not
  // upsert — same reasoning as teamCodeUpdates above: every id here was
  // just written by the upsert immediately above, so it always exists,
  // and upsert's INSERT ... ON CONFLICT still validates NOT NULL columns
  // (like `name`) on the insert attempt even though it always resolves to
  // the update path. Also its own isolated step — same "defensive
  // isolated write" convention used everywhere else in this codebase for
  // newer/optional columns — so a missing column here (before the SQL's
  // been run) can never break the base player sync above.
  const extraFields = data.elements
    .filter((player: any) => fplTeamIdToOurTeamId[player.team] != null)
    .map((player: any) => ({
      id: player.id,
      bonus_points: typeof player.bonus === 'number' ? player.bonus : null,
      bps: typeof player.bps === 'number' ? player.bps : null,
      influence: player.influence != null ? parseFloat(player.influence) : null,
      creativity: player.creativity != null ? parseFloat(player.creativity) : null,
      threat: player.threat != null ? parseFloat(player.threat) : null,
      ict_index: player.ict_index != null ? parseFloat(player.ict_index) : null,
      selected_by_percent: player.selected_by_percent != null ? parseFloat(player.selected_by_percent) : null,
      transfers_in_event: typeof player.transfers_in_event === 'number' ? player.transfers_in_event : null,
      transfers_out_event: typeof player.transfers_out_event === 'number' ? player.transfers_out_event : null,
      expected_goal_involvements: player.expected_goal_involvements != null ? parseFloat(player.expected_goal_involvements) : null,
      defensive_contribution: typeof player.defensive_contribution === 'number' ? player.defensive_contribution : null,
      starts: typeof player.starts === 'number' ? player.starts : null,
    }))
  // Chunked rather than firing 600+ requests at once — a moderate, steady
  // batch size is kinder to both Supabase's REST layer and this function's
  // own outbound connection limits than one huge burst.
  for (let i = 0; i < extraFields.length; i += 50) {
    const chunk = extraFields.slice(i, i + 50)
    await Promise.all(chunk.map(({ id, ...fields }: { id: number; [key: string]: unknown }) => supabase.from('players').update(fields).eq('id', id)))
  }

  // FPL occasionally reissues a player's id (seen going into 2026/27) while
  // they're still at the same club under the same web_name — upsert-by-id
  // then just inserts a second row for the same real person and leaves the
  // old id behind forever, which is exactly how ~100 players ended up
  // duplicated in the picker. Detect any pre-existing row that's the same
  // club + web_name as one of today's incoming players but under a
  // different, no-longer-current id, repoint anything that referenced the
  // old id onto the new one, then remove the old row.
  const incomingIdByTeamAndWebName = new Map<string, number>()
  players.forEach((p: any) => {
    if (p.web_name) incomingIdByTeamAndWebName.set(`${p.team_id}|${p.web_name.toLowerCase()}`, p.id)
  })
  const incomingIds = new Set(players.map((p: any) => p.id))

  // Uses the service-role client for this whole block, not whatever client
  // was passed in — deleting a player row and repointing another user's
  // picks/match_events isn't something the RLS policies on those tables
  // are written to allow a regular admin session to do. Without this, the
  // update/delete calls below just silently affect zero rows: no error,
  // but nothing actually changes (confirmed happened here — three
  // "successful" syncs in a row left every duplicate in place).
  const adminSupabase = createAdminSupabaseClient()

  const { data: existingPlayers } = await adminSupabase.from('players').select('id, web_name, team_id')
  const staleToCurrentId = new Map<number, number>()
  existingPlayers?.forEach(existing => {
    if (incomingIds.has(existing.id) || !existing.web_name) return
    const currentId = incomingIdByTeamAndWebName.get(`${existing.team_id}|${existing.web_name.toLowerCase()}`)
    if (currentId && currentId !== existing.id) {
      staleToCurrentId.set(existing.id, currentId)
    }
  })

  // Anyone left over — not in today's feed, and not matched to a renamed/
  // reissued id above — has genuinely left the club or the league (e.g. a
  // summer departure FPL has dropped entirely, not just renumbered).
  // Marked inactive rather than deleted, so they disappear from the Picks
  // page's club filter (see app/picks/page.tsx) while any historical
  // picks/match_events referencing them keep resolving correctly.
  //
  // Restricted to teams that mapped successfully THIS run (syncedOurTeamIds)
  // — if a club's FPL code fails to match (the Coventry/Hull/Ipswich
  // situation noted above), every one of its players is also absent from
  // the incoming feed, but that's a mapping gap, not evidence they've all
  // left. Without this guard, a single failed team mapping would wrongly
  // wipe out an entire squad from the picker.
  const syncedOurTeamIds = new Set(Object.values(fplTeamIdToOurTeamId))
  const goneIds = (existingPlayers ?? [])
    .filter(existing =>
      !incomingIds.has(existing.id) &&
      !staleToCurrentId.has(existing.id) &&
      syncedOurTeamIds.has(existing.team_id)
    )
    .map(existing => existing.id)

  // Run every stale id's repoint concurrently rather than one at a time —
  // with 100+ pairs, awaiting each in sequence (4 round trips apiece) is
  // slow enough to blow through the serverless function's timeout and
  // leave the sync looking permanently stuck.
  await Promise.all(
    Array.from(staleToCurrentId.entries()).flatMap(([staleId, currentId]) => [
      adminSupabase.from('picks').update({ player1_id: currentId }).eq('player1_id', staleId),
      adminSupabase.from('picks').update({ player2_id: currentId }).eq('player2_id', staleId),
      adminSupabase.from('match_events').update({ player_id: currentId }).eq('player_id', staleId),
      // Bonus Card history/nomination reference players by id too — without
      // this, a reissued id would either FK-violate the delete below or,
      // if that constraint were ever loosened, silently orphan a frozen
      // play's identity.
      adminSupabase.from('bonus_card_plays').update({ player_id: currentId }).eq('player_id', staleId),
      adminSupabase.from('competitions').update({ bonus_card_player_id: currentId }).eq('bonus_card_player_id', staleId),
      // The Bonus Card's multi-nominee pool references players the same way.
      adminSupabase.from('bonus_card_nominees').update({ player_id: currentId }).eq('player_id', staleId),
    ])
  )
  if (staleToCurrentId.size > 0) {
    await adminSupabase.from('players').delete().in('id', Array.from(staleToCurrentId.keys()))
  }
  if (goneIds.length > 0) {
    await adminSupabase.from('players').update({ active: false }).in('id', goneIds)
  }

  await supabase.from('api_sync_log').insert({
    sync_type: 'fpl',
    status: 'success',
    records_updated: players.length
  })

  return {
    success: true,
    players_imported: players.length,
    skipped_unmapped_team: skippedNoTeam,
    unmapped_teams: unmappedFplTeams,
    team_code_error: teamCodeError,
    stale_duplicates_cleaned: staleToCurrentId.size,
    players_marked_inactive: goneIds.length
  }
}
