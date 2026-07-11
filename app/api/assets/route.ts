import { NextRequest, NextResponse } from 'next/server'
import { createClient } from '@supabase/supabase-js'
import { requireAuth } from '@/lib/auth-helpers'

export async function GET(request: NextRequest) {
    try {
        // Get auth header
        const authHeader = request.headers.get('authorization')
        if (!authHeader) {
            return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
        }

        // Create Supabase client
        const supabase = createClient(
            process.env.NEXT_PUBLIC_SUPABASE_URL!,
            process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!,
            {
                global: {
                    headers: {
                        Authorization: authHeader,
                    },
                },
            }
        )

        // Verify authentication (any authenticated user)
        await requireAuth(supabase)

        // Get query params (clamped to sane bounds)
        const { searchParams } = new URL(request.url)
        const page = Math.max(1, parseInt(searchParams.get('page') || '1') || 1)
        const limit = Math.min(100, Math.max(1, parseInt(searchParams.get('limit') || '50') || 50))
        const status = searchParams.get('status')
        const brand = searchParams.get('brand')
        const region = searchParams.get('region')

        // Query with the caller's own client so RLS applies: regular users can
        // only read approved assets, admins can read everything. Using the
        // service role here would leak draft/archived/internal-only assets to
        // any authenticated user.
        // Build query
        let query = supabase
            .from('assets')
            .select('*', { count: 'exact' })
            .order('created_at', { ascending: false })

        // Apply filters
        if (status) {
            query = query.eq('status', status)
        }
        if (brand) {
            query = query.eq('brand', brand)
        }
        if (region) {
            query = query.eq('region_representation', region)
        }

        // Apply pagination
        const from = (page - 1) * limit
        const to = from + limit - 1
        query = query.range(from, to)

        const { data: assets, error, count } = await query

        if (error) {
            console.error('Error fetching assets:', error)
            return NextResponse.json(
                { error: 'Failed to fetch assets' },
                { status: 500 }
            )
        }

        return NextResponse.json({
            assets: assets || [],
            pagination: {
                page,
                limit,
                total: count || 0,
                totalPages: Math.ceil((count || 0) / limit),
            },
        })
    } catch (error: any) {
        console.error('Error in GET /api/assets:', error)
        if (error.name === 'AuthError') {
            return NextResponse.json({ error: error.message }, { status: 401 })
        }

        return NextResponse.json({ error: 'Internal server error' }, { status: 500 })
    }
}
