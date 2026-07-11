import { NextRequest, NextResponse } from 'next/server'
import { createClient } from '@supabase/supabase-js'
import { requireAdmin } from '@/lib/auth-helpers'

function getSupabaseAdmin() {
    return createClient(
        process.env.NEXT_PUBLIC_SUPABASE_URL!,
        process.env.SUPABASE_SERVICE_ROLE_KEY!
    )
}

export async function GET(request: NextRequest) {
    try {
        const authHeader = request.headers.get('authorization')
        if (!authHeader) {
            return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
        }

        // Verify Admin Access
        const supabase = createClient(
            process.env.NEXT_PUBLIC_SUPABASE_URL!,
            process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!,
            { global: { headers: { Authorization: authHeader } } }
        )
        await requireAdmin(supabase)

        const supabaseAdmin = getSupabaseAdmin()

        // Fetch all users from Auth (requires service role)
        const { data: { users }, error: usersError } = await supabaseAdmin.auth.admin.listUsers()

        if (usersError) throw usersError

        // Fetch all roles
        const { data: roles, error: rolesError } = await supabaseAdmin
            .from('user_roles')
            .select('*')

        if (rolesError) throw rolesError

        // Merge data (Map lookup instead of a scan per user)
        const rolesByUserId = new Map(roles.map(r => [r.user_id, r.role]))
        const usersWithRoles = users.map(user => ({
            id: user.id,
            email: user.email,
            full_name: user.user_metadata?.full_name,
            role: rolesByUserId.get(user.id) || 'user',
            created_at: user.created_at,
            last_sign_in_at: user.last_sign_in_at
        }))

        return NextResponse.json({ users: usersWithRoles })
    } catch (error: any) {
        console.error('Error fetching users:', error)
        if (error.name === 'AuthError') {
            return NextResponse.json(
                { error: error.message },
                { status: error.message === 'Admin access required' ? 403 : 401 }
            )
        }

        return NextResponse.json({ error: 'Internal server error' }, { status: 500 })
    }
}

export async function DELETE(request: NextRequest) {
    try {
        const authHeader = request.headers.get('authorization')
        if (!authHeader) {
            return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
        }

        // Verify Admin Access
        const supabase = createClient(
            process.env.NEXT_PUBLIC_SUPABASE_URL!,
            process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!,
            { global: { headers: { Authorization: authHeader } } }
        )
        const adminUser = await requireAdmin(supabase)

        const { user_id } = await request.json()

        if (!user_id || typeof user_id !== 'string') {
            return NextResponse.json({ error: 'User ID required' }, { status: 400 })
        }

        // Prevent self-deletion
        if (user_id === adminUser.id) {
            return NextResponse.json({ error: 'Cannot delete your own account' }, { status: 400 })
        }

        const supabaseAdmin = getSupabaseAdmin()

        // Delete user
        const { error: deleteError } = await supabaseAdmin.auth.admin.deleteUser(user_id)

        if (deleteError) throw deleteError

        return NextResponse.json({ success: true })
    } catch (error: any) {
        console.error('Error deleting user:', error)
        if (error.name === 'AuthError') {
            return NextResponse.json(
                { error: error.message },
                { status: error.message === 'Admin access required' ? 403 : 401 }
            )
        }

        return NextResponse.json({ error: 'Internal server error' }, { status: 500 })
    }
}

export async function PATCH(request: NextRequest) {
    try {
        const authHeader = request.headers.get('authorization')
        if (!authHeader) {
            return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
        }

        // Verify Admin Access
        const supabase = createClient(
            process.env.NEXT_PUBLIC_SUPABASE_URL!,
            process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!,
            { global: { headers: { Authorization: authHeader } } }
        )
        const adminUser = await requireAdmin(supabase)

        const { user_id, role } = await request.json()

        if (!user_id || typeof user_id !== 'string') {
            return NextResponse.json({ error: 'User ID required' }, { status: 400 })
        }

        if (role !== 'admin' && role !== 'user') {
            return NextResponse.json({ error: 'Role must be "admin" or "user"' }, { status: 400 })
        }

        // Prevent self-demotion (optional, but good safety)
        if (user_id === adminUser.id && role !== 'admin') {
            return NextResponse.json({ error: 'Cannot change your own role' }, { status: 400 })
        }

        const supabaseAdmin = getSupabaseAdmin()

        // Update role in user_roles table
        const { error: updateError } = await supabaseAdmin
            .from('user_roles')
            .upsert({ user_id, role })

        if (updateError) throw updateError

        return NextResponse.json({ success: true })
    } catch (error: any) {
        console.error('Error updating user role:', error)
        if (error.name === 'AuthError') {
            return NextResponse.json(
                { error: error.message },
                { status: error.message === 'Admin access required' ? 403 : 401 }
            )
        }

        return NextResponse.json({ error: 'Internal server error' }, { status: 500 })
    }
}
