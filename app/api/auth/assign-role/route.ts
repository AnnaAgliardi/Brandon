import { NextRequest, NextResponse } from 'next/server'
import { createClient } from '@supabase/supabase-js'
import { requireAuth } from '@/lib/auth-helpers'

// Assigns the caller's role server-side. The role is NEVER taken from the
// request: the first user ever to sign up becomes admin, everyone else is a
// regular user. Safe to call repeatedly (idempotent once a role exists), so
// signup and login can both call it as a best-effort backfill.
export async function POST(request: NextRequest) {
  try {
    const authHeader = request.headers.get('authorization')
    if (!authHeader) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
    }

    // Verify the caller's own session (anon key + their JWT)
    const supabase = createClient(
      process.env.NEXT_PUBLIC_SUPABASE_URL!,
      process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!,
      { global: { headers: { Authorization: authHeader } } }
    )
    const user = await requireAuth(supabase)

    // Role reads/writes require the service role (user_roles is not writable
    // by authenticated users — that is the point of this endpoint).
    const supabaseAdmin = createClient(
      process.env.NEXT_PUBLIC_SUPABASE_URL!,
      process.env.SUPABASE_SERVICE_ROLE_KEY!
    )

    // Never change an existing role from here.
    const { data: existing } = await supabaseAdmin
      .from('user_roles')
      .select('role')
      .eq('user_id', user.id)
      .maybeSingle()

    if (existing) {
      return NextResponse.json({ role: existing.role })
    }

    const { count } = await supabaseAdmin
      .from('user_roles')
      .select('*', { count: 'exact', head: true })

    const role = (count ?? 0) === 0 ? 'admin' : 'user'

    const { error: insertError } = await supabaseAdmin
      .from('user_roles')
      .insert({ user_id: user.id, role })

    if (insertError) {
      // A concurrent request may have assigned the role first; return it.
      const { data: raced } = await supabaseAdmin
        .from('user_roles')
        .select('role')
        .eq('user_id', user.id)
        .maybeSingle()

      if (raced) {
        return NextResponse.json({ role: raced.role })
      }

      console.error('Failed to assign role:', insertError)
      return NextResponse.json({ error: 'Failed to assign role' }, { status: 500 })
    }

    return NextResponse.json({ role })
  } catch (error: any) {
    console.error('Error in assign-role:', error)
    return NextResponse.json(
      { error: error.name === 'AuthError' ? 'Unauthorized' : 'Internal server error' },
      { status: error.name === 'AuthError' ? 401 : 500 }
    )
  }
}
