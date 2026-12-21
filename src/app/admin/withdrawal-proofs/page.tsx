"use client"

import { useEffect, useState } from "react"
import toast from "react-hot-toast"
import { Trash2, Upload } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"

type Proof = { id: string; title?: string; imageUrl?: string }

export default function WithdrawalProofsAdminPage() {
  const [proofs, setProofs] = useState<Proof[]>([])
  const [files, setFiles] = useState<File[]>([])
  const [title, setTitle] = useState("")
  const [loading, setLoading] = useState(false)
  const load = async () => { const result = await fetch("/api/admin/withdrawal-proofs", { credentials: "include" }).then((r) => r.json()); if (result.success) setProofs(result.proofs || []); else toast.error(result.message || "Failed to load proofs") }
  useEffect(() => { void load() }, [])
  const upload = async (event: React.FormEvent) => { event.preventDefault(); if (!files.length) { toast.error("Choose one or more images first"); return }; setLoading(true); try { const form = new FormData(); files.forEach((file) => form.append("proof", file)); form.append("title", title || "Withdrawal proof"); const result = await fetch("/api/admin/withdrawal-proofs", { method: "POST", body: form, credentials: "include" }).then((r) => r.json()); if (!result.success) throw new Error(result.message); toast.success(`${result.uploaded || files.length} proof${result.uploaded === 1 ? "" : "s"} uploaded`); setFiles([]); setTitle(""); await load() } catch (error) { toast.error(error instanceof Error ? error.message : "Upload failed") } finally { setLoading(false) } }
  const remove = async (id: string) => { if (!window.confirm("Remove this withdrawal proof?")) return; const result = await fetch(`/api/admin/withdrawal-proofs/${id}`, { method: "DELETE", credentials: "include" }).then((r) => r.json()); if (!result.success) { toast.error(result.message || "Delete failed"); return }; setProofs((items) => items.filter((item) => item.id !== id)); toast.success("Proof removed") }
  return <main className="min-h-screen bg-stone-100 px-4 py-8 md:px-8"><div className="mx-auto max-w-6xl"><h1 className="text-3xl font-bold text-stone-900">Withdrawal Proofs</h1><p className="mt-2 text-stone-600">Upload one or more proof images at once, then remove outdated proofs when needed.</p><form onSubmit={upload} className="mt-6 flex flex-wrap items-end gap-3 rounded-2xl border bg-white p-5"><div><label className="text-sm font-medium">Title</label><Input value={title} onChange={(e) => setTitle(e.target.value)} placeholder="Optional title" /></div><div><label className="text-sm font-medium">Proof images</label><Input type="file" accept="image/*" multiple onChange={(e) => setFiles(Array.from(e.target.files || []))} /></div><Button disabled={loading} type="submit"><Upload className="mr-2 h-4 w-4" />{loading ? "Uploading..." : "Upload proofs"}</Button></form><div className="mt-8 grid gap-5 sm:grid-cols-2 lg:grid-cols-3">{proofs.map((proof) => <div key={proof.id} className="overflow-hidden rounded-2xl border bg-white shadow-sm"><img src={proof.imageUrl} alt={proof.title || "Withdrawal proof"} className="aspect-[4/3] w-full object-cover" /><div className="flex items-center justify-between p-4"><span className="font-medium">{proof.title || "Withdrawal proof"}</span><Button variant="outline" size="icon" onClick={() => void remove(proof.id)}><Trash2 className="h-4 w-4 text-red-600" /></Button></div></div>)}</div></div></main>
}
