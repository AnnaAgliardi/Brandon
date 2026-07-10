import { NextRequest, NextResponse } from 'next/server'
import { createClient } from '@supabase/supabase-js'
import { requireAdmin } from '@/lib/auth-helpers'
import { deleteVectors } from '@/lib/pinecone'
import { z } from 'zod'

const BulkDeleteSchema = z.object({
    assetIds: z.array(z.string().uuid()).min(1).max(200),
})

export async function POST(request: NextRequest) {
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

        // Verify admin role
        await requireAdmin(supabase)

        const body = await request.json()
        const parsedBody = BulkDeleteSchema.safeParse(body)

        if (!parsedBody.success) {
            return NextResponse.json(
                { error: 'Invalid asset IDs provided' },
                { status: 400 }
            )
        }
        const { assetIds } = parsedBody.data

        // Use service role client
        const supabaseAdmin = createClient(
            process.env.NEXT_PUBLIC_SUPABASE_URL!,
            process.env.SUPABASE_SERVICE_ROLE_KEY!
        )

        // Get assets to retrieve storage paths
        const { data: assets, error: fetchError } = await supabaseAdmin
            .from('assets')
            .select('id, storage_path, preview_path')
            .in('id', assetIds)

        if (fetchError) {
            console.error('Error fetching assets for bulk delete:', fetchError)
            return NextResponse.json(
                { error: 'Failed to fetch assets' },
                { status: 500 }
            )
        }

        if (!assets || assets.length === 0) {
            return NextResponse.json({ error: 'No assets found' }, { status: 404 })
        }

        // Delete from database
        const { error: deleteError } = await supabaseAdmin
            .from('assets')
            .delete()
            .in('id', assetIds)

        if (deleteError) {
            console.error('Error bulk deleting assets from database:', deleteError)
            return NextResponse.json(
                { error: 'Failed to delete assets' },
                { status: 500 }
            )
        }

        // Delete storage objects and Pinecone vectors concurrently; each is
        // best-effort cleanup once the database rows are gone.
        const fullPaths = assets.map((a) => a.storage_path)
        const previewPaths = assets.map((a) => a.preview_path)

        const [fullResult, previewResult, vectorResult] = await Promise.allSettled([
            supabaseAdmin.storage.from('assets-full').remove(fullPaths),
            supabaseAdmin.storage.from('assets-preview').remove(previewPaths),
            deleteVectors(assets.map((a) => a.id)),
        ])

        if (fullResult.status === 'rejected') {
            console.error('Failed to delete full images:', fullResult.reason)
        }
        if (previewResult.status === 'rejected') {
            console.error('Failed to delete previews:', previewResult.reason)
        }
        if (vectorResult.status === 'rejected') {
            console.error('Failed to delete vectors:', vectorResult.reason)
        }

        return NextResponse.json({
            success: true,
            message: `Successfully deleted ${assets.length} asset(s)`,
            deletedCount: assets.length,
        })
    } catch (error: any) {
        console.error('Error in POST /api/admin/assets/bulk-delete:', error)

        if (error.name === 'AuthError') {
            return NextResponse.json(
                { error: error.message },
                { status: error.message === 'Admin access required' ? 403 : 401 }
            )
        }

        return NextResponse.json({ error: 'Internal server error' }, { status: 500 })
    }
}
