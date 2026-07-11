import { NextRequest, NextResponse } from 'next/server'
import { createClient } from '@supabase/supabase-js'
import { requireAuth } from '@/lib/auth-helpers'
import { analyzeImage, generateChatResponse } from '@/lib/gemini'
import { generateEmbedding } from '@/lib/openai'
import { queryVectors } from '@/lib/pinecone'
import { rerankCandidates } from '@/lib/rerank'
import { checkRateLimit, isRateLimited } from '@/lib/rate-limit'
import { v4 as uuidv4 } from 'uuid'

const VALID_IMAGE_TYPES: Record<string, string> = {
    'image/jpeg': 'jpg',
    'image/png': 'png',
    'image/webp': 'webp',
}
const MAX_IMAGE_SIZE = 10 * 1024 * 1024 // 10MB

export async function POST(request: NextRequest) {
    try {
        // 1. Auth Check
        const authHeader = request.headers.get('authorization')
        if (!authHeader) {
            return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
        }

        const supabase = createClient(
            process.env.NEXT_PUBLIC_SUPABASE_URL!,
            process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!,
            { global: { headers: { Authorization: authHeader } } }
        )

        const user = await requireAuth(supabase)

        // Rate limiting — image analysis is the most expensive endpoint
        // (Gemini Vision + embedding + Pinecone + Gemini chat per call).
        const rateLimitInfo = await checkRateLimit(user.id)
        if (isRateLimited(rateLimitInfo)) {
            return NextResponse.json(
                {
                    error: 'Rate limit exceeded',
                    reset: new Date(rateLimitInfo.reset).toISOString(),
                },
                { status: 429 }
            )
        }

        // 2. Parse FormData
        const formData = await request.formData()
        const image = formData.get('image') as File | null
        const rawQuery = formData.get('query')
        const rawSessionId = formData.get('session_id')
        const query = typeof rawQuery === 'string' ? rawQuery.slice(0, 4000) : null
        const sessionId = typeof rawSessionId === 'string' ? rawSessionId : null

        if (!image || typeof image === 'string') {
            return NextResponse.json({ error: 'No image provided' }, { status: 400 })
        }

        // Validate file type and size before touching storage or Gemini
        const fileExt = VALID_IMAGE_TYPES[image.type]
        if (!fileExt) {
            return NextResponse.json(
                { error: 'Invalid file type. Only JPEG, PNG, and WebP are supported.' },
                { status: 400 }
            )
        }
        if (image.size > MAX_IMAGE_SIZE) {
            return NextResponse.json(
                { error: 'File size too large. Maximum size is 10MB.' },
                { status: 400 }
            )
        }

        // Handle Session. When a session_id is supplied, verify it belongs to
        // the caller (RLS-scoped lookup) so messages can't be attached to
        // another user's session.
        let currentSessionId = sessionId
        if (currentSessionId) {
            const { data: ownedSession } = await supabase
                .from('chat_sessions')
                .select('id')
                .eq('id', currentSessionId)
                .eq('user_id', user.id)
                .maybeSingle()

            if (!ownedSession) {
                currentSessionId = null
            }
        }

        if (!currentSessionId) {
            // Create new session if none provided
            const { data: newSession, error: sessionError } = await supabase
                .from('chat_sessions')
                .insert({
                    user_id: user.id,
                    title: query ? query.slice(0, 30) : 'Image Analysis',
                })
                .select()
                .single()

            if (sessionError) throw sessionError
            currentSessionId = newSession.id
        } else {
            // Bump the session timestamp without blocking the analysis path
            void supabase
                .from('chat_sessions')
                .update({ updated_at: new Date().toISOString() })
                .eq('id', currentSessionId)
        }

        // 3. Process Image
        const arrayBuffer = await image.arrayBuffer()
        const buffer = Buffer.from(arrayBuffer)
        const mimeType = image.type

        // Upload the user's query image with a service-role client. The
        // assets-preview bucket's INSERT policy is admin-only, so uploading with
        // the user's session client (anon key) fails for non-admin chat users
        // with "new row violates row-level security policy". This mirrors the
        // admin ingestion route, which also uploads to storage via service role.
        //
        // The object name is generated server-side (never from the client
        // filename, which could contain path traversal sequences).
        const fileName = `${user.id}/${uuidv4()}.${fileExt}`
        const supabaseAdmin = createClient(
            process.env.NEXT_PUBLIC_SUPABASE_URL!,
            process.env.SUPABASE_SERVICE_ROLE_KEY!
        )

        // The upload and the Gemini Vision analysis are independent — run them
        // in parallel instead of back-to-back.
        const uploadPromise = supabaseAdmin.storage
            .from('assets-preview')
            .upload(fileName, buffer, {
                contentType: mimeType,
                upsert: false,
            })

        // 4. Analyze with Gemini Vision (concurrent with the upload)
        const [{ error: uploadError }, analysis] = await Promise.all([
            uploadPromise,
            analyzeImage(buffer, mimeType),
        ])

        if (uploadError) {
            console.error('Error uploading image:', uploadError)
        }

        // Only persist the path when the upload succeeded, so chat history never
        // references a non-existent object.
        const imagePath = uploadError ? null : fileName

        // Combine user query with image analysis if present
        // Note: analysis object has 'summary', not 'llm_description'
        const imageDescription = `${analysis.summary}. Subjects: ${analysis.subjects.join(', ')}. Keywords: ${analysis.keywords.join(', ')}`

        const searchContext = query
            ? `User query: "${query}". Image content: ${imageDescription}`
            : imageDescription

        // 5. Generate Embedding & Search
        const embedding = await generateEmbedding(searchContext)

        const pineconeResults = await queryVectors(
            embedding,
            30,
            { status: 'approved' }
        )

        // 6. Rank Results (shared reranker: similarity + query-aware recency)
        const ranked = await rerankCandidates(searchContext, pineconeResults as any[])
        const topCandidates = ranked.slice(0, 7)

        // 7. Generate Response
        const geminiResponse = await generateChatResponse(
            searchContext,
            topCandidates
        )

        // Enrich assets with full metadata from candidates
        const enrichedAssets = geminiResponse.assets.map((asset: any) => {
            const candidate = topCandidates.find((c: any) => c.assetId === asset.id)
            if (candidate) {
                return {
                    ...asset,
                    storage_path: candidate.storage_path,
                    brand: candidate.brand,
                    status: candidate.status,
                    region_representation: candidate.region_representation,
                    campaign: candidate.campaign,
                    location: candidate.location,
                    license_type_usage: candidate.license_type_usage,
                    llm_description: candidate.llm_description,
                }
            }
            return asset
        })

        // 8. Save Interaction — both messages in a single insert
        const userContent = query
            ? `[Image Upload] ${query} \n\nImage Analysis: ${analysis.summary}`
            : `[Image Upload] Image Analysis: ${analysis.summary}`

        const { error: insertError } = await supabase.from('chat_messages').insert([
            {
                user_id: user.id,
                session_id: currentSessionId,
                role: 'user',
                content: userContent,
                image_url: imagePath, // Save storage path
            },
            {
                user_id: user.id,
                session_id: currentSessionId,
                role: 'assistant',
                content: geminiResponse.assistant_message,
                assets: enrichedAssets,
            },
        ])

        if (insertError) {
            console.error('Failed to save chat messages:', insertError)
        }

        return NextResponse.json({
            session_id: currentSessionId, // Return session ID
            assistant_message: geminiResponse.assistant_message,
            assets: enrichedAssets,
            analysis: analysis, // Optional: return analysis if we want to show it
            image_path: imagePath // Return path to frontend
        })

    } catch (error: any) {
        console.error('Error in analyze-image:', error)
        if (error.name === 'AuthError') {
            return NextResponse.json({ error: 'Not authenticated' }, { status: 401 })
        }
        return NextResponse.json(
            { error: 'Failed to analyze image. Please try again.' },
            { status: 500 }
        )
    }
}
