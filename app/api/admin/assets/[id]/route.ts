import { NextRequest, NextResponse } from 'next/server'
import { createClient } from '@supabase/supabase-js'
import { requireAdmin } from '@/lib/auth-helpers'
import { upsertVector, deleteVector } from '@/lib/pinecone'
import { generateEmbedding } from '@/lib/openai'
import { analyzeImage } from '@/lib/gemini'
import { PineconeMetadata, UsageRights, AssetStatus } from '@/lib/types'
import sharp from 'sharp'
import { v4 as uuidv4 } from 'uuid'

const VALID_IMAGE_TYPES: Record<string, string> = {
    'image/jpeg': 'jpg',
    'image/png': 'png',
    'image/webp': 'webp',
}
const MAX_IMAGE_SIZE = 10 * 1024 * 1024 // 10MB

// Only these text fields may be updated from the form; anything else in the
// FormData (including File values) is ignored.
const UPDATABLE_TEXT_FIELDS = [
    'usage_rights',
    'status',
    'image_purchase_date',
    'image_capture_date',
    'license_type_usage',
    'license_type_subscription',
    'dam_id',
    'url',
    'file_name',
    'acquired_at',
    'partner',
    'client',
    'brand',
    'collection',
    'region_representation',
    'location',
    'campaign',
] as const

export async function PATCH(
    request: NextRequest,
    { params }: { params: { id: string } }
) {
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

        const { id } = params

        // Parse FormData
        const formData = await request.formData()
        const newImage = formData.get('newImage')

        // Extract only the allowed text fields from FormData
        const metadata: Record<string, string> = {}
        for (const key of UPDATABLE_TEXT_FIELDS) {
            const value = formData.get(key)
            if (typeof value === 'string' && value) {
                metadata[key] = value
            }
        }

        // Validate constrained enums up front (clear 400 instead of a DB error)
        if (metadata.usage_rights && !UsageRights.safeParse(metadata.usage_rights).success) {
            return NextResponse.json({ error: 'Invalid usage_rights value' }, { status: 400 })
        }
        if (metadata.status && !AssetStatus.safeParse(metadata.status).success) {
            return NextResponse.json({ error: 'Invalid status value' }, { status: 400 })
        }

        // Use service role client for database operations
        const supabaseAdmin = createClient(
            process.env.NEXT_PUBLIC_SUPABASE_URL!,
            process.env.SUPABASE_SERVICE_ROLE_KEY!
        )

        // Get existing asset
        const { data: existingAsset, error: fetchError } = await supabaseAdmin
            .from('assets')
            .select('*')
            .eq('id', id)
            .single()

        if (fetchError || !existingAsset) {
            return NextResponse.json({ error: 'Asset not found' }, { status: 404 })
        }

        let updatedStoragePath = existingAsset.storage_path
        let updatedPreviewPath = existingAsset.preview_path
        let llmDescription = existingAsset.llm_description
        let tags = existingAsset.tags

        // Handle image replacement
        if (newImage && typeof newImage !== 'string') {
            // Validate file type and size before touching storage or Gemini
            const fileExt = VALID_IMAGE_TYPES[newImage.type]
            if (!fileExt) {
                return NextResponse.json(
                    { error: 'Invalid file type. Only JPEG, PNG, and WebP are supported.' },
                    { status: 400 }
                )
            }
            if (newImage.size > MAX_IMAGE_SIZE) {
                return NextResponse.json(
                    { error: 'File size too large. Maximum size is 10MB.' },
                    { status: 400 }
                )
            }

            // Convert File to Buffer
            const arrayBuffer = await newImage.arrayBuffer()
            const buffer = Buffer.from(arrayBuffer)

            const fileName = `asset_${uuidv4()}`
            const fullPath = `${fileName}.${fileExt}`
            const previewPath = `${fileName}_preview.jpg`

            // The full upload and the Gemini analysis only need the buffer, so
            // run them while Sharp generates the preview.
            const fullUploadPromise = supabaseAdmin.storage
                .from('assets-full')
                .upload(fullPath, buffer, {
                    contentType: newImage.type,
                    upsert: false,
                })
            const analysisPromise = analyzeImage(buffer, newImage.type)

            // Generate preview (512px max), then start its upload
            const previewBuffer = await sharp(buffer)
                .resize(512, 512, { fit: 'inside', withoutEnlargement: true })
                .jpeg({ quality: 85 })
                .toBuffer()
            const previewUploadPromise = supabaseAdmin.storage
                .from('assets-preview')
                .upload(previewPath, previewBuffer, {
                    contentType: 'image/jpeg',
                    upsert: false,
                })

            const [fullUpload, previewUpload, analysisResult] = await Promise.all([
                fullUploadPromise,
                previewUploadPromise,
                analysisPromise,
            ])

            if (fullUpload.error) {
                console.error('Error uploading full image:', fullUpload.error)
                throw new Error('Failed to upload full image')
            }
            if (previewUpload.error) {
                console.error('Error uploading preview:', previewUpload.error)
                throw new Error('Failed to upload preview')
            }

            // The vision response has summary/subjects/mood/keywords (not
            // description/tags) — build the searchable description the same
            // way ingestion does.
            llmDescription = `${analysisResult.summary}. This image features ${analysisResult.subjects.join(', ')} with a ${analysisResult.mood.join(', ')} mood. The setting is ${analysisResult.setting.environment} during ${analysisResult.setting.time_of_day}. Composition: ${analysisResult.composition.orientation} orientation, ${analysisResult.composition.shot_type} shot. Suitable for ${analysisResult.usage.typical_channels.join(', ')}.`
            tags = [
                ...analysisResult.subjects,
                ...analysisResult.mood,
                ...analysisResult.keywords,
            ]

            // Delete old images (best-effort, in parallel)
            const oldRemovals: Promise<any>[] = []
            if (existingAsset.storage_path) {
                oldRemovals.push(
                    supabaseAdmin.storage.from('assets-full').remove([existingAsset.storage_path])
                )
            }
            if (existingAsset.preview_path) {
                oldRemovals.push(
                    supabaseAdmin.storage.from('assets-preview').remove([existingAsset.preview_path])
                )
            }
            await Promise.allSettled(oldRemovals)

            updatedStoragePath = fullPath
            updatedPreviewPath = previewPath
        }

        // Start the embedding now — it only needs the (possibly updated)
        // description and can run while the database update is in flight.
        const embeddingPromise = generateEmbedding(llmDescription)

        // Update asset in database
        const { data: asset, error: updateError } = await supabaseAdmin
            .from('assets')
            .update({
                storage_path: updatedStoragePath,
                preview_path: updatedPreviewPath,
                llm_description: llmDescription,
                tags: tags,
                usage_rights: metadata.usage_rights || existingAsset.usage_rights,
                status: metadata.status || existingAsset.status,
                image_purchase_date:
                    metadata.image_purchase_date || existingAsset.image_purchase_date,
                image_capture_date:
                    metadata.image_capture_date || existingAsset.image_capture_date,
                license_type_usage:
                    metadata.license_type_usage || existingAsset.license_type_usage,
                license_type_subscription:
                    metadata.license_type_subscription ||
                    existingAsset.license_type_subscription,
                dam_id: metadata.dam_id || existingAsset.dam_id,
                url: metadata.url || existingAsset.url,
                file_name: metadata.file_name || existingAsset.file_name,
                acquired_at: metadata.acquired_at || existingAsset.acquired_at,
                partner: metadata.partner || existingAsset.partner,
                client: metadata.client || existingAsset.client,
                brand: metadata.brand || existingAsset.brand,
                collection: metadata.collection || existingAsset.collection,
                region_representation:
                    metadata.region_representation || existingAsset.region_representation,
                location: metadata.location || existingAsset.location,
                campaign: metadata.campaign || existingAsset.campaign,
            })
            .eq('id', id)
            .select()
            .single()

        if (updateError || !asset) {
            console.error('Error updating asset:', updateError)
            return NextResponse.json(
                { error: 'Failed to update asset' },
                { status: 500 }
            )
        }

        // Update Pinecone metadata
        const pineconeMetadata: PineconeMetadata = {
            assetId: asset.id,
            dam_id: asset.dam_id || undefined,
            file_name: asset.file_name || undefined,
            url: asset.url || undefined,
            storage_path: asset.storage_path,
            preview_path: asset.preview_path,
            llm_description: asset.llm_description,
            tags: asset.tags || undefined,
            usage_rights: asset.usage_rights,
            status: asset.status,
            license_type_usage: asset.license_type_usage,
            license_type_subscription: asset.license_type_subscription,
            brand: asset.brand || undefined,
            collection: asset.collection || undefined,
            region_representation: asset.region_representation || undefined,
            partner: asset.partner || undefined,
            client: asset.client || undefined,
            location: asset.location || undefined,
            campaign: asset.campaign || undefined,
            image_purchase_date: new Date(asset.image_purchase_date).getTime(),
            image_capture_date: new Date(asset.image_capture_date).getTime(),
        }

        // Regenerate embedding (started before the update) and update Pinecone
        const embedding = await embeddingPromise
        await upsertVector(asset.id, embedding, pineconeMetadata)

        return NextResponse.json({ success: true, asset })
    } catch (error: any) {
        console.error('Error in PATCH /api/admin/assets/[id]:', error)

        if (error.name === 'AuthError') {
            return NextResponse.json(
                { error: error.message },
                { status: error.message === 'Admin access required' ? 403 : 401 }
            )
        }

        return NextResponse.json({ error: 'Internal server error' }, { status: 500 })
    }
}

export async function DELETE(
    request: NextRequest,
    { params }: { params: { id: string } }
) {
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

        const { id } = params

        // Use service role client
        const supabaseAdmin = createClient(
            process.env.NEXT_PUBLIC_SUPABASE_URL!,
            process.env.SUPABASE_SERVICE_ROLE_KEY!
        )

        // Get asset to retrieve storage paths
        const { data: asset, error: fetchError } = await supabaseAdmin
            .from('assets')
            .select('storage_path, preview_path')
            .eq('id', id)
            .single()

        if (fetchError || !asset) {
            return NextResponse.json({ error: 'Asset not found' }, { status: 404 })
        }

        // Delete from database
        const { error: deleteError } = await supabaseAdmin
            .from('assets')
            .delete()
            .eq('id', id)

        if (deleteError) {
            console.error('Error deleting asset from database:', deleteError)
            return NextResponse.json(
                { error: 'Failed to delete asset' },
                { status: 500 }
            )
        }

        // Delete storage objects and the Pinecone vector concurrently; each is
        // best-effort cleanup once the database row is gone.
        const results = await Promise.allSettled([
            supabaseAdmin.storage.from('assets-full').remove([asset.storage_path]),
            supabaseAdmin.storage.from('assets-preview').remove([asset.preview_path]),
            deleteVector(id),
        ])
        for (const result of results) {
            if (result.status === 'rejected') {
                console.error('Asset cleanup step failed:', result.reason)
            }
        }

        return NextResponse.json({
            success: true,
            message: 'Asset deleted successfully',
        })
    } catch (error: any) {
        console.error('Error in DELETE /api/admin/assets/[id]:', error)

        if (error.name === 'AuthError') {
            return NextResponse.json(
                { error: error.message },
                { status: error.message === 'Admin access required' ? 403 : 401 }
            )
        }

        return NextResponse.json({ error: 'Internal server error' }, { status: 500 })
    }
}
