'use client'

import { useState, useEffect } from 'react'
import { useRouter } from 'next/navigation'
import { getSupabaseClientOrNull } from '@/lib/supabase-browser'
import { downloadFromStorage } from '@/lib/storage'
import { StorageImage } from '@/components/storage-image'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import {
    Select,
    SelectContent,
    SelectItem,
    SelectTrigger,
    SelectValue,
} from '@/components/ui/select'
import {
    Dialog,
    DialogContent,
    DialogDescription,
    DialogFooter,
    DialogHeader,
    DialogTitle,
} from '@/components/ui/dialog'
import {
    ArrowLeft,
    Loader2,
    Download,
} from 'lucide-react'

interface Asset {
    id: string
    storage_path: string
    preview_path: string
    llm_description: string
    brand: string | null
    status: string
    region_representation: string | null
    usage_rights: string
    license_type_usage: string
    license_type_subscription: string
    campaign: string | null
    location: string | null
    partner: string | null
    client: string | null
}

export default function MemberAssetsPage() {
    const router = useRouter()
    const supabase = getSupabaseClientOrNull()

    const [assets, setAssets] = useState<Asset[]>([])
    const [loading, setLoading] = useState(true)
    const [error, setError] = useState<string | null>(null)

    // Filters
    const [statusFilter, setStatusFilter] = useState('')
    const [brandFilter, setBrandFilter] = useState('')

    // Preview Modal
    const [selectedAsset, setSelectedAsset] = useState<Asset | null>(null)

    useEffect(() => {
        if (!supabase) {
            router.push('/login')
            return
        }
        loadAssets()
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [supabase, statusFilter, brandFilter])

    async function loadAssets() {
        if (!supabase) return
        try {
            setLoading(true)
            const {
                data: { session },
            } = await supabase.auth.getSession()

            if (!session) {
                router.push('/login')
                return
            }

            const params = new URLSearchParams({ limit: '100' })
            if (statusFilter) params.append('status', statusFilter)
            if (brandFilter) params.append('brand', brandFilter)

            const res = await fetch(`/api/assets?${params}`, {
                headers: { Authorization: `Bearer ${session.access_token}` },
            })

            if (!res.ok) throw new Error('Failed to load assets')

            const data = await res.json()
            setAssets(data.assets || [])
        } catch (err: any) {
            setError(err.message)
        } finally {
            setLoading(false)
        }
    }

    function handleAssetClick(asset: Asset) {
        setSelectedAsset(asset)
    }

    function closePreview() {
        setSelectedAsset(null)
    }

    async function handleDownload(format: 'original' | 'preview') {
        if (!selectedAsset) return

        const path =
            format === 'original'
                ? selectedAsset.storage_path
                : selectedAsset.preview_path
        const bucket = format === 'original' ? 'assets-full' : 'assets-preview'

        try {
            await downloadFromStorage(bucket, path)
        } catch (err) {
            console.error('Error downloading asset:', err)
        }
    }

    if (!supabase) {
        return (
            <div className="min-h-screen flex items-center justify-center">
                <Loader2 className="h-8 w-8 animate-spin text-muted-foreground" />
            </div>
        )
    }

    return (
        <div className="min-h-screen bg-[#F8F9FC] relative overflow-hidden">
            <div className="absolute top-6 right-6 h-72 w-72 rounded-full bg-blue-400/10 blur-[110px] pointer-events-none" />
            <div className="absolute bottom-6 left-2 h-80 w-80 rounded-full bg-indigo-400/10 blur-[120px] pointer-events-none" />

            <div className="container mx-auto px-4 py-8 relative">
                <div className="mb-6">
                    <Button
                        variant="outline"
                        onClick={() => router.push('/dashboard')}
                        className="rounded-full bg-white/80 backdrop-blur border-blue-200 hover:bg-blue-50"
                    >
                        <ArrowLeft className="h-4 w-4 mr-2" />
                        Back to Dashboard
                    </Button>
                </div>

                <p className="inline-flex items-center rounded-full border border-blue-200 bg-blue-50 px-3 py-1 text-xs font-medium text-blue-700 mb-3">
                    Member library
                </p>
                <h1 className="text-3xl font-bold mb-2">
                    Asset <span className="bg-gradient-to-r from-blue-600 to-indigo-600 bg-clip-text text-transparent">Manager</span>
                </h1>
                <p className="text-muted-foreground mb-8">
                    Browse and download brand assets
                </p>

                {error && (
                    <div className="mb-6 p-4 bg-destructive/10 text-destructive rounded-2xl border border-destructive/20">
                        {error}
                    </div>
                )}

                {/* Filters */}
                <div className="mb-6 grid grid-cols-1 md:grid-cols-2 gap-4 rounded-3xl border border-blue-100 bg-white/75 backdrop-blur p-4">
                    <div>
                        <Label>Status Filter</Label>
                        <Select
                            value={statusFilter || undefined}
                            onValueChange={setStatusFilter}
                        >
                            <SelectTrigger className="bg-white/90">
                                <SelectValue placeholder="All Statuses" />
                            </SelectTrigger>
                            <SelectContent>
                                <SelectItem value="draft">Draft</SelectItem>
                                <SelectItem value="approved">Approved</SelectItem>
                                <SelectItem value="archived">Archived</SelectItem>
                            </SelectContent>
                        </Select>
                    </div>

                    <div>
                        <Label>Brand Filter</Label>
                        <Input
                            placeholder="Filter by brand name"
                            value={brandFilter}
                            onChange={(e) => setBrandFilter(e.target.value)}
                            className="bg-white/90"
                        />
                    </div>
                </div>

                {/* Assets Grid */}
                {loading ? (
                    <div className="flex justify-center py-12">
                        <Loader2 className="h-8 w-8 animate-spin" />
                    </div>
                ) : assets.length === 0 ? (
                    <div className="text-center py-12 text-muted-foreground rounded-3xl border border-blue-100 bg-white/70 backdrop-blur">
                        No assets found.
                    </div>
                ) : (
                    <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4 gap-6">
                        {assets.map((asset) => (
                            <div
                                key={asset.id}
                                className="border border-blue-100 rounded-2xl overflow-hidden bg-white/80 backdrop-blur transition-all duration-300 hover:-translate-y-1 relative"
                            >
                                <div
                                    className="cursor-pointer"
                                    onClick={() => handleAssetClick(asset)}
                                >
                                    <StorageImage
                                        bucket="assets-preview"
                                        path={asset.preview_path}
                                        alt="Asset preview"
                                        className="w-full h-48 object-cover"
                                    />
                                    <div className="p-4">
                                        <p className="text-sm line-clamp-3 mb-3">
                                            {asset.llm_description}
                                        </p>
                                        <div className="flex flex-wrap gap-2 text-xs">
                                            {asset.brand && (
                                                <span className="bg-secondary px-2 py-1 rounded-md">
                                                    {asset.brand}
                                                </span>
                                            )}
                                            <span
                                                className={`px-2 py-1 rounded ${asset.status === 'approved'
                                                    ? 'bg-green-100 text-green-800'
                                                    : asset.status === 'draft'
                                                        ? 'bg-yellow-100 text-yellow-800'
                                                        : 'bg-gray-100 text-gray-800'
                                                    }`}
                                            >
                                                {asset.status}
                                            </span>
                                            {asset.region_representation && (
                                                <span className="bg-blue-100 text-blue-800 px-2 py-1 rounded">
                                                    {asset.region_representation}
                                                </span>
                                            )}
                                        </div>
                                    </div>
                                </div>
                            </div>
                        ))}
                    </div>
                )}
            </div>

            {/* Preview Modal */}
            <Dialog open={!!selectedAsset} onOpenChange={closePreview}>
                <DialogContent className="max-w-5xl max-h-[90vh] overflow-y-auto rounded-3xl bg-white/95 backdrop-blur border-blue-100">
                    <DialogHeader>
                        <DialogTitle>Asset Details</DialogTitle>
                        <DialogDescription>
                            View and download this asset
                        </DialogDescription>
                    </DialogHeader>

                    {selectedAsset && (
                        <div className="space-y-6">
                            {/* Image Preview */}
                            <div className="border border-blue-100 rounded-2xl p-4 bg-white/80">
                                <StorageImage
                                    bucket="assets-full"
                                    path={selectedAsset.storage_path}
                                    alt="Full preview"
                                    className="w-full max-h-96 object-contain rounded"
                                />

                                {/* Image Actions */}
                                <div className="mt-4 flex flex-wrap gap-2">
                                    <Button
                                        variant="outline"
                                        size="sm"
                                        onClick={() => handleDownload('original')}
                                    >
                                        <Download className="h-4 w-4 mr-2" />
                                        Download Original
                                    </Button>
                                </div>
                            </div>

                            {/* Metadata */}
                            <div className="space-y-4">
                                <div className="flex items-center justify-between">
                                    <h3 className="text-lg font-semibold">Metadata</h3>
                                </div>

                                <div className="grid grid-cols-2 gap-4 text-sm">
                                    <div>
                                        <p className="text-muted-foreground">Brand</p>
                                        <p className="font-medium">{selectedAsset.brand || '-'}</p>
                                    </div>
                                    <div>
                                        <p className="text-muted-foreground">Status</p>
                                        <p className="font-medium capitalize">
                                            {selectedAsset.status}
                                        </p>
                                    </div>
                                    <div>
                                        <p className="text-muted-foreground">Region</p>
                                        <p className="font-medium">
                                            {selectedAsset.region_representation || '-'}
                                        </p>
                                    </div>
                                    <div>
                                        <p className="text-muted-foreground">Campaign</p>
                                        <p className="font-medium">
                                            {selectedAsset.campaign || '-'}
                                        </p>
                                    </div>
                                    <div>
                                        <p className="text-muted-foreground">Location</p>
                                        <p className="font-medium">
                                            {selectedAsset.location || '-'}
                                        </p>
                                    </div>
                                    <div>
                                        <p className="text-muted-foreground">License (Usage)</p>
                                        <p className="font-medium">
                                            {selectedAsset.license_type_usage}
                                        </p>
                                    </div>
                                </div>

                                <div>
                                    <Label>Description</Label>
                                    <p className="text-sm mt-1">{selectedAsset.llm_description}</p>
                                </div>
                            </div>
                        </div>
                    )}

                    <DialogFooter>
                        <Button variant="outline" onClick={closePreview}>
                            Close
                        </Button>
                    </DialogFooter>
                </DialogContent>
            </Dialog>
        </div>
    )
}
